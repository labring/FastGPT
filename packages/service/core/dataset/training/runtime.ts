import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError, DbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import {
  DatasetRepoToken,
  DatasetTrainingCommitLockRepoToken
} from '@fastgpt/dal/db/repos/dataset/repo';
import {
  DatasetCollectionRepoToken,
  DatasetCollectionTrainingOrchestrationRepoToken
} from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import { DatasetQaTrainingRepoToken } from '@fastgpt/dal/db/repos/datasetQaTraining/repo';
import type { DatasetCollectionPausedTrainingItemDTO } from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { isDatasetTrainingPausedStatus } from '@fastgpt/global/core/dataset/training/utils';
import {
  datasetTrainingPausedStatuses,
  type DatasetCollectionTrainingPausedStatus
} from '@fastgpt/global/core/dataset/type';
import { checkDatasetIndexLimit, checkTeamAIPoints } from '../../../support/permission/teamLimit';
import { datasetQaTrainingService } from './qaService';
import {
  isPreparingDocument,
  findCollectionIdsWithRunnableDatasetIndex,
  pauseOwnedDatasetTrainingRun,
  pauseOwnedDatasetTrainingRunWithDatasetId,
  pauseTeamActiveParseTrainingRuns,
  pauseTeamDatasetTrainingCollections,
  type DatasetTrainingRun
} from './mongo/progress';
import { datasetTrainingMQService } from '@fastgpt/dal/redis/bullmq/services/datasetTraining';
import { getLogger, LogCategories } from '../../../common/logger';
import { teamPoint } from '../../../support/wallet/sub/utils';

const logger = getLogger(LogCategories.MODULE.DATASET.TRAINING);

const enqueueBatchSize = 500;

/** 投递已提交的文档工作；队列故障由周期对账补投。 */
export const enqueueDatasetTrainingBatch = async ({
  collectionIds,
  teamId
}: {
  collectionIds: string[];
  teamId: string;
}): Promise<void> => {
  if (!collectionIds.length) return;
  try {
    for (let offset = 0; offset < collectionIds.length; offset += enqueueBatchSize) {
      await datasetTrainingMQService.enqueueBatch(
        collectionIds.slice(offset, offset + enqueueBatchSize)
      );
    }
  } catch (error) {
    logger.error('Failed to enqueue committed document training', {
      teamId,
      collectionCount: collectionIds.length,
      error
    });
  }
};

type TrainingScope = { teamId: string; datasetId: string; collectionId: string };

/** 数据手工编辑或删除前写集合轮次，使操作和 Worker 提交、追加共享冲突检测。 */
export const touchDatasetTrainingRound = async (
  { collectionId, teamId, datasetId }: TrainingScope,
  tx?: DbSession
) =>
  injectRepo(DatasetCollectionRepoToken).touchTrainingRound({
    teamId: String(teamId),
    datasetId: String(datasetId),
    collectionId: String(collectionId),
    tx
  });

/** 手工写事务已锁住轮次时收尾，后续追加即刻开启新账单。 */
export const settleDatasetTrainingRoundAfterWrite = async (
  { teamId, datasetId, collectionId }: TrainingScope,
  tx?: DbSession
): Promise<boolean> => {
  // 调用方也会传入完整分块，只能用文档范围查询余下工作。
  const scope = { teamId, datasetId, collectionId };
  if (!tx) {
    return runInTransaction(
      async (tx) => {
        return (
          (await touchDatasetTrainingRound(scope, tx)) &&
          (await settleDatasetTrainingRoundAfterWrite(scope, tx))
        );
      },
      {
        repos: [DatasetCollectionRepoToken, DatasetDataRepoToken, DatasetQaTrainingRepoToken]
      }
    );
  }
  if (
    await datasetQaTrainingService.exists({
      teamId: String(teamId),
      datasetId: String(datasetId),
      collectionId: String(collectionId),
      tx
    })
  ) {
    return false;
  }
  // 历史重建失败也属于未处理项，等待重试或删除时保留本轮账单。
  if (
    await injectRepo(DatasetDataRepoToken).existsTrainingWork({
      teamId: String(teamId),
      datasetId: String(datasetId),
      collectionId: String(collectionId),
      mode: 'allTraining',
      tx
    })
  ) {
    return false;
  }
  return injectRepo(DatasetCollectionRepoToken).unsetTrainingIfNoParse({
    teamId: String(teamId),
    datasetId: String(datasetId),
    collectionId: String(collectionId),
    tx
  });
};

