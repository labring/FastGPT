import type { Model } from 'mongoose';
import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRuntimeNotConfiguredError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import {
  DatasetColCollectionName,
  datasetCollectionMongoCollection,
  type DatasetCollectionMongoDoc
} from '../../../db/repos/datasetCollection/mongo/schema';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import {
  ResourcePermissionCollectionName,
  resourcePermissionMongoCollection,
  type ResourcePermissionMongoDoc
} from '../../../db/repos/resourcePermission/mongo/schema';
import { TeamMemberLeaveTaskRepoToken } from '@fastgpt/dal/db/repos/teamMemberLeaveTask/repo';
import {
  TeamMemberLeaveTaskCollectionName,
  teamMemberLeaveTaskMongoCollection,
  type TeamMemberLeaveTaskMongoDoc
} from '../../../db/repos/teamMemberLeaveTask/mongo/schema';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  captureAndExplainMongoQuery,
  createMongoTestHarness,
  inspectMongoExplainResult,
  type MongoTestHarness
} from '@fastgpt/dal/testing';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { PerResourceTypeEnum, ReadRoleVal } from '@fastgpt/global/support/permission/constant';

describe('TeamMemberLeaveTaskRepository runtime & dialect boundaries', () => {
  it('fails closed when runtime is closed and rejects foreign OceanBase tx before ID parsing', async () => {
    await closeDbRuntime();
    const repo = injectRepo(TeamMemberLeaveTaskRepoToken);

    expect(() => repo.existsByTeamAndTmb({ teamId: 'not-an-id', tmbId: 'not-an-id' })).toThrow(
      DbRuntimeNotConfiguredError
    );
    expect(() => repo.listActiveTmbIdsByTeamAndIds({ teamId: 'not-an-id', tmbIds: [] })).toThrow(
      DbRuntimeNotConfiguredError
    );
    expect(() => repo.getServerTime()).toThrow(DbRuntimeNotConfiguredError);
    expect(TeamMemberLeaveTaskRepoToken.supportsDialect('mongo')).toBe(true);
    expect(TeamMemberLeaveTaskRepoToken.supportsDialect('oceanbase')).toBe(false);

    const harness = await createMongoTestHarness({
      collections: [teamMemberLeaveTaskMongoCollection]
    });
    const foreignObTx = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'main',
      nativeTx: {}
    });
    try {
      await expect(
        repo.findById({ id: 'bad-id', teamId: 'bad-team', tx: foreignObTx.session })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.advanceProgress({
          id: 'bad-id',
          teamId: 'bad-team',
          runId: 'run-1',
          leaseMs: 1000,
          stage: 'collectionOwners',
          expectedOwnerCursor: null,
          markOwnersCompleted: true,
          tx: foreignObTx.session
        })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.deleteCompletedByRun({
          id: 'bad-id',
          teamId: 'bad-team',
          runId: 'run-1',
          tx: foreignObTx.session
        })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.existsPendingCollectionTarget({
          teamId: 'bad-team',
          targetTmbId: 'bad-target',
          tx: foreignObTx.session
        })
      ).rejects.toThrow(DbConfigurationError);
    } finally {
      foreignObTx.dispose();
      await harness.close();
    }
  });

  it('rejects pure OceanBase runtime resolution cleanly without fallbackMongo', async () => {
    await closeDbRuntime();
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt'
    });
    try {
      expect(() =>
        injectRepo(TeamMemberLeaveTaskRepoToken).existsByTeamAndTmb({
          teamId: createEntityId(),
          tmbId: createEntityId()
        })
      ).toThrow(DbConfigurationError);
    } finally {
      await closeDbRuntime();
    }
  });
});

