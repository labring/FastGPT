import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { PaginationPageSizeLimit } from '@fastgpt/global/openapi/api';
import { DefaultGroupName } from '@fastgpt/global/support/user/team/group/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbRecordCorruptedError, DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '@fastgpt/dal/db/mongo/query';
import { GroupMemberRepoToken } from '@fastgpt/dal/db/repos/groupMember/repo';
import { MemberGroupRepoToken } from '@fastgpt/dal/db/repos/memberGroup/repo';
import {
  CreateMemberGroupWriteSchema,
  UpdateMemberGroupWriteSchema,
  type MemberGroupRepository
} from '@fastgpt/dal/db/repos/memberGroup/repo.type';
import { coreMongoCollections } from '@fastgpt/dal/db/repos/registry';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { GroupMemberRole } from '@fastgpt/global/support/permission/memberGroup/constant';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  assertPhase1APureOceanBaseFailClosed,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMongoTestHarness,
  runPhase1AHybridVerification,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { groupMemberMongoCollection } from '../../../../db/repos/groupMember/mongo/schema';
import {
  MemberGroupCollectionName,
  memberGroupMongoCollection
} from '../../../../db/repos/memberGroup/mongo/schema';

const backends = createContractBackends({
  mongoCollections: [memberGroupMongoCollection]
});