const pauseTeamMongoPageSize = 1000;
const pauseTeamPageSize = 500;
const resumeTeamPageSize = 500;

/** 内部回滚信号：执行权 CAS 或源库存活校验失败时中止暂停决定事务，不向调用方抛出。 */
class PauseOwnershipLostError extends Error {}

/** 内部回滚信号：分页写入前决定已被恢复或替换，回滚本页集合写入。 */
class PauseDecisionSupersededError extends Error {}

/** 内部回滚信号：恢复页未命中任何集合或团队版本已变化时回滚本页写入（含首次门禁行）。 */
class ResumePageRollbackError extends Error {}

/**
 * 在单页短事务内复核团队暂停决定仍为本次 `{ status, pausedAt, version }`，再原地暂停本页可暂停集合，
 * 并在同一事务内对团队决定记录做条件写争用（`touchTeamTrainingPause`），确保与恢复终止/新暂停替换串行化。
 * 若决定已被新暂停覆盖或恢复流程清除，回滚本页集合并返回 false 以停止后续批次。
 */
const pauseTeamTrainingPage = async ({
  teamId,
  collectionIds,
  status,
  pausedAt,
  version
}: {
  teamId: string;
  collectionIds: string[];
  status: DatasetCollectionTrainingPausedStatus;
  pausedAt: Date;
  version: number;
}): Promise<boolean> => {
  const bounded = injectRepo(DatasetCollectionTrainingOrchestrationRepoToken).bounded;
  if (!bounded) {
    return false;
  }
  try {
    return await runInTransaction(
      async (tx) => {
        const current = await bounded.findTeamTrainingPause({ teamId, tx });
        if (
          !current ||
          current.status !== status ||
          current.pausedAt.getTime() !== pausedAt.getTime() ||
          current.version !== version
        ) {
          return false;
        }
        if (collectionIds.length > 0) {
          await bounded.pauseTeamTrainingCollectionsForOrchestration({
            teamId,
            collectionIds,
            status,
            pausedAt,
            tx
          });
        }
        // 条件写同一决定记录；若恢复已清除或新暂停已替换本轮决定，抛错回滚本页集合写入。
        const stillCurrent = await bounded.touchTeamTrainingPause({
          teamId,
          status,
          pausedAt,
          version,
          tx
        });
        if (!stillCurrent) {
          throw new PauseDecisionSupersededError();
        }
        return true;
      },
      { repos: [DatasetCollectionRepoToken] }
    );
  } catch (error) {
    if (error instanceof PauseDecisionSupersededError) return false;
    throw error;
  }
};

/**
 * 按稳定 `_id` 游标分页、逐批提交暂停团队内仍有可执行工作的活跃集合。
 * - 待解析（未提交 parseRunId）集合直接原地暂停，不拉入额外查询；
 * - 其余活跃集合按知识库筛选可执行 QA/分块后暂停，不误停纯失败集合；
 * - 每页处理前复核暂停决定仍在，全部页处理完后按 `status + pausedAt` 精确清理决定。
 * 过程可中断：团队知识库上的暂停决定会保留，由恢复任务从剩余活跃集合续跑。
 */
