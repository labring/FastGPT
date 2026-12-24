import { addDatasetDeleteJob, type DatasetDeleteJobData } from './index';
import { findDatasetAndAllChildren } from '../controller';
import { delCollectionRelatedSource } from '../collection/controller';
import { scheduleDatasetParseChunksCleanup } from '../training/mongo/progress';
import { scheduleBatchVectorDeletion } from '../vectorTask/service';
import { datasetSynonymService, invalidateDatasetSynonymMatcherCache } from '../synonym/service';
import { deleteCollectionPermissions } from '../../../support/permission/collection/controller';
import { scheduleS3Deletion } from '../../../common/s3/utils';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import { DatasetQaTrainingRepoToken } from '@fastgpt/dal/db/repos/datasetQaTraining/repo';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetCollectionTagV2RepoToken } from '@fastgpt/dal/db/repos/datasetCollectionTagV2/repo';
import { ImageRepoToken } from '@fastgpt/dal/db/repos/image/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { VectorTaskRepoToken } from '@fastgpt/dal/db/repos/vectorTask/repo';
import { runInTransaction, withMongoCommitTimeout } from '@fastgpt/dal/db/transaction';
import { datasetCollectionTagService } from '../tag/service';
import { removeDatasetSyncJobScheduler } from '../datasetSync';
import { drainDatasetTrainingRevocation, markDatasetsForDeletion } from './mongo/mark';
import { removeImageByPath } from '../../../common/file/image/controller';
import { getLogger, LogCategories } from '../../../common/logger';
import { PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { removeDatasetVectorIndexes } from '../vectorData/service';

const logger = getLogger(LogCategories.MODULE.DATASET.COLLECTION);

/** 在标记知识库删除后，移除这些知识库的定时同步调度。 */
export const removeDatasetSyncSchedulers = async (datasetIds: string[]) => {
  await Promise.all(datasetIds.map(removeDatasetSyncJobScheduler));
};

// Clear a team datasets
export const deleteTeamAllDatasets = async (teamId: string) => {
  const datasets = await injectRepo(DatasetRepoToken).listIdParentsByTeam({
    teamId: String(teamId)
  });

  const datasetIdSet = new Set(datasets.map((dataset) => String(dataset._id)));
  const deleteRootDatasets = datasets.filter(
    (dataset) => !dataset.parentId || !datasetIdSet.has(String(dataset.parentId))
  );

  await runInTransaction(
    async (tx) => {
      await markDatasetsForDeletion({ teamId }, tx);
      tx.afterCommit(() => removeDatasetSyncSchedulers(datasets.map(({ _id }) => _id)));
      for (const dataset of deleteRootDatasets) {
        tx.afterCommit(async () => {
          await addDatasetDeleteJob({ teamId, datasetId: dataset._id });
        });
      }
    },
    withMongoCommitTimeout([DatasetRepoToken, DatasetCollectionRepoToken])
  );
};

// 以剩余记录作为进度。重试从首批继续，不依赖已删除的集合反查分块。
async function deleteDatasetContents(scope: { teamId: string; datasetId: string }) {
  const { teamId } = scope;
  const data = injectRepo(DatasetDataRepoToken);
  const collections = injectRepo(DatasetCollectionRepoToken);
  const qa = injectRepo(DatasetQaTrainingRepoToken);
  while (true) {
    const done = await runInTransaction(
      async (tx) => {
        const chunks = await data.listDeletionBatch({ ...scope, collectionIds: 'all', tx });
        if (chunks.length) {
          const rows = chunks.map((row) => {
            if ('invalidCollectionId' in row) {
              throw new Error(`Invalid chunk in collection ${row.invalidCollectionId}`);
            }
            return row;
          });
          // 只删除本批已登记向量的分块，避免失败后失去向量 ID。
          await scheduleBatchVectorDeletion({ teamId, rows, tx });
          await data.deleteBatch({ ...scope, ids: rows.map((row) => row._id), tx });
          return false;
        }

        const batch = await collections.listDatasetDeletionBatch({ ...scope, tx });
        if (!batch.length) {
          // QA 选取和删除共用本批事务。集合任务抢先删除时触发写冲突重试，避免误判整库已清空。
          const deleted = await qa.deleteMany({ ...scope, batchSize: 500, tx });
          return deleted === 0;
        }
        const collectionIds = batch.map((item) => item._id);
        await delCollectionRelatedSource({ collections: batch, tx });
        await deleteCollectionPermissions({ teamId, collectionIds, tx });
        // 整库接管已标记的集合，避免库记录删除后留下集合、权限和旧图。
        await collections.deleteByIds({ teamId, collectionIds, includeDeleting: true, tx });
        return false;
      },
      withMongoCommitTimeout([
        DatasetDataRepoToken,
        VectorTaskRepoToken,
        DatasetCollectionRepoToken,
        DatasetQaTrainingRepoToken,
        ImageRepoToken,
        S3TtlRepoToken,
        ResourcePermissionRepoToken
      ])
    );
    if (done) return;
  }
}

/** 等专属索引清理完成再删除业务数据和知识库本体，避免失败后失去重试清理所需的记录。 */
const deleteDatasets = async ({
  teamId,
  datasets
}: {
  teamId: string;
  datasets: { _id: string; avatar?: string; teamId: string }[];
}) => {
  const datasetIds = datasets.map((d) => d._id);

  // 决策提交后的分批撤销可能中断；删除前重放剩余活跃训练撤销，保证旧 Worker 不能继续提交。
  await drainDatasetTrainingRevocation({ teamId, datasetIds });

  // DDL 可能等待在途建图或旧事务，必须放在 Mongo 事务和其他清理之前。
  await removeDatasetVectorIndexes({ teamId, datasetIds });

  // delete collection.tags
  await datasetCollectionTagService.deleteByDatasets({
    teamId,
    datasetIds
  });

  const datasetCollectionTagV2Repo = injectRepo(DatasetCollectionTagV2RepoToken);
  await datasetCollectionTagV2Repo.deleteByDatasets({
    teamId,
    datasetIds
  });

  await datasetSynonymService.deleteByDatasets({ teamId, datasetIds });

  // 子库先删。任何一步中断，未完成的库及其祖先仍有 deleteTime，补投后能继续遍历。
  for (const dataset of [...datasets].reverse()) {
    const datasetId = dataset._id;
    invalidateDatasetSynonymMatcherCache({ teamId, datasetId });
    await deleteDatasetContents({ teamId, datasetId });

    // 目录回收登记与本体一起提交，避免硬删后丢失 S3 清理依据。
    await runInTransaction(
      async (tx) => {
        await scheduleS3Deletion({
          bucketName: 'private',
          prefix: `dataset/${datasetId}/`,
          delayMs: 0,
          tx
        });
        await removeImageByPath(dataset.avatar, tx);
        await injectRepo(ResourcePermissionRepoToken).deleteByResources({
          teamId,
          resourceType: PerResourceTypeEnum.dataset,
          resourceIds: [datasetId],
          tx
        });
        await injectRepo(DatasetRepoToken).deleteByIds({ teamId, datasetIds: [datasetId], tx });
        // 整库删除提交后按库清理暂存分块，覆盖集合已不存在的解析批次。
        tx.afterCommit(() =>
          scheduleDatasetParseChunksCleanup({ teamId, datasetIds: [datasetId] })
        );
      },
      withMongoCommitTimeout([
        DatasetRepoToken,
        ResourcePermissionRepoToken,
        S3TtlRepoToken,
        ImageRepoToken
      ])
    );
  }
};

export const datasetDeleteProcessor = async (job: { data: DatasetDeleteJobData }) => {
  const { teamId, datasetId } = job.data;
  const startTime = Date.now();

  logger.info('Dataset delete started', { teamId, datasetId });

  try {
    // 1. 查找知识库及其所有子知识库
    const datasets = await findDatasetAndAllChildren({
      teamId,
      datasetId,
      fields: '_id teamId avatar'
    });

    if (!datasets || datasets.length === 0) {
      logger.warn('Dataset not found for deletion', { teamId, datasetId });
      return;
    }

    // 2. 安全检查：确保所有要删除的数据集都已标记为 deleteTime
    const markedDatasetIds = await injectRepo(DatasetRepoToken).listDeletedIdsByIds({
      teamId: String(teamId),
      datasetIds: datasets.map((d) => String(d._id))
    });

    if (markedDatasetIds.length !== datasets.length) {
      logger.warn('Dataset delete safety check mismatch', {
        markedCount: markedDatasetIds.length,
        totalCount: datasets.length,
        markedDatasetIds,
        totalDatasetIds: datasets.map((d) => d._id)
      });
      // 软删除标记是禁止后续建图的业务屏障；未提交标记时不能越过索引清理开始物理删除。
      throw new Error('Dataset deletion requires every dataset to be marked for deletion');
    }

    // 3. 执行真正的删除操作（只删除已经标记为 deleteTime 的数据）
    await deleteDatasets({
      teamId,
      datasets
    });

    logger.info('Dataset delete completed', {
      datasetId,
      teamId,
      durationMs: Date.now() - startTime,
      totalDatasets: datasets.length,
      datasetIds: datasets.map((d) => d._id)
    });
  } catch (error: any) {
    logger.error('Dataset delete failed', { teamId, datasetId, error });
    throw error;
  }
};
