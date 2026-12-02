import { datasetTrainingPausedStatuses } from '@fastgpt/global/core/dataset/type';
import { MongoDatasetCollection } from '@fastgpt/service/core/dataset/collection/schema';
import { resumeUnpaidDatasetTraining } from '@fastgpt/service/core/dataset/training/runtime';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { LeaseCache, RedisLeaseUnavailableError } from '@fastgpt/dal/redis/caches/lease';
import { reconcileDatasetTraining } from './documentWorker';

const logger = getLogger(LogCategories.MODULE.DATASET.QUEUES);
const reconcileLease = new LeaseCache();

/** 启动或定时从主库恢复漏投和空训练状态，一个实例扫描，单个文档失败继续处理后续文档。 */
export const reconcileDatasetTrainingDocuments = async () => {
  try {
    await reconcileLease.withLease({
      key: 'datasetTrainingReconcile',
      label: 'dataset training reconciliation',
      ttlMs: 60_000,
      fn: async ({ assertValid }) => {
        const documents = MongoDatasetCollection.find({ 'training.status': 'active' }, { _id: 1 })
          .read('primary')
          .lean()
          .cursor();

        for await (const { _id } of documents) {
          assertValid();
          const collectionId = String(_id);
          await reconcileDatasetTraining(collectionId).catch((error) => {
            logger.error('Dataset training reconciliation failed for collection', {
              collectionId,
              error
            });
          });
        }
        await reconcilePausedDocuments(assertValid);
      }
    });
  } catch (error) {
    if (!(error instanceof RedisLeaseUnavailableError)) throw error;
  }
};

/** 每个暂停团队查一次主库额度，扩容、删数据或充值回调中断可由下一次对账恢复；待处理 QA 随集合/知识库清理，不单独按 30 天过期。 */
async function reconcilePausedDocuments(assertValid: () => void) {
  const pausedStatuses = [...datasetTrainingPausedStatuses];
  const teams = await MongoDatasetCollection.distinct('teamId', {
    'training.status': { $in: pausedStatuses }
  }).read('primary');

  for (const id of teams) {
    assertValid();
    const teamId = String(id);
    await resumeUnpaidDatasetTraining({
      teamId,
      refreshBalance: true
    }).catch((error) => {
      logger.error('Failed to reconcile paused dataset training', { teamId, error });
    });
  }
}