describe('TeamMemberLeaveTaskRepository live MongoDB contract & index explain verification', () => {
  let harness!: MongoTestHarness;
  const repo = injectRepo(TeamMemberLeaveTaskRepoToken);
  const collectionRepo = injectRepo(DatasetCollectionRepoToken);
  const permRepo = injectRepo(ResourcePermissionRepoToken);

  const getTaskModel = () =>
    getDbRuntime('mongo').bindMongoModel<
      TeamMemberLeaveTaskMongoDoc,
      Model<TeamMemberLeaveTaskMongoDoc>
    >(teamMemberLeaveTaskMongoCollection);

  const getDatasetColModel = () =>
    getDbRuntime('mongo').bindMongoModel<
      DatasetCollectionMongoDoc,
      Model<DatasetCollectionMongoDoc>
    >(datasetCollectionMongoCollection);

  const getResourcePermModel = () =>
    getDbRuntime('mongo').bindMongoModel<
      ResourcePermissionMongoDoc,
      Model<ResourcePermissionMongoDoc>
    >(resourcePermissionMongoCollection);

  beforeAll(async () => {
    harness = await createMongoTestHarness({
      collections: [
        teamMemberLeaveTaskMongoCollection,
        datasetCollectionMongoCollection,
        resourcePermissionMongoCollection
      ]
    });
  }, 90_000);

  afterAll(async () => {
    await harness.close();
  });

  beforeEach(async () => {
    await Promise.all([
      getTaskModel().deleteMany({}),
      getDatasetColModel().deleteMany({}, { includeDeleting: true }),
      getResourcePermModel().deleteMany({})
    ]);
  });

  it('enforces create uniqueness on (teamId, tmbId), normalizes uppercase IDs, and isolates tenants on findById', async () => {
    const teamId = createEntityId();
    const otherTeamId = createEntityId();
    const tmbId = createEntityId();
    const targetTmbId = createEntityId();

    const created = await repo.create({
      data: {
        teamId: teamId.toUpperCase(),
        tmbId: tmbId.toUpperCase(),
        targetTmbId: targetTmbId.toUpperCase()
      }
    });

    expect(created.teamId).toBe(teamId);
    expect(created.tmbId).toBe(tmbId);
    expect(created.targetTmbId).toBe(targetTmbId);
    expect(created.effectiveTargetTmbId).toBe(targetTmbId);
    expect(created.collectionsCompletedAt).toBeUndefined();
    expect(created.channelCleanupCompletedAt).toBeUndefined();

    // 同团队同成员重复创建必须抛 DbUniqueConflictError
    await expect(
      repo.create({
        data: { teamId, tmbId, targetTmbId }
      })
    ).rejects.toThrow(DbUniqueConflictError);

    expect(await repo.findById({ id: created._id, teamId })).toMatchObject({
      _id: created._id,
      teamId,
      tmbId,
      effectiveTargetTmbId: targetTmbId
    });
    expect(await repo.findById({ id: created._id, teamId: otherTeamId })).toBeNull();
    expect(await repo.findById({ id: 'invalid', teamId })).toBeNull();
  });

  it('handles $$NOW lease claim, corrupted isolation, $-prefixed literals, strict CAS advanceProgress, skippedSyncDatasetIds reset, and expired delete rejection', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const targetTmbId = createEntityId();
    const fallbackOwnerId = createEntityId();
    const ownerCursor1 = createEntityId();
    const aclCursor1 = createEntityId();
    const syncDsA = createEntityId();
    const syncDsB = createEntityId();

    const task = await repo.create({
      data: { teamId, tmbId, targetTmbId }
    });

    expect(
      await repo.claimExecution({
        id: createEntityId(),
        teamId,
        runId: 'run-missing',
        leaseMs: 30_000
      })
    ).toEqual({ status: 'not_found' });

    await expect(
      repo.claimExecution({ id: task._id, teamId, runId: '', leaseMs: 30_000 })
    ).rejects.toThrow(RangeError);
    await expect(
      repo.claimExecution({ id: task._id, teamId, runId: 'run-1', leaseMs: 0 })
    ).rejects.toThrow(RangeError);

    // 1. 支持 $ 前缀字面量 runId，避免聚合管道将其误解析为字段路径；未过期二次抢占返回 busy。
    const literalRunId = '$run-literal-1';
    const firstClaim = await repo.claimExecution({
      id: task._id,
      teamId,
      runId: literalRunId,
      leaseMs: 60_000
    });
    expect(firstClaim.status).toBe('claimed');
    if (firstClaim.status !== 'claimed') throw new Error('expected claimed');
    expect(firstClaim.task.runId).toBe(literalRunId);
    expect(firstClaim.task.leaseUntil).toBeInstanceOf(Date);

    expect(
      await repo.claimExecution({
        id: task._id,
        teamId,
        runId: 'run-2',
        leaseMs: 60_000
      })
    ).toEqual({ status: 'busy' });

    // 2. 错误 runId、错误 expectedOwnerCursor 或跨阶段推进一律拒绝。
    expect(
      await repo.advanceProgress({
        id: task._id,
        teamId,
        runId: 'run-wrong',
        leaseMs: 60_000,
        stage: 'collectionOwners',
        expectedOwnerCursor: null,
        collectionOwnerCursor: ownerCursor1
      })
    ).toBe(false);
    expect(
      await repo.advanceProgress({
        id: task._id,
        teamId,
        runId: literalRunId,
        leaseMs: 60_000,
        stage: 'collectionOwners',
        expectedOwnerCursor: createEntityId(),
        collectionOwnerCursor: ownerCursor1
      })
    ).toBe(false);
    expect(
      await repo.advanceProgress({
        id: task._id,
        teamId,
        runId: literalRunId,
        leaseMs: 60_000,
        stage: 'collectionAcls',
        expectedAclCursor: null,
        collectionAclCursor: aclCursor1
      })
    ).toBe(false);

    // 3. 事务内推进 Owner 游标、记录 skippedSyncDatasetIds 并持久化 $ 前缀 fallbackReason，回滚时不落库。
    const literalFallbackReason = '$effective_target_inactive';
    await expect(
      runInTransaction(
        async (tx) => {
          const ok = await repo.advanceProgress({
            id: task._id,
            teamId,
            runId: literalRunId,
            leaseMs: 60_000,
            stage: 'collectionOwners',
            expectedOwnerCursor: null,
            collectionOwnerCursor: ownerCursor1,
            addSkippedSyncDatasetIds: [syncDsA, syncDsB],
            fallback: {
              effectiveTargetTmbId: fallbackOwnerId,
              reason: literalFallbackReason
            },
            tx
          });
          expect(ok).toBe(true);
          throw new Error('force rollback');
        },
        { repos: [TeamMemberLeaveTaskRepoToken] }
      )
    ).rejects.toThrow('force rollback');

    const afterRollback = await repo.findById({ id: task._id, teamId });
    expect(afterRollback?.collectionOwnerCursor).toBeUndefined();
    expect(afterRollback?.effectiveTargetTmbId).toBe(targetTmbId);
    expect(afterRollback?.skippedSyncDatasetIds).toBeUndefined();

    // 正常提交推进 + skippedSyncDatasetIds + 回退持久化
    const advancedOwner = await runInTransaction(
      (tx) =>
        repo.advanceProgress({
          id: task._id,
          teamId,
          runId: literalRunId,
          leaseMs: 60_000,
          stage: 'collectionOwners',
          expectedOwnerCursor: null,
          collectionOwnerCursor: ownerCursor1,
          addSkippedSyncDatasetIds: [syncDsA, syncDsB],
          fallback: {
            effectiveTargetTmbId: fallbackOwnerId,
            reason: literalFallbackReason
          },
          tx
        }),
      { repos: [TeamMemberLeaveTaskRepoToken] }
    );
    expect(advancedOwner).toBe(true);

    // 回退后入向集合目标保护切换至 fallbackOwnerId，原 targetTmbId 不再命中
    expect(await repo.existsPendingCollectionTarget({ teamId, targetTmbId })).toBe(false);
    expect(await repo.existsPendingCollectionTarget({ teamId, targetTmbId: fallbackOwnerId })).toBe(
      true
    );

    // 4. 人为把 leaseUntil 拨到过去（模拟过期）：旧执行者绝不能自我续租！
    const serverNow = await repo.getServerTime();
    await getTaskModel().updateOne(
      { _id: new Types.ObjectId(task._id) },
      { $set: { leaseUntil: new Date(serverNow.getTime() - 5_000) } }
    );
    expect(
      await repo.advanceProgress({
        id: task._id,
        teamId,
        runId: literalRunId,
        leaseMs: 60_000,
        stage: 'collectionOwners',
        expectedOwnerCursor: ownerCursor1,
        markOwnersCompleted: true
      })
    ).toBe(false);

    // 新执行者 run-2 基于 DB $$NOW 接管已过期租约，并保留回退信息与字面量 fallbackReason
    const takeover = await repo.claimExecution({
      id: task._id,
      teamId,
      runId: 'run-2',
      leaseMs: 60_000
    });
    expect(takeover.status).toBe('claimed');
    if (takeover.status !== 'claimed') throw new Error('expected takeover');
    expect(takeover.task.runId).toBe('run-2');
    expect(takeover.task.effectiveTargetTmbId).toBe(fallbackOwnerId);
    expect(takeover.task.fallbackReason).toBe(literalFallbackReason);
    expect(takeover.task.fallbackAt).toBeInstanceOf(Date);
    expect(takeover.task.skippedSyncDatasetIds).toEqual(expect.arrayContaining([syncDsA, syncDsB]));

    // 5. 完成 Owner → 校验错误 expectedAclCursor 拒写 → 推进 ACL → skippedSyncDatasetIds 非空时禁止跳过阶段 3 直接完结
    expect(
      await repo.advanceProgress({
        id: task._id,
        teamId,
        runId: 'run-2',
        leaseMs: 60_000,
        stage: 'collectionOwners',
        expectedOwnerCursor: ownerCursor1,
        markOwnersCompleted: true
      })
    ).toBe(true);
    expect(
      await repo.advanceProgress({
        id: task._id,
        teamId,
        runId: 'run-2',
        leaseMs: 60_000,
        stage: 'collectionAcls',
        expectedAclCursor: createEntityId(),
        collectionAclCursor: aclCursor1
      })
    ).toBe(false);
    expect(
      await repo.advanceProgress({
        id: task._id,
        teamId,
        runId: 'run-2',
        leaseMs: 60_000,
        stage: 'collectionAcls',
        expectedAclCursor: null,
        collectionAclCursor: aclCursor1
      })
    ).toBe(true);
    // skippedSyncDatasetIds 仍含 [syncDsA, syncDsB] 时，直接 markCollectionsCompleted 必须被数据库条件拒绝
    expect(
      await repo.advanceProgress({
        id: task._id,
        teamId,
        runId: 'run-2',
        leaseMs: 60_000,
        stage: 'collectionAcls',
        expectedAclCursor: aclCursor1,
        markCollectionsCompleted: true
      })
    ).toBe(false);
    // 正确进入阶段 3（markAclsScanned）
    expect(
      await repo.advanceProgress({
        id: task._id,
        teamId,
        runId: 'run-2',
        leaseMs: 60_000,
        stage: 'collectionAcls',
        expectedAclCursor: aclCursor1,
        markAclsScanned: true
      })
    ).toBe(true);

    // 阶段 3：reopenHandover 清除已关闭托管的 syncDsA 并重置 Owner/ACL 阶段与游标
    expect(
      await repo.advanceProgress({
        id: task._id,
        teamId,
        runId: 'run-2',
        leaseMs: 60_000,
        stage: 'verifySkippedSync',
        action: 'reopenHandover',
        removeSkippedSyncDatasetIds: [syncDsA]
      })
    ).toBe(true);
    const afterReopen = await repo.findById({ id: task._id, teamId });
    expect(afterReopen?.collectionOwnerCursor).toBeUndefined();
    expect(afterReopen?.collectionOwnersCompletedAt).toBeUndefined();
    expect(afterReopen?.collectionAclCursor).toBeUndefined();
    expect(afterReopen?.collectionAclsScannedAt).toBeUndefined();
    expect(afterReopen?.collectionsCompletedAt).toBeUndefined();
    expect(afterReopen?.skippedSyncDatasetIds).toEqual([syncDsB]);

    // 重走阶段 1/2 后在阶段 3 分批 popVerifiedBatch 与 markCollectionsCompleted
    const syncDsC = createEntityId();
    expect(
      await repo.advanceProgress({
        id: task._id,
        teamId,
        runId: 'run-2',
        leaseMs: 60_000,
        stage: 'collectionOwners',
        expectedOwnerCursor: null,
        markOwnersCompleted: true,
        addSkippedSyncDatasetIds: [syncDsC]
      })
    ).toBe(true);
    expect(
      await repo.advanceProgress({
        id: task._id,
        teamId,
        runId: 'run-2',
        leaseMs: 60_000,
        stage: 'collectionAcls',
        expectedAclCursor: null,
        markAclsScanned: true
      })
    ).toBe(true);
    expect(
      await repo.advanceProgress({
        id: task._id,
        teamId,
        runId: 'run-2',
        leaseMs: 60_000,
        stage: 'verifySkippedSync',
        action: 'popVerifiedBatch',
        removeSkippedSyncDatasetIds: [syncDsB]
      })
    ).toBe(true);
    expect((await repo.findById({ id: task._id, teamId }))?.skippedSyncDatasetIds).toEqual([
      syncDsC
    ]);
    expect(
      await repo.advanceProgress({
        id: task._id,
        teamId,
        runId: 'run-2',
        leaseMs: 60_000,
        stage: 'verifySkippedSync',
        action: 'markCollectionsCompleted',
        removeSkippedSyncDatasetIds: [syncDsC]
      })
    ).toBe(true);

    expect(await repo.existsPendingCollectionTarget({ teamId, targetTmbId: fallbackOwnerId })).toBe(
      false
    );
    expect(await repo.existsByTeamAndTmb({ teamId, tmbId })).toBe(true);
    expect(await repo.deleteCompletedByRun({ id: task._id, teamId, runId: 'run-2' })).toBe(false);

    // 标记外部清理完成后，若租约已过期则 deleteCompletedByRun 必须返回 false；重新抢占后再删成功。
    expect(
      await repo.advanceProgress({
        id: task._id,
        teamId,
        runId: 'run-2',
        leaseMs: 60_000,
        stage: 'channelCleanup',
        markChannelCleanupCompleted: true
      })
    ).toBe(true);
    await getTaskModel().updateOne(
      { _id: new Types.ObjectId(task._id) },
      { $set: { leaseUntil: new Date(Date.now() - 10_000) } }
    );
    expect(await repo.deleteCompletedByRun({ id: task._id, teamId, runId: 'run-2' })).toBe(false);
    expect(await repo.findById({ id: task._id, teamId })).not.toBeNull();

    const finalClaim = await repo.claimExecution({
      id: task._id,
      teamId,
      runId: 'run-3',
      leaseMs: 60_000
    });
    expect(finalClaim.status).toBe('claimed');
    expect(await repo.deleteCompletedByRun({ id: task._id, teamId, runId: 'run-2' })).toBe(false);
    expect(await repo.deleteCompletedByRun({ id: task._id, teamId, runId: 'run-3' })).toBe(true);
    expect(await repo.findById({ id: task._id, teamId })).toBeNull();

    // 6. 损坏任务识别与持久化隔离：
    //    - 损坏任务被 claimExecution 识别为 status: 'corrupted'；
    //    - isolateTask 写入 isolatedAt & $ 前缀字面量 isolationError 并清空租约，仍保留 409 复邀守卫，
    //      但从 iteratePendingTasks 排除且后续 claimExecution 返回 status: 'isolated'；
    //    - 人工修复后清空 isolatedAt 可恢复抢占。
    const corruptedTmbId = createEntityId();
    const corruptedId = new Types.ObjectId();
    await getTaskModel().collection.insertOne({
      _id: corruptedId,
      teamId: new Types.ObjectId(teamId),
      tmbId: new Types.ObjectId(corruptedTmbId),
      targetTmbId: new Types.ObjectId(targetTmbId),
      effectiveTargetTmbId: 'not-a-valid-object-id',
      collectionsCompletedAt: null,
      createTime: new Date(Date.now() - 120_000),
      updateTime: new Date()
    });
    const corruptedClaim = await repo.claimExecution({
      id: corruptedId.toHexString(),
      teamId,
      runId: 'run-corrupted',
      leaseMs: 60_000
    });
    expect(corruptedClaim).toMatchObject({
      status: 'corrupted',
      taskId: corruptedId.toHexString(),
      runId: 'run-corrupted'
    });
    expect(
      await repo.isolateTask({
        id: corruptedId.toHexString(),
        teamId,
        runId: 'run-corrupted',
        reason: '$corrupted_effective_target'
      })
    ).toBe(true);

    // 已隔离任务保留复邀与同步守卫，但不再被 claimExecution 抢占或被 iteratePendingTasks 产出
    expect(await repo.existsByTeamAndTmb({ teamId, tmbId: corruptedTmbId })).toBe(true);
    expect(await repo.listActiveTmbIdsByTeamAndIds({ teamId, tmbIds: [corruptedTmbId] })).toEqual([
      corruptedTmbId
    ]);
    expect(
      await repo.claimExecution({
        id: corruptedId.toHexString(),
        teamId,
        runId: 'run-after-isolate',
        leaseMs: 60_000
      })
    ).toEqual({
      status: 'isolated',
      taskId: corruptedId.toHexString()
    });
    const pendingAfterIsolate: string[] = [];
    for await (const ref of repo.iteratePendingTasks({ beforeCreateTime: new Date() })) {
      pendingAfterIsolate.push(ref._id);
    }
    expect(pendingAfterIsolate).not.toContain(corruptedId.toHexString());

    // 模拟人工修复数据并清除 isolatedAt 后，任务恢复被补偿扫描与正常抢占
    await getTaskModel().collection.updateOne(
      { _id: corruptedId },
      {
        $set: {
          effectiveTargetTmbId: new Types.ObjectId(targetTmbId),
          isolatedAt: null,
          isolationError: null
        }
      }
    );
    const recoveredClaim = await repo.claimExecution({
      id: corruptedId.toHexString(),
      teamId,
      runId: 'run-recovered',
      leaseMs: 60_000
    });
    expect(recoveredClaim.status).toBe('claimed');
    if (recoveredClaim.status !== 'claimed') throw new Error('expected recovered claim');
    // 7. reopenPendingCollectionsForTeam 仅重置本团队未完成且未隔离任务的扫描进度，保留租约与回退目标，跳过已完成/已隔离/跨团队任务
    const reopenTeam = createEntityId();
    const otherTeam = createEntityId();
    const reopenTarget = createEntityId();
    const pendingTask = await repo.create({
      data: { teamId: reopenTeam, tmbId: createEntityId(), targetTmbId: reopenTarget }
    });
    const completedTaskForReopen = await repo.create({
      data: { teamId: reopenTeam, tmbId: createEntityId(), targetTmbId: reopenTarget }
    });
    const isolatedTaskForReopen = await repo.create({
      data: { teamId: reopenTeam, tmbId: createEntityId(), targetTmbId: reopenTarget }
    });
    const otherTeamTask = await repo.create({
      data: { teamId: otherTeam, tmbId: createEntityId(), targetTmbId: reopenTarget }
    });
    await repo.claimExecution({
      id: pendingTask._id,
      teamId: reopenTeam,
      runId: 'run-reopen-pending',
      leaseMs: 60_000
    });
    await repo.advanceProgress({
      id: pendingTask._id,
      teamId: reopenTeam,
      runId: 'run-reopen-pending',
      leaseMs: 60_000,
      stage: 'collectionOwners',
      expectedOwnerCursor: null,
      markOwnersCompleted: true,
      addSkippedSyncDatasetIds: [createEntityId()]
    });
    await repo.advanceProgress({
      id: pendingTask._id,
      teamId: reopenTeam,
      runId: 'run-reopen-pending',
      leaseMs: 60_000,
      stage: 'collectionAcls',
      expectedAclCursor: null,
      markAclsScanned: true
    });

    await repo.claimExecution({
      id: completedTaskForReopen._id,
      teamId: reopenTeam,
      runId: 'run-reopen-done',
      leaseMs: 60_000
    });
    await repo.advanceProgress({
      id: completedTaskForReopen._id,
      teamId: reopenTeam,
      runId: 'run-reopen-done',
      leaseMs: 60_000,
      stage: 'collectionOwners',
      expectedOwnerCursor: null,
      markOwnersCompleted: true
    });
    await repo.advanceProgress({
      id: completedTaskForReopen._id,
      teamId: reopenTeam,
      runId: 'run-reopen-done',
      leaseMs: 60_000,
      stage: 'collectionAcls',
      expectedAclCursor: null,
      markCollectionsCompleted: true
    });

    await repo.isolateTask({
      id: isolatedTaskForReopen._id,
      teamId: reopenTeam,
      reason: 'manual_isolation'
    });
    await repo.claimExecution({
      id: otherTeamTask._id,
      teamId: otherTeam,
      runId: 'run-other-team',
      leaseMs: 60_000
    });
    await repo.advanceProgress({
      id: otherTeamTask._id,
      teamId: otherTeam,
      runId: 'run-other-team',
      leaseMs: 60_000,
      stage: 'collectionOwners',
      expectedOwnerCursor: null,
      markOwnersCompleted: true
    });

    const reopenedCount = await runInTransaction(
      (tx) => repo.reopenPendingCollectionsForTeam({ teamId: reopenTeam, tx }),
      { repos: [TeamMemberLeaveTaskRepoToken] }
    );
    expect(reopenedCount).toBe(1);
    const pendingAfterReopen = await repo.findById({ id: pendingTask._id, teamId: reopenTeam });
    expect(pendingAfterReopen?.runId).toBe('run-reopen-pending');
    expect(pendingAfterReopen?.collectionOwnerCursor).toBeUndefined();
    expect(pendingAfterReopen?.collectionOwnersCompletedAt).toBeUndefined();
    expect(pendingAfterReopen?.collectionAclCursor).toBeUndefined();
    expect(pendingAfterReopen?.collectionAclsScannedAt).toBeUndefined();
    expect(pendingAfterReopen?.skippedSyncDatasetIds).toBeUndefined();
    expect(pendingAfterReopen?.collectionsCompletedAt).toBeUndefined();
    // 确认 $unset 后原文档仍保持 collectionsCompletedAt: null 以便继续命中 fg_tmlt_team_target，且仍可正常继续阶段 1 推进
    expect(
      await repo.existsPendingCollectionTarget({ teamId: reopenTeam, targetTmbId: reopenTarget })
    ).toBe(true);
    expect(
      await repo.advanceProgress({
        id: pendingTask._id,
        teamId: reopenTeam,
        runId: 'run-reopen-pending',
        leaseMs: 60_000,
        stage: 'collectionOwners',
        expectedOwnerCursor: null,
        markOwnersCompleted: true
      })
    ).toBe(true);
    // 已完成、已隔离、跨团队任务均未受影响
    expect(
      (await repo.findById({ id: completedTaskForReopen._id, teamId: reopenTeam }))
        ?.collectionsCompletedAt
    ).toBeInstanceOf(Date);
    expect(
      (await repo.findById({ id: isolatedTaskForReopen._id, teamId: reopenTeam }))?.isolatedAt
    ).toBeInstanceOf(Date);
    expect(
      (await repo.findById({ id: otherTeamTask._id, teamId: otherTeam }))
        ?.collectionOwnersCompletedAt
    ).toBeInstanceOf(Date);
  });

  it('supports listActiveTmbIdsByTeamAndIds, deleteByTeam, and keyset iteratePendingTasks across 3+ identical createTime boundaries and null/missing createTime', async () => {
    const teamA = createEntityId();
    const teamB = createEntityId();
    const baseMs = Date.now() - 10 * 60_000;
    const sameTs = new Date(baseMs);
    const tmbIdsA = Array.from({ length: 6 }, () => createEntityId());
    const targetA = createEntityId();

    const createdA = [];
    for (let i = 0; i < tmbIdsA.length; i++) {
      // 前 4 条共享完全相同的 createTime，batchSize=2 时强制跨页边界验证 (createTime, _id) 不漏项不重复。
      const ts = i < 4 ? sameTs : new Date(baseMs + i * 1000);
      createdA.push(
        await repo.create({
          data: { teamId: teamA, tmbId: tmbIdsA[i], targetTmbId: targetA, createTime: ts }
        })
      );
    }

    // 额外插入缺失 createTime 与显式 null createTime 的历史文档，确认补偿扫描与 ReadSchema 对齐。
    const missingCreateTimeId = new Types.ObjectId();
    const nullCreateTimeId = new Types.ObjectId();
    await getTaskModel().collection.insertMany([
      {
        _id: missingCreateTimeId,
        teamId: new Types.ObjectId(teamB),
        tmbId: new Types.ObjectId(createEntityId()),
        targetTmbId: new Types.ObjectId(createEntityId()),
        effectiveTargetTmbId: new Types.ObjectId(createEntityId()),
        updateTime: new Date()
      },
      {
        _id: nullCreateTimeId,
        teamId: new Types.ObjectId(teamB),
        tmbId: new Types.ObjectId(createEntityId()),
        targetTmbId: new Types.ObjectId(createEntityId()),
        effectiveTargetTmbId: new Types.ObjectId(createEntityId()),
        createTime: null,
        updateTime: new Date()
      }
    ]);

    const freshTask = await repo.create({
      data: {
        teamId: teamB,
        tmbId: createEntityId(),
        targetTmbId: createEntityId(),
        createTime: new Date(Date.now() + 60_000)
      }
    });

    const active = await repo.listActiveTmbIdsByTeamAndIds({
      teamId: teamA,
      tmbIds: [tmbIdsA[0].toUpperCase(), tmbIdsA[3], createEntityId(), 'invalid-id']
    });
    expect(active.sort()).toEqual([tmbIdsA[0], tmbIdsA[3]].sort());
    expect(await repo.listActiveTmbIdsByTeamAndIds({ teamId: teamA, tmbIds: [] })).toEqual([]);

    const iterated: string[] = [];
    for await (const item of repo.iteratePendingTasks({
      beforeCreateTime: new Date(Date.now() - 60_000),
      batchSize: 2
    })) {
      iterated.push(item._id);
    }
    const expectedIds = [
      ...createdA.map((t) => t._id),
      missingCreateTimeId.toHexString(),
      nullCreateTimeId.toHexString()
    ];
    expect(iterated).toHaveLength(expectedIds.length);
    expect(new Set(iterated)).toEqual(new Set(expectedIds));
    expect(iterated).not.toContain(freshTask._id);

    expect(await repo.deleteByTeam({ teamId: teamA })).toBe(6);
    expect(await repo.existsByTeamAndTmb({ teamId: teamA, tmbId: tmbIdsA[0] })).toBe(false);
    expect(await repo.findById({ id: freshTask._id, teamId: teamB })).not.toBeNull();
  });

  it('proves index completeness and explain(executionStats) across interleaved missing/null/soft-deleted rows, deep pagination, zero-hit queries, and corrupted row probes', async () => {
    const teamId = createEntityId();
    const otherTeamId = createEntityId();
    const leavingTmbId = createEntityId();
    const emptyTmbId = createEntityId();
    const targetTmbId = createEntityId();
    const otherTmbId = createEntityId();
    const datasetId = createEntityId();

    // 1. 验证 team_member_leave_tasks 三个索引（含零命中、首页与深分页 explain）。
    const baseTime = new Date(Date.now() - 5 * 60_000);
    const seededTasks = [];
    for (let i = 0; i < 40; i++) {
      seededTasks.push(
        await repo.create({
          data: {
            teamId: i < 20 ? teamId : otherTeamId,
            tmbId: i === 0 ? leavingTmbId : createEntityId(),
            targetTmbId: i < 5 ? targetTmbId : createEntityId(),
            createTime: new Date(baseTime.getTime() + i * 1000)
          }
        })
      );
    }

    const taskModel = getTaskModel();

    const tmbExplain = await captureAndExplainMongoQuery({
      model: taskModel,
      method: 'findOne',
      run: () => repo.existsByTeamAndTmb({ teamId, tmbId: leavingTmbId })
    });
    expect(tmbExplain.explain.hasCollscan).toBe(false);
    expect(tmbExplain.explain.hasSort).toBe(false);
    expect(tmbExplain.explain.usesIndex('fg_tmlt_team_tmb')).toBe(true);

    const targetExplain = await captureAndExplainMongoQuery({
      model: taskModel,
      method: 'findOne',
      run: () => repo.existsPendingCollectionTarget({ teamId, targetTmbId })
    });
    expect(targetExplain.explain.hasCollscan).toBe(false);
    expect(targetExplain.explain.hasSort).toBe(false);
    expect(targetExplain.explain.usesIndex('fg_tmlt_team_target')).toBe(true);

    // 对照验证 fg_tmlt_team_target 部分索引（partialFilterExpression: { collectionsCompletedAt: null }）：
    // - repo.create 显式写入 collectionsCompletedAt: null，命中部分索引且返回 true；
    // - collectionsCompletedAt 为 Date（已完成）时被部分索引排除，零键扫描返回 false；
    // - 缺失 collectionsCompletedAt 字段的裸文档在 MongoDB 部分索引上不入索引（验证 create 显式写 null 不变量）。
    const completedTargetId = createEntityId();
    const completedTask = await repo.create({
      data: { teamId, tmbId: createEntityId(), targetTmbId: completedTargetId }
    });
    await taskModel.collection.updateOne(
      { _id: new Types.ObjectId(completedTask._id) },
      { $set: { collectionsCompletedAt: new Date() } }
    );
    let completedTargetHit = true;
    const completedTargetExplain = await captureAndExplainMongoQuery({
      model: taskModel,
      method: 'findOne',
      run: async () => {
        completedTargetHit = await repo.existsPendingCollectionTarget({
          teamId,
          targetTmbId: completedTargetId
        });
      }
    });
    expect(completedTargetHit).toBe(false);
    expect(completedTargetExplain.explain.hasCollscan).toBe(false);
    expect(completedTargetExplain.explain.usesIndex('fg_tmlt_team_target')).toBe(true);
    expect(completedTargetExplain.explain.explain.executionStats.totalKeysExamined).toBe(0);

    const missingFieldTargetId = createEntityId();
    await taskModel.collection.insertOne({
      _id: new Types.ObjectId(),
      teamId: new Types.ObjectId(teamId),
      tmbId: new Types.ObjectId(createEntityId()),
      targetTmbId: new Types.ObjectId(missingFieldTargetId),
      effectiveTargetTmbId: new Types.ObjectId(missingFieldTargetId),
      createTime: new Date(),
      updateTime: new Date()
    });
    // MongoDB 8 部分索引 partialFilterExpression: { collectionsCompletedAt: null } 同时收录显式 null 与缺失该字段的文档；
    // 验证 repo.create 显式写 null，且历史缺失该字段的文档同样命中 fg_tmlt_team_target 并被保护。
    const createdRawDoc = await taskModel.collection.findOne({
      _id: new Types.ObjectId(seededTasks[0]._id)
    });
    expect(createdRawDoc?.collectionsCompletedAt).toBeNull();
    let missingFieldTargetHit = false;
    const missingFieldExplain = await captureAndExplainMongoQuery({
      model: taskModel,
      method: 'findOne',
      run: async () => {
        missingFieldTargetHit = await repo.existsPendingCollectionTarget({
          teamId,
          targetTmbId: missingFieldTargetId
        });
      }
    });
    expect(missingFieldExplain.explain.hasCollscan).toBe(false);
    expect(missingFieldExplain.explain.usesIndex('fg_tmlt_team_target')).toBe(true);
    expect(missingFieldTargetHit).toBe(true);

    let zeroHitTargetResult = true;
    const zeroHitTargetExplain = await captureAndExplainMongoQuery({
      model: taskModel,
      method: 'findOne',
      run: async () => {
        zeroHitTargetResult = await repo.existsPendingCollectionTarget({
          teamId,
          targetTmbId: emptyTmbId
        });
      }
    });
    expect(zeroHitTargetResult).toBe(false);
    expect(zeroHitTargetExplain.explain.hasCollscan).toBe(false);
    expect(zeroHitTargetExplain.explain.usesIndex('fg_tmlt_team_target')).toBe(true);
    expect(zeroHitTargetExplain.explain.explain.executionStats.totalKeysExamined).toBe(0);

    const pendingFirstPageExplain = inspectMongoExplainResult(
      await taskModel
        .find(
          {
            isolatedAt: null,
            $or: [{ createTime: null }, { createTime: { $lte: new Date() } }]
          },
          { _id: 1, teamId: 1, createTime: 1 }
        )
        .sort({ createTime: 1, _id: 1 })
        .limit(10)
        .explain('executionStats')
    );
    expect(pendingFirstPageExplain.hasCollscan).toBe(false);
    expect(pendingFirstPageExplain.hasSort).toBe(false);
    expect(pendingFirstPageExplain.usesIndex('fg_tmlt_create_id')).toBe(true);

    const cursorTask = seededTasks[10];
    const pendingDeepPageExplain = inspectMongoExplainResult(
      await taskModel
        .find(
          {
            isolatedAt: null,
            $or: [
              {
                createTime: cursorTask.createTime,
                _id: { $gt: new Types.ObjectId(cursorTask._id) }
              },
              { createTime: { $gt: cursorTask.createTime, $lte: new Date() } }
            ]
          },
          { _id: 1, teamId: 1, createTime: 1 }
        )
        .sort({ createTime: 1, _id: 1 })
        .limit(10)
        .explain('executionStats')
    );
    expect(pendingDeepPageExplain.hasCollscan).toBe(false);
    expect(pendingDeepPageExplain.hasSort).toBe(false);
    expect(pendingDeepPageExplain.usesIndex('fg_tmlt_create_id')).toBe(true);

    // 验证 reopenPendingCollectionsForTeam 过滤谓词命中团队索引零 COLLSCAN
    const reopenFilterExplain = inspectMongoExplainResult(
      await taskModel
        .find(
          {
            teamId: new Types.ObjectId(teamId),
            collectionsCompletedAt: null,
            isolatedAt: null
          },
          { _id: 1 }
        )
        .explain('executionStats')
    );
    expect(reopenFilterExplain.hasCollscan).toBe(false);
    expect(
      reopenFilterExplain.usesIndex('fg_tmlt_team_tmb') ||
        reopenFilterExplain.usesIndex('fg_tmlt_team_target')
    ).toBe(true);

    // 2. 交错插入 missing deleteTime、显式 deleteTime: null 与 Date 软删（每 1 条有效夹杂 4 条软删），
    //    真实逐页扫描完所有页，严格校验返回 ID 集合与全表过滤完全一致（零假阳性）。
    const activeColIds: string[] = [];
    const colDocs: Record<string, unknown>[] = [];
    for (let i = 0; i < 30; i++) {
      // 交错插入 4 条软删在每条有效集合之前
      for (let d = 0; d < 4; d++) {
        colDocs.push({
          _id: new Types.ObjectId(),
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(leavingTmbId),
          datasetId: new Types.ObjectId(datasetId),
          type: DatasetCollectionTypeEnum.virtual,
          name: `deleted-${i}-${d}`,
          nameSortKey: `deleted-${i}-${d}`,
          deleteTime: new Date()
        });
      }
      const id = new Types.ObjectId();
      activeColIds.push(id.toHexString());
      colDocs.push({
        _id: id,
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(leavingTmbId),
        datasetId: new Types.ObjectId(datasetId),
        type: DatasetCollectionTypeEnum.virtual,
        name: `active-${i}`,
        nameSortKey: `active-${i}`,
        ...(i % 2 === 0 ? { deleteTime: null } : {})
      });
    }
    for (let i = 0; i < 30; i++) {
      colDocs.push({
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(otherTmbId),
        datasetId: new Types.ObjectId(datasetId),
        type: DatasetCollectionTypeEnum.virtual,
        name: `other-${i}`,
        nameSortKey: `other-${i}`
      });
    }
    await getDatasetColModel().collection.insertMany(colDocs);
    activeColIds.sort();

    // 全表对照基线：原生 collection 扫描结果应精确等于 activeColIds（同时覆盖 15 条 missing + 15 条 null）
    const fullScanIds = (
      await getDatasetColModel()
        .collection.find(
          {
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(leavingTmbId),
            deleteTime: null
          },
          { projection: { _id: 1 } }
        )
        .hint({ $natural: 1 })
        .toArray()
    )
      .map((doc) => doc._id.toHexString())
      .sort();
    expect(fullScanIds).toEqual(activeColIds);

    // 通过真实仓储分页逐页读完并捕获首页与深页的真实执行计划
    const pagedColIds: string[] = [];
    let colCursor: string | undefined;
    let pageIndex = 0;
    while (true) {
      let colPage!: Awaited<ReturnType<typeof collectionRepo.listOwnedIdAndDatasetPage>>;
      const captured = await captureAndExplainMongoQuery({
        model: getDatasetColModel(),
        method: 'find',
        run: async () => {
          colPage = await collectionRepo.listOwnedIdAndDatasetPage({
            teamId,
            tmbId: leavingTmbId,
            ...(colCursor !== undefined ? { afterId: colCursor } : {}),
            limit: 10
          });
        }
      });
      expect(captured.explain.hasCollscan).toBe(false);
      expect(captured.explain.hasSort).toBe(false);
      expect(captured.explain.usesIndex('fg_dataset_col_team_tmb_id')).toBe(true);
      // 同步用真实分页 limit(11) 验证单页 executionStats（captureAndExplainMongoQuery 自身不透传 limit）
      expect(captured.sort).toEqual({ _id: 1 });
      const boundedExplain = inspectMongoExplainResult(
        await getDatasetColModel()
          .find(captured.filter, { _id: 1, datasetId: 1 })
          .sort({ _id: 1 })
          .limit(11)
          .explain('executionStats')
      );
      expect(boundedExplain.hasCollscan).toBe(false);
      expect(boundedExplain.hasSort).toBe(false);
      expect(boundedExplain.usesIndex('fg_dataset_col_team_tmb_id')).toBe(true);
      const stats = boundedExplain.explain.executionStats;
      if (pageIndex === 0) {
        expect(stats.nReturned).toBe(11);
        expect(stats.totalKeysExamined).toBeLessThanOrEqual(11);
        expect(stats.totalDocsExamined).toBeLessThanOrEqual(11);
      } else if (pageIndex === 1) {
        expect(stats.nReturned).toBe(11);
        expect(stats.totalKeysExamined).toBeLessThanOrEqual(11);
        expect(stats.totalDocsExamined).toBeLessThanOrEqual(11);
      } else {
        expect(stats.nReturned).toBe(10);
        expect(stats.totalKeysExamined).toBeLessThanOrEqual(10);
        expect(stats.totalDocsExamined).toBeLessThanOrEqual(10);
      }
      expect(colPage.corruptedRowIds ?? []).toEqual([]);
      expect(colPage.cursorCorrupted ?? false).toBe(false);
      pagedColIds.push(...colPage.items.map((item) => item._id));
      colCursor = colPage.nextCursor;
      pageIndex += 1;
      if (!colCursor) break;
    }
    expect(pagedColIds).toEqual(activeColIds);

    // 零命中集合查询
    let zeroHitColPage!: Awaited<ReturnType<typeof collectionRepo.listOwnedIdAndDatasetPage>>;
    const zeroHitColExplain = await captureAndExplainMongoQuery({
      model: getDatasetColModel(),
      method: 'find',
      run: async () => {
        zeroHitColPage = await collectionRepo.listOwnedIdAndDatasetPage({
          teamId,
          tmbId: emptyTmbId,
          limit: 10
        });
      }
    });
    expect(zeroHitColPage.items).toEqual([]);
    expect(zeroHitColExplain.explain.hasCollscan).toBe(false);
    expect(zeroHitColExplain.explain.usesIndex('fg_dataset_col_team_tmb_id')).toBe(true);
    expect(zeroHitColExplain.explain.explain.executionStats.totalKeysExamined).toBe(0);

    // 3. 验证 resource_permissions 部分索引 fg_rp_collection_tmb_page 真实逐页完整性、深页 stats 与零命中
    const expectedRpIds: string[] = [];
    const rpDocs: Record<string, unknown>[] = [];
    for (let i = 0; i < 25; i++) {
      const rpId = new Types.ObjectId();
      expectedRpIds.push(rpId.toHexString());
      rpDocs.push({
        _id: rpId,
        teamId: new Types.ObjectId(teamId),
        resourceType: PerResourceTypeEnum.collection,
        tmbId: new Types.ObjectId(leavingTmbId),
        resourceId: new Types.ObjectId(),
        permission: ReadRoleVal
      });
      rpDocs.push({
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamId),
        resourceType: PerResourceTypeEnum.app,
        tmbId: new Types.ObjectId(leavingTmbId),
        resourceId: new Types.ObjectId(),
        permission: ReadRoleVal
      });
      rpDocs.push({
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamId),
        resourceType: PerResourceTypeEnum.collection,
        groupId: new Types.ObjectId(),
        resourceId: new Types.ObjectId(),
        permission: ReadRoleVal
      });
    }
    await getResourcePermModel().collection.insertMany(rpDocs);
    expectedRpIds.sort();

    const pagedRpIds: string[] = [];
    let rpCursor: string | undefined;
    let rpPageIndex = 0;
    while (true) {
      let rpPage!: Awaited<ReturnType<typeof permRepo.findCollaboratorResourcePage>>;
      const captured = await captureAndExplainMongoQuery({
        model: getResourcePermModel(),
        method: 'find',
        run: async () => {
          rpPage = await permRepo.findCollaboratorResourcePage({
            teamId,
            collaborator: { tmbId: leavingTmbId },
            resourceType: PerResourceTypeEnum.collection,
            ...(rpCursor !== undefined ? { afterId: rpCursor } : {}),
            limit: 10
          });
        }
      });
      expect(captured.explain.hasCollscan).toBe(false);
      expect(captured.explain.hasSort).toBe(false);
      expect(captured.explain.usesIndex('fg_rp_collection_tmb_page')).toBe(true);
      expect(captured.sort).toEqual({ _id: 1 });
      const boundedRpExplain = inspectMongoExplainResult(
        await getResourcePermModel()
          .find(captured.filter, { _id: 1, resourceId: 1 })
          .sort({ _id: 1 })
          .limit(11)
          .explain('executionStats')
      );
      expect(boundedRpExplain.hasCollscan).toBe(false);
      expect(boundedRpExplain.hasSort).toBe(false);
      expect(boundedRpExplain.usesIndex('fg_rp_collection_tmb_page')).toBe(true);
      const stats = boundedRpExplain.explain.executionStats;
      if (rpPageIndex < 2) {
        expect(stats.nReturned).toBe(11);
        expect(stats.totalKeysExamined).toBeLessThanOrEqual(11);
        expect(stats.totalDocsExamined).toBeLessThanOrEqual(11);
      } else {
        expect(stats.nReturned).toBe(5);
        expect(stats.totalKeysExamined).toBeLessThanOrEqual(5);
        expect(stats.totalDocsExamined).toBeLessThanOrEqual(5);
      }
      pagedRpIds.push(...rpPage.items.map((item) => item.id));
      rpCursor = rpPage.nextCursor;
      rpPageIndex += 1;
      if (!rpCursor) break;
    }
    expect(pagedRpIds).toEqual(expectedRpIds);

    // 零命中集合 ACL 查询验证 fg_rp_collection_tmb_page 零键扫描
    let zeroHitRpPage!: Awaited<ReturnType<typeof permRepo.findCollaboratorResourcePage>>;
    const zeroHitRpExplain = await captureAndExplainMongoQuery({
      model: getResourcePermModel(),
      method: 'find',
      run: async () => {
        zeroHitRpPage = await permRepo.findCollaboratorResourcePage({
          teamId,
          collaborator: { tmbId: emptyTmbId },
          resourceType: PerResourceTypeEnum.collection,
          limit: 10
        });
      }
    });
    expect(zeroHitRpPage.items).toEqual([]);
    expect(zeroHitRpExplain.explain.hasCollscan).toBe(false);
    expect(zeroHitRpExplain.explain.hasSort).toBe(false);
    expect(zeroHitRpExplain.explain.usesIndex('fg_rp_collection_tmb_page')).toBe(true);
    expect(zeroHitRpExplain.explain.explain.executionStats.totalKeysExamined).toBe(0);

    // 4. 验证窄投影 existsOwnedByMember / existsCollectionCollaboratorAcl 与严格分页能准确捕获坏行
    const corruptedTmbId = createEntityId();
    const badColId = new Types.ObjectId();
    await getDatasetColModel().collection.insertOne({
      _id: badColId,
      teamId: new Types.ObjectId(teamId),
      tmbId: new Types.ObjectId(corruptedTmbId),
      type: DatasetCollectionTypeEnum.virtual,
      name: 'missing-dataset-id',
      nameSortKey: 'missing-dataset-id'
    });
    expect(await collectionRepo.existsOwnedByMember?.({ teamId, tmbId: corruptedTmbId })).toBe(
      true
    );
    const badColPage = await collectionRepo.listOwnedIdAndDatasetPage({
      teamId,
      tmbId: corruptedTmbId,
      limit: 10
    });
    expect(badColPage.rawPageCount).toBe(1);
    expect(badColPage.items).toEqual([]);
    expect(badColPage.corruptedRowIds).toEqual([badColId.toHexString()]);

    const badRpTmbId = createEntityId();
    const badRpId = new Types.ObjectId();
    await getResourcePermModel().collection.insertOne({
      _id: badRpId,
      teamId: new Types.ObjectId(teamId),
      resourceType: PerResourceTypeEnum.collection,
      tmbId: new Types.ObjectId(badRpTmbId),
      resourceId: 'not-an-objectid',
      permission: ReadRoleVal
    });
    expect(await permRepo.existsCollectionCollaboratorAcl?.({ teamId, tmbId: badRpTmbId })).toBe(
      true
    );
    const badRpPage = await permRepo.findCollaboratorResourcePage({
      teamId,
      collaborator: { tmbId: badRpTmbId },
      resourceType: PerResourceTypeEnum.collection,
      limit: 10
    });
    expect(badRpPage.rawPageCount).toBe(1);
    expect(badRpPage.items).toEqual([]);
    expect(badRpPage.corruptedRowIds).toEqual([badRpId.toHexString()]);

    expect(TeamMemberLeaveTaskCollectionName).toBe('team_member_leave_tasks');
    expect(DatasetColCollectionName).toBe('dataset_collections');
    expect(ResourcePermissionCollectionName).toBe('resource_permissions');
  });
});
