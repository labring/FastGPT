import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { bullMQ, type BullMQBinding } from '../binding';
import { addOrRequeueFailedJob } from '../job-recovery';
import { QueueNames } from '../names';
import { defaultJobOptions, defaultWorkerOptions } from '../options';
import type { Processor, Queue, Worker } from '../types';

export type DatasetDeleteJobData = {
  teamId: string;
  datasetId: string;
};

const datasetDeleteQueueOptions = {
  defaultJobOptions
};

/** Dataset 删除队列的业务合同和生命周期入口。 */
export class DatasetDeleteMQService {
  constructor(
    private readonly binding: BullMQBinding = bullMQ,
    private readonly queueName:
      | QueueNames.datasetDelete
      | QueueNames.collectionDelete = QueueNames.datasetDelete
  ) {}

  /** 获取 Dataset 删除队列；队列对象由 binding 按名称懒加载并复用。 */
  getQueue(): Queue<DatasetDeleteJobData> {
    return this.binding.getQueue<DatasetDeleteJobData>(this.queueName, datasetDeleteQueueOptions);
  }

  /** 使用 service 统一的删除任务保留策略创建 Dataset 删除 Worker。 */
  getWorker(processor: Processor<DatasetDeleteJobData>): Worker<DatasetDeleteJobData> {
    return this.binding.getWorker<DatasetDeleteJobData>(this.queueName, processor, {
      concurrency: 1,
      ...defaultWorkerOptions
    });
  }

  /** 投递幂等的 Dataset 删除任务，并延迟一秒让请求先完成。 */
  addJob(data: DatasetDeleteJobData) {
    const normalizedData: DatasetDeleteJobData = {
      teamId: normalizeEntityId(String(data.teamId)),
      datasetId: normalizeEntityId(String(data.datasetId))
    };
    const jobId = `${normalizedData.teamId}-${normalizedData.datasetId}`;
    return addOrRequeueFailedJob({
      queue: this.getQueue(),
      name: this.queueName === QueueNames.datasetDelete ? 'delete_dataset' : 'delete_collection',
      data: normalizedData,
      opts: {
        jobId,
        delay: 1000
      }
    });
  }
}

export const datasetDeleteMQService = new DatasetDeleteMQService();

// 只共享按知识库去重的投递策略，独立队列避免旧 Worker 将集合清理当成整库删除。
export const collectionDeleteMQService = new DatasetDeleteMQService(
  bullMQ,
  QueueNames.collectionDelete
);
