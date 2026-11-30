import { bullMQ } from '../binding';
import { QueueNames } from '../names';
import { fastExponentialBackoff } from '../options';
import type { Processor, Queue, Worker } from '../types';
import { ObjectIdSchema } from '@fastgpt/global/common/type/mongo';

export type DatasetTrainingJobData = { collectionId: string };

const getQueue = (): Queue<DatasetTrainingJobData> =>
  bullMQ.getQueue<DatasetTrainingJobData>(QueueNames.datasetTraining, {
    defaultJobOptions: { attempts: 3, backoff: fastExponentialBackoff, removeOnComplete: true }
  });

/** 文档尚有非终态 Job 时合并投递，Job 完成后的漏投由业务回查补齐。 */
const enqueueBatch = (collectionIds: string[]) =>
  getQueue().addBulk(
    collectionIds.map((id) => {
      const collectionId = ObjectIdSchema.parse(id).toLowerCase();
      return {
        name: QueueNames.datasetTraining,
        data: { collectionId },
        opts: { deduplication: { id: collectionId } }
      };
    })
  );

const getWorker = (
  processor: Processor<DatasetTrainingJobData>,
  concurrency: number
): Worker<DatasetTrainingJobData> =>
  bullMQ.getWorker(QueueNames.datasetTraining, processor, { concurrency });

export const datasetTrainingMQService = { getQueue, enqueueBatch, getWorker };
