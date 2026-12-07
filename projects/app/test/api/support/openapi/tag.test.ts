import type * as DalContainerModule from '@fastgpt/dal/db/container';
import { injectRepo } from '@fastgpt/dal/db/container';
import type { OpenApiRepository } from '@fastgpt/dal/db/repos/openApi/repo.type';
import { OpenApiTagRepoToken } from '@fastgpt/dal/db/repos/openApiTag/repo';
import type {
  GetOpenApiTagListQueryType,
  GetOpenApiTagListResponseType
} from '@fastgpt/global/openapi/support/openapi/tag';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import createHandler from '@/pages/api/support/openapi/tag/create';
import deleteHandler from '@/pages/api/support/openapi/tag/delete';
import listHandler from '@/pages/api/support/openapi/tag/list';
import updateHandler from '@/pages/api/support/openapi/tag/update';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { getFakeUsers, getRootUser } from '@test/datas/users';
import { createOpenApiKey, createOpenApiKeys, findOneOpenApiDoc } from '@test/utils/openApiFixture';
import { Call } from '@test/utils/request';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { openApiRepoOverrides } = vi.hoisted(
  (): {
    openApiRepoOverrides: Partial<Pick<OpenApiRepository, 'unbindTagFromPersonalKeys'>>;
  } => ({ openApiRepoOverrides: {} })
);

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof DalContainerModule>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'OpenApiRepository',
    overrides: openApiRepoOverrides
  });
});

const openApiTagRepo = injectRepo(OpenApiTagRepoToken);