export const drainTeamTrainingPause = async ({
  teamId,
  status,
  pausedAt,
  version,
  assertValid
}: {
  teamId: string;
  status: DatasetCollectionTrainingPausedStatus;
  pausedAt: Date;
  version: number;
  assertValid?: () => void;
}): Promise<boolean> => {
  const collectionOrchestration = injectRepo(
    DatasetCollectionTrainingOrchestrationRepoToken
  ).bounded;
  if (!collectionOrchestration) {
    return true;
  }
  const normalizedTeamId = String(teamId);

  let afterId: string | undefined;
  for (;;) {
    assertValid?.();
    const { items, nextCursor } =
      await collectionOrchestration.listActiveTeamTrainingPageForOrchestration({
        teamId: normalizedTeamId,
        ...(afterId !== undefined ? { afterId } : {}),
        limit: pauseTeamPageSize
      });
    if (items.length > 0) {
      const pausableIds: string[] = [];
      const byDataset = new Map<string, string[]>();
      for (const { collectionId, datasetId, parseActive } of items) {
        if (parseActive) {
          pausableIds.push(collectionId);
          continue;
        }
        const list = byDataset.get(datasetId);
        if (list) {
          list.push(collectionId);
        } else {
          byDataset.set(datasetId, [collectionId]);
        }
      }

      for (const [datasetId, candidateIds] of byDataset) {
        const qaCounts = await datasetQaTrainingService.countByCollections({
          teamId: normalizedTeamId,
          datasetId,
          collectionIds: candidateIds
        });
        const qaRunnableIds = new Set(
          qaCounts.filter(({ activeCount }) => activeCount > 0).map(({ _id }) => String(_id))
        );
        const remainingIds: string[] = [];
        for (const collectionId of candidateIds) {
          if (qaRunnableIds.has(collectionId)) {
            pausableIds.push(collectionId);
          } else {
            remainingIds.push(collectionId);
          }
        }
        if (remainingIds.length === 0) continue;

        const indexRunnableIds = await findCollectionIdsWithRunnableDatasetIndex({
          teamId: normalizedTeamId,
          datasetId,
          collectionIds: remainingIds
        });
        pausableIds.push(...indexRunnableIds);
      }

      if (
        !(await pauseTeamTrainingPage({
          teamId: normalizedTeamId,
          collectionIds: pausableIds,
          status,
          pausedAt,
          version
        }))
      ) {
        return false;
      }
    }

    if (!nextCursor) break;
    afterId = nextCursor;
  }

  await runInTransaction(
    async (tx) => {
      await collectionOrchestration.clearTrainingPause({
        teamId: normalizedTeamId,
        status,
        pausedAt,
        version,
        tx
      });
    },
    { repos: [DatasetCollectionRepoToken] }
  );
  return true;
};

/**
 * MongoDB 基线路径：在同一事务内先校验当前执行权，再按稳定 _id 游标逐页暂停同团队仍有可执行工作的活跃集合。
 * 保持与 `origin/main` 行为 1:1 一致，零新建 MongoDB 集合或索引。
 */
