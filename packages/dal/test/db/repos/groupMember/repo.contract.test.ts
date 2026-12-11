import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { GroupMemberRole } from '@fastgpt/global/support/permission/memberGroup/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError, DbError } from '@fastgpt/dal/db/errors';
import { syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '@fastgpt/dal/db/mongo/query';
import { GroupMemberRepoToken } from '@fastgpt/dal/db/repos/groupMember/repo';
import {
  CreateGroupMemberWriteSchema,
  ReplaceGroupMemberItemWriteSchema,
  type GroupMemberRepository
} from '@fastgpt/dal/db/repos/groupMember/repo.type';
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
  GroupMemberCollectionName,
  groupMemberMongoCollection
} from '../../../../db/repos/groupMember/mongo/schema';

const backends = createContractBackends({
  mongoCollections: [groupMemberMongoCollection]
});

describe.each(backends)('GroupMemberRepository contract ($name)', (backend) => {
  let ctx!: ContractBackendContext;
  let repo!: GroupMemberRepository;

  beforeAll(async () => {
    ctx = await backend.setup();
    repo = injectRepo(GroupMemberRepoToken);
  }, 60_000);

  afterAll(async () => {
    await backend.teardown();
  });

  beforeEach(async () => {
    await ctx.clearAll();
  });

  it('supports create, findByGroupAndTmb, symmetric role filtering on listByTmb, malformed row skipping, and delete', async () => {
    const groupA = createEntityId();
    const groupB = createEntityId();
    const groupC = createEntityId();
    const groupNullRole = createEntityId();
    const groupMissingRole = createEntityId();
    const tmbId = createEntityId();

    const ownerRow = await repo.create({
      data: {
        groupId: groupA.toUpperCase(),
        tmbId: tmbId.toUpperCase(),
        role: GroupMemberRole.owner
      }
    });
    expect(ownerRow).toMatchObject({
      groupId: groupA,
      tmbId,
      role: GroupMemberRole.owner
    });

    const defaultRoleRow = await repo.create({
      data: { groupId: groupB, tmbId }
    });
    expect(defaultRoleRow.role).toBe(GroupMemberRole.member);

    await repo.create({
      data: { groupId: groupC, tmbId, role: GroupMemberRole.admin }
    });

    // 历史缺失/null role 文档：读出归约为 member，按 role 筛选包含 member 时必须对称命中
    await ctx.insertRawRow({
      table: GroupMemberCollectionName,
      row: {
        _id: new Types.ObjectId(),
        groupId: new Types.ObjectId(groupNullRole),
        tmbId: new Types.ObjectId(tmbId),
        role: null
      }
    });
    await ctx.insertRawRow({
      table: GroupMemberCollectionName,
      row: {
        _id: new Types.ObjectId(),
        groupId: new Types.ObjectId(groupMissingRole),
        tmbId: new Types.ObjectId(tmbId)
      }
    });
    // 缺少 groupId 的历史脏行：listByTmb 过滤掉，不阻断正常记录
    await ctx.insertRawRow({
      table: GroupMemberCollectionName,
      row: {
        _id: new Types.ObjectId(),
        tmbId: new Types.ObjectId(tmbId),
        role: GroupMemberRole.member
      }
    });

    expect(await repo.findByGroupAndTmb({ groupId: groupA, tmbId })).toEqual(ownerRow);
    expect(await repo.findByGroupAndTmb({ groupId: groupMissingRole, tmbId })).toMatchObject({
      groupId: groupMissingRole,
      tmbId,
      role: GroupMemberRole.member
    });
    expect(await repo.findByGroupAndTmb({ groupId: 'invalid', tmbId })).toBeNull();
    expect(await repo.findByGroupAndTmb({ groupId: groupA, tmbId: 'invalid' })).toBeNull();

    const allRows = await repo.listByTmb({ tmbId });
    expect(allRows.map((row) => row.groupId).sort()).toEqual(
      [groupA, groupB, groupC, groupNullRole, groupMissingRole].sort()
    );

    const ownerOnly = await repo.listByTmb({ tmbId, roles: [GroupMemberRole.owner] });
    expect(ownerOnly.map((row) => row.groupId)).toEqual([groupA]);

    const memberOnly = await repo.listByTmb({ tmbId, roles: [GroupMemberRole.member] });
    expect(memberOnly.map((row) => row.groupId).sort()).toEqual(
      [groupB, groupNullRole, groupMissingRole].sort()
    );

    expect(await repo.listByTmb({ tmbId, roles: [] })).toEqual([]);
    expect(await repo.listByTmb({ tmbId: 'invalid' })).toEqual([]);

    expect(await repo.deleteByGroupIds({ groupIds: [groupA, 'invalid'] })).toBe(1);
    expect(await repo.deleteByTmb({ tmbId })).toBe(5);
    expect(await repo.deleteByTmb({ tmbId: 'invalid' })).toBe(0);
  });

  it('supports chunked replaceByGroup, listByGroupIds (with/without tmbIds), and deleteByGroupIds across >500 items', async () => {
    const groupId = createEntityId();
    const chunkCount = DEFAULT_MONGO_INSERT_CHUNK_SIZE + 1;
    const members = Array.from({ length: chunkCount }, (_, index) => ({
      tmbId: createEntityId(),
      role: index === 0 ? GroupMemberRole.owner : GroupMemberRole.member
    }));

    // replaceByGroup 强制要求活跃事务
    const inactiveManaged = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: undefined
    });
    try {
      await expect(
        repo.replaceByGroup({
          groupId,
          members,
          tx: inactiveManaged.session
        })
      ).rejects.toThrow(DbConfigurationError);
    } finally {
      inactiveManaged.dispose('aborted');
    }

    const insertedCount = await runInTransaction(
      (tx) => repo.replaceByGroup({ groupId, members, tx }),
      { repos: [GroupMemberRepoToken] }
    );
    expect(insertedCount).toBe(chunkCount);

    const listedAll = await repo.listByGroupIds({ groupIds: [groupId], useReadReplica: false });
    expect(listedAll).toHaveLength(chunkCount);

    // 过滤 tmbIds 同样支持跨分片（501 个 tmbId）
    const filtered = await repo.listByGroupIds({
      groupIds: [groupId],
      tmbIds: members.map((item) => item.tmbId)
    });
    expect(filtered).toHaveLength(chunkCount);
    expect(await repo.listByGroupIds({ groupIds: [groupId], tmbIds: [] })).toEqual([]);

    // 事务回滚时保留原有 501 条成员不丢失
    await expect(
      runInTransaction(
        async (tx) => {
          await repo.replaceByGroup({ groupId, members: [], tx });
          throw new Error('abort replace');
        },
        { repos: [GroupMemberRepoToken] }
      )
    ).rejects.toThrow('abort replace');
    expect(await repo.listByGroupIds({ groupIds: [groupId] })).toHaveLength(chunkCount);

    // 空列表替换清空成员
    const emptyCount = await runInTransaction(
      (tx) => repo.replaceByGroup({ groupId, members: [], tx }),
      { repos: [GroupMemberRepoToken] }
    );
    expect(emptyCount).toBe(0);
    expect(await repo.listByGroupIds({ groupIds: [groupId] })).toEqual([]);
  });

  it('exposes unknown cross-version roles on listDisplayByGroupId while keeping strict auth reads and blocking replaceByGroup', async () => {
    const groupId = createEntityId();
    const ownerTmbId = createEntityId();
    const futureTmbId = createEntityId();
    const otherTmbId = createEntityId();

    await repo.create({ data: { groupId, tmbId: ownerTmbId, role: GroupMemberRole.owner } });
    await ctx.insertRawRow({
      table: GroupMemberCollectionName,
      row: {
        _id: new Types.ObjectId(),
        groupId: new Types.ObjectId(groupId),
        tmbId: new Types.ObjectId(futureTmbId),
        role: 'future_role'
      }
    });

    // 鉴权/写域读仍严格跳过未识别角色行；展示/编辑读保留该行并将角色标记为 'unknown'
    const strictRows = await repo.listByGroupIds({ groupIds: [groupId] });
    expect(strictRows.map((row) => row.tmbId)).toEqual([ownerTmbId]);

    const displayRows = await repo.listDisplayByGroupId({ groupId });
    expect(displayRows).toHaveLength(2);
    expect(displayRows.find((row) => row.tmbId === ownerTmbId)?.role).toBe(GroupMemberRole.owner);
    expect(displayRows.find((row) => row.tmbId === futureTmbId)?.role).toBe(UNKNOWN_ENUM_VALUE);

    const displayBatchRows = await repo.listDisplayByGroupIds({ groupIds: [groupId] });
    expect(displayBatchRows).toHaveLength(2);
    expect(displayBatchRows.find((row) => row.tmbId === futureTmbId)?.role).toBe(
      UNKNOWN_ENUM_VALUE
    );
    expect((await repo.findDisplayByGroupAndTmb({ groupId, tmbId: futureTmbId }))?.role).toBe(
      UNKNOWN_ENUM_VALUE
    );

    // 含未知角色时，全量替换必须在事务内拒绝执行，避免静默删掉未知角色成员
    await expect(
      runInTransaction(
        (tx) =>
          repo.replaceByGroup({
            groupId,
            members: [
              { tmbId: ownerTmbId, role: GroupMemberRole.owner },
              { tmbId: otherTmbId, role: GroupMemberRole.member }
            ],
            tx
          }),
        { repos: [GroupMemberRepoToken] }
      )
    ).rejects.toThrow(DbError);

    const preservedRows = await repo.listDisplayByGroupId({ groupId });
    expect(preservedRows.map((row) => `${row.tmbId}:${row.role}`).sort()).toEqual(
      [`${ownerTmbId}:${GroupMemberRole.owner}`, `${futureTmbId}:${UNKNOWN_ENUM_VALUE}`].sort()
    );
  });

  it('atomically transfers single group owner and batch-reassigns >500 owned groups inside active tx', async () => {
    const groupId = createEntityId();
    const oldOwner = createEntityId();
    const newOwner = createEntityId();
    const thirdOwner = createEntityId();

    await repo.create({ data: { groupId, tmbId: oldOwner, role: GroupMemberRole.owner } });
    await repo.create({ data: { groupId, tmbId: newOwner, role: GroupMemberRole.member } });

    await runInTransaction((tx) => repo.transferOwner({ groupId, newOwnerTmbId: newOwner, tx }), {
      repos: [GroupMemberRepoToken]
    });
    const afterFirstTransfer = await repo.listByGroupIds({ groupIds: [groupId] });
    expect(afterFirstTransfer.find((row) => row.tmbId === oldOwner)?.role).toBe(
      GroupMemberRole.admin
    );
    expect(afterFirstTransfer.find((row) => row.tmbId === newOwner)?.role).toBe(
      GroupMemberRole.owner
    );

    // 转移给非群组成员时自动 upsert 为 owner；自转保持 owner 不降级
    await runInTransaction((tx) => repo.transferOwner({ groupId, newOwnerTmbId: thirdOwner, tx }), {
      repos: [GroupMemberRepoToken]
    });
    await runInTransaction((tx) => repo.transferOwner({ groupId, newOwnerTmbId: thirdOwner, tx }), {
      repos: [GroupMemberRepoToken]
    });
    const afterThirdTransfer = await repo.listByGroupIds({ groupIds: [groupId] });
    expect(afterThirdTransfer.filter((row) => row.role === GroupMemberRole.owner)).toHaveLength(1);
    expect(afterThirdTransfer.find((row) => row.tmbId === thirdOwner)?.role).toBe(
      GroupMemberRole.owner
    );

    // 批量跨分片（501 组）移交群组所有权并清理旧 owner 行
    const chunkCount = DEFAULT_MONGO_INSERT_CHUNK_SIZE + 1;
    const leavingTmb = createEntityId();
    const receiverTmb = createEntityId();
    const ownedGroupIds: string[] = [];
    for (let i = 0; i < chunkCount; i += 1) {
      const gid = createEntityId();
      ownedGroupIds.push(gid);
      await ctx.insertRawRow({
        table: GroupMemberCollectionName,
        row: {
          _id: new Types.ObjectId(),
          groupId: new Types.ObjectId(gid),
          tmbId: new Types.ObjectId(leavingTmb),
          role: GroupMemberRole.owner
        }
      });
    }
    // 其中一组接收人原本是普通 member，交接后升级为 owner 且不重复
    await repo.create({
      data: { groupId: ownedGroupIds[0], tmbId: receiverTmb, role: GroupMemberRole.member }
    });

    const removedCount = await runInTransaction(
      (tx) =>
        repo.reassignOwnerForGroups({
          groupIds: ownedGroupIds,
          fromTmbId: leavingTmb,
          toTmbId: receiverTmb,
          tx
        }),
      { repos: [GroupMemberRepoToken] }
    );
    expect(removedCount).toBe(chunkCount);
    expect(await repo.listByTmb({ tmbId: leavingTmb })).toEqual([]);
    const receiverOwned = await repo.listByTmb({
      tmbId: receiverTmb,
      roles: [GroupMemberRole.owner]
    });
    expect(receiverOwned).toHaveLength(chunkCount);

    // 同人自交接为 no-op，不误删原 owner 行
    const noopRemoved = await runInTransaction(
      (tx) =>
        repo.reassignOwnerForGroups({
          groupIds: [ownedGroupIds[0]],
          fromTmbId: receiverTmb,
          toTmbId: receiverTmb,
          tx
        }),
      { repos: [GroupMemberRepoToken] }
    );
    expect(noopRemoved).toBe(0);
    expect(
      await repo.findByGroupAndTmb({ groupId: ownedGroupIds[0], tmbId: receiverTmb })
    ).toMatchObject({
      role: GroupMemberRole.owner
    });

    // 分片批量删除 501 组
    expect(await repo.deleteByGroupIds({ groupIds: ownedGroupIds })).toBe(chunkCount);
    expect(await repo.listByTmb({ tmbId: receiverTmb })).toEqual([]);
  });
});

