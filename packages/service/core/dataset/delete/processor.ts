import type { Processor } from '@fastgpt/dal/redis/bullmq';
import { addDatasetDeleteJob, type DatasetDeleteJobData } from './index';
import { delDatasetRelevantData, findDatasetAndAllChildren } from '../controller';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetCollectionTagV2RepoToken } from '@fastgpt/dal/db/repos/datasetCollectionTagV2/repo';
import { ImageRepoToken } from '@fastgpt/dal/db/repos/image/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { datasetCollectionTagService } from '../tag/service';
import { removeDatasetSyncJobScheduler } from '../datasetSync';
import { markDatasetsForDeletion } from './mongo/mark';
import { removeImageByPath } from '../../../common/file/image/controller';
import { getLogger, LogCategories } from '../../../common/logger';
import { PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { removeDatasetVectorIndexes } from '../vectorData/service';

const logger = getLogger(LogCategories.MODULE.DATASET.COLLECTION);

/** 在标记知识库删除前，移除这些知识库的定时同步调度。 */
export const removeDatasetSyncSchedulers = async (datasetIds: string[]) => {
  await Promise.all(datasetIds.map(removeDatasetSyncJobScheduler));
};

// Clear a team datasets
export const deleteTeamAllDatasets = async (teamId: string) => {
  const datasets = await injectRepo(DatasetRepoToken).listIdParentsByTeam({
    teamId: String(teamId)
  });
  await removeDatasetSyncSchedulers(datasets.map((dataset) => dataset._id));

  const datasetIdSet = new Set(datasets.map((dataset) => String(dataset._id)));
  const deleteRootDatasets = datasets.filter(
    (dataset) => !dataset.parentId || !datasetIdSet.has(String(dataset.parentId))
  );

  await runInTransaction(
    async (tx) => {
      await markDatasetsForDeletion({ teamId }, tx);
      await Promise.all(
        deleteRootDatasets.map((dataset) => {
          return addDatasetDeleteJob({
            teamId,
            datasetId: dataset._id
          });
        })
      );
    },
    { repos: [DatasetRepoToken, DatasetCollectionRepoToken], timeoutScope: 'commit' }
  );
};

/** 等专属索引清理完成再删除业务数据和知识库本体，避免失败后失去重试清理所需的记录。 */
const deleteDatasets = async ({
  teamId,
  datasets
}: {
  teamId: string;
  datasets: { _id: string; avatar?: string; teamId: string }[];
}) => {
  const datasetIds = datasets.map((d) => d._id);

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

  await runInTransaction((tx) => delDatasetRelevantData({ datasets, tx, deleteDataset: true }), {
    dialect: 'mongo',
    timeoutScope: 'commit'
  });

  await runInTransaction(
    async (tx) => {
      // 头像删除（S3 写延迟 TTL / 历史 Mongo 图片删除）随最终硬删事务原子提交。
      for (const dataset of datasets) {
        await removeImageByPath(dataset.avatar, tx);
      }
      await injectRepo(ResourcePermissionRepoToken).deleteByResources({
        teamId: String(teamId),
        resourceType: PerResourceTypeEnum.dataset,
        resourceIds: datasetIds.map(String),
        tx
      });
      await injectRepo(DatasetRepoToken).deleteByIds({
        teamId: String(teamId),
        datasetIds: datasetIds.map(String),
        tx
      });
    },
    {
      repos: [DatasetRepoToken, ResourcePermissionRepoToken, S3TtlRepoToken, ImageRepoToken],
      timeoutScope: 'commit'
    }
  );
};

export const datasetDeleteProcessor: Processor<DatasetDeleteJobData> = async (job) => {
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