const pauseTeamDatasetTrainingRunsMongo = async (
  {
    teamId,
    run,
    status = 'paused_unpaid'
  }: {
    teamId: string;
    run: DatasetTrainingRun;
    status?: DatasetCollectionTrainingPausedStatus;
  },
  tx?: DbSession
): Promise<boolean> => {
  if (!tx) {
    return runInTransaction(
      (sessionTx) => pauseTeamDatasetTrainingRunsMongo({ teamId, run, status }, sessionTx),
      { repos: [DatasetCollectionRepoToken, DatasetDataRepoToken, DatasetQaTrainingRepoToken] }
    );
  }
  const pausedAt = new Date();
  if (!(await pauseOwnedDatasetTrainingRun({ teamId, run, status, pausedAt }, tx))) {
    return false;
  }

  // 待解析集合直接按条件在数据库侧原地暂停，无需拉入 Worker 内存。
  await pauseTeamActiveParseTrainingRuns({ teamId, status, pausedAt }, tx);

  // 其余活跃集合按稳定 _id 游标逐页筛选可执行 QA/分块并立即更新释放，保证内存有界且不误停纯失败集合。
  let afterId: string | undefined;
  for (;;) {
    const { items: page, nextCursor } = await injectRepo(
      DatasetCollectionRepoToken
    ).listActiveTeamTrainingPage({
      teamId: String(teamId),
      ...(afterId !== undefined ? { afterId: String(afterId) } : {}),
      limit: pauseTeamMongoPageSize,
      tx
    });
    if (page.length > 0) {
      const byDataset = new Map<string, string[]>();
      for (const { collectionId, datasetId } of page) {
        const list = byDataset.get(datasetId);
        if (list) {
          list.push(collectionId);
        } else {
          byDataset.set(datasetId, [collectionId]);
        }
      }

      const pausableIds: string[] = [];
      // 同一 Mongo ClientSession 事务内必须串行查询，避免事务号冲突。
      for (const [datasetId, candidateIds] of byDataset) {
        const qaCounts = await datasetQaTrainingService.countByCollections({
          teamId,
          datasetId,
          collectionIds: candidateIds,
          tx
        });
        const qaRunnableIds = new Set(
          qaCounts.filter(({ activeCount }) => activeCount > 0).map(({ _id }) => String(_id))
        );
        const remainingIds: string[] = [];
        for (const collectionId of candidateIds) {
          if (qaRunnableIds.has(collectionId)) {
            pausableIds.push(collectionId);
          } else {
            remainingIds.push(collectionId);
          }
        }
        if (remainingIds.length === 0) continue;

        const indexRunnableIds = await findCollectionIdsWithRunnableDatasetIndex(
          { teamId, datasetId, collectionIds: remainingIds },
          tx
        );
        pausableIds.push(...indexRunnableIds);
      }

      await pauseTeamDatasetTrainingCollections(
        { teamId, collectionIds: pausableIds, status, pausedAt },
        tx
      );
    }

    if (!nextCursor) break;
    afterId = nextCursor;
  }

  return true;
};

/**
 * 团队额度不足时暂停同团队可执行训练：
 * - MongoDB 方言沿用 `origin/main` 单事务基线；
 * - OceanBase 方言用短事务原子登记 `dataset_training_pauses` 决定并 CAS 暂停当前触发集合，提交后按页分批暂停其余活跃集合。
 */
