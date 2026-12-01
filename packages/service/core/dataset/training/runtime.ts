import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { datasetDataDocumentWorkStatuses } from '@fastgpt/global/core/dataset/data/utils';
import { bridgeDbSessionToClientSession } from '../../../common/mongo/sessionRun';
import { checkTeamAIPoints } from '../../../support/permission/teamLimit';
import { MongoDatasetCollection } from '../collection/schema';
import { datasetDataTrainingStatusMatch } from '../data/query';
import { MongoDatasetData } from '../data/schema';
import { datasetQaTrainingService } from './qaService';
import { getDatasetTrainingResumeUpdate } from './mongo/progress';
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
  (
    await MongoDatasetCollection.updateOne(
      { _id: collectionId, teamId, datasetId, training: { $exists: true } },
      { $inc: { 'training.revision': 1 } },
      { session: bridgeDbSessionToClientSession(tx) }
    )
  ).matchedCount > 0;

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
      { dialect: 'mongo' }
    );
  }
  const session = bridgeDbSessionToClientSession(tx);
  if (
    await datasetQaTrainingService.exists({
      teamId: String(teamId),
      datasetId: String(datasetId),
      collectionId: String(collectionId),
      tx
    })
  )
    return false;
  // 历史重建失败也属于未处理项，等待重试或删除时保留本轮账单。
  if (
    await MongoDatasetData.exists({
      ...scope,
      ...datasetDataTrainingStatusMatch
    }).session(session ?? null)
  ) {
    return false;
  }
  const result = await MongoDatasetCollection.updateOne(
    {
      _id: collectionId,
      teamId,
      datasetId,
      'training.parse': { $exists: false }
    },
    { $unset: { training: '' } },
    { session }
  );
  return result.modifiedCount > 0;
};

/** 确认暂停轮次能否恢复，余额读取异常由调用方处理。 */
export const canResumeUnpaidDatasetTraining = async ({
  teamId,
  refreshBalance = false,
  tx
}: {
  teamId: string;
  refreshBalance?: boolean;
  tx?: DbSession;
}): Promise<boolean> => {
  // 独立恢复先清理旧的欠费缓存，事务内读取由钱包在提交后清理。
  if (refreshBalance && !tx) await teamPoint.clearTeamPointsCache(teamId);
  try {
    await checkTeamAIPoints(teamId, tx ? { tx } : { refreshBalance });
    return true;
  } catch (error) {
    if (error === TeamErrEnum.aiPointsNotEnough) return false;
    throw error;
  }
};

/** 余额恢复后唤醒本团队的工作，只有确认欠费时返回 unpaid。 */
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
}): Promise<void | 'unpaid'> => {
  if (collectionIds !== undefined && collectionIds.length === 0) return;
  const pausedMatch = {
    teamId,
    ...(datasetId && { datasetId }),
    ...(collectionId !== undefined
      ? { _id: collectionId }
      : collectionIds !== undefined && { _id: { $in: collectionIds } }),
    'training.status': 'paused_unpaid'
  };
  if (!(await MongoDatasetCollection.exists(pausedMatch).read('primary'))) return;

  if (!(await canResumeUnpaidDatasetTraining({ teamId, refreshBalance }))) return 'unpaid';

  const paused = MongoDatasetCollection.find(pausedMatch, {
    _id: 1,
    datasetId: 1,
    'training.pausedAt': 1
  })
    .read('primary')
    .lean()
    .cursor();
  const wake: string[] = [];
  for await (const document of paused) {
    // 和 QA 清理使用同一集合写入，恢复只能命中本次读取到的暂停。
    const resumed = await MongoDatasetCollection.findOneAndUpdate(
      {
        ...pausedMatch,
        _id: document._id,
        'training.pausedAt': document.training?.pausedAt
      },
      getDatasetTrainingResumeUpdate(),
      { new: true, projection: { 'training.parse.status': 1 } }
    ).lean();
    if (!resumed) continue;

    const scope = { teamId, datasetId: document.datasetId, collectionId: document._id };
    if (
      resumed.training?.parse?.status === 'active' ||
      (await datasetQaTrainingService.exists({
        teamId: String(teamId),
        datasetId: String(document.datasetId),
        collectionId: String(document._id),
        status: 'active'
      })) ||
      (await MongoDatasetData.exists({
        ...scope,
        indexStatus: { $in: datasetDataDocumentWorkStatuses },
        indexError: { $ne: true }
      }))
    ) {
      wake.push(String(document._id));
    }
  }
  await enqueueDatasetTrainingBatch({ teamId, collectionIds: wake });
};