describe('GroupMemberRepository MongoDB-specific indexes, explain, active-tx guard, and Phase 1A guards', () => {
  it('preserves legacy indexes in-place, hits groupId_1/tmbId_1 indexes with zero SORT, and rejects non-active ClientSession on multi-step writes', async () => {
    const harness = await createMongoTestHarness({ collections: [groupMemberMongoCollection] });
    try {
      const model = harness.getModel(groupMemberMongoCollection);
      const repo = injectRepo(GroupMemberRepoToken);

      await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: groupMemberMongoCollection,
        legacyIndexes: [{ key: { groupId: 1 } }, { key: { tmbId: 1 } }]
      });

      const fullSyncReport = await syncMongoCollectionIndexes({
        client: harness.client,
        collections: coreMongoCollections,
        datasource: 'main'
      });
      expect(fullSyncReport.errors).toEqual([]);
      expect(fullSyncReport.optionDriftWarnings).toEqual([]);
      expect(
        fullSyncReport.created.filter((entry) => entry.collection === GroupMemberCollectionName)
      ).toEqual([]);

      const groupId = createEntityId();
      const tmbId = createEntityId();
      const otherTmbId = createEntityId();
      await repo.create({ data: { groupId, tmbId, role: GroupMemberRole.owner } });

      const byTmb = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listByTmb({ tmbId, roles: [GroupMemberRole.owner] })
      });
      expect(byTmb.explain.hasCollscan).toBe(false);
      expect(byTmb.explain.hasSort).toBe(false);
      expect(byTmb.explain.usesIndex('tmbId_1')).toBe(true);

      const byGroup = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listByGroupIds({ groupIds: [groupId] })
      });
      expect(byGroup.explain.hasCollscan).toBe(false);
      expect(byGroup.explain.hasSort).toBe(false);
      expect(byGroup.explain.usesIndex('groupId_1')).toBe(true);

      const displayByGroup = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listDisplayByGroupId({ groupId })
      });
      expect(displayByGroup.explain.hasCollscan).toBe(false);
      expect(displayByGroup.explain.hasSort).toBe(false);
      expect(displayByGroup.explain.usesIndex('groupId_1')).toBe(true);

      // WriteSchema 严进校验：拒绝运行时 ObjectId 等非字符串实体 ID
      expect(
        CreateGroupMemberWriteSchema.safeParse({
          groupId: new Types.ObjectId(),
          tmbId
        }).success
      ).toBe(false);
      expect(
        ReplaceGroupMemberItemWriteSchema.safeParse({
          tmbId: new Types.ObjectId(),
          role: GroupMemberRole.member
        }).success
      ).toBe(false);

      // 未开启事务的普通 ClientSession 必须被多步写强事务守卫拒绝
      const normalSession = await harness.client.startSession();
      const managedNormal = createManagedDbSession({
        dialect: 'mongo',
        datasource: 'main',
        nativeTx: normalSession
      });
      try {
        await expect(
          repo.replaceByGroup({ groupId, members: [], tx: managedNormal.session })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.transferOwner({ groupId, newOwnerTmbId: otherTmbId, tx: managedNormal.session })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.reassignOwnerForGroups({
            groupIds: [groupId],
            fromTmbId: tmbId,
            toTmbId: otherTmbId,
            tx: managedNormal.session
          })
        ).rejects.toThrow(DbConfigurationError);
      } finally {
        managedNormal.dispose('aborted');
        await normalSession.endSession();
      }
    } finally {
      await harness.close();
    }
  }, 60_000);

  it('fails closed in pure OceanBase mode and routes hybrid fallbackMongo while rejecting foreign OceanBase tx', async () => {
    const groupId = createEntityId();
    const tmbId = createEntityId();

    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () => injectRepo(GroupMemberRepoToken).findByGroupAndTmb({ groupId, tmbId }),
        () => injectRepo(GroupMemberRepoToken).listByTmb({ tmbId }),
        () => injectRepo(GroupMemberRepoToken).deleteByTmb({ tmbId })
      ],
      expectedMessagePattern: /OceanBase GroupMemberRepository is not yet implemented/
    });

    await runPhase1AHybridVerification({
      collections: [groupMemberMongoCollection],
      verify: async ({ assertRejectsOceanBaseTx }) => {
        const repo = injectRepo(GroupMemberRepoToken);
        const created = await runInTransaction(
          (tx) => repo.create({ data: { groupId, tmbId, role: GroupMemberRole.admin }, tx }),
          { repos: [GroupMemberRepoToken] }
        );
        expect(created.role).toBe(GroupMemberRole.admin);

        // 首行 readOpts/txOpts 即使在空数组/非法 ID 早退前也必须拒绝外方言 OceanBase tx
        await assertRejectsOceanBaseTx((obTx) => repo.listByGroupIds({ groupIds: [], tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) =>
          repo.listDisplayByGroupId({ groupId: 'invalid', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) => repo.listByTmb({ tmbId: 'invalid', tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) => repo.deleteByGroupIds({ groupIds: [], tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) =>
          repo.replaceByGroup({ groupId, members: [], tx: obTx })
        );
      }
    });
  }, 60_000);
});