export const pauseTeamDatasetTrainingRuns = async (
  {
    teamId,
    run,
    status = 'paused_unpaid'
  }: {
    teamId: string;
    run: DatasetTrainingRun;
    status?: DatasetCollectionTrainingPausedStatus;
  },
  tx?: DbSession
): Promise<boolean> => {
  const collectionOrchestration = injectRepo(
    DatasetCollectionTrainingOrchestrationRepoToken
  ).bounded;
  if (!collectionOrchestration) {
    return pauseTeamDatasetTrainingRunsMongo({ teamId, run, status }, tx);
  }
  if (tx) {
    throw new DbConfigurationError(
      'OceanBase pauseTeamDatasetTrainingRuns manages bounded per-page transactions and cannot run inside an outer transaction'
    );
  }
  const normalizedTeamId = String(teamId);
  const pausedAt = new Date();
  const targetDatasetId = await injectRepo(DatasetCollectionRepoToken).findDatasetIdById({
    teamId: normalizedTeamId,
    collectionId: String(run.collectionId),
    useReadReplica: false
  });
  if (!targetDatasetId) {
    return false;
  }
  const commitLock = injectRepo(DatasetTrainingCommitLockRepoToken).lock;
  if (!commitLock) {
    throw new DbConfigurationError(
      'OceanBase dataset commit lock is unavailable for bounded pause orchestration'
    );
  }
  let decision: Awaited<ReturnType<typeof collectionOrchestration.setTeamTrainingPause>>;
  try {
    decision = await runInTransaction(
      async (activeTx) => {
        // 全局统一锁序：dataset -> datasetCollection -> dataset_training_pauses，避免与追加/提交反向加锁触发 1213。
        if (
          !(await commitLock.lockForTrainingCommit({
            teamId: normalizedTeamId,
            datasetId: targetDatasetId,
            tx: activeTx
          }))
        ) {
          throw new PauseOwnershipLostError();
        }
        const pausedDatasetId = await pauseOwnedDatasetTrainingRunWithDatasetId(
          { teamId: normalizedTeamId, run, status, pausedAt },
          activeTx
        );
        // 锁库后同事务复验所属知识库未变更且仍持有 runId，阻止旧 Worker 借已删除源库暂停其他活跃知识库。
        if (pausedDatasetId !== targetDatasetId) {
          throw new PauseOwnershipLostError();
        }
        const next = await collectionOrchestration.setTeamTrainingPause({
          teamId: normalizedTeamId,
          status,
          pausedAt,
          tx: activeTx
        });
        if (!next) {
          throw new PauseOwnershipLostError();
        }
        return next;
      },
      { repos: [DatasetRepoToken, DatasetCollectionRepoToken] }
    );
  } catch (error) {
    if (error instanceof PauseOwnershipLostError) return false;
    throw error;
  }

  try {
    await drainTeamTrainingPause({
      teamId: normalizedTeamId,
      status: decision.status,
      pausedAt: decision.pausedAt,
      version: decision.version
    });
  } catch (error) {
    // 写事务的未知提交已由 runInTransaction 封装为 DbTransactionOutcomeUnknownError；
    // 非事务只读 SELECT 的原始 4012 超时不应阻断已提交暂停的返回或中断后续团队恢复。
    if (error instanceof DbTransactionOutcomeUnknownError) throw error;
    // 决定已提交，保留团队决定供周期恢复任务从剩余活跃集合继续，避免阻塞当前 Worker。
    logger.error('Failed to drain team dataset training pause after decision commit', {
      teamId: normalizedTeamId,
      status: decision.status,
      error
    });
  }
  return true;
};

/** 周期恢复中断的团队暂停（仅 OceanBase 方言启用）：按 `dataset_training_pauses` 保留的决定重放未完成分页并清理决定。 */
export const recoverDatasetTrainingPauses = async (
  assertValid: () => void = () => undefined
): Promise<void> => {
  const collectionOrchestration = injectRepo(
    DatasetCollectionTrainingOrchestrationRepoToken
  ).bounded;
  if (!collectionOrchestration) {
    return;
  }
  for await (const teamId of collectionOrchestration.iterateTrainingPauseTeamIds()) {
    assertValid();
    try {
      const pause = await collectionOrchestration.findTeamTrainingPause({ teamId });
      if (!pause) continue;
      await drainTeamTrainingPause({
        teamId,
        status: pause.status,
        pausedAt: pause.pausedAt,
        version: pause.version,
        assertValid
      });
    } catch (error) {
      assertValid();
      if (error instanceof DbTransactionOutcomeUnknownError) throw error;
      logger.error('Failed to recover interrupted dataset training pause', { teamId, error });
    }
  }
};