describe('support/openapi/tag', () => {
  afterEach(() => {
    resetDalRepoOverrides(openApiRepoOverrides);
  });
  it('does not create default system tags when listing tags', async () => {
    const user = await getRootUser();

    const first = await Call(listHandler, {
      auth: user
    });
    const second = await Call(listHandler, {
      auth: user
    });

    expect(first.code).toBe(200);
    expect(second.code).toBe(200);
    expect(first.data).toEqual([]);
    expect(second.data).toEqual([]);
    expect(await openApiTagRepo.findByMember({ teamId: user.teamId, tmbId: user.tmbId })).toEqual(
      []
    );
  });

  it('creates custom tags and rejects duplicate names for the same member', async () => {
    const { owner, members } = await getFakeUsers(1);
    const [member] = members;

    const created = await Call(createHandler, {
      auth: owner,
      body: {
        name: '客户 A'
      }
    });
    const duplicated = await Call(createHandler, {
      auth: owner,
      body: {
        name: ' 客户 A '
      }
    });
    const sameNameForOtherMember = await Call(createHandler, {
      auth: member,
      body: {
        name: '客户 A'
      }
    });

    expect(created.code).toBe(200);
    expect(created.data.name).toBe('客户 A');
    expect(created.data.type).toBe('custom');
    expect(duplicated.code).toBe(500);
    expect(sameNameForOtherMember.code).toBe(200);
  });

  it('puts newly created tags at the beginning of the tag list', async () => {
    const user = await getRootUser();

    const created = await Call(createHandler, {
      auth: user,
      body: {
        name: '新建在最前'
      }
    });
    const list = await Call(listHandler, {
      auth: user
    });

    expect(created.code).toBe(200);
    expect(list.code).toBe(200);
    expect(list.data[0]._id).toBe(created.data._id);
    expect(list.data[0].name).toBe('新建在最前');
  });

  it('limits tag name to 50 chars', async () => {
    const user = await getRootUser();
    const allowedName = 'a'.repeat(50);
    const rejectedName = 'b'.repeat(51);

    const created = await Call(createHandler, {
      auth: user,
      body: {
        name: allowedName
      }
    });
    const rejectedCreate = await Call(createHandler, {
      auth: user,
      body: {
        name: rejectedName
      }
    });
    const rejectedUpdate = await Call(updateHandler, {
      auth: user,
      body: {
        tagId: created.data._id,
        name: rejectedName
      }
    });

    expect(created.code).toBe(200);
    expect(rejectedCreate.code).toBe(500);
    expect(rejectedUpdate.code).toBe(500);
    const persistedAllowed = await openApiTagRepo.findByIdForMember({
      id: created.data._id,
      teamId: user.teamId,
      tmbId: user.tmbId
    });
    expect(persistedAllowed?.name).toBe(allowedName);
    expect(
      await openApiTagRepo.existsByNormalizedName({
        teamId: user.teamId,
        tmbId: user.tmbId,
        normalizedName: rejectedName
      })
    ).toBe(false);
  });

  it('rejects empty tag name after trimming', async () => {
    const user = await getRootUser();

    const rejectedCreate = await Call(createHandler, {
      auth: user,
      body: {
        name: '   '
      }
    });

    expect(rejectedCreate.code).toBe(500);
    expect(await openApiTagRepo.findByMember({ teamId: user.teamId, tmbId: user.tmbId })).toEqual(
      []
    );
  });

  it('updates custom tags and treats historical system tags as normal tags', async () => {
    const user = await getRootUser();
    const systemTag = await openApiTagRepo.create({
      data: {
        teamId: user.teamId,
        tmbId: user.tmbId,
        name: '历史系统标签',
        normalizedName: '历史系统标签',
        type: 'system',
        order: 1
      }
    });
    const customTag = await Call(createHandler, {
      auth: user,
      body: {
        name: '临时客户'
      }
    });

    const updateCustom = await Call(updateHandler, {
      auth: user,
      body: {
        tagId: customTag.data._id,
        name: '客户 B',
        order: 5
      }
    });
    const updateSystem = await Call(updateHandler, {
      auth: user,
      body: {
        tagId: systemTag._id,
        name: '历史标签改名'
      }
    });

    expect(updateCustom.code).toBe(200);
    expect(updateSystem.code).toBe(200);

    const updated = await openApiTagRepo.findByIdForMember({
      id: customTag.data._id,
      teamId: user.teamId,
      tmbId: user.tmbId
    });
    const updatedSystem = await openApiTagRepo.findByIdForMember({
      id: systemTag._id,
      teamId: user.teamId,
      tmbId: user.tmbId
    });
    expect(updated?.name).toBe('客户 B');
    expect(updated?.order).toBe(5);
    expect(updatedSystem?.name).toBe('历史标签改名');
  });

  it('deletes historical system tags and unbinds them from APIKeys', async () => {
    const user = await getRootUser();
    const systemTag = await openApiTagRepo.create({
      data: {
        teamId: user.teamId,
        tmbId: user.tmbId,
        name: '历史系统标签',
        normalizedName: '历史系统标签',
        type: 'system',
        order: 1
      }
    });
    await createOpenApiKey({
      type: ApiKeyTypeEnum.personal,
      teamId: user.teamId,
      tmbId: user.tmbId,
      apiKey: 'fastgpt-system-tagged',
      name: 'system tagged',
      tagIds: [systemTag._id]
    });

    const deleted = await Call(deleteHandler, {
      auth: user,
      query: {
        tagId: systemTag._id
      }
    });

    expect(deleted.code).toBe(200);
    expect(
      await openApiTagRepo.findByIdForMember({
        id: systemTag._id,
        teamId: user.teamId,
        tmbId: user.tmbId
      })
    ).toBeNull();
    const key = await findOneOpenApiDoc({ name: 'system tagged' });
    expect(key?.tagIds || []).toHaveLength(0);
  });

  it('deletes custom tags and unbinds them from current member APIKeys', async () => {
    const { owner, members } = await getFakeUsers(1);
    const [member] = members;
    const ownerTag = await Call(createHandler, {
      auth: owner,
      body: {
        name: '待删除'
      }
    });
    const memberTag = await Call(createHandler, {
      auth: member,
      body: {
        name: '待删除'
      }
    });

    await createOpenApiKeys([
      {
        type: ApiKeyTypeEnum.personal,
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        apiKey: 'fastgpt-owner-tagged',
        name: 'owner tagged',
        tagIds: [ownerTag.data._id]
      },
      {
        type: ApiKeyTypeEnum.personal,
        teamId: member.teamId,
        tmbId: member.tmbId,
        apiKey: 'fastgpt-member-tagged',
        name: 'member tagged',
        tagIds: [memberTag.data._id]
      }
    ]);

    const deleted = await Call(deleteHandler, {
      auth: owner,
      query: {
        tagId: ownerTag.data._id
      }
    });

    expect(deleted.code).toBe(200);
    expect(
      await openApiTagRepo.findByIdForMember({
        id: ownerTag.data._id,
        teamId: owner.teamId,
        tmbId: owner.tmbId
      })
    ).toBeNull();

    const ownerKey = await findOneOpenApiDoc({ name: 'owner tagged' });
    const memberKey = await findOneOpenApiDoc({ name: 'member tagged' });
    expect(ownerKey?.tagIds || []).toHaveLength(0);
    expect(Array.isArray(memberKey?.tagIds) ? memberKey.tagIds.map(String) : []).toEqual([
      memberTag.data._id
    ]);
  });

  it('returns key count when requested', async () => {
    const user = await getRootUser();
    const tag = await Call(createHandler, {
      auth: user,
      body: {
        name: '统计'
      }
    });
    await createOpenApiKey({
      type: ApiKeyTypeEnum.personal,
      teamId: user.teamId,
      tmbId: user.tmbId,
      apiKey: 'fastgpt-count-tagged',
      name: 'count tagged',
      tagIds: [tag.data._id]
    });

    const list = await Call<
      Record<string, never>,
      GetOpenApiTagListQueryType,
      GetOpenApiTagListResponseType
    >(listHandler, {
      auth: user,
      query: {
        withKeyCount: true
      }
    });

    const countedTag = list.data.find((item) => item._id === tag.data._id);
    expect(countedTag?.keyCount).toBe(1);
  });

  it('rolls back tag deletion atomically at API boundary when unbinding OpenAPI keys fails and succeeds on retry', async () => {
    const user = await getRootUser();
    const created = await Call(createHandler, {
      auth: user,
      body: {
        name: '原子删除标签'
      }
    });
    expect(created.code).toBe(200);

    await createOpenApiKey({
      type: ApiKeyTypeEnum.personal,
      teamId: user.teamId,
      tmbId: user.tmbId,
      apiKey: 'fastgpt-atomic-delete-key',
      name: 'atomic delete key',
      tagIds: [created.data._id]
    });

    openApiRepoOverrides.unbindTagFromPersonalKeys = async () => {
      throw new Error('unbind failed');
    };
    try {
      const failedDelete = await Call(deleteHandler, {
        auth: user,
        query: {
          tagId: created.data._id
        }
      });
      expect(failedDelete.code).toBe(500);
    } finally {
      resetDalRepoOverrides(openApiRepoOverrides);
    }

    // 标签删除必须已回滚，Key 的 tagIds 引用也保持不变
    expect(
      await openApiTagRepo.findByIdForMember({
        id: created.data._id,
        teamId: user.teamId,
        tmbId: user.tmbId
      })
    ).not.toBeNull();
    const keyAfterFailure = await findOneOpenApiDoc({ name: 'atomic delete key' });
    expect(
      Array.isArray(keyAfterFailure?.tagIds) ? keyAfterFailure.tagIds.map(String) : []
    ).toEqual([created.data._id]);

    // 重试实际删除 API 入口可完整删除标签并解绑 Key
    const retriedDelete = await Call(deleteHandler, {
      auth: user,
      query: {
        tagId: created.data._id
      }
    });
    expect(retriedDelete.code).toBe(200);
    expect(
      await openApiTagRepo.findByIdForMember({
        id: created.data._id,
        teamId: user.teamId,
        tmbId: user.tmbId
      })
    ).toBeNull();
    const keyAfterRetry = await findOneOpenApiDoc({ name: 'atomic delete key' });
    expect(keyAfterRetry?.tagIds).toEqual([]);
  });

  it('keeps newly created tags at the front when legacy null-order tags coexist with explicit numeric orders', async () => {
    const { owner, members } = await getFakeUsers(1);
    const [member] = members;
    const rawCollection = connectionMongo.connection.collection('openapi_tags');
    const t1 = new Date('2026-12-01T01:00:00.000Z');
    const t2 = new Date('2026-12-01T02:00:00.000Z');

    // 场景 A：存在 order: null 与 order: 10，新建标签应计算为 0 且在列表中排首位
    const nullTagId = new Types.ObjectId();
    const order10TagId = new Types.ObjectId();
    await rawCollection.insertMany([
      {
        _id: nullTagId,
        teamId: new Types.ObjectId(owner.teamId),
        tmbId: new Types.ObjectId(owner.tmbId),
        name: '历史空排序',
        normalizedName: '历史空排序',
        type: 'system',
        order: null,
        createTime: t1,
        updateTime: t1
      },
      {
        _id: order10TagId,
        teamId: new Types.ObjectId(owner.teamId),
        tmbId: new Types.ObjectId(owner.tmbId),
        name: '显式排序10',
        normalizedName: '显式排序10',
        type: 'custom',
        order: 10,
        createTime: t2,
        updateTime: t2
      }
    ]);

    const createdA = await Call(createHandler, {
      auth: owner,
      body: { name: '置顶新标签A' }
    });
    expect(createdA.code).toBe(200);
    expect(createdA.data.order).toBe(0);

    const listA = await Call<
      Record<string, never>,
      GetOpenApiTagListQueryType,
      GetOpenApiTagListResponseType
    >(listHandler, { auth: owner });
    expect(listA.code).toBe(200);
    expect(listA.data.map((item) => ({ _id: item._id, order: item.order }))).toEqual([
      { _id: createdA.data._id, order: 0 },
      { _id: String(order10TagId), order: 10 },
      { _id: String(nullTagId), order: 100 }
    ]);

    // 场景 B：存在 order: null（默认归一 100）与 order: 200，新建标签应计算为 90 且在列表中排首位
    const nullOnlyId = new Types.ObjectId();
    const order200Id = new Types.ObjectId();
    await rawCollection.insertMany([
      {
        _id: nullOnlyId,
        teamId: new Types.ObjectId(member.teamId),
        tmbId: new Types.ObjectId(member.tmbId),
        name: '历史空排序B',
        normalizedName: '历史空排序b',
        type: 'system',
        order: null,
        createTime: t1,
        updateTime: t1
      },
      {
        _id: order200Id,
        teamId: new Types.ObjectId(member.teamId),
        tmbId: new Types.ObjectId(member.tmbId),
        name: '显式排序200',
        normalizedName: '显式排序200',
        type: 'custom',
        order: 200,
        createTime: t2,
        updateTime: t2
      }
    ]);

    const createdB = await Call(createHandler, {
      auth: member,
      body: { name: '置顶新标签B' }
    });
    expect(createdB.code).toBe(200);
    expect(createdB.data.order).toBe(90);

    const listB = await Call<
      Record<string, never>,
      GetOpenApiTagListQueryType,
      GetOpenApiTagListResponseType
    >(listHandler, { auth: member });
    expect(listB.code).toBe(200);
    expect(listB.data.map((item) => ({ _id: item._id, order: item.order }))).toEqual([
      { _id: createdB.data._id, order: 90 },
      { _id: String(nullOnlyId), order: 100 },
      { _id: String(order200Id), order: 200 }
    ]);
  });
});