describe.each(backends)('MemberGroupRepository contract ($name)', (backend) => {
  let ctx!: ContractBackendContext;
  let repo!: MemberGroupRepository;

  beforeAll(async () => {
    ctx = await backend.setup();
    repo = injectRepo(MemberGroupRepoToken);
  }, 60_000);

  afterAll(async () => {
    await backend.teardown();
  });

  beforeEach(async () => {
    await ctx.clearAll();
  });

  it('supports create, tenant-isolated findDisplayById/findSummaryById/findIdByTeamAndName, unique conflicts, and delete', async () => {
    const teamA = createEntityId();
    const teamB = createEntityId();

    const created = await repo.create({
      data: {
        teamId: teamA.toUpperCase(),
        name: 'Engineering',
        avatar: '/imgs/group-eng.png'
      }
    });
    expect(created).toMatchObject({
      teamId: teamA,
      name: 'Engineering',
      avatar: '/imgs/group-eng.png'
    });
    expect(created.updateTime).toBeInstanceOf(Date);

    // 同团队同名违反唯一索引映射为 DbUniqueConflictError；不同团队同名允许创建
    await expect(
      repo.create({ data: { teamId: teamA, name: 'Engineering' } })
    ).rejects.toBeInstanceOf(DbUniqueConflictError);
    const createdTeamB = await repo.create({
      data: { teamId: teamB, name: 'Engineering' }
    });
    expect(createdTeamB.teamId).toBe(teamB);
    expect(createdTeamB.avatar).toBeUndefined();

    // findDisplayById 强制按 teamId 租户隔离且仅返回展示字段；findSummaryById 支持显式 teamId 及不带 teamId 预鉴权查询
    expect(await repo.findDisplayById({ id: created._id.toUpperCase(), teamId: teamA })).toEqual({
      _id: created._id,
      name: 'Engineering',
      avatar: '/imgs/group-eng.png'
    });
    expect(await repo.findDisplayById({ id: created._id, teamId: teamB })).toBeNull();
    expect(await repo.findDisplayById({ id: 'invalid-id', teamId: teamA })).toBeNull();
    expect(await repo.findDisplayById({ id: created._id, teamId: 'invalid-team' })).toBeNull();

    expect(await repo.findSummaryById({ id: created._id.toUpperCase(), teamId: teamA })).toEqual({
      _id: created._id,
      teamId: teamA,
      name: 'Engineering'
    });
    expect(await repo.findSummaryById({ id: created._id, teamId: teamB })).toBeNull();
    expect(await repo.findSummaryById({ id: created._id })).toEqual({
      _id: created._id,
      teamId: teamA,
      name: 'Engineering'
    });
    expect(await repo.findSummaryById({ id: 'invalid-id', teamId: teamA })).toBeNull();

    // findIdByTeamAndName 严格纯只读，不触发默认组补建
    expect(await repo.findIdByTeamAndName({ teamId: teamA, name: 'Engineering' })).toBe(
      created._id
    );
    expect(await repo.findIdByTeamAndName({ teamId: teamA, name: DefaultGroupName })).toBeNull();
    expect(await repo.findIdByTeamAndName({ teamId: 'invalid', name: 'Engineering' })).toBeNull();

    // deleteById 强制带 teamId 隔离
    expect(await repo.deleteById({ id: created._id, teamId: teamB })).toBe(false);
    expect(await repo.deleteById({ id: created._id, teamId: teamA })).toBe(true);
    expect(await repo.deleteById({ id: created._id, teamId: teamA })).toBe(false);
    expect(await repo.deleteById({ id: 'invalid', teamId: teamA })).toBe(false);

    // deleteByTeam 仅删本团队
    await repo.create({ data: { teamId: teamA, name: 'Design' } });
    await repo.create({ data: { teamId: teamA, name: 'Product' } });
    expect(await repo.deleteByTeam({ teamId: teamA })).toBe(2);
    expect(await repo.deleteByTeam({ teamId: 'invalid' })).toBe(0);
    expect(await repo.listByTeam({ teamId: teamB })).toEqual([createdTeamB]);
  });

  it('idempotently ensures default group under concurrent first-visit without mutating existing avatar or updateTime', async () => {
    const teamId = createEntityId();

    // 1. 并发首次访问：全部调用方收敛回读同一权威默认组记录且库内仅 1 行
    const concurrentResults = await Promise.all(
      Array.from({ length: 10 }, () => repo.ensureDefaultGroup({ teamId: teamId.toUpperCase() }))
    );
    const uniqueIds = new Set(concurrentResults.map((item) => item._id));
    expect(uniqueIds.size).toBe(1);
    const canonical = concurrentResults[0];
    expect(canonical).toEqual({
      _id: canonical._id,
      teamId,
      name: DefaultGroupName
    });
    const fullGroups = await repo.listByTeam({ teamId });
    expect(fullGroups).toHaveLength(1);
    expect(fullGroups[0]?.updateTime).toBeInstanceOf(Date);

    // 2. 更新默认组头像并再次 ensureDefaultGroup：快路径纯读不覆写既有 avatar 或 updateTime
    expect(await repo.updateDefaultGroupAvatar({ teamId, avatar: '/imgs/team-avatar.png' })).toBe(
      true
    );
    const [afterAvatar] = await repo.listByTeam({ teamId });
    expect(afterAvatar?.avatar).toBe('/imgs/team-avatar.png');

    await new Promise((resolve) => setTimeout(resolve, 20));
    const reRead = await repo.ensureDefaultGroup({ teamId });
    expect(reRead).toEqual(canonical);
    expect(await repo.listByTeam({ teamId })).toEqual([afterAvatar]);

    // 无效 teamId 更新默认组头像返回 false
    expect(await repo.updateDefaultGroupAvatar({ teamId: 'invalid', avatar: '/a.png' })).toBe(
      false
    );
  });

  it('supports partial updateNonDefaultById (including empty string name and empty patch monotonic updateTime) and blocks default group mutation', async () => {
    const teamId = createEntityId();
    const otherTeamId = createEntityId();
    const defaultGroup = await repo.ensureDefaultGroup({ teamId });
    const groupA = await repo.create({
      data: { teamId, name: 'Alpha', avatar: '/imgs/alpha-v1.png' }
    });
    await repo.create({
      data: { teamId, name: 'Beta', avatar: '/imgs/beta.png' }
    });
    const findFullGroup = async (id: string) =>
      (await repo.listByTeam({ teamId })).find((item) => item._id === id);

    // 1. 仅更新 avatar 不抹除 name，返回更新前窄快照 { _id, avatar }
    const beforeAvatarUpdate = await repo.updateNonDefaultById({
      id: groupA._id,
      teamId,
      data: { avatar: '/imgs/alpha-v2.png' }
    });
    expect(beforeAvatarUpdate).toEqual({
      _id: groupA._id,
      avatar: '/imgs/alpha-v1.png'
    });
    expect(await findFullGroup(groupA._id)).toMatchObject({
      name: 'Alpha',
      avatar: '/imgs/alpha-v2.png'
    });

    // 2. 仅更新 name（含 '$' 前缀字面量）不抹除 avatar，防聚合管道路径注入
    const beforeLiteralName = await repo.updateNonDefaultById({
      id: groupA._id,
      teamId,
      data: { name: '$alpha-literal' }
    });
    expect(beforeLiteralName).toEqual({
      _id: groupA._id,
      avatar: '/imgs/alpha-v2.png'
    });
    expect(await findFullGroup(groupA._id)).toMatchObject({
      name: '$alpha-literal',
      avatar: '/imgs/alpha-v2.png'
    });

    // 3. 兼容已发布 UpdateGroupBodySchema：更新接口允许保存空字符串名称（新建接口仍拒绝空串）
    expect(CreateMemberGroupWriteSchema.safeParse({ teamId, name: '' }).success).toBe(false);
    expect(UpdateMemberGroupWriteSchema.safeParse({ name: '' }).success).toBe(true);
    const beforeEmptyName = await repo.updateNonDefaultById({
      id: groupA._id,
      teamId,
      data: { name: '' }
    });
    expect(beforeEmptyName).toEqual({
      _id: groupA._id,
      avatar: '/imgs/alpha-v2.png'
    });
    expect(await findFullGroup(groupA._id)).toMatchObject({
      name: '',
      avatar: '/imgs/alpha-v2.png'
    });

    await repo.updateNonDefaultById({
      id: groupA._id,
      teamId,
      data: { name: 'Alpha Renamed' }
    });
    const afterNameUpdate = await findFullGroup(groupA._id);
    expect(afterNameUpdate).toMatchObject({
      name: 'Alpha Renamed',
      avatar: '/imgs/alpha-v2.png'
    });

    // 4. 空局部补丁（仅替换成员场景）也必须执行真实条件写入并单调推进 updateTime（同毫秒也递增 >=1ms）
    const touchBefore = await repo.updateNonDefaultById({
      id: groupA._id,
      teamId,
      data: {}
    });
    expect(touchBefore).toEqual({
      _id: groupA._id,
      avatar: '/imgs/alpha-v2.png'
    });
    const afterFirstTouch = await findFullGroup(groupA._id);
    expect(afterFirstTouch).toMatchObject({
      name: 'Alpha Renamed',
      avatar: '/imgs/alpha-v2.png'
    });
    expect(afterFirstTouch!.updateTime.getTime()).toBeGreaterThan(
      afterNameUpdate!.updateTime.getTime()
    );

    const afterSecondTouchBefore = await repo.updateNonDefaultById({
      id: groupA._id,
      teamId,
      data: {}
    });
    expect(afterSecondTouchBefore).toEqual({
      _id: groupA._id,
      avatar: '/imgs/alpha-v2.png'
    });
    const afterSecondTouch = await findFullGroup(groupA._id);
    expect(afterSecondTouch!.updateTime.getTime()).toBeGreaterThan(
      afterFirstTouch!.updateTime.getTime()
    );

    // 5. 更新重名映射为 DbUniqueConflictError
    await expect(
      repo.updateNonDefaultById({
        id: groupA._id,
        teamId,
        data: { name: 'Beta' }
      })
    ).rejects.toBeInstanceOf(DbUniqueConflictError);

    // 6. 默认组、跨团队与非法 ID 均拒绝更新并返回 null
    expect(
      await repo.updateNonDefaultById({
        id: defaultGroup._id,
        teamId,
        data: { name: 'Hacked' }
      })
    ).toBeNull();
    expect(
      await repo.updateNonDefaultById({
        id: groupA._id,
        teamId: otherTeamId,
        data: { name: 'CrossTeam' }
      })
    ).toBeNull();
    expect(
      await repo.updateNonDefaultById({
        id: 'invalid',
        teamId,
        data: { name: 'Invalid' }
      })
    ).toBeNull();
  });

  it('supports chunked findTeamMemberGroupIds/listDisplaysByIds (>500 IDs), listByTeam search/limit, and findDisplayPageByTeam pagination', async () => {
    const teamA = createEntityId();
    const teamB = createEntityId();

    // 构造跨分片样本（DEFAULT_MONGO_INSERT_CHUNK_SIZE + 1 = 501）验证分片回表与存在性校验
    const chunkCount = DEFAULT_MONGO_INSERT_CHUNK_SIZE + 1;
    const createdIds: string[] = [];
    for (let i = 0; i < chunkCount; i += 1) {
      const id = createEntityId();
      createdIds.push(id);
      await ctx.insertRawRow({
        table: MemberGroupCollectionName,
        row: {
          _id: new Types.ObjectId(id),
          teamId: new Types.ObjectId(teamA),
          name: `Group-${String(i).padStart(4, '0')}`,
          updateTime: new Date(Date.UTC(2026, 0, 1, 0, 0, i))
        }
      });
    }
    const foreignGroup = await repo.create({ data: { teamId: teamB, name: 'Foreign' } });

    const existingIdSet = await repo.findTeamMemberGroupIds({
      teamId: teamA,
      groupIds: [...createdIds, foreignGroup._id, 'not-an-id']
    });
    expect(existingIdSet.size).toBe(chunkCount);
    expect(existingIdSet.has(foreignGroup._id)).toBe(false);

    const listedDisplays = await repo.listDisplaysByIds({
      teamId: teamA,
      groupIds: [...createdIds, foreignGroup._id, 'not-an-id'],
      useReadReplica: true
    });
    expect(listedDisplays).toHaveLength(chunkCount);
    expect(new Set(listedDisplays.map((item) => item._id)).has(foreignGroup._id)).toBe(false);

    // listByTeam：按 updateTime 倒序 + _id 倒序，支持正则特殊字符转义与 limit 截断
    const specialGroup = await repo.create({ data: { teamId: teamA, name: 'Team.[A+B]' } });
    const regexMatched = await repo.listByTeam({
      teamId: teamA,
      searchKey: '.[a+b]',
      limit: 10
    });
    expect(regexMatched.map((item) => item._id)).toEqual([specialGroup._id]);

    const limited = await repo.listByTeam({ teamId: teamA, limit: 5 });
    expect(limited).toHaveLength(5);
    expect(limited[0]._id).toBe(specialGroup._id);

    // findDisplayPageByTeam：支持默认组本地化精确名称附加匹配、稳定 _id 升序与 PaginationPageSizeLimit 钳制
    const defaultGroup = await repo.ensureDefaultGroup({ teamId: teamA });
    const localizedDefault = await repo.findDisplayPageByTeam({
      teamId: teamA,
      searchKey: 'DEFAULT GROUP',
      includeExactNames: [DefaultGroupName],
      offset: 0,
      limit: 10,
      useReadReplica: false
    });
    expect(localizedDefault.total).toBe(1);
    expect(localizedDefault.list.map((item) => item._id)).toEqual([defaultGroup._id]);

    const cappedPage = await repo.findDisplayPageByTeam({
      teamId: teamA,
      offset: 0,
      limit: PaginationPageSizeLimit + 100,
      useReadReplica: false
    });
    expect(cappedPage.total).toBe(chunkCount + 2);
    expect(cappedPage.list).toHaveLength(PaginationPageSizeLimit);

    // 第二页与第一页按 _id 升序无重叠
    const secondPage = await repo.findDisplayPageByTeam({
      teamId: teamA,
      offset: PaginationPageSizeLimit,
      limit: 50,
      useReadReplica: false
    });
    expect(secondPage.list).toHaveLength(chunkCount + 2 - PaginationPageSizeLimit);
    const combinedIds = new Set([
      ...cappedPage.list.map((item) => item._id),
      ...secondPage.list.map((item) => item._id)
    ]);
    expect(combinedIds.size).toBe(chunkCount + 2);
  });

  it('normalizes legacy nullish avatar/updateTime, isolates display/summary/id reads from corrupted updateTime, preserves full date validation on listByTeam, and narrows write-after-update parsing', async () => {
    const teamId = createEntityId();
    const legacyId = createEntityId();
    const corruptedDefaultId = createEntityId();
    const corruptedNormalId = createEntityId();
    const corruptedAvatarId = createEntityId();

    await ctx.insertRawRow({
      table: MemberGroupCollectionName,
      row: {
        _id: new Types.ObjectId(legacyId),
        teamId: new Types.ObjectId(teamId),
        name: 'Legacy Group',
        avatar: null,
        updateTime: null
      }
    });
    await ctx.insertRawRow({
      table: MemberGroupCollectionName,
      row: {
        _id: new Types.ObjectId(corruptedDefaultId),
        teamId: new Types.ObjectId(teamId),
        name: DefaultGroupName,
        avatar: '/imgs/default.png',
        updateTime: 'not-a-date'
      }
    });
    await ctx.insertRawRow({
      table: MemberGroupCollectionName,
      row: {
        _id: new Types.ObjectId(corruptedNormalId),
        teamId: new Types.ObjectId(teamId),
        name: 'Corrupted UpdateTime Group',
        avatar: '/imgs/old.png',
        updateTime: 'not-a-date'
      }
    });
    await ctx.insertRawRow({
      table: MemberGroupCollectionName,
      row: {
        _id: new Types.ObjectId(corruptedAvatarId),
        teamId: new Types.ObjectId(teamId),
        name: 'Corrupted Avatar Group',
        avatar: 12345,
        updateTime: new Date('2026-01-01T00:00:00.000Z')
      }
    });

    // 完整 DTO 读边界（listByTeam 真实消费 updateTime）：历史 null updateTime 归约为纪元零点，损坏 updateTime/avatar 走 Warn & Skip
    const listedFull = await repo.listByTeam({ teamId });
    expect(listedFull).toEqual([
      {
        _id: legacyId,
        teamId,
        name: 'Legacy Group',
        avatar: undefined,
        updateTime: new Date(0)
      }
    ]);

    // 展示窄投影（_id/name/avatar）：完全隔离损坏 updateTime（不抛错、不丢行、分页 total 与 list 一致），
    // 对真正消费的 avatar 损坏仍走单行 Fail-Fast 抛 DbRecordCorruptedError
    expect(await repo.findDisplayById({ id: legacyId, teamId })).toEqual({
      _id: legacyId,
      name: 'Legacy Group',
      avatar: undefined
    });
    expect(await repo.findDisplayById({ id: corruptedDefaultId, teamId })).toEqual({
      _id: corruptedDefaultId,
      name: DefaultGroupName,
      avatar: '/imgs/default.png'
    });
    expect(await repo.findDisplayById({ id: corruptedNormalId, teamId })).toEqual({
      _id: corruptedNormalId,
      name: 'Corrupted UpdateTime Group',
      avatar: '/imgs/old.png'
    });
    await expect(repo.findDisplayById({ id: corruptedAvatarId, teamId })).rejects.toBeInstanceOf(
      DbRecordCorruptedError
    );

    const displayByIds = await repo.listDisplaysByIds({
      teamId,
      groupIds: [legacyId, corruptedDefaultId, corruptedNormalId]
    });
    expect(displayByIds.map((item) => item._id).sort()).toEqual(
      [legacyId, corruptedDefaultId, corruptedNormalId].sort()
    );
    expect(displayByIds.find((item) => item._id === corruptedNormalId)).toEqual({
      _id: corruptedNormalId,
      name: 'Corrupted UpdateTime Group',
      avatar: '/imgs/old.png'
    });

    const displayPage = await repo.findDisplayPageByTeam({
      teamId,
      searchKey: 'Corrupted UpdateTime',
      offset: 0,
      limit: 10,
      useReadReplica: false
    });
    expect(displayPage).toEqual({
      total: 1,
      list: [
        {
          _id: corruptedNormalId,
          name: 'Corrupted UpdateTime Group',
          avatar: '/imgs/old.png'
        }
      ]
    });

    // 权威 ID / 身份摘要窄投影：对损坏 updateTime 及损坏 avatar 的组均保留有效 ID 与名称（鉴权/清理/交接零丢行）
    expect(await repo.ensureDefaultGroup({ teamId })).toEqual({
      _id: corruptedDefaultId,
      teamId,
      name: DefaultGroupName
    });
    expect(await repo.findIdByTeamAndName({ teamId, name: DefaultGroupName })).toBe(
      corruptedDefaultId
    );
    expect(await repo.findIdByTeamAndName({ teamId, name: 'Corrupted UpdateTime Group' })).toBe(
      corruptedNormalId
    );
    expect(await repo.findSummaryById({ id: corruptedDefaultId, teamId })).toEqual({
      _id: corruptedDefaultId,
      teamId,
      name: DefaultGroupName
    });
    expect(await repo.findSummaryById({ id: corruptedNormalId, teamId })).toEqual({
      _id: corruptedNormalId,
      teamId,
      name: 'Corrupted UpdateTime Group'
    });
    expect(await repo.findSummaryById({ id: corruptedAvatarId, teamId })).toEqual({
      _id: corruptedAvatarId,
      teamId,
      name: 'Corrupted Avatar Group'
    });
    expect((await repo.listIdsByTeam({ teamId })).sort()).toEqual(
      [legacyId, corruptedDefaultId, corruptedNormalId, corruptedAvatarId].sort()
    );
    expect((await repo.listSummariesByTeam({ teamId })).map((item) => item._id).sort()).toEqual(
      [legacyId, corruptedDefaultId, corruptedNormalId, corruptedAvatarId].sort()
    );
    expect(
      (
        await repo.listSummariesByIds({
          teamId,
          groupIds: [legacyId, corruptedDefaultId, corruptedNormalId, corruptedAvatarId]
        })
      )
        .map((item) => item._id)
        .sort()
    ).toEqual([legacyId, corruptedDefaultId, corruptedNormalId, corruptedAvatarId].sort());
    const foundIdSet = await repo.findTeamMemberGroupIds({
      teamId,
      groupIds: [corruptedDefaultId, corruptedNormalId, corruptedAvatarId]
    });
    expect([...foundIdSet].sort()).toEqual(
      [corruptedDefaultId, corruptedNormalId, corruptedAvatarId].sort()
    );

    // 写后窄返回（MemberGroupUpdateBeforeReadSchema）：即使文档历史 updateTime 损坏，
    // 局部更新仍返回旧 avatar 不阻断后续 S3 清理，并将 updateTime 修复为合法 Date
    const narrowBefore = await repo.updateNonDefaultById({
      id: corruptedNormalId,
      teamId,
      data: { avatar: '/imgs/new.png' }
    });
    expect(narrowBefore).toEqual({
      _id: corruptedNormalId,
      avatar: '/imgs/old.png'
    });
    const healed = (await repo.listByTeam({ teamId })).find(
      (item) => item._id === corruptedNormalId
    );
    expect(healed?.avatar).toBe('/imgs/new.png');
    expect(healed?.updateTime).toBeInstanceOf(Date);
  });

  it('commits and rolls back inside runInTransaction and runs findDisplayPageByTeam serially inside active tx', async () => {
    const teamId = createEntityId();

    await expect(
      runInTransaction(
        async (tx) => {
          await repo.ensureDefaultGroup({ teamId, tx });
          await repo.create({ data: { teamId, name: 'Temp Group' }, tx });
          const pageInTx = await repo.findDisplayPageByTeam({ teamId, offset: 0, limit: 10, tx });
          expect(pageInTx.total).toBe(2);
          throw new Error('rollback me');
        },
        { repos: [MemberGroupRepoToken] }
      )
    ).rejects.toThrow('rollback me');

    expect(await repo.listByTeam({ teamId })).toEqual([]);
  });
});

