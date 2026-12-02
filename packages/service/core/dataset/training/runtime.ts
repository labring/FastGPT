import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { datasetDataDocumentWorkStatuses } from '@fastgpt/global/core/dataset/data/utils';
import { isDatasetTrainingPausedStatus } from '@fastgpt/global/core/dataset/training/utils';
import {
  datasetTrainingPausedStatuses,
  type DatasetCollectionTrainingPausedStatus
} from '@fastgpt/global/core/dataset/type';
import { Types } from '../../../common/mongo';
import { bridgeDbSessionToClientSession } from '../../../common/mongo/sessionRun';
import { serviceEnv } from '../../../env';
import { checkDatasetIndexLimit, checkTeamAIPoints } from '../../../support/permission/teamLimit';
import { MongoDatasetCollection } from '../collection/schema';
import { datasetDataTrainingStatusMatch, getRunnableDatasetIndexMatch } from '../data/query';
import { MongoDatasetData } from '../data/schema';
import { datasetQaTrainingService } from './qaService';
import {
  getDatasetTrainingPauseUpdate,
  getDatasetTrainingResumeUpdate,
  getMongoTrainingRunMatch,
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

const pauseTeamBatchSize = 1000;

/** 团队额度不足时在同一事务内先校验当前执行权，再仅暂停同团队仍有可执行工作的活跃集合。 */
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
      { dialect: 'mongo' }
    );
  }
  const pauseUpdate = getDatasetTrainingPauseUpdate({ status, pausedAt: new Date() });
  const session = bridgeDbSessionToClientSession(tx);
  // 先校验当前 runId，避免已失权或刚恢复的旧 Worker 误暂停团队新轮次；与全队更新在同一事务提交。
  const { matchedCount } = await MongoDatasetCollection.updateOne(
    { ...getMongoTrainingRunMatch(run), teamId },
    pauseUpdate,
    { session }
  );
  if (!matchedCount) return false;

  const siblings = await MongoDatasetCollection.find(
    { teamId, 'training.status': 'active' },
    { _id: 1, datasetId: 1, 'training.parse.status': 1 }
  )
    .session(session ?? null)
    .lean();
  if (siblings.length === 0) return true;

  const pausableIds: Types.ObjectId[] = [];
  const candidatesByDataset = new Map<string, Types.ObjectId[]>();
  for (const sibling of siblings) {
    const siblingOid = new Types.ObjectId(String(sibling._id));
    if (sibling.training?.parse?.status === 'active') {
      pausableIds.push(siblingOid);
      continue;
    }
    const datasetId = String(sibling.datasetId);
    const list = candidatesByDataset.get(datasetId);
    if (list) {
      list.push(siblingOid);
    } else {
      candidatesByDataset.set(datasetId, [siblingOid]);
    }
  }

  const teamOid = new Types.ObjectId(teamId);
  const runnableIndexMatch = getRunnableDatasetIndexMatch(serviceEnv.DATASET_SYNONYM_ENABLED);
  // 同一 Mongo ClientSession 事务内必须串行查询；只暂停仍有可执行 QA 或分块的集合，避免误停纯失败集合。
  for (const [datasetId, candidateOids] of candidatesByDataset) {
    const datasetOid = new Types.ObjectId(datasetId);
    for (let offset = 0; offset < candidateOids.length; offset += pauseTeamBatchSize) {
      const batchOids = candidateOids.slice(offset, offset + pauseTeamBatchSize);
      const qaCounts = await datasetQaTrainingService.countByCollections({
        teamId,
        datasetId,
        collectionIds: batchOids.map((id) => String(id)),
        tx
      });
      const qaRunnableIds = new Set(
        qaCounts.filter(({ activeCount }) => activeCount > 0).map(({ _id }) => String(_id))
      );
      const remainingOids: Types.ObjectId[] = [];
      for (const oid of batchOids) {
        if (qaRunnableIds.has(String(oid))) {
          pausableIds.push(oid);
        } else {
          remainingOids.push(oid);
        }
      }
      if (remainingOids.length === 0) continue;

      const runnableDataCols = await MongoDatasetData.aggregate<{ _id: Types.ObjectId }>([
        {
          $match: {
            teamId: teamOid,
            datasetId: datasetOid,
            collectionId: { $in: remainingOids },
            ...runnableIndexMatch
          }
        },
        { $group: { _id: '$collectionId' } }
      ]).session(session ?? null);
      for (const { _id } of runnableDataCols) {
        pausableIds.push(_id);
      }
    }
  }

  for (let offset = 0; offset < pausableIds.length; offset += pauseTeamBatchSize) {
    await MongoDatasetCollection.updateMany(
      {
        teamId,
        _id: { $in: pausableIds.slice(offset, offset + pauseTeamBatchSize) },
        'training.status': 'active'
      },
      pauseUpdate,
      { session }
    );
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
  const pausedStatuses = [...datasetTrainingPausedStatuses];
  const baseMatch = {
    teamId,
    ...(datasetId && { datasetId }),
    ...(collectionId !== undefined
      ? { _id: collectionId }
      : collectionIds !== undefined && { _id: { $in: collectionIds } })
  };
  const existingStatuses = (
    await MongoDatasetCollection.distinct('training.status', {
      ...baseMatch,
      'training.status': { $in: pausedStatuses }
    }).read('primary')
  ).filter((status): status is DatasetCollectionTrainingPausedStatus =>
    isDatasetTrainingPausedStatus(status)
  );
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

  const paused = MongoDatasetCollection.find(
    { ...baseMatch, 'training.status': { $in: resumableStatuses } },
    {
      _id: 1,
      datasetId: 1,
      'training.status': 1,
      'training.pausedAt': 1
    }
  )
    .read('primary')
    .lean()
    .cursor();
  const wake: string[] = [];
  for await (const document of paused) {
    // 和 QA 清理使用同一集合写入，恢复只能命中本次读取到的暂停。
    const resumed = await MongoDatasetCollection.findOneAndUpdate(
      {
        ...baseMatch,
        _id: document._id,
        'training.status': document.training?.status,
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
  if (blockedStatuses.length > 0) return blockedStatuses;
};
