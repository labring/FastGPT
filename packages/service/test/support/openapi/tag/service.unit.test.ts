import { describe, expect, it, vi } from 'vitest';
import { createEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import {
  DEFAULT_OPEN_API_TAG_ORDER,
  type OpenApiTagDomainDTO,
  type OpenApiTagRepository
} from '@fastgpt/dal/db/repos/openApiTag/repo.type';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import {
  OpenApiTagService,
  normalizeOpenApiTagName,
  type CountKeysByTagIdsFn,
  type UnbindTagFromOpenApisFn
} from '@fastgpt/service/support/openapi/tag/service';

const createTestDbSession = () =>
  createManagedDbSession({
    dialect: 'mongo',
    datasource: 'main',
    nativeTx: {}
  }).session;

const buildTagDto = (overrides: Partial<OpenApiTagDomainDTO> = {}): OpenApiTagDomainDTO => {
  const now = new Date('2026-12-01T00:00:00.000Z');
  return {
    _id: createEntityId(),
    teamId: createEntityId(),
    tmbId: createEntityId(),
    name: 'Tag',
    normalizedName: 'tag',
    type: 'custom',
    order: DEFAULT_OPEN_API_TAG_ORDER,
    createTime: now,
    updateTime: now,
    ...overrides
  };
};

const createMockDeps = () => {
  const findByIdForMember = vi.fn<OpenApiTagRepository['findByIdForMember']>(async () => null);
  const existsByNormalizedName = vi.fn<OpenApiTagRepository['existsByNormalizedName']>(
    async () => false
  );
  const findFirstOrderByMember = vi.fn<OpenApiTagRepository['findFirstOrderByMember']>(
    async () => null
  );
  const findByMember = vi.fn<OpenApiTagRepository['findByMember']>(async () => []);
  const findByIdsForMember = vi.fn<OpenApiTagRepository['findByIdsForMember']>(async () => []);
  const findExistingIdsForMember = vi.fn<OpenApiTagRepository['findExistingIdsForMember']>(
    async () => []
  );
  const create = vi.fn<OpenApiTagRepository['create']>(async ({ data }) => {
    const now = new Date('2026-12-01T00:00:00.000Z');
    return {
      _id: data._id ?? createEntityId(),
      teamId: normalizeEntityId(data.teamId),
      tmbId: normalizeEntityId(data.tmbId),
      name: data.name,
      normalizedName: data.normalizedName,
      type: data.type ?? 'custom',
      order: data.order ?? DEFAULT_OPEN_API_TAG_ORDER,
      createTime: data.createTime ?? now,
      updateTime: data.updateTime ?? now
    };
  });
  const updateByIdForMember = vi.fn<OpenApiTagRepository['updateByIdForMember']>(async () => ({
    matchedCount: 1,
    modifiedCount: 1
  }));
  const deleteByIdForMember = vi.fn<OpenApiTagRepository['deleteByIdForMember']>(async () => 1);

  const repo: OpenApiTagRepository = {
    findByIdForMember,
    existsByNormalizedName,
    findFirstOrderByMember,
    findByMember,
    findByIdsForMember,
    findExistingIdsForMember,
    create,
    updateByIdForMember,
    deleteByIdForMember
  };

  const countKeysByTagIds = vi.fn<CountKeysByTagIdsFn>(async () => new Map());
  const unbindTagFromOpenApis = vi.fn<UnbindTagFromOpenApisFn>(async () => undefined);

  return {
    repo,
    findByIdForMember,
    existsByNormalizedName,
    findFirstOrderByMember,
    findByMember,
    findByIdsForMember,
    findExistingIdsForMember,
    create,
    updateByIdForMember,
    deleteByIdForMember,
    countKeysByTagIds,
    unbindTagFromOpenApis
  };
};

describe('OpenApiTagService (DI unit tests)', () => {
  it('normalizes tag names cleanly', () => {
    expect(normalizeOpenApiTagName('  客户 Alpha  ')).toBe('客户 alpha');
  });

  it('lists tags with and without countKeysByTagIds while stripping persistence-internal fields', async () => {
    const mocks = createMockDeps();
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const tag1 = buildTagDto({ teamId, tmbId, name: 'VIP', normalizedName: 'vip', order: -10 });
    const tag2 = buildTagDto({ teamId, tmbId, name: 'Test', normalizedName: 'test', order: 0 });
    const fakeTx = createTestDbSession();

    const service = new OpenApiTagService({
      openApiTagRepo: mocks.repo
    });

    mocks.findByMember.mockResolvedValueOnce([tag1, tag2]);
    const withoutCount = await service.listTags({
      teamId,
      tmbId,
      tx: fakeTx,
      useReadReplica: true
    });

    expect(mocks.findByMember).toHaveBeenCalledWith({
      teamId,
      tmbId,
      tx: fakeTx,
      useReadReplica: true
    });
    expect(mocks.countKeysByTagIds).not.toHaveBeenCalled();
    expect(withoutCount).toEqual([
      {
        _id: tag1._id,
        name: 'VIP',
        type: 'custom',
        order: -10,
        createTime: tag1.createTime,
        updateTime: tag1.updateTime
      },
      {
        _id: tag2._id,
        name: 'Test',
        type: 'custom',
        order: 0,
        createTime: tag2.createTime,
        updateTime: tag2.updateTime
      }
    ]);
    expect(withoutCount[0]).not.toHaveProperty('teamId');
    expect(withoutCount[0]).not.toHaveProperty('tmbId');
    expect(withoutCount[0]).not.toHaveProperty('normalizedName');
    expect(withoutCount[0]).not.toHaveProperty('keyCount');

    // 空标签列表传入 countKeysByTagIds 时直接返回空数组，不发起聚合查询
    mocks.findByMember.mockResolvedValueOnce([]);
    await expect(
      service.listTags({ teamId, tmbId, countKeysByTagIds: mocks.countKeysByTagIds })
    ).resolves.toEqual([]);
    expect(mocks.countKeysByTagIds).not.toHaveBeenCalled();

    mocks.findByMember.mockResolvedValueOnce([tag1, tag2]);
    mocks.countKeysByTagIds.mockResolvedValueOnce(new Map([[tag1._id, 5]]));
    const withCount = await service.listTags({
      teamId,
      tmbId,
      countKeysByTagIds: mocks.countKeysByTagIds,
      tx: fakeTx
    });

    expect(mocks.countKeysByTagIds).toHaveBeenCalledWith({
      teamId,
      tmbId,
      tagIds: [tag1._id, tag2._id],
      tx: fakeTx
    });
    expect(withCount.map((item) => ({ _id: item._id, keyCount: item.keyCount }))).toEqual([
      { _id: tag1._id, keyCount: 5 },
      { _id: tag2._id, keyCount: 0 }
    ]);
  });

  it('creates custom tags at the front using (firstOrder ?? 10) - 10 and maps duplicate/unique conflicts to invalidParams', async () => {
    const mocks = createMockDeps();
    const fixedNow = new Date('2026-12-01T08:00:00.000Z');
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const fakeTx = createTestDbSession();

    const service = new OpenApiTagService({
      openApiTagRepo: mocks.repo,
      now: () => fixedNow
    });

    // 1. 成员名下无既有标签：order = (undefined ?? 10) - 10 = 0
    mocks.existsByNormalizedName.mockResolvedValueOnce(false);
    mocks.findFirstOrderByMember.mockResolvedValueOnce(null);
    const first = await service.createTag({
      teamId,
      tmbId,
      name: 'Customer A',
      tx: fakeTx
    });

    expect(mocks.existsByNormalizedName).toHaveBeenCalledWith({
      teamId,
      tmbId,
      normalizedName: 'customer a',
      tx: fakeTx
    });
    expect(mocks.create).toHaveBeenCalledWith({
      data: {
        teamId,
        tmbId,
        name: 'Customer A',
        normalizedName: 'customer a',
        type: 'custom',
        order: 0,
        createTime: fixedNow,
        updateTime: fixedNow
      },
      tx: fakeTx
    });
    expect(first.order).toBe(0);
    expect(first.type).toBe('custom');

    // 2. 已有首标签 order = -10：新标签 order = -20
    mocks.existsByNormalizedName.mockResolvedValueOnce(false);
    mocks.findFirstOrderByMember.mockResolvedValueOnce({ _id: first._id, order: -10 });
    const second = await service.createTag({
      teamId,
      tmbId,
      name: 'Customer B'
    });
    expect(second.order).toBe(-20);

    // 3. 判重命中直接拒绝 CommonErrEnum.invalidParams
    mocks.existsByNormalizedName.mockResolvedValueOnce(true);
    await expect(service.createTag({ teamId, tmbId, name: ' Customer A ' })).rejects.toBe(
      CommonErrEnum.invalidParams
    );
    expect(mocks.findFirstOrderByMember).toHaveBeenCalledTimes(2);

    // 4. 并发创建触发唯一键冲突：映射为 CommonErrEnum.invalidParams
    mocks.existsByNormalizedName.mockResolvedValueOnce(false);
    mocks.findFirstOrderByMember.mockResolvedValueOnce(null);
    mocks.create.mockRejectedValueOnce(new DbUniqueConflictError({ table: 'openapi_tags' }));
    await expect(service.createTag({ teamId, tmbId, name: 'Race Tag' })).rejects.toBe(
      CommonErrEnum.invalidParams
    );

    // 5. 非唯一冲突异常原样抛出
    const unexpectedErr = new Error('unexpected connection drop');
    mocks.existsByNormalizedName.mockResolvedValueOnce(false);
    mocks.findFirstOrderByMember.mockResolvedValueOnce(null);
    mocks.create.mockRejectedValueOnce(unexpectedErr);
    await expect(service.createTag({ teamId, tmbId, name: 'Err Tag' })).rejects.toBe(unexpectedErr);
  });

  it('updates tag name/order, handles missing resource, duplicate name, concurrent unique conflict, and zero matchedCount', async () => {
    const mocks = createMockDeps();
    const fixedNow = new Date('2026-12-01T09:00:00.000Z');
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const tagId = createEntityId();
    const fakeTx = createTestDbSession();

    const service = new OpenApiTagService({
      openApiTagRepo: mocks.repo,
      now: () => fixedNow
    });

    // 1. 不存在或非本人标签
    mocks.findByIdForMember.mockResolvedValueOnce(null);
    await expect(service.updateTag({ teamId, tmbId, tagId, name: 'New' })).rejects.toBe(
      CommonErrEnum.invalidResource
    );
    expect(mocks.updateByIdForMember).not.toHaveBeenCalled();

    // 2. 仅改排序不触发判重查询
    const existingTag = buildTagDto({ _id: tagId, teamId, tmbId, type: 'system', order: 1 });
    mocks.findByIdForMember.mockResolvedValueOnce(existingTag);
    await expect(
      service.updateTag({ teamId, tmbId, tagId, order: 5, tx: fakeTx })
    ).resolves.toBeUndefined();
    expect(mocks.existsByNormalizedName).not.toHaveBeenCalled();
    expect(mocks.updateByIdForMember).toHaveBeenCalledWith({
      id: tagId,
      teamId,
      tmbId,
      data: {
        order: 5,
        updateTime: fixedNow
      },
      tx: fakeTx
    });

    // 3. 重命名触发判重且排除自身 ID
    mocks.findByIdForMember.mockResolvedValueOnce(existingTag);
    mocks.existsByNormalizedName.mockResolvedValueOnce(true);
    await expect(service.updateTag({ teamId, tmbId, tagId, name: 'Dup' })).rejects.toBe(
      CommonErrEnum.invalidParams
    );
    expect(mocks.existsByNormalizedName).toHaveBeenCalledWith({
      teamId,
      tmbId,
      normalizedName: 'dup',
      excludeId: tagId,
      tx: undefined
    });

    // 4. 改名 + 改序成功
    mocks.findByIdForMember.mockResolvedValueOnce(existingTag);
    mocks.existsByNormalizedName.mockResolvedValueOnce(false);
    await expect(
      service.updateTag({ teamId, tmbId, tagId, name: 'Renamed Tag', order: 20, tx: fakeTx })
    ).resolves.toBeUndefined();
    expect(mocks.updateByIdForMember).toHaveBeenLastCalledWith({
      id: tagId,
      teamId,
      tmbId,
      data: {
        name: 'Renamed Tag',
        normalizedName: 'renamed tag',
        order: 20,
        updateTime: fixedNow
      },
      tx: fakeTx
    });

    // 5. 并发重命名触发唯一键冲突 -> CommonErrEnum.invalidParams
    mocks.findByIdForMember.mockResolvedValueOnce(existingTag);
    mocks.existsByNormalizedName.mockResolvedValueOnce(false);
    mocks.updateByIdForMember.mockRejectedValueOnce(
      new DbUniqueConflictError({ table: 'openapi_tags' })
    );
    await expect(service.updateTag({ teamId, tmbId, tagId, name: 'Race' })).rejects.toBe(
      CommonErrEnum.invalidParams
    );

    // 6. 并发删除导致 matchedCount === 0 -> CommonErrEnum.invalidResource
    mocks.findByIdForMember.mockResolvedValueOnce(existingTag);
    mocks.existsByNormalizedName.mockResolvedValueOnce(false);
    mocks.updateByIdForMember.mockResolvedValueOnce({ matchedCount: 0, modifiedCount: 0 });
    await expect(service.updateTag({ teamId, tmbId, tagId, name: 'Gone' })).rejects.toBe(
      CommonErrEnum.invalidResource
    );
  });

  it('deletes tags atomically and unbinds them from personal OpenAPI keys', async () => {
    const mocks = createMockDeps();
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const tagId = createEntityId();
    const fakeTx = createTestDbSession();

    const service = new OpenApiTagService({
      openApiTagRepo: mocks.repo
    });

    // 1. 删除不存在或无权标签：拒绝 invalidResource 且不解绑
    mocks.deleteByIdForMember.mockResolvedValueOnce(0);
    await expect(
      service.deleteTag({
        teamId,
        tmbId,
        tagId,
        unbindFromOpenApis: mocks.unbindTagFromOpenApis
      })
    ).rejects.toBe(CommonErrEnum.invalidResource);
    expect(mocks.unbindTagFromOpenApis).not.toHaveBeenCalled();

    // 2. 删除成功（含大写 ID 入参归一化）：触发解绑并透传 tx
    mocks.deleteByIdForMember.mockResolvedValueOnce(1);
    await expect(
      service.deleteTag({
        teamId,
        tmbId,
        tagId: tagId.toUpperCase(),
        unbindFromOpenApis: mocks.unbindTagFromOpenApis,
        tx: fakeTx
      })
    ).resolves.toBeUndefined();
    expect(mocks.deleteByIdForMember).toHaveBeenLastCalledWith({
      id: tagId.toUpperCase(),
      teamId,
      tmbId,
      tx: fakeTx
    });
    expect(mocks.unbindTagFromOpenApis).toHaveBeenCalledWith({
      teamId,
      tmbId,
      tagId,
      tx: fakeTx
    });
  });

  it('validates tags with deduplication, normalization, and non-hex/missing rejection', async () => {
    const mocks = createMockDeps();
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const id1 = createEntityId();
    const id2 = createEntityId();
    const fakeTx = createTestDbSession();

    const service = new OpenApiTagService({
      openApiTagRepo: mocks.repo
    });

    // 1. 空列表同样委托仓储由 DAL 统一执行空入参零查库短路与 tx 方言/数据源校验
    await expect(service.validateTags({ teamId, tmbId, tags: [] })).resolves.toEqual([]);
    expect(mocks.findExistingIdsForMember).toHaveBeenCalledWith({
      teamId,
      tmbId,
      tagIds: [],
      tx: undefined,
      useReadReplica: undefined
    });
    await expect(service.validateTags({ teamId, tmbId, tags: [''], tx: fakeTx })).resolves.toEqual(
      []
    );
    expect(mocks.findExistingIdsForMember).toHaveBeenLastCalledWith({
      teamId,
      tmbId,
      tagIds: [],
      tx: fakeTx,
      useReadReplica: undefined
    });

    // 2. 大小写重复 ID 去重归一后校验通过
    mocks.findExistingIdsForMember.mockResolvedValueOnce([id1, id2]);
    await expect(
      service.validateTags({
        teamId,
        tmbId,
        tags: [id1.toUpperCase(), id2, id1],
        tx: fakeTx,
        useReadReplica: true
      })
    ).resolves.toEqual([id1, id2]);
    expect(mocks.findExistingIdsForMember).toHaveBeenCalledWith({
      teamId,
      tmbId,
      tagIds: [id1, id2],
      tx: fakeTx,
      useReadReplica: true
    });

    // 3. 部分不存在或含非 24-hex 非法字符串时返回数量不足 -> CommonErrEnum.invalidResource
    mocks.findExistingIdsForMember.mockResolvedValueOnce([id1]);
    await expect(
      service.validateTags({ teamId, tmbId, tags: [id1, 'not-a-valid-object-id'] })
    ).rejects.toBe(CommonErrEnum.invalidResource);

    mocks.findExistingIdsForMember.mockResolvedValueOnce([]);
    await expect(service.validateTags({ teamId, tmbId, tags: [id2] })).rejects.toBe(
      CommonErrEnum.invalidResource
    );
  });

  it('builds OpenApiTag Map via findByIdsForMember and strips internal fields', async () => {
    const mocks = createMockDeps();
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const tag1 = buildTagDto({ teamId, tmbId, name: 'Prod', normalizedName: 'prod', order: 1 });
    const tag2 = buildTagDto({ teamId, tmbId, name: 'Dev', normalizedName: 'dev', order: 2 });
    const fakeTx = createTestDbSession();

    const service = new OpenApiTagService({
      openApiTagRepo: mocks.repo
    });

    expect(await service.getTagMap({ teamId, tmbId, tagIds: [] })).toEqual(new Map());
    expect(mocks.findByIdsForMember).toHaveBeenCalledWith({
      teamId,
      tmbId,
      tagIds: [],
      tx: undefined,
      useReadReplica: undefined
    });
    expect(await service.getTagMap({ teamId, tmbId, tagIds: [], tx: fakeTx })).toEqual(new Map());
    expect(mocks.findByIdsForMember).toHaveBeenLastCalledWith({
      teamId,
      tmbId,
      tagIds: [],
      tx: fakeTx,
      useReadReplica: undefined
    });

    mocks.findByIdsForMember.mockResolvedValueOnce([tag1, tag2]);
    const map = await service.getTagMap({
      teamId,
      tmbId,
      tagIds: [tag1._id.toUpperCase(), tag1._id, tag2._id],
      tx: fakeTx,
      useReadReplica: true
    });

    expect(mocks.findByIdsForMember).toHaveBeenCalledWith({
      teamId,
      tmbId,
      tagIds: [tag1._id, tag2._id],
      tx: fakeTx,
      useReadReplica: true
    });
    expect(map.get(tag1._id)).toEqual({
      _id: tag1._id,
      name: 'Prod',
      type: 'custom',
      order: 1,
      createTime: tag1.createTime,
      updateTime: tag1.updateTime
    });
    expect(map.get(tag1._id)).not.toHaveProperty('teamId');
    expect(map.get(tag2._id)?.name).toBe('Dev');
  });
});