describe('MemberGroupRepository MongoDB-specific indexes, explain, transaction conflict, and Phase 1A guards', () => {
  it('preserves legacy unique index in-place, registers in coreMongoCollections, serializes concurrent empty-group member replacement, and hits indexes without COLLSCAN', async () => {
    const harness = await createMongoTestHarness({
      collections: [memberGroupMongoCollection, groupMemberMongoCollection]
    });
    try {
      const model = harness.getModel(memberGroupMongoCollection);
      const repo = injectRepo(MemberGroupRepoToken);
      const groupMemberRepo = injectRepo(GroupMemberRepoToken);

      await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: memberGroupMongoCollection,
        legacyIndexes: [
          {
            key: { teamId: 1, name: 1 },
            options: { unique: true }
          }
        ]
      });

      const fullSyncReport = await syncMongoCollectionIndexes({
        client: harness.client,
        collections: coreMongoCollections,
        datasource: 'main'
      });
      expect(fullSyncReport.errors).toEqual([]);
      expect(fullSyncReport.optionDriftWarnings).toEqual([]);
      expect(
        fullSyncReport.created.filter((entry) => entry.collection === MemberGroupCollectionName)
      ).toEqual([]);

      const teamId = createEntityId();
      const group = await repo.create({ data: { teamId, name: 'ExplainGroup' } });

      const byTeamName = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.findIdByTeamAndName({ teamId, name: 'ExplainGroup' })
      });
      expect(byTeamName.explain.hasCollscan).toBe(false);
      expect(byTeamName.explain.usesIndex('teamId_1_name_1')).toBe(true);

      const displayById = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.findDisplayById({ id: group._id, teamId })
      });
      expect(displayById.explain.hasCollscan).toBe(false);

      const summaryById = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.findSummaryById({ id: group._id, teamId })
      });
      expect(summaryById.explain.hasCollscan).toBe(false);

      const displaysByIds = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listDisplaysByIds({ teamId, groupIds: [group._id] })
      });
      expect(displaysByIds.explain.hasCollscan).toBe(false);

      const summariesByIds = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listSummariesByIds({ teamId, groupIds: [group._id] })
      });
      expect(summariesByIds.explain.hasCollscan).toBe(false);

      const idsByTeam = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listIdsByTeam({ teamId })
      });
      expect(idsByTeam.explain.hasCollscan).toBe(false);
      expect(idsByTeam.explain.usesIndex('teamId_1_name_1')).toBe(true);

      const summariesByTeam = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listSummariesByTeam({ teamId })
      });
      expect(summariesByTeam.explain.hasCollscan).toBe(false);
      expect(summariesByTeam.explain.usesIndex('teamId_1_name_1')).toBe(true);

      const byTeam = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listByTeam({ teamId })
      });
      expect(byTeam.explain.hasCollscan).toBe(false);
      expect(byTeam.explain.usesIndex('teamId_1_name_1')).toBe(true);

      const byTeamDisplayPage = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.findDisplayPageByTeam({ teamId, offset: 0, limit: 10 })
      });
      expect(byTeamDisplayPage.explain.hasCollscan).toBe(false);

      // WriteSchema 严进校验：拒绝运行时 ObjectId 等非字符串实体 ID
      expect(
        CreateMemberGroupWriteSchema.safeParse({
          teamId: new Types.ObjectId(),
          name: 'RejectObjectId'
        }).success
      ).toBe(false);

      // 回归验证：空成员组并发全量替换成员时，仅传 data: {} 的 updateNonDefaultById 在事务内写入父群组，
      // 通过 WiredTiger 写冲突串行化两次事务（触发重试），最终成员列表严禁合并。
      const emptyGroup = await repo.create({ data: { teamId, name: 'ConcurrentEmptyGroup' } });
      const memberA = createEntityId();
      const memberB = createEntityId();
      let arrived = 0;
      let releaseBarrier!: () => void;
      const bothSnapshotReady = new Promise<void>((resolve) => {
        releaseBarrier = resolve;
      });
      let totalAttempts = 0;

      const runConcurrentReplace = async (memberId: string) => {
        let localAttempt = 0;
        await runInTransaction(
          async (tx) => {
            localAttempt += 1;
            totalAttempts += 1;
            // 先在事务内执行一次读操作建立同一时间点快照，再在首轮同步放行，稳定复现空组并发竞态。
            await groupMemberRepo.listByGroupIds({ groupIds: [emptyGroup._id], tx });
            if (localAttempt === 1) {
              arrived += 1;
              if (arrived === 2) {
                releaseBarrier();
              }
              await bothSnapshotReady;
            }
            const locked = await repo.updateNonDefaultById({
              id: emptyGroup._id,
              teamId,
              data: {},
              tx
            });
            expect(locked?._id).toBe(emptyGroup._id);
            await groupMemberRepo.replaceByGroup({
              groupId: emptyGroup._id,
              members: [{ tmbId: memberId, role: GroupMemberRole.owner }],
              tx
            });
          },
          { repos: [MemberGroupRepoToken, GroupMemberRepoToken] }
        );
      };

      await Promise.all([runConcurrentReplace(memberA), runConcurrentReplace(memberB)]);
      expect(totalAttempts).toBeGreaterThanOrEqual(3);
      const finalMembers = await groupMemberRepo.listByGroupIds({ groupIds: [emptyGroup._id] });
      expect(finalMembers).toHaveLength(1);
      expect([memberA, memberB]).toContain(finalMembers[0]?.tmbId);
      const afterConcurrentGroup = (await repo.listByTeam({ teamId })).find(
        (item) => item._id === emptyGroup._id
      );
      expect(afterConcurrentGroup!.updateTime.getTime()).toBeGreaterThan(
        emptyGroup.updateTime.getTime()
      );

      // 活跃事务内模拟默认组初始化竞态（事务内先读为空，随后事务外抢先写入，再在事务内触发 E11000）：
      // 必须转抛 DbTransactionConflictError（而非 251 NoSuchTransaction），由外层 runInTransaction 重试收敛。
      const raceTeamId = createEntityId();
      let attempts = 0;
      const ensured = await runInTransaction(
        async (tx) => {
          attempts += 1;
          if (attempts === 1) {
            // 事务内先读为空建立快照，随后在事务外并发创建默认组
            expect(
              await repo.findIdByTeamAndName({ teamId: raceTeamId, name: DefaultGroupName, tx })
            ).toBeNull();
            await repo.create({
              data: { teamId: raceTeamId, name: DefaultGroupName, avatar: '/winner.png' }
            });
          }
          return repo.ensureDefaultGroup({ teamId: raceTeamId, tx });
        },
        { repos: [MemberGroupRepoToken] }
      );
      expect(attempts).toBe(2);
      const displayEnsured = await repo.findDisplayById({ id: ensured._id, teamId: raceTeamId });
      expect(displayEnsured?.avatar).toBe('/winner.png');

      // 非事务普通 ClientSession（未开启活跃事务）应走非事务收敛路径并透传 session
      const normalSession = await harness.client.startSession();
      const managedNormal = createManagedDbSession({
        dialect: 'mongo',
        datasource: 'main',
        nativeTx: normalSession
      });
      try {
        const normalTeamId = createEntityId();
        const ensuredWithNormalSession = await repo.ensureDefaultGroup({
          teamId: normalTeamId,
          tx: managedNormal.session
        });
        expect(ensuredWithNormalSession.teamId).toBe(normalTeamId);
        expect(ensuredWithNormalSession.name).toBe(DefaultGroupName);
      } finally {
        managedNormal.dispose('committed');
        await normalSession.endSession();
      }
    } finally {
      await harness.close();
    }
  }, 60_000);

  it('fails closed in pure OceanBase mode and routes hybrid fallbackMongo while rejecting foreign OceanBase tx', async () => {
    const teamId = createEntityId();
    const groupId = createEntityId();

    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () => injectRepo(MemberGroupRepoToken).findDisplayById({ id: groupId, teamId }),
        () => injectRepo(MemberGroupRepoToken).ensureDefaultGroup({ teamId }),
        () => injectRepo(MemberGroupRepoToken).deleteByTeam({ teamId })
      ],
      expectedMessagePattern: /OceanBase MemberGroupRepository is not yet implemented/
    });

    await runPhase1AHybridVerification({
      collections: [memberGroupMongoCollection],
      verify: async ({ assertRejectsOceanBaseTx }) => {
        const repo = injectRepo(MemberGroupRepoToken);
        const created = await runInTransaction(
          (tx) => repo.create({ data: { teamId, name: 'Hybrid Group' }, tx }),
          { repos: [MemberGroupRepoToken] }
        );
        expect(created.name).toBe('Hybrid Group');

        // 即使输入为空数组或非法 ID，首行 readOpts/txOpts 仍必须 fail-closed 拒绝外方言 OceanBase tx
        await assertRejectsOceanBaseTx((obTx) =>
          repo.findDisplayById({ id: 'invalid', teamId: 'invalid', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.findSummaryById({ id: 'invalid', teamId: 'invalid', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.findIdByTeamAndName({ teamId: 'invalid', name: 'x', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.listIdsByTeam({ teamId: 'invalid', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.listSummariesByIds({ teamId: 'invalid', groupIds: [], tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.listSummariesByTeam({ teamId: 'invalid', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.listDisplaysByIds({ teamId: 'invalid', groupIds: [], tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.findDisplayPageByTeam({ teamId: 'invalid', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.findTeamMemberGroupIds({ teamId: 'invalid', groupIds: [], tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.updateNonDefaultById({ id: 'invalid', teamId: 'invalid', data: {}, tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.deleteByTeam({ teamId: 'invalid', tx: obTx })
        );
      }
    });
  }, 60_000);
});