/** 共享核额逻辑：判定待恢复暂停状态集合中哪些可立即恢复、哪些仍被额度/容量阻塞。 */
const resolveResumablePausedStatuses = async ({
  teamId,
  statuses,
  refreshBalance
}: {
  teamId: string;
  statuses: readonly DatasetCollectionTrainingPausedStatus[];
  refreshBalance: boolean;
}): Promise<{
  resumableStatuses: DatasetCollectionTrainingPausedStatus[];
  blockedStatuses: DatasetCollectionTrainingPausedStatus[];
}> => {
  const hasUnpaid = statuses.includes('paused_unpaid');
  const hasCapacity = statuses.includes('paused_capacity');
  const resumableStatuses: DatasetCollectionTrainingPausedStatus[] = [];
  const blockedStatuses: DatasetCollectionTrainingPausedStatus[] = [];

  const checkUnpaid = async () => {
    try {
      await checkTeamAIPoints(teamId, { refreshBalance });
      resumableStatuses.push('paused_unpaid');
    } catch (error) {
      if (error === TeamErrEnum.aiPointsNotEnough) {
        blockedStatuses.push('paused_unpaid');
      } else {
        throw error;
      }
    }
  };

  if (hasCapacity) {
    try {
      await checkDatasetIndexLimit({ teamId, insertLen: 1 });
      resumableStatuses.push(...statuses);
    } catch (error) {
      if (error === TeamErrEnum.aiPointsNotEnough) {
        blockedStatuses.push(...statuses);
      } else if (error === TeamErrEnum.datasetSizeNotEnough) {
        blockedStatuses.push('paused_capacity');
        if (hasUnpaid) await checkUnpaid();
      } else {
        throw error;
      }
    }
  } else if (hasUnpaid) {
    await checkUnpaid();
  }

  return { resumableStatuses, blockedStatuses };
};

