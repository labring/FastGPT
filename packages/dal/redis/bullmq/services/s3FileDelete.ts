import { bullMQ, type BullMQBinding } from '../binding';
import { addOrRequeueFailedJob } from '../job-recovery';
import { QueueNames } from '../names';
import { defaultJobOptions, defaultWorkerOptions } from '../options';
import type { Processor, Queue, Worker } from '../types';

export type S3MQJobData = {
  key?: string;
  keys?: string[];
  prefix?: string;
  bucketName: string;
  /** 新投递必须携带登记 ID。旧队列任务没有此字段，由 Worker 兼容消费。 */
  ttlId?: string;
};

/** S3 文件删除队列的业务合同和生命周期入口。 */
export class S3FileDeleteMQService {
  constructor(private readonly binding: BullMQBinding = bullMQ) {}

  /** 获取 S3 文件删除队列；对象存储删除 processor 由 common/s3 注入。 */
  getQueue(): Queue<S3MQJobData> {
    return this.binding.getQueue<S3MQJobData>(QueueNames.s3FileDelete, {
      defaultJobOptions
    });
  }

  /** 创建 S3 文件删除 Worker，统一保留策略仍由队列 service 管理。 */
  getWorker(processor: Processor<S3MQJobData>): Worker<S3MQJobData> {
    return this.binding.getWorker<S3MQJobData>(QueueNames.s3FileDelete, processor, {
      concurrency: 6,
      ...defaultWorkerOptions
    });
  }

  /** 同一登记在提交后和定时扫描中共用任务，不合并目标相同但需独立结清的登记。 */
  async addJob(data: S3MQJobData & { ttlId: string }): Promise<void> {
    if (!data.ttlId || !(data.key || data.keys?.length || data.prefix)) {
      throw new Error('Invalid s3 delete job data');
    }
    const jobId = `s3-ttl-${encodeURIComponent(data.bucketName)}|${encodeURIComponent(data.ttlId)}`;
    await addOrRequeueFailedJob({
      queue: this.getQueue(),
      name: 'delete-s3-files',
      data,
      opts: { jobId, ...defaultJobOptions }
    });
  }
}

export const s3FileDeleteMQService = new S3FileDeleteMQService();
