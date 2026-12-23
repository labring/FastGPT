import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import { DatasetQaTrainingRepoToken } from '@fastgpt/dal/db/repos/datasetQaTraining/repo';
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

const pauseTeamPageSize = 1000;

/** 团队额度不足时在同一事务内先校验当前执行权，再按稳定 _id 游标逐页暂停同团队仍有可执行工作的活跃集合。 */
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
  if (!tx) {
    return runInTransaction(
      (sessionTx) => pauseTeamDatasetTrainingRuns({ teamId, run, status }, sessionTx),
      {
        repos: [DatasetCollectionRepoToken, DatasetDataRepoToken, DatasetQaTrainingRepoToken]
      }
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
      limit: pauseTeamPageSize,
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
  const datasetCollectionRepo = injectRepo(DatasetCollectionRepoToken);
  const pausedStatuses = [...datasetTrainingPausedStatuses];
  const baseScope = {
    teamId: String(teamId),
    ...(datasetId ? { datasetId: String(datasetId) } : {}),
    ...(collectionId !== undefined
      ? { collectionId: String(collectionId) }
      : collectionIds !== undefined
        ? { collectionIds: collectionIds.map(String) }
        : {})
  };
  const existingStatuses = await datasetCollectionRepo.distinctPausedTrainingStatuses({
    ...baseScope,
    statuses: pausedStatuses
  });
  if (existingStatuses.length === 0) return;

  // 支付提交后清理旧的欠费缓存，Worker 领取时使用最新余额。
  if (refreshBalance) await teamPoint.clearTeamPointsCache(teamId);

  const hasUnpaid = existingStatuses.includes('paused_unpaid');
  const hasCapacity = existingStatuses.includes('paused_capacity');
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
      resumableStatuses.push(...existingStatuses);
    } catch (error) {
      if (error === TeamErrEnum.aiPointsNotEnough) {
        blockedStatuses.push(...existingStatuses);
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
};
