import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import type { TrainingModeEnum } from '@fastgpt/global/core/dataset/constants';
import type { DatasetDataIndexStageEnum } from '@fastgpt/global/core/dataset/data/constants';
import type {
  DatasetCollectionSchemaType,
  DatasetCollectionTrainingPausedStatus,
  DatasetDataSchemaType
} from '@fastgpt/global/core/dataset/type';
import { Types } from '../../../../common/mongo';
import { bridgeDbSessionToClientSession } from '../../../../common/mongo/sessionRun';
import { serviceEnv } from '../../../../env';
import { MongoDatasetCollection } from '../../collection/schema';
import { getRunnableDatasetIndexMatch } from '../../data/query';
import { MongoDatasetData } from '../../data/schema';
import { datasetQaTrainingService } from '../qaService';

export type DatasetTrainingRun = { collectionId: string; runId: string };

/** 首次读取和领取后回读共用分块投影。 */
export const datasetTrainingIndexWorkProjection = {
  _id: 1,
  tmbId: 1,
  q: 1,
  a: 1,
  imageId: 1,
  imageDescMap: 1,
  draftIndexes: 1,
  indexStatus: 1,
  trainingIndexSize: 1
} as const;

export type DatasetTrainingIndexWorkItem = Pick<
  DatasetDataSchemaType,
  keyof typeof datasetTrainingIndexWorkProjection
>;

type DatasetTrainingRebuildClaim = {
  pending:
    | DatasetDataIndexStageEnum.rebuildIndexPending
    | DatasetDataIndexStageEnum.rebuildSynonymPending;
  running:
    | DatasetDataIndexStageEnum.rebuildIndexRunning
    | DatasetDataIndexStageEnum.rebuildSynonymRunning;
  ids: DatasetDataSchemaType['_id'][];
};

/** 供仍通过 Mongo 写入训练阶段的路径复用同一份所有权条件。 */
export const getMongoTrainingRunMatch = ({ collectionId, runId }: DatasetTrainingRun) => ({
  _id: collectionId,
  'training.status': 'active' as const,
  'training.runId': runId
});

/** 从主库判断当前执行是否有待解析工作。执行权已失效时返回 null。 */
export const hasActiveDatasetTrainingParse = async (
  run: DatasetTrainingRun
): Promise<boolean | null> => {
  const collection = await MongoDatasetCollection.findOne(getMongoTrainingRunMatch(run), {
    'training.parse.status': 1
  })
    .read('primary')
    .lean();

  return collection ? collection.training?.parse?.status === 'active' : null;
};

/** 领取本次 Job 的执行权，同时清空上次执行的处理中标记。 */
export const claimDatasetTrainingRun = async (
  { collectionId, runId }: DatasetTrainingRun,
  tx?: DbSession
): Promise<DatasetCollectionSchemaType | null> =>
  MongoDatasetCollection.findOneAndUpdate(
    { _id: collectionId, 'training.status': 'active' },
    {
      $set: { 'training.runId': runId },
      $unset: { 'training.runningItems': '' },
      $inc: { 'training.revision': 1 }
    },
    { new: true, session: bridgeDbSessionToClientSession(tx) }
  ).lean();

/** 提交工作结果前锁住当前轮次，和追加、暂停及接管共享写冲突检测。 */
export const lockDatasetTrainingRun = async (
  run: DatasetTrainingRun,
  tx?: DbSession
): Promise<boolean> =>
  (
    await MongoDatasetCollection.updateOne(
      getMongoTrainingRunMatch(run),
      { $inc: { 'training.revision': 1 } },
      { session: bridgeDbSessionToClientSession(tx) }
    )
  ).matchedCount > 0;

/** 使用调用方已锁定本轮执行权的事务，批量领取重建分块并回读仍可执行的记录。 */
export const markDatasetTrainingRebuildBatchRunning = async (
  {
    scope,
    claims
  }: {
    scope: Pick<DatasetDataSchemaType, 'teamId' | 'datasetId' | 'collectionId'>;
    claims: DatasetTrainingRebuildClaim[];
  },
  tx: DbSession | undefined
): Promise<DatasetTrainingIndexWorkItem[]> => {
  const session = bridgeDbSessionToClientSession(tx);
  if (!session)
    throw new DbConfigurationError('Dataset training rebuild claim requires a Mongo transaction');
  const pendingIndex = {
    ...scope,
    ...getRunnableDatasetIndexMatch(serviceEnv.DATASET_SYNONYM_ENABLED)
  };
  await MongoDatasetData.bulkWrite(
    claims.map(({ pending, running, ids }) => ({
      updateMany: {
        filter: { ...pendingIndex, _id: { $in: ids }, indexStatus: pending },
        update: { $set: { indexStatus: running } }
      }
    })),
    { session }
  );
  return MongoDatasetData.find(
    {
      ...pendingIndex,
      $or: claims.map(({ running, ids }) => ({ _id: { $in: ids }, indexStatus: running }))
    },
    datasetTrainingIndexWorkProjection
  )
    .session(session)
    .lean<DatasetTrainingIndexWorkItem[]>();
};

/** 标记当前执行实际开始处理的阶段。 */
export const markDatasetTrainingItemRunning = async (
  { run, itemId, stage }: { run: DatasetTrainingRun; itemId: string; stage: TrainingModeEnum },
  tx?: DbSession
): Promise<boolean> =>
  (
    await MongoDatasetCollection.updateOne(
      getMongoTrainingRunMatch(run),
      { $set: { [`training.runningItems.${itemId}`]: stage } },
      { session: bridgeDbSessionToClientSession(tx) }
    )
  ).matchedCount > 0;

/** 清理当前执行的单项进度，或在 Job 退出时一起释放所有权。 */
export const clearDatasetTrainingProgress = async (
  { run, itemId }: { run: DatasetTrainingRun; itemId?: string },
  tx?: DbSession
): Promise<void> => {
  const unset =
    itemId === undefined
      ? { 'training.runId': '', 'training.runningItems': '' }
      : { [`training.runningItems.${itemId}`]: '' };
  await MongoDatasetCollection.updateOne(
    getMongoTrainingRunMatch(run),
    { $unset: unset },
    { session: bridgeDbSessionToClientSession(tx) }
  );
};

/** 恢复本轮训练时保留账单与工作项，并清理暂停和上次执行的信息。 */
export const getDatasetTrainingResumeUpdate = () => ({
  $set: { 'training.status': 'active' as const },
  $unset: {
    'training.pausedAt': '',
    'training.runId': '',
    'training.runningItems': ''
  } as const,
  $inc: { 'training.revision': 1 }
});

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
  const pausedAt = new Date();
  const pauseUpdate = {
    $set: { 'training.status': status, 'training.pausedAt': pausedAt },
    $unset: { 'training.runId': '', 'training.runningItems': '' },
    $inc: { 'training.revision': 1 }
  };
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
