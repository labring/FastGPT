import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import type { DatasetDataTrainingWorkItemDTO } from '@fastgpt/dal/db/repos/datasetData/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';
import type { TrainingModeEnum } from '@fastgpt/global/core/dataset/constants';
import type { DatasetDataIndexStageEnum } from '@fastgpt/global/core/dataset/data/constants';
import type {
  DatasetCollectionSchemaType,
  DatasetCollectionTrainingPausedStatus,
  DatasetDataSchemaType
} from '@fastgpt/global/core/dataset/type';
import { serviceEnv } from '../../../../env';

export type DatasetTrainingRun = { collectionId: string; runId: string };

export type DatasetTrainingIndexWorkItem = DatasetDataTrainingWorkItemDTO;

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
): Promise<DatasetTrainingIndexWorkItem[]> =>
  injectRepo(DatasetDataRepoToken).claimRebuildBatchRunning({
    teamId: String(scope.teamId),
    datasetId: String(scope.datasetId),
    collectionId: String(scope.collectionId),
    synonymEnabled: serviceEnv.DATASET_SYNONYM_ENABLED,
    claims: claims.map(({ pending, running, ids }) => ({
      pending,
      running,
      ids: ids.map(String)
    })),
    tx
  });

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
): Promise<string[]> =>
  injectRepo(DatasetDataRepoToken).findCollectionIdsWithRunnableIndex({
    teamId: String(teamId),
    datasetId: String(datasetId),
    collectionIds: collectionIds.map(String),
    synonymEnabled: serviceEnv.DATASET_SYNONYM_ENABLED,
    tx
  });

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
