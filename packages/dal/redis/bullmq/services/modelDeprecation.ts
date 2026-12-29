import { z } from 'zod';
import { ScheduledModelDeprecationWriteSchema } from '../../../db/repos/aiModel/repo.type';
import { bullMQ, type BullMQBinding } from '../binding';
import { addOrRequeueFailedJob } from '../job-recovery';
import { QueueNames } from '../names';
import { defaultQueueOptions, defaultWorkerOptions } from '../options';
import type { Worker } from '../types';

/** Redis 传输使用 UTC ISO 字符串，进入 Worker 时恢复 Date 并校验任务动作与模型 ID。 */
const ModelDeprecationJobSchema = ScheduledModelDeprecationWriteSchema.extend({
  plannedDeprecationAt: z.iso.datetime().transform((value) => new Date(value))
});
type ModelDeprecationJobData = z.input<typeof ModelDeprecationJobSchema>;
export type ModelDeprecationTask = z.output<typeof ModelDeprecationJobSchema>;

const getJobId = ({ modelId, plannedDeprecationAt, action }: ModelDeprecationTask) =>
  `${QueueNames.modelDeprecation}:${modelId}:${action}:${plannedDeprecationAt.getTime()}`;

/** 预警和停用共用一个队列，按模型、动作与原排期去重。 */
export class ModelDeprecationMQService {
  constructor(private readonly binding: BullMQBinding = bullMQ) {}

  private getQueue() {
    return this.binding.getQueue<ModelDeprecationJobData>(
      QueueNames.modelDeprecation,
      defaultQueueOptions
    );
  }

  getWorker(
    process: (task: ModelDeprecationTask) => Promise<void>
  ): Worker<ModelDeprecationJobData> {
    return this.binding.getWorker<ModelDeprecationJobData>(
      QueueNames.modelDeprecation,
      (job) => process(ModelDeprecationJobSchema.parse(job.data)),
      { ...defaultWorkerOptions, concurrency: 1 }
    );
  }

  async addJob(task: ModelDeprecationTask, runAt: number) {
    const { modelId, plannedDeprecationAt, action } = task;
    await addOrRequeueFailedJob({
      queue: this.getQueue(),
      name: QueueNames.modelDeprecation,
      data: { modelId, plannedDeprecationAt: plannedDeprecationAt.toISOString(), action },
      opts: { jobId: getJobId(task), delay: Math.max(0, runAt - Date.now()) }
    });
  }

  /** 尝试撤销两个等待任务。执行中的任务由模型日期和启停状态的条件更新保护。 */
  async cancelJobs(task: Omit<ModelDeprecationTask, 'action'>) {
    const queue = this.getQueue();
    await Promise.all([
      queue.remove(getJobId({ ...task, action: 'warn' })),
      queue.remove(getJobId({ ...task, action: 'disable' }))
    ]);
  }
}

export const modelDeprecationMQService = new ModelDeprecationMQService();
