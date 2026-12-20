import { sql, type Kysely } from 'kysely';
import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { GroupMemberRole } from '@fastgpt/global/support/permission/memberGroup/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError, DbError, DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '@fastgpt/dal/db/mongo/query';
import { GroupMemberRepoToken } from '@fastgpt/dal/db/repos/groupMember/repo';
import {
  CreateGroupMemberWriteSchema,
  ReplaceGroupMemberItemWriteSchema,
  type GroupMemberRepository
} from '@fastgpt/dal/db/repos/groupMember/repo.type';
import { coreMongoCollections, coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import {
  GroupMemberCollectionName,
  groupMemberMongoCollection
} from '../../../../db/repos/groupMember/mongo/schema';
import {
  GROUP_MEMBER_OCEANBASE_DDL,
  GroupMemberTableName,
  type GroupMemberDatabase
} from '../../../../db/repos/groupMember/oceanbase/table';
import { createOceanBaseExplainCapture } from '../oceanbaseExplainTestHelpers';

const backends = createContractBackends({
  mongoCollections: [groupMemberMongoCollection],
  oceanBaseTables: [GroupMemberTableName],
  // 全量注册表幂等建表由 schema-drift-guard.test.ts 覆盖，单域契约仅建本表避免共享 SeekDB 启动超时。
  oceanBaseDdls: [GROUP_MEMBER_OCEANBASE_DDL]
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

  it('supports create, findByGroupAndTmb, explicit role filtering on listByTmb, malformed row skipping, and delete', async () => {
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

    // 缺失 groupId 的脏行：listByTmb 过滤掉，不阻断正常记录；
    // 双端均对齐历史 null/missing role 语义：无筛选读取归一为 'member'，显式 role: ['member'] 过滤不匹配缺失/null。
    if (ctx.dialect === 'mongo') {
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
      await ctx.insertRawRow({
        table: GroupMemberCollectionName,
        row: {
          _id: new Types.ObjectId(),
          tmbId: new Types.ObjectId(tmbId),
          role: GroupMemberRole.member
        }
      });
    } else {
      await ctx.insertRawRow({
        table: GroupMemberTableName,
        row: {
          _id: createEntityId(),
          group_id: groupNullRole,
          tmb_id: tmbId,
          role: null
        }
      });
      await ctx.insertRawRow({
        table: GroupMemberTableName,
        row: {
          _id: createEntityId(),
          group_id: groupMissingRole,
          tmb_id: tmbId
        }
      });
      await ctx.insertRawRow({
        table: GroupMemberTableName,
        row: {
          _id: createEntityId(),
          group_id: null,
          tmb_id: tmbId,
          role: GroupMemberRole.member
        }
      });
    }

    expect(await repo.findByGroupAndTmb({ groupId: groupNullRole, tmbId })).toMatchObject({
      groupId: groupNullRole,
      tmbId,
      role: GroupMemberRole.member
    });
    expect(await repo.findByGroupAndTmb({ groupId: groupMissingRole, tmbId })).toMatchObject({
      groupId: groupMissingRole,
      tmbId,
      role: GroupMemberRole.member
    });
    const allRows = await repo.listByTmb({ tmbId });
    expect(allRows.map((row) => row.groupId).sort()).toEqual(
      [groupA, groupB, groupC, groupNullRole, groupMissingRole].sort()
    );
    const memberOnly = await repo.listByTmb({ tmbId, roles: [GroupMemberRole.member] });
    expect(memberOnly.map((row) => row.groupId)).toEqual([groupB]);

    expect(await repo.findByGroupAndTmb({ groupId: groupA, tmbId })).toEqual(ownerRow);
    expect(await repo.findByGroupAndTmb({ groupId: 'invalid', tmbId })).toBeNull();
    expect(await repo.findByGroupAndTmb({ groupId: groupA, tmbId: 'invalid' })).toBeNull();

    const ownerOnly = await repo.listByTmb({ tmbId, roles: [GroupMemberRole.owner] });
    expect(ownerOnly.map((row) => row.groupId)).toEqual([groupA]);

    // 历史 role: null 行在被显式 roles: ['member'] 排除的同时，仍允许 replaceByGroup 正常替换。
    expect(
      await runInTransaction(
        (tx) =>
          repo.replaceByGroup({
            groupId: groupNullRole,
            members: [{ tmbId, role: GroupMemberRole.member }],
            tx
          }),
        { repos: [GroupMemberRepoToken] }
      )
    ).toBe(1);
    expect(await repo.findByGroupAndTmb({ groupId: groupNullRole, tmbId })).toMatchObject({
      groupId: groupNullRole,
      tmbId,
      role: GroupMemberRole.member
    });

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
      dialect: ctx.dialect,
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
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: GroupMemberCollectionName,
            row: {
              _id: new Types.ObjectId(),
              groupId: new Types.ObjectId(groupId),
              tmbId: new Types.ObjectId(futureTmbId),
              role: 'future_role'
            }
          }
        : {
            table: GroupMemberTableName,
            row: {
              _id: createEntityId(),
              group_id: groupId,
              tmb_id: futureTmbId,
              role: 'future_role'
            }
          }
    );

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

    // 尾空格角色 'owner ' 必须在 utf8mb4_bin PAD SPACE 下被精确识别为未知角色：
    // - listByTmb({ roles: ['owner'] }) 排除
    // - replaceByGroup 拒绝并保留原行
    // - transferOwner 移交他人后不被降级改写为 'admin'（仍读出 UNKNOWN_ENUM_VALUE）
    const trailingGroupId = createEntityId();
    const trailingOwnerTmbId = createEntityId();
    const nextOwnerTmbId = createEntityId();
    await ctx.insertRawRow(
      ctx.dialect === 'mongo'
        ? {
            table: GroupMemberCollectionName,
            row: {
              _id: new Types.ObjectId(),
              groupId: new Types.ObjectId(trailingGroupId),
              tmbId: new Types.ObjectId(trailingOwnerTmbId),
              role: 'owner '
            }
          }
        : {
            table: GroupMemberTableName,
            row: {
              _id: createEntityId(),
              group_id: trailingGroupId,
              tmb_id: trailingOwnerTmbId,
              role: 'owner '
            }
          }
    );

    expect(
      await repo.listByTmb({ tmbId: trailingOwnerTmbId, roles: [GroupMemberRole.owner] })
    ).toEqual([]);
    expect(
      (await repo.findDisplayByGroupAndTmb({ groupId: trailingGroupId, tmbId: trailingOwnerTmbId }))
        ?.role
    ).toBe(UNKNOWN_ENUM_VALUE);

    await expect(
      runInTransaction(
        (tx) =>
          repo.replaceByGroup({
            groupId: trailingGroupId,
            members: [{ tmbId: nextOwnerTmbId, role: GroupMemberRole.owner }],
            tx
          }),
        { repos: [GroupMemberRepoToken] }
      )
    ).rejects.toThrow(DbError);
    expect(
      (await repo.findDisplayByGroupAndTmb({ groupId: trailingGroupId, tmbId: trailingOwnerTmbId }))
        ?.role
    ).toBe(UNKNOWN_ENUM_VALUE);

    await runInTransaction(
      (tx) => repo.transferOwner({ groupId: trailingGroupId, newOwnerTmbId: nextOwnerTmbId, tx }),
      { repos: [GroupMemberRepoToken] }
    );
    const afterTrailingTransfer = await repo.listDisplayByGroupId({ groupId: trailingGroupId });
    expect(afterTrailingTransfer.map((row) => `${row.tmbId}:${row.role}`).sort()).toEqual(
      [
        `${trailingOwnerTmbId}:${UNKNOWN_ENUM_VALUE}`,
        `${nextOwnerTmbId}:${GroupMemberRole.owner}`
      ].sort()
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
    const ownedGroupIds: string[] = Array.from({ length: chunkCount }, () => createEntityId());
    for (let start = 0; start < ownedGroupIds.length; start += 50) {
      const batch = ownedGroupIds.slice(start, start + 50);
      await Promise.all(
        batch.map((gid) =>
          ctx.insertRawRow(
            ctx.dialect === 'mongo'
              ? {
                  table: GroupMemberCollectionName,
                  row: {
                    _id: new Types.ObjectId(),
                    groupId: new Types.ObjectId(gid),
                    tmbId: new Types.ObjectId(leavingTmb),
                    role: GroupMemberRole.owner
                  }
                }
              : {
                  table: GroupMemberTableName,
                  row: {
                    _id: createEntityId(),
                    group_id: gid,
                    tmb_id: leavingTmb,
                    role: GroupMemberRole.owner
                  }
                }
          )
        )
      );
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

    // 接收人同组存在两条 member 历史重复行时：transferOwner 与 reassignOwnerForGroups 均只提升其中一条，保持 [member, owner]
    const dupTransferGroup = createEntityId();
    const dupTransferOldOwner = createEntityId();
    const dupTransferReceiver = createEntityId();
    await repo.create({
      data: { groupId: dupTransferGroup, tmbId: dupTransferOldOwner, role: GroupMemberRole.owner }
    });
    await repo.create({
      data: { groupId: dupTransferGroup, tmbId: dupTransferReceiver, role: GroupMemberRole.member }
    });
    await repo.create({
      data: { groupId: dupTransferGroup, tmbId: dupTransferReceiver, role: GroupMemberRole.member }
    });

    await runInTransaction(
      (tx) =>
        repo.transferOwner({ groupId: dupTransferGroup, newOwnerTmbId: dupTransferReceiver, tx }),
      { repos: [GroupMemberRepoToken] }
    );
    const dupTransferReceiverRows = (
      await repo.listByGroupIds({ groupIds: [dupTransferGroup], tmbIds: [dupTransferReceiver] })
    )
      .map((row) => row.role)
      .sort();
    expect(dupTransferReceiverRows).toEqual([GroupMemberRole.member, GroupMemberRole.owner]);

    const dupReassignGroup = createEntityId();
    const dupReassignFrom = createEntityId();
    const dupReassignTo = createEntityId();
    await repo.create({
      data: { groupId: dupReassignGroup, tmbId: dupReassignFrom, role: GroupMemberRole.owner }
    });
    await repo.create({
      data: { groupId: dupReassignGroup, tmbId: dupReassignTo, role: GroupMemberRole.member }
    });
    await repo.create({
      data: { groupId: dupReassignGroup, tmbId: dupReassignTo, role: GroupMemberRole.member }
    });
    expect(
      await runInTransaction(
        (tx) =>
          repo.reassignOwnerForGroups({
            groupIds: [dupReassignGroup],
            fromTmbId: dupReassignFrom,
            toTmbId: dupReassignTo,
            tx
          }),
        { repos: [GroupMemberRepoToken] }
      )
    ).toBe(1);
    const dupReassignToRows = (
      await repo.listByGroupIds({ groupIds: [dupReassignGroup], tmbIds: [dupReassignTo] })
    )
      .map((row) => row.role)
      .sort();
    expect(dupReassignToRows).toEqual([GroupMemberRole.member, GroupMemberRole.owner]);
  }, 60_000);

  it('rejects foreign dialect and wrong-datasource DbSession even on early-return inputs', async () => {
    const groupId = createEntityId();
    const foreignDialect = createManagedDbSession({
      dialect: ctx.dialect === 'mongo' ? 'oceanbase' : 'mongo',
      datasource: 'main',
      nativeTx: {}
    });
    const wrongDatasource = createManagedDbSession({
      dialect: ctx.dialect,
      datasource: 'log',
      nativeTx: {}
    });

    try {
      for (const invalidTx of [foreignDialect.session, wrongDatasource.session]) {
        await expect(
          repo.findByGroupAndTmb({ groupId: 'invalid', tmbId: 'invalid', tx: invalidTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(repo.listByGroupIds({ groupIds: [], tx: invalidTx })).rejects.toThrow(
          DbConfigurationError
        );
        await expect(
          repo.listDisplayByGroupId({ groupId: 'invalid', tx: invalidTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(repo.listByTmb({ tmbId: 'invalid', tx: invalidTx })).rejects.toThrow(
          DbConfigurationError
        );
        await expect(repo.deleteByGroupIds({ groupIds: [], tx: invalidTx })).rejects.toThrow(
          DbConfigurationError
        );
        await expect(repo.deleteByTmb({ tmbId: 'invalid', tx: invalidTx })).rejects.toThrow(
          DbConfigurationError
        );
        await expect(repo.replaceByGroup({ groupId, members: [], tx: invalidTx })).rejects.toThrow(
          DbConfigurationError
        );
        await expect(
          repo.transferOwner({ groupId, newOwnerTmbId: createEntityId(), tx: invalidTx })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.reassignOwnerForGroups({
            groupIds: [],
            fromTmbId: createEntityId(),
            toTmbId: createEntityId(),
            tx: invalidTx
          })
        ).rejects.toThrow(DbConfigurationError);
      }
    } finally {
      foreignDialect.dispose('aborted');
      wrongDatasource.dispose('aborted');
    }
  });

  it('uses declared OceanBase fg_tgm_* indexes without TABLE FULL SCAN', async () => {
    if (ctx.dialect !== 'oceanbase') {
      return;
    }

    const obDb = getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
      datasource: 'main'
    }) as Kysely<GroupMemberDatabase>;

    // 50 个群组 × 每组 10 名不同成员（共 500 行，每个 tmb 均分散在 10 个不同群组），提供贴近生产的选择度分布。
    const groupIds = Array.from({ length: 50 }, () => createEntityId());
    const tmbIds = Array.from({ length: 50 }, () => createEntityId());
    const noiseRows = groupIds.flatMap((gid, groupIdx) =>
      Array.from({ length: 10 }, (_, memberIdx) => ({
        _id: createEntityId(),
        group_id: gid,
        tmb_id: tmbIds[(groupIdx * 7 + memberIdx) % tmbIds.length]!,
        role: memberIdx === 0 ? GroupMemberRole.owner : GroupMemberRole.member
      }))
    );
    await obDb.insertInto(GroupMemberTableName).values(noiseRows).execute();
    await sql.raw(`ANALYZE TABLE \`${GroupMemberTableName}\``).execute(obDb);

    const targetGroupId = groupIds[0]!;
    const targetTmbId = tmbIds[0]!;
    const { captureNonTx, explainQueries } = createOceanBaseExplainCapture<GroupMemberDatabase>({
      executor: obDb,
      repoToken: GroupMemberRepoToken
    });

    const cases: Array<{ name: string; expectedIndex: string; run: () => Promise<unknown> }> = [
      {
        name: 'listByTmb',
        expectedIndex: 'team_group_members(fg_tgm_tmb_id)',
        run: () => repo.listByTmb({ tmbId: targetTmbId })
      },
      {
        name: 'findByGroupAndTmb',
        expectedIndex: 'team_group_members(fg_tgm_group_tmb)',
        run: () => repo.findByGroupAndTmb({ groupId: targetGroupId, tmbId: targetTmbId })
      },
      {
        name: 'listByGroupIds',
        expectedIndex: 'team_group_members(fg_tgm_group_id)',
        run: () => repo.listByGroupIds({ groupIds: [targetGroupId] })
      },
      {
        name: 'listDisplayByGroupId',
        expectedIndex: 'team_group_members(fg_tgm_group_id)',
        run: () => repo.listDisplayByGroupId({ groupId: targetGroupId })
      }
    ];

    for (const target of cases) {
      const captured = await captureNonTx(target.run);
      expect(captured, target.name).toHaveLength(1);
      const [explain] = await explainQueries(captured);
      expect(explain?.plan, `${target.name}: ${explain?.sql}`).toContain(target.expectedIndex);
      expect(explain?.plan, `${target.name}: ${explain?.sql}`).not.toContain('TABLE FULL SCAN');
    }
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

  it('declares native OceanBase utf8mb4_bin DDL with fg_ index naming and registers both backends', () => {
    expect(GROUP_MEMBER_OCEANBASE_DDL).toContain('CREATE TABLE IF NOT EXISTS `team_group_members`');
    expect(GROUP_MEMBER_OCEANBASE_DDL).toContain('`role` VARCHAR(32) NULL');
    expect(GROUP_MEMBER_OCEANBASE_DDL).toContain('KEY `fg_tgm_group_id` (`group_id`, `_id`)');
    expect(GROUP_MEMBER_OCEANBASE_DDL).toContain('KEY `fg_tgm_group_tmb` (`group_id`, `tmb_id`)');
    expect(GROUP_MEMBER_OCEANBASE_DDL).toContain('KEY `fg_tgm_tmb_id` (`tmb_id`, `_id`)');
    expect(GROUP_MEMBER_OCEANBASE_DDL).toContain('DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;');

    const dualBackends = createContractBackends({
      mongoCollections: [groupMemberMongoCollection],
      oceanBaseTables: [GroupMemberTableName],
      oceanBaseDdls: coreOceanBaseDdls,
      env: {
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1',
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://127.0.0.1:2881/fastgpt_test'
      }
    });
    expect(dualBackends.map((backend) => backend.dialect)).toEqual(['mongo', 'oceanbase']);
  });

  it('maps 1062 ER_DUP_ENTRY in OceanBase transferOwner insert path to DbUniqueConflictError', async () => {
    const mock = createMockOceanBaseKysely((query) => {
      if (query.sql.toLowerCase().startsWith('insert into')) {
        throw Object.assign(
          new Error(
            "Duplicate entry '670000000000000000000001' for key 'team_group_members.PRIMARY'"
          ),
          { errno: 1062, code: 'ER_DUP_ENTRY' }
        );
      }
      return { rows: [] };
    });

    await closeDbRuntime();
    try {
      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        oceanBaseExecutorResolver: () => mock.db,
        transactionRunner: vi.fn(async ({ execute }) => execute(mock.db))
      });
      const obRepo = injectRepo(GroupMemberRepoToken);
      const groupId = createEntityId();
      const newOwnerTmbId = createEntityId();

      await expect(
        runInTransaction((tx) => obRepo.transferOwner({ groupId, newOwnerTmbId, tx }), {
          repos: [GroupMemberRepoToken]
        })
      ).rejects.toBeInstanceOf(DbUniqueConflictError);
    } finally {
      await closeDbRuntime();
    }
  });
});
