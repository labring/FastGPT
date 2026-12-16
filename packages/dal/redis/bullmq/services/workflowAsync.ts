import { bullMQ, type BullMQBinding } from '../binding';
import { QueueNames } from '../names';
import { workflowQueueOptions, workflowWorkerOptions } from '../options';
import type { Job, Processor, Queue, Worker, WorkerOptions } from '../types';

export type WorkflowAsyncScheduleTriggerJobData = {
  kind: 'scheduleTrigger';
  appId: string;
  slotTime: number;
};

export type WorkflowAsyncJobData = WorkflowAsyncScheduleTriggerJobData;

export const WORKFLOW_ASYNC_SCHEDULE_TRIGGER_JOB_NAME = 'workflow_schedule_trigger';
export const WORKFLOW_ASYNC_DEFAULT_CONCURRENCY = 10;

/**
 * 构造定时触发工作流的稳定去重 jobId（使用 `-` 分隔以兼容 BullMQ 自定义 jobId 规范）。
 */
export const buildWorkflowScheduleJobId = ({
  appId,
  slotTime
}: {
  appId: string;
  slotTime: number;
}): string => `workflow-schedule-${appId}-${slotTime}`;

/**
 * 后台异步工作流队列服务（定时触发等非实时工作流，与在线实时对话队列物理隔离）。
 */
export class WorkflowAsyncMQService {
  constructor(private readonly binding: BullMQBinding = bullMQ) {}

  /** 获取后台异步工作流队列（`attempts: 1`，禁止静默重放非幂等工作流）。 */
  getQueue(): Queue<WorkflowAsyncJobData> {
    return this.binding.getQueue<WorkflowAsyncJobData>(
      QueueNames.workflowAsync,
      workflowQueueOptions
    );
  }

  /**
   * 创建后台异步工作流 Worker（默认并发 10、`maxStalledCount: 0`、`lockDuration: 120_000`）。
   */
  getWorker(
    processor: Processor<WorkflowAsyncJobData>,
    opts?: Omit<WorkerOptions, 'connection'>
  ): Worker<WorkflowAsyncJobData> {
    return this.binding.getWorker<WorkflowAsyncJobData>(QueueNames.workflowAsync, processor, {
      ...workflowWorkerOptions,
      ...opts,
      concurrency: opts?.concurrency ?? WORKFLOW_ASYNC_DEFAULT_CONCURRENCY
    });
  }

  /**
   * 按 `(appId, slotTime)` 投递轻量定时触发工作流任务，通过稳定 `jobId` 保证同一时间槽至多入队一次。
   */
  enqueueScheduleTrigger({
    appId,
    slotTime
  }: {
    appId: string;
    slotTime: number;
  }): Promise<Job<WorkflowAsyncJobData>> {
    const normalizedAppId = String(appId);
    const payload: WorkflowAsyncScheduleTriggerJobData = {
      kind: 'scheduleTrigger',
      appId: normalizedAppId,
      slotTime
    };

    return this.getQueue().add(WORKFLOW_ASYNC_SCHEDULE_TRIGGER_JOB_NAME, payload, {
      jobId: buildWorkflowScheduleJobId({
        appId: normalizedAppId,
        slotTime
      })
    });
  }
}

export const workflowAsyncMQService = new WorkflowAsyncMQService();
