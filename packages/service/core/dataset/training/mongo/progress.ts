import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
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
import { getRunnableDatasetIndexMatch } from '../../data/query';
import { MongoDatasetData } from '../../data/schema';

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

/** 从主库判断当前执行是否有待解析工作。执行权已失效时返回 null。 */
export const hasActiveDatasetTrainingParse = async (
  run: DatasetTrainingRun
): Promise<boolean | null> =>
  injectRepo(DatasetCollectionRepoToken).hasActiveTrainingParse({
    collectionId: String(run.collectionId),
    runId: run.runId
  });

/** 领取本次 Job 的执行权，同时清空上次执行的处理中标记。 */
export const claimDatasetTrainingRun = async (
  { collectionId, runId }: DatasetTrainingRun,
  tx?: DbSession
): Promise<DatasetCollectionSchemaType | null> =>
  injectRepo(DatasetCollectionRepoToken).claimTrainingRun({
    collectionId: String(collectionId),
    runId,
    tx
  });

/** 提交工作结果前锁住当前轮次，和追加、暂停及接管共享写冲突检测。 */
export const lockDatasetTrainingRun = async (
  run: DatasetTrainingRun,
  tx?: DbSession
): Promise<boolean> =>
  injectRepo(DatasetCollectionRepoToken).lockTrainingRun({
    collectionId: String(run.collectionId),
    runId: run.runId,
    tx
  });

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
  injectRepo(DatasetCollectionRepoToken).markTrainingItemRunning({
    collectionId: String(run.collectionId),
    runId: run.runId,
    itemId,
    stage,
    tx
  });

/** 清理当前执行的单项进度，或在 Job 退出时一起释放所有权。 */
export const clearDatasetTrainingProgress = async (
  { run, itemId }: { run: DatasetTrainingRun; itemId?: string },
  tx?: DbSession
): Promise<void> =>
  injectRepo(DatasetCollectionRepoToken).clearTrainingProgress({
    collectionId: String(run.collectionId),
    runId: run.runId,
    ...(itemId !== undefined ? { itemId } : {}),
    tx
  });

/** 校验当前执行权并原子暂停触发集合，避免已失权或刚恢复的旧 Worker 误暂停团队新轮次。 */
export const pauseOwnedDatasetTrainingRun = async (
  {
    teamId,
    run,
    status,
    pausedAt
  }: {
    teamId: string;
    run: DatasetTrainingRun;
    status: DatasetCollectionTrainingPausedStatus;
    pausedAt: Date;
  },
  tx?: DbSession
): Promise<boolean> =>
  injectRepo(DatasetCollectionRepoToken).pauseOwnedTrainingRun({
    teamId: String(teamId),
    collectionId: String(run.collectionId),
    runId: run.runId,
    status,
    pausedAt,
    tx
  });

/** 按条件直接原地暂停团队内全部待解析集合，避免将大批量积压集合读入 Worker 内存。 */
export const pauseTeamActiveParseTrainingRuns = async (
  {
    teamId,
    status,
    pausedAt
  }: {
    teamId: string;
    status: DatasetCollectionTrainingPausedStatus;
    pausedAt: Date;
  },
  tx?: DbSession
): Promise<number> =>
  injectRepo(DatasetCollectionRepoToken).pauseTeamActiveParseTrainingRuns({
    teamId: String(teamId),
    status,
    pausedAt,
    tx
  });

/** 按稳定 _id 游标分页读取团队内仍处于 active 轮次的集合，供有界筛选可执行工作。 */
export const listActiveTeamTrainingCollectionsPage = async (
  {
    teamId,
    afterId,
    limit
  }: {
    teamId: string;
    afterId?: string;
    limit: number;
  },
  tx?: DbSession
): Promise<Array<{ collectionId: string; datasetId: string }>> => {
  const { items } = await injectRepo(DatasetCollectionRepoToken).listActiveTeamTrainingPage({
    teamId: String(teamId),
    ...(afterId !== undefined ? { afterId: String(afterId) } : {}),
    limit,
    tx
  });
  return items;
};

/** 查询指定候选集合中仍存在可执行索引/重建分块的集合 ID。 */
export const findCollectionIdsWithRunnableDatasetIndex = async (
  {
    teamId,
    datasetId,
    collectionIds
  }: {
    teamId: string;
    datasetId: string;
    collectionIds: string[];
  },
  tx?: DbSession
): Promise<string[]> => {
  if (collectionIds.length === 0) return [];
  const rows = await MongoDatasetData.aggregate<{ _id: Types.ObjectId }>([
    {
      $match: {
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(datasetId),
        collectionId: { $in: collectionIds.map((id) => new Types.ObjectId(id)) },
        ...getRunnableDatasetIndexMatch(serviceEnv.DATASET_SYNONYM_ENABLED)
      }
    },
    { $group: { _id: '$collectionId' } }
  ]).session(bridgeDbSessionToClientSession(tx) ?? null);

  return rows.map(({ _id }) => String(_id));
};

/** 在当前事务内按集合 ID 批量暂停团队活跃轮次。 */
export const pauseTeamDatasetTrainingCollections = async (
  {
    teamId,
    collectionIds,
    status,
    pausedAt
  }: {
    teamId: string;
    collectionIds: string[];
    status: DatasetCollectionTrainingPausedStatus;
    pausedAt: Date;
  },
  tx?: DbSession
): Promise<number> => {
  if (collectionIds.length === 0) return 0;
  return injectRepo(DatasetCollectionRepoToken).pauseTeamTrainingCollections({
    teamId: String(teamId),
    collectionIds: collectionIds.map(String),
    status,
    pausedAt,
    tx
  });
};
