import { retryFn } from '@fastgpt/global/common/system/utils';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import {
  deleteDatasetDataVector,
  getVectorDataByTime
} from '@fastgpt/service/common/vectorDB/controller';
import { datasetQaTrainingService } from '@fastgpt/service/core/dataset/training/qaService';
const logger = getLogger(LogCategories.MODULE.DATASET.QUEUES);

/*
  检测无效的 Mongo 数据
  异常情况：
  1. 训练过程删除知识库，可能导致还会有新的数据继续插入，导致无效。
*/
export async function checkInvalidDatasetData(start: Date, end: Date) {
  const datasetDataRepo = injectRepo(DatasetDataRepoToken);
  // 1. 获取时间范围的所有data
  const rows = await datasetDataRepo.listUpdateTimeScopes({ start, end });

  // 2. 合并所有的collectionId
  const map = new Map<string, { teamId: string; datasetId: string; collectionId: string }>();
  for (const item of rows) {
    const collectionId = String(item.collectionId);
    if (!map.has(collectionId)) {
      map.set(collectionId, {
        teamId: item.teamId,
        datasetId: item.datasetId,
        collectionId
      });
    }
  }
  const list = Array.from(map.values());
  logger.info('Start cleaning invalid dataset data records', {
    totalCollections: list.length,
    start,
    end
  });
  let index = 0;

  for await (const item of list) {
    try {
      // 3. 查看该collection是否存在，不存在，则删除对应的数据
      const exists = await injectRepo(DatasetCollectionRepoToken).existsById({
        id: String(item.collectionId)
      });
      if (!exists) {
        logger.warn('Dataset collection not found, cleaning related records', { ...item });

        await retryFn(async () => {
          await datasetQaTrainingService.deleteMany({
            teamId: String(item.teamId),
            datasetId: String(item.datasetId),
            collectionId: String(item.collectionId)
          });

          await deleteDatasetDataVector({
            teamId: item.teamId,
            datasetIds: [item.datasetId],
            collectionIds: [item.collectionId]
          });

          await datasetDataRepo.deleteByScope({
            scope: {
              teamId: String(item.teamId),
              datasetId: String(item.datasetId),
              collectionId: String(item.collectionId)
            }
          });
        });
      }
    } catch (error) {
      logger.error('Failed to clean invalid dataset data records', { ...item, error });
    }
    if (++index % 100 === 0) {
      logger.debug('Invalid dataset data cleaning progress', {
        processedCollections: index,
        totalCollections: list.length
      });
    }
  }
}

export async function checkInvalidVector(start: Date, end: Date) {
  let deletedVectorAmount = 0;
  // 1. get all vector data
  const rows = await getVectorDataByTime(start, end);
  logger.info('Start cleaning invalid vector records', { totalVectors: rows.length, start, end });

  let index = 0;

  for await (const item of rows) {
    if (!item.teamId || !item.datasetId || !item.id) {
      logger.error('Invalid vector record encountered', { ...item });
      continue;
    }
    try {
      // 2. find dataset.data
      const hasData = await injectRepo(DatasetDataRepoToken).existsByVectorId({
        teamId: String(item.teamId),
        datasetId: String(item.datasetId),
        vectorId: String(item.id)
      });

      // 3. if not found, delete vector
      if (!hasData) {
        await deleteDatasetDataVector({
          teamId: item.teamId,
          datasetId: item.datasetId,
          id: item.id
        });
        logger.info('Deleted orphan vector record', {
          vectorId: item.id,
          teamId: item.teamId,
          datasetId: item.datasetId
        });
        deletedVectorAmount++;
      }

      index++;
      if (index % 100 === 0) {
        logger.debug('Invalid vector cleaning progress', {
          processedVectors: index,
          totalVectors: rows.length,
          deletedVectorAmount
        });
      }
    } catch (error) {
      logger.error('Failed to clean invalid vector record', { ...item, error });
    }
  }

  logger.info('Finished cleaning invalid vector records', {
    deletedVectorAmount,
    totalVectors: rows.length
  });
}
