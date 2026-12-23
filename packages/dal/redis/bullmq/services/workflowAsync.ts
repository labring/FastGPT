import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { bullMQ, type BullMQBinding } from '../binding';
import { QueueNames } from '../names';
import {
  WORKFLOW_ENQUEUE_DEDUPLICATION_TTL_MS,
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
}): string => `workflow-schedule-${normalizeEntityId(String(appId))}-${slotTime}`;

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
   * 按 `(appId, slotTime)` 投递轻量定时触发工作流任务：
   * - 随载荷透传抢槽时的 `publishedVersionId`，供消费者在计费/执行前核对版本是否已变更；
   * - 同时设置稳定 `jobId` 与带 TTL 的 `deduplication`，即使 Worker 在生产者收到 ACK 前即完成并删键，
   *   断线重连重发未确认 `add` 命令也不会触发二次执行。
   */
  enqueueScheduleTrigger({
    appId,
    slotTime,
    publishedVersionId
  }: {
    appId: string;
    slotTime: number;
    publishedVersionId?: string;
  }): Promise<Job<WorkflowAsyncJobData>> {
    const normalizedAppId = normalizeEntityId(String(appId));
    const normalizedPublishedVersionId =
      publishedVersionId !== undefined ? normalizeEntityId(String(publishedVersionId)) : undefined;
    const jobId = buildWorkflowScheduleJobId({
      appId: normalizedAppId,
      slotTime
    });
    const payload: WorkflowAsyncScheduleTriggerJobData = {
      kind: 'scheduleTrigger',
      appId: normalizedAppId,
      slotTime,
      ...(normalizedPublishedVersionId !== undefined
        ? { publishedVersionId: normalizedPublishedVersionId }
        : {})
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
