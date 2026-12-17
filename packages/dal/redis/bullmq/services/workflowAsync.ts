import { bullMQ, type BullMQBinding } from '../binding';
import { QueueNames } from '../names';
import {
  WORKFLOW_ENQUEUE_DEDUPLICATION_TTL_MS,
  workflowLegacyWorkerOptions,
  workflowQueueOptions,
  workflowWorkerOptions
} from '../options';
import type { Job, Processor, Queue, Worker, WorkerOptions } from '../types';

export type WorkflowAsyncScheduleTriggerJobData = {
  kind: 'scheduleTrigger';
  appId: string;
  slotTime: number;
  /** 扫描抢槽时参与 CAS 的发布版本指针（历史无发布指针的应用为 undefined）。 */
  publishedVersionId?: string;
  /** 可选执行代次（初始投递省略视为 1；优雅停机交接时显式递增为 2）。 */
  epoch?: number;
};

export type WorkflowAsyncJobData = WorkflowAsyncScheduleTriggerJobData;

export const WORKFLOW_ASYNC_SCHEDULE_TRIGGER_JOB_NAME = 'workflow_schedule_trigger';
export const WORKFLOW_ASYNC_DEFAULT_CONCURRENCY = 10;

/**
 * 构造定时触发工作流的稳定去重 jobId（使用 `-` 分隔以兼容 BullMQ 自定义 jobId 规范）。
 */
export const buildWorkflowScheduleJobId = ({
  appId,
  slotTime,
  epoch
}: {
  appId: string;
  slotTime: number;
  epoch?: number;
}): string =>
  epoch !== undefined && epoch > 1
    ? `workflow-schedule-${appId}-${slotTime}-e${epoch}`
    : `workflow-schedule-${appId}-${slotTime}`;

/**
 * 后台异步工作流队列服务（定时触发等非实时工作流，与在线实时对话队列物理隔离）。
 */
export class WorkflowAsyncMQService {
  constructor(private readonly binding: BullMQBinding = bullMQ) {}

  /** 获取阶段二后台异步工作流队列（`workflowAsyncV2`，与旧版 `workflowAsync` 物理隔离防旧消费者误接交接/stall 任务）。 */
  getQueue(): Queue<WorkflowAsyncJobData> {
    return this.binding.getQueue<WorkflowAsyncJobData>(
      QueueNames.workflowAsyncV2,
      workflowQueueOptions
    );
  }

  /**
   * 创建阶段二后台异步工作流 Worker（`workflowAsyncV2`，默认并发 10、`maxStalledCount: 1`、`lockDuration: 30_000`）。
   */
  getWorker(
    processor: Processor<WorkflowAsyncJobData>,
    opts?: Omit<WorkerOptions, 'connection'>
  ): Worker<WorkflowAsyncJobData> {
    return this.binding.getWorker<WorkflowAsyncJobData>(QueueNames.workflowAsyncV2, processor, {
      ...workflowWorkerOptions,
      ...opts,
      concurrency: opts?.concurrency ?? WORKFLOW_ASYNC_DEFAULT_CONCURRENCY
    });
  }

  /** 滚动升级期排空旧版 `workflowAsync` 队列的兼容 Worker（严格 `maxStalledCount: 0`，不触发交接或 stall 重投）。 */
  getLegacyDrainWorker(
    processor: Processor<WorkflowAsyncJobData>,
    opts?: Omit<WorkerOptions, 'connection'>
  ): Worker<WorkflowAsyncJobData> {
    return this.binding.getWorker<WorkflowAsyncJobData>(QueueNames.workflowAsync, processor, {
      ...workflowLegacyWorkerOptions,
      ...opts,
      concurrency: opts?.concurrency ?? WORKFLOW_ASYNC_DEFAULT_CONCURRENCY
    });
  }

  /** 检查指定代次的定时触发任务是否已存在于 `workflowAsyncV2` 队列，供交接入队回执丢失后的归属核验。 */
  async hasScheduleJob({
    appId,
    slotTime,
    epoch
  }: {
    appId: string;
    slotTime: number;
    epoch?: number;
  }): Promise<boolean> {
    const jobId = buildWorkflowScheduleJobId({
      appId: String(appId),
      slotTime,
      epoch
    });
    return Boolean(await this.getQueue().getJob(jobId));
  }

  /**
   * 按 `(appId, slotTime)` 投递轻量定时触发工作流任务：
   * - 随载荷透传抢槽时的 `publishedVersionId`，供消费者在计费/执行前核对版本是否已变更；
   * - 同时设置稳定 `jobId` 与带 TTL 的 `deduplication`，即使 Worker 在生产者收到 ACK 前即完成并删键，
   *   断线重连重发未确认 `add` 命令也不会触发二次执行。
   */
  enqueueScheduleTrigger({
    appId,
    slotTime,
    publishedVersionId,
    epoch
  }: {
    appId: string;
    slotTime: number;
    publishedVersionId?: string;
    epoch?: number;
  }): Promise<Job<WorkflowAsyncJobData>> {
    const normalizedAppId = String(appId);
    const jobId = buildWorkflowScheduleJobId({
      appId: normalizedAppId,
      slotTime,
      epoch
    });
    const payload: WorkflowAsyncScheduleTriggerJobData = {
      kind: 'scheduleTrigger',
      appId: normalizedAppId,
      slotTime,
      ...(publishedVersionId !== undefined ? { publishedVersionId } : {}),
      ...(epoch !== undefined && epoch > 1 ? { epoch } : {})
    };

    return this.getQueue().add(WORKFLOW_ASYNC_SCHEDULE_TRIGGER_JOB_NAME, payload, {
      jobId,
      deduplication: {
        id: jobId,
        ttl: WORKFLOW_ENQUEUE_DEDUPLICATION_TTL_MS
      }
    });
  }
}

export const workflowAsyncMQService = new WorkflowAsyncMQService();