/** 额度恢复后唤醒本团队暂停的工作；若仍有状态被额度阻塞，返回对应暂停状态列表。保持导出名与返回契约以兼容 Pro 支付回调。 */
export const resumeUnpaidDatasetTraining = async ({
  teamId,
  datasetId,
  collectionId,
  collectionIds,
  refreshBalance = false
}: {
  teamId: string;
  datasetId?: string;
  collectionId?: string;
  collectionIds?: string[];
  refreshBalance?: boolean;
}): Promise<void | DatasetCollectionTrainingPausedStatus[]> => {
  if (collectionIds !== undefined && collectionIds.length === 0) return;
  const normalizedTeamId = String(teamId);
  const datasetCollectionRepo = injectRepo(DatasetCollectionRepoToken);
  const pausedStatuses = [...datasetTrainingPausedStatuses];
  const baseScope = {
    teamId: normalizedTeamId,
    ...(datasetId ? { datasetId: String(datasetId) } : {}),
    ...(collectionId !== undefined
      ? { collectionId: String(collectionId) }
      : collectionIds !== undefined
        ? { collectionIds: collectionIds.map(String) }
        : {})
  };

  const collectionOrchestration = injectRepo(
    DatasetCollectionTrainingOrchestrationRepoToken
  ).bounded;
  if (!collectionOrchestration) {
    const existingStatuses = await datasetCollectionRepo.distinctPausedTrainingStatuses({
      ...baseScope,
      statuses: pausedStatuses
    });
    if (existingStatuses.length === 0) return;

    // 支付提交后清理旧的欠费缓存，Worker 领取时使用最新余额。
    if (refreshBalance) await teamPoint.clearTeamPointsCache(teamId);

    const { resumableStatuses, blockedStatuses } = await resolveResumablePausedStatuses({
      teamId,
      statuses: existingStatuses,
      refreshBalance
    });

    if (resumableStatuses.length === 0) return blockedStatuses;

    const paused = datasetCollectionRepo.iteratePausedTrainingForResume({
      ...baseScope,
      statuses: resumableStatuses
    });
    const wake: string[] = [];
    for await (const document of paused) {
      if (
        await isPreparingDocument({
          teamId: String(teamId),
          datasetId: String(document.datasetId),
          collectionId: String(document._id)
        })
      )
        continue;
      // 校验本次读取到的暂停状态与 pausedAt，避免并发重暂停后被陈旧恢复误唤醒。
      const expectedStatus = isDatasetTrainingPausedStatus(document.training?.status)
        ? document.training.status
        : undefined;
      const resumed = await datasetCollectionRepo.resumePausedTrainingCas({
        ...baseScope,
        id: String(document._id),
        expectedStatus,
        expectedPausedAt: document.training?.pausedAt
      });
      if (!resumed) continue;

      const scope = { teamId, datasetId: document.datasetId, collectionId: document._id };
      if (
        resumed.parseActive ||
        (await datasetQaTrainingService.exists({
          teamId: String(teamId),
          datasetId: String(document.datasetId),
          collectionId: String(document._id),
          status: 'active'
        })) ||
        (await injectRepo(DatasetDataRepoToken).existsTrainingWork({
          teamId: String(scope.teamId),
          datasetId: String(scope.datasetId),
          collectionId: String(scope.collectionId),
          mode: 'runnable',
          synonymEnabled: true
        }))
      ) {
        wake.push(String(document._id));
      }
    }
    await enqueueDatasetTrainingBatch({ teamId, collectionIds: wake });
    if (blockedStatuses.length > 0) return blockedStatuses;
    return;
  }

  const [existingStatuses, initialPauseState] = await Promise.all([
    datasetCollectionRepo.distinctPausedTrainingStatuses({
      ...baseScope,
      statuses: pausedStatuses
    }),
    collectionOrchestration.findTeamTrainingPauseState({ teamId: normalizedTeamId })
  ]);
  const teamPause =
    initialPauseState?.status && initialPauseState.pausedAt
      ? {
          status: initialPauseState.status,
          pausedAt: initialPauseState.pausedAt,
          version: initialPauseState.version
        }
      : undefined;
  if (existingStatuses.length === 0 && !teamPause) return;

  // 团队核额前固定持久版本：旧数据无记录时以预期 version 0 核额，但不在事务外建行；
  // 首次建行与版本校验放入首个实际恢复集合的事务，避免注销完成后重建门禁行或使用陈旧额度换版恢复。
  const expectedVersion = initialPauseState?.version ?? 0;
  let expectedRowNeedsCreate = initialPauseState === undefined;

  // 支付提交后清理旧的欠费缓存，Worker 领取时使用最新余额。
  if (refreshBalance) await teamPoint.clearTeamPointsCache(teamId);

  // 没有待恢复集合但存在持久化暂停决定时，也按当前团队额度判断是否清除决定，避免陈旧决定长期拦截提交。
  const checkStatuses = [
    ...new Set([...existingStatuses, ...(teamPause ? [teamPause.status] : [])])
  ];
  const { resumableStatuses, blockedStatuses } = await resolveResumablePausedStatuses({
    teamId,
    statuses: checkStatuses,
    refreshBalance
  });

  if (resumableStatuses.length === 0) return blockedStatuses;

  // 团队额度已恢复：先按本轮决定身份原子终止团队暂停决定，再按同一持久版本分批恢复暂停集合；
  // 分页暂停事务随后对决定记录的写争用会失败并回滚，不会把已恢复集合重新写回暂停。
  if (teamPause && resumableStatuses.includes(teamPause.status)) {
    await runInTransaction(
      (tx) =>
        collectionOrchestration.clearTrainingPause({
          teamId: normalizedTeamId,
          status: teamPause.status,
          pausedAt: teamPause.pausedAt,
          version: teamPause.version,
          tx
        }),
      { repos: [DatasetCollectionRepoToken] }
    );
    // 清除可能由并发 drain/恢复先完成（同版本保留 status 已清空）；若版本已变化或仍有活跃决定则中止，
    // 避免把新暂停下的集合恢复为 active。
    const stateAfterClear = await collectionOrchestration.findTeamTrainingPauseState({
      teamId: normalizedTeamId
    });
    if (
      !stateAfterClear ||
      stateAfterClear.version !== expectedVersion ||
      stateAfterClear.status !== undefined
    ) {
      return blockedStatuses.length > 0 ? blockedStatuses : undefined;
    }
  }

  const paused = datasetCollectionRepo.iteratePausedTrainingForResume({
    ...baseScope,
    statuses: resumableStatuses
  });
  let batch: DatasetCollectionPausedTrainingItemDTO[] = [];
  let aborted = false;

  const resumeBatch = async (): Promise<boolean> => {
    if (batch.length === 0) return true;
    const page = batch;
    batch = [];
    try {
      const committed = await runInTransaction(
        async (tx) => {
          // 与暂停批次、暂停入口和 Worker 提交保持 collection -> decision 同序加锁；按 _id 升序防跨页交叉死锁。
          const orderedPage = [...page].sort((a, b) => {
            const left = String(a._id);
            const right = String(b._id);
            return left < right ? -1 : left > right ? 1 : 0;
          });
          const resumedPage: Array<{
            document: DatasetCollectionPausedTrainingItemDTO;
            parseActive: boolean;
          }> = [];
          for (const document of orderedPage) {
            const expectedStatus = isDatasetTrainingPausedStatus(document.training?.status)
              ? document.training.status
              : undefined;
            const resumed = await datasetCollectionRepo.resumePausedTrainingCas({
              ...baseScope,
              id: String(document._id),
              expectedStatus,
              expectedPausedAt: document.training?.pausedAt,
              tx
            });
            if (resumed) {
              resumedPage.push({ document, parseActive: resumed.parseActive });
            }
          }
          // 没有成功匹配的集合时不提交首次建行；避免在已注销/已变团队上留下门禁行。
          if (expectedRowNeedsCreate && resumedPage.length === 0) {
            throw new ResumePageRollbackError();
          }
          if (expectedRowNeedsCreate) {
            // 首个实际恢复事务内条件物化门禁行（version=0）；存在活跃暂停或不同版本时整体回滚中止。
            if (
              !(await collectionOrchestration.lockTrainingGate({ teamId: normalizedTeamId, tx }))
            ) {
              throw new ResumePageRollbackError();
            }
            const gateState = await collectionOrchestration.findTeamTrainingPauseState({
              teamId: normalizedTeamId,
              tx
            });
            if (!gateState || gateState.status !== undefined || gateState.version !== 0) {
              throw new ResumePageRollbackError();
            }
          } else if (
            !(await collectionOrchestration.touchTeamTrainingPauseVersion({
              teamId: normalizedTeamId,
              version: expectedVersion,
              tx
            }))
          ) {
            throw new ResumePageRollbackError();
          }
          if (resumedPage.length > 0) {
            // 仅在本页提交后、读取下一页前完成可运行性判断与投递，避免跨页积累全队 ID。
            tx.afterCommit(async () => {
              const pageWake: string[] = [];
              for (const { document, parseActive } of resumedPage) {
                const scope = {
                  teamId,
                  datasetId: document.datasetId,
                  collectionId: document._id
                };
                if (
                  parseActive ||
                  (await datasetQaTrainingService.exists({
                    teamId: String(teamId),
                    datasetId: String(document.datasetId),
                    collectionId: String(document._id),
                    status: 'active'
                  })) ||
                  (await injectRepo(DatasetDataRepoToken).existsTrainingWork({
                    teamId: String(scope.teamId),
                    datasetId: String(scope.datasetId),
                    collectionId: String(scope.collectionId),
                    mode: 'runnable',
                    synonymEnabled: true
                  }))
                ) {
                  pageWake.push(String(document._id));
                }
              }
              await enqueueDatasetTrainingBatch({ teamId, collectionIds: pageWake });
            });
          }
          return true;
        },
        { repos: [DatasetCollectionRepoToken] }
      );
      if (committed) expectedRowNeedsCreate = false;
      return committed;
    } catch (error) {
      if (error instanceof ResumePageRollbackError) return false;
      throw error;
    }
  };

  for await (const document of paused) {
    if (
      await isPreparingDocument({
        teamId: String(teamId),
        datasetId: String(document.datasetId),
        collectionId: String(document._id)
      })
    ) {
      continue;
    }
    batch.push(document);
    if (batch.length >= resumeTeamPageSize) {
      if (!(await resumeBatch())) {
        aborted = true;
        break;
      }
    }
  }
  if (!aborted) await resumeBatch();
  if (blockedStatuses.length > 0) return blockedStatuses;
};
