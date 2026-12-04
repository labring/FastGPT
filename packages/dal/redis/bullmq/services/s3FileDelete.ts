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
  /** 可选幂等去重键（如 s3_ttls._id），让批量 keys 任务在 afterCommit 与 Cron 并发命中时去重。 */
  dedupeId?: string;
};

const s3DeleteJobOptions = defaultJobOptions;

const encodeJobIdPart = (value: string) => encodeURIComponent(value);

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

  /** 根据对象 key/prefix 生成幂等任务并投递到 S3 删除队列。 */
  async addJob(data: S3MQJobData): Promise<void> {
    const jobId = (() => {
      if (data.key) {
        return `s3-key-${encodeJobIdPart(data.bucketName)}|${encodeJobIdPart(data.key)}`;
      }
      if (data.keys) {
        return data.dedupeId
          ? `s3-ttl-${encodeJobIdPart(data.bucketName)}|${encodeJobIdPart(data.dedupeId)}`
          : undefined;
      }
      if (data.prefix) {
        return `s3-prefix-${encodeJobIdPart(data.bucketName)}|${encodeJobIdPart(data.prefix)}`;
      }
      throw new Error('Invalid s3 delete job data');
    })();

    const queue = this.getQueue();
    if (!jobId) {
      await queue.add('delete-s3-files', data, s3DeleteJobOptions);
      return;
    }

    await addOrRequeueFailedJob({
      queue,
      name: 'delete-s3-files',
      data,
      opts: { jobId, ...s3DeleteJobOptions }
    });
  }
}

export const s3FileDeleteMQService = new S3FileDeleteMQService();
