import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import type { Job } from '@fastgpt/dal/redis/bullmq';
import { collectionUpdateMQService, type CollectionUpdateJobData } from '@fastgpt/dal/redis/bullmq';
import { getLogger, LogCategories } from '../../../common/logger';

export type { CollectionUpdateJobData } from '@fastgpt/dal/redis/bullmq';

const logger = getLogger(LogCategories.MODULE.DATASET.COLLECTION);

/**
 * Initialize Collection Update Worker
 * This worker handles collection updates (updateTime, etc.) with debounce mechanism
 */
export const initCollectionUpdateWorker = () => {
  const worker = collectionUpdateMQService.getWorker(async (job: Job<CollectionUpdateJobData>) => {
    const { collectionId } = job.data;

    try {
      // Update collection updateTime and other operations
      await injectRepo(DatasetCollectionRepoToken).updateMetadataById({
        id: String(collectionId),
        updateTime: new Date()
      });

      logger.debug('Collection updated', {
        collectionId
      });
    } catch (error) {
      logger.error('Failed to update collection', {
        collectionId,
        error
      });
      throw error;
    }
  });

  logger.info('Collection Update worker initialized');
  return worker;
};

/**
 * Push collection update job to queue with debounce
 * @param data - Job payload ({ teamId, datasetId, collectionId })
 */
export const pushCollectionUpdateJob = (data: CollectionUpdateJobData) =>
  collectionUpdateMQService.pushJob(data);
