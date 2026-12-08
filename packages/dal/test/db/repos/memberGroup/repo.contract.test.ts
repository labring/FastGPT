import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { PaginationPageSizeLimit } from '@fastgpt/global/openapi/api';
import { DefaultGroupName } from '@fastgpt/global/support/user/team/group/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbRecordCorruptedError, DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '@fastgpt/dal/db/mongo/query';
import { MemberGroupRepoToken } from '@fastgpt/dal/db/repos/memberGroup/repo';
import {
  CreateMemberGroupWriteSchema,
  type MemberGroupRepository
} from '@fastgpt/dal/db/repos/memberGroup/repo.type';
import { coreMongoCollections } from '@fastgpt/dal/db/repos/registry';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  assertPhase1APureOceanBaseFailClosed,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMongoTestHarness,
  runPhase1AHybridVerification,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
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

  it('supports create, tenant-isolated findById/findByTeamAndName, unique conflicts, and delete', async () => {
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

    // findById 支持显式 teamId 租户隔离及不带 teamId 预鉴权查询
    expect(await repo.findById({ id: created._id.toUpperCase(), teamId: teamA })).toEqual(created);
    expect(await repo.findById({ id: created._id, teamId: teamB })).toBeNull();
    expect(await repo.findById({ id: created._id })).toEqual(created);
    expect(await repo.findById({ id: 'invalid-id', teamId: teamA })).toBeNull();
    expect(await repo.findById({ id: created._id, teamId: 'invalid-team' })).toBeNull();

    // findByTeamAndName 严格纯只读，不触发默认组补建
    expect(await repo.findByTeamAndName({ teamId: teamA, name: 'Engineering' })).toEqual(created);
    expect(await repo.findByTeamAndName({ teamId: teamA, name: DefaultGroupName })).toBeNull();
    expect(await repo.findByTeamAndName({ teamId: 'invalid', name: 'Engineering' })).toBeNull();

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
    expect(await repo.findById({ id: createdTeamB._id, teamId: teamB })).toEqual(createdTeamB);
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
    expect(canonical.teamId).toBe(teamId);
    expect(canonical.name).toBe(DefaultGroupName);
    expect(canonical.updateTime).toBeInstanceOf(Date);
    expect(await repo.listByTeam({ teamId })).toHaveLength(1);

    // 2. 更新默认组头像并再次 ensureDefaultGroup：快路径纯读不覆写既有 avatar 或 updateTime
    expect(await repo.updateDefaultGroupAvatar({ teamId, avatar: '/imgs/team-avatar.png' })).toBe(
      true
    );
    const afterAvatar = await repo.findByTeamAndName({ teamId, name: DefaultGroupName });
    expect(afterAvatar?.avatar).toBe('/imgs/team-avatar.png');

    await new Promise((resolve) => setTimeout(resolve, 20));
    const reRead = await repo.ensureDefaultGroup({ teamId });
    expect(reRead).toEqual(afterAvatar);

    // 无效 teamId 更新默认组头像返回 false
    expect(await repo.updateDefaultGroupAvatar({ teamId: 'invalid', avatar: '/a.png' })).toBe(
      false
    );
  });

  it('supports partial updateNonDefaultById without overwriting omitted fields and blocks default group mutation', async () => {
    const teamId = createEntityId();
    const otherTeamId = createEntityId();
    const defaultGroup = await repo.ensureDefaultGroup({ teamId });
    const groupA = await repo.create({
      data: { teamId, name: 'Alpha', avatar: '/imgs/alpha-v1.png' }
    });
    await repo.create({
      data: { teamId, name: 'Beta', avatar: '/imgs/beta.png' }
    });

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
    expect(await repo.findById({ id: groupA._id, teamId })).toMatchObject({
      name: 'Alpha',
      avatar: '/imgs/alpha-v2.png'
    });

    // 2. 仅更新 name 不抹除 avatar
    const beforeNameUpdate = await repo.updateNonDefaultById({
      id: groupA._id,
      teamId,
      data: { name: 'Alpha Renamed' }
    });
    expect(beforeNameUpdate).toEqual({
      _id: groupA._id,
      avatar: '/imgs/alpha-v2.png'
    });
    const afterNameUpdate = await repo.findById({ id: groupA._id, teamId });
    expect(afterNameUpdate).toMatchObject({
      name: 'Alpha Renamed',
      avatar: '/imgs/alpha-v2.png'
    });

    // 3. 空补丁不做空写，不刷新 updateTime，且保留既有字段
    await new Promise((resolve) => setTimeout(resolve, 20));
    const noopBefore = await repo.updateNonDefaultById({
      id: groupA._id,
      teamId,
      data: {}
    });
    expect(noopBefore).toEqual({
      _id: groupA._id,
      avatar: '/imgs/alpha-v2.png'
    });
    const afterNoop = await repo.findById({ id: groupA._id, teamId });
    expect(afterNoop?.updateTime.getTime()).toBe(afterNameUpdate?.updateTime.getTime());

    // 4. 更新重名映射为 DbUniqueConflictError
    await expect(
      repo.updateNonDefaultById({
        id: groupA._id,
        teamId,
        data: { name: 'Beta' }
      })
    ).rejects.toBeInstanceOf(DbUniqueConflictError);

    // 5. 默认组、跨团队与非法 ID 均拒绝更新并返回 null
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

  it('supports chunked findTeamMemberGroupIds/listByIds (>500 IDs), listByTeam search/limit, and findPageByTeam pagination', async () => {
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

    const listedByIds = await repo.listByIds({
      teamId: teamA,
      groupIds: [...createdIds, foreignGroup._id, 'not-an-id'],
      useReadReplica: true
    });
    expect(listedByIds).toHaveLength(chunkCount);
    expect(listedByIds.every((item) => item.teamId === teamA)).toBe(true);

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

    // findPageByTeam：支持默认组本地化精确名称附加匹配、稳定 _id 升序与 PaginationPageSizeLimit 钳制
    const defaultGroup = await repo.ensureDefaultGroup({ teamId: teamA });
    const localizedDefault = await repo.findPageByTeam({
      teamId: teamA,
      searchKey: 'DEFAULT GROUP',
      includeExactNames: [DefaultGroupName],
      offset: 0,
      limit: 10,
      useReadReplica: false
    });
    expect(localizedDefault.total).toBe(1);
    expect(localizedDefault.list.map((item) => item._id)).toEqual([defaultGroup._id]);

    const cappedPage = await repo.findPageByTeam({
      teamId: teamA,
      offset: 0,
      limit: PaginationPageSizeLimit + 100,
      useReadReplica: false
    });
    expect(cappedPage.total).toBe(chunkCount + 2);
    expect(cappedPage.list).toHaveLength(PaginationPageSizeLimit);

    // 第二页与第一页按 _id 升序无重叠
    const secondPage = await repo.findPageByTeam({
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

  it('normalizes legacy nullish avatar/updateTime, isolates corrupted rows, and narrows write-after-update parsing', async () => {
    const teamId = createEntityId();
    const legacyId = createEntityId();
    const corruptedId = createEntityId();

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
        _id: new Types.ObjectId(corruptedId),
        teamId: new Types.ObjectId(teamId),
        name: 'Corrupted UpdateTime Group',
        avatar: '/imgs/old.png',
        updateTime: 'not-a-date'
      }
    });

    // 历史 null avatar/updateTime 宽容归一
    const legacyDoc = await repo.findById({ id: legacyId, teamId });
    expect(legacyDoc).toEqual({
      _id: legacyId,
      teamId,
      name: 'Legacy Group',
      avatar: undefined,
      updateTime: new Date(0)
    });

    // 单行读取损坏日期 Fail-Fast 抛 DbRecordCorruptedError；列表读取 Warn & Skip 隔离脏行
    await expect(repo.findById({ id: corruptedId, teamId })).rejects.toBeInstanceOf(
      DbRecordCorruptedError
    );
    const listed = await repo.listByTeam({ teamId });
    expect(listed.map((item) => item._id)).toEqual([legacyId]);

    // 写后窄返回（MemberGroupUpdateBeforeReadSchema）：即使文档历史 updateTime 损坏，局部更新仍能返回旧 avatar 而不阻断后续 S3 清理
    const narrowBefore = await repo.updateNonDefaultById({
      id: corruptedId,
      teamId,
      data: { avatar: '/imgs/new.png' }
    });
    expect(narrowBefore).toEqual({
      _id: corruptedId,
      avatar: '/imgs/old.png'
    });
  });

  it('commits and rolls back inside runInTransaction and runs findPageByTeam serially inside active tx', async () => {
    const teamId = createEntityId();

    await expect(
      runInTransaction(
        async (tx) => {
          await repo.ensureDefaultGroup({ teamId, tx });
          await repo.create({ data: { teamId, name: 'Temp Group' }, tx });
          const pageInTx = await repo.findPageByTeam({ teamId, offset: 0, limit: 10, tx });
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
  it('preserves legacy unique index in-place, registers in coreMongoCollections, and hits indexes without COLLSCAN', async () => {
    const harness = await createMongoTestHarness({ collections: [memberGroupMongoCollection] });
    try {
      const model = harness.getModel(memberGroupMongoCollection);
      const repo = injectRepo(MemberGroupRepoToken);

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
        run: () => repo.findByTeamAndName({ teamId, name: 'ExplainGroup' })
      });
      expect(byTeamName.explain.hasCollscan).toBe(false);
      expect(byTeamName.explain.usesIndex('teamId_1_name_1')).toBe(true);

      const byId = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.findById({ id: group._id, teamId })
      });
      expect(byId.explain.hasCollscan).toBe(false);

      const byIds = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listByIds({ teamId, groupIds: [group._id] })
      });
      expect(byIds.explain.hasCollscan).toBe(false);

      const byTeam = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listByTeam({ teamId })
      });
      expect(byTeam.explain.hasCollscan).toBe(false);
      expect(byTeam.explain.usesIndex('teamId_1_name_1')).toBe(true);

      const byTeamPage = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.findPageByTeam({ teamId, offset: 0, limit: 10 })
      });
      expect(byTeamPage.explain.hasCollscan).toBe(false);

      // WriteSchema 严进校验：拒绝运行时 ObjectId 等非字符串实体 ID
      expect(
        CreateMemberGroupWriteSchema.safeParse({
          teamId: new Types.ObjectId(),
          name: 'RejectObjectId'
        }).success
      ).toBe(false);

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
              await repo.findByTeamAndName({ teamId: raceTeamId, name: DefaultGroupName, tx })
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
      expect(ensured.avatar).toBe('/winner.png');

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
        () => injectRepo(MemberGroupRepoToken).findById({ id: groupId, teamId }),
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
          repo.listByIds({ teamId: 'invalid', groupIds: [], tx: obTx })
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
