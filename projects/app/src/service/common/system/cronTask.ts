import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import { scheduleScopeVectorDeletion } from '@fastgpt/service/core/dataset/vectorTask/service';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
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

        await runInTransaction(
          async (tx) => {
            if (
              await injectRepo(DatasetCollectionRepoToken).existsById({ id: item.collectionId, tx })
            )
              return;
            await datasetQaTrainingService.deleteMany({ ...item, tx });
            await scheduleScopeVectorDeletion({
              teamId: item.teamId,
              datasetIds: [item.datasetId],
              collectionIds: [item.collectionId],
              tx
            });
            await datasetDataRepo.deleteByScope({ scope: item, tx });
          },
          { dialect: 'mongo', timeoutScope: 'commit' }
        );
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
