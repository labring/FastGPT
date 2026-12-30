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
  /** 可选执行代次（初始投递省略视为 1；优雅停机交接或硬崩接管时显式递增）。 */
  epoch?: number;
};

export type WorkflowAsyncScheduledTaskJobData = {
  kind: 'scheduledTask';
  appId: string;
  taskId: string;
  slotTime: number;
  /** 可选执行代次（初始投递省略视为 1；优雅停机交接或硬崩接管时显式递增）。 */
  epoch?: number;
};

export type WorkflowAsyncJobData =
  | WorkflowAsyncScheduleTriggerJobData
  | WorkflowAsyncScheduledTaskJobData;

export const WORKFLOW_ASYNC_SCHEDULE_TRIGGER_JOB_NAME = 'workflow_schedule_trigger';
export const WORKFLOW_ASYNC_SCHEDULED_TASK_JOB_NAME = 'workflow_scheduled_task';
export const WORKFLOW_ASYNC_DEFAULT_CONCURRENCY = 10;

/**
 * 构造多定时任务工作流的稳定去重 jobId（同一任务同一槽位仅执行一次）。
 * 代次大于 1 时追加 `-e{epoch}` 后缀，与旧单定时器的代次口径保持一致，
 * 便于停机交接与硬崩接管把接力任务投递到同一个任务的不同代次。
 */
export const buildWorkflowScheduledTaskJobId = ({
  appId,
  taskId,
  slotTime,
  epoch
}: {
  appId: string;
  taskId: string;
  slotTime: number;
  epoch?: number;
}): string => {
  const normalizedAppId = normalizeEntityId(String(appId));
  const normalizedTaskId = normalizeEntityId(String(taskId));
  const baseJobId = `workflow-scheduled-task-${normalizedAppId}-${normalizedTaskId}-${slotTime}`;
  return epoch !== undefined && epoch > 1 ? `${baseJobId}-e${epoch}` : baseJobId;
};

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
}): string => {
  const normalizedAppId = normalizeEntityId(String(appId));
  return epoch !== undefined && epoch > 1
    ? `workflow-schedule-${normalizedAppId}-${slotTime}-e${epoch}`
    : `workflow-schedule-${normalizedAppId}-${slotTime}`;
};

/**
 * 后台异步工作流队列服务（定时触发等非实时工作流，与在线实时对话队列物理隔离）。
 */
export class WorkflowAsyncMQService {
  constructor(private readonly binding: BullMQBinding = bullMQ) {}

  /** 获取后台异步工作流队列（`workflowAsync`）。 */
  getQueue(): Queue<WorkflowAsyncJobData> {
    return this.binding.getQueue<WorkflowAsyncJobData>(
      QueueNames.workflowAsync,
      workflowQueueOptions
    );
  }

  /**
   * 创建后台异步工作流 Worker（`workflowAsync`，默认并发 10、`maxStalledCount: 1`、`lockDuration: 30_000`）。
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
   * 获取多定时任务独立队列（`workflowScheduledTask`）。
   * 与 `workflowAsync` 物理隔离：旧版本 Worker 只消费 `workflowAsync`，
   * 滚动升级窗口内不会静默吞掉多定时任务（基线 Worker 只分发 `scheduleTrigger`）。
   */
  getScheduledTaskQueue(): Queue<WorkflowAsyncScheduledTaskJobData> {
    return this.binding.getQueue<WorkflowAsyncScheduledTaskJobData>(
      QueueNames.workflowScheduledTask,
      workflowQueueOptions
    );
  }

  /**
   * 创建多定时任务 Worker（`workflowScheduledTask`，默认并发 10、`maxStalledCount: 1`、`lockDuration: 30_000`）。
   */
  getScheduledTaskWorker(
    processor: Processor<WorkflowAsyncScheduledTaskJobData>,
    opts?: Omit<WorkerOptions, 'connection'>
  ): Worker<WorkflowAsyncScheduledTaskJobData> {
    return this.binding.getWorker<WorkflowAsyncScheduledTaskJobData>(
      QueueNames.workflowScheduledTask,
      processor,
      {
        ...workflowWorkerOptions,
        ...opts,
        concurrency: opts?.concurrency ?? WORKFLOW_ASYNC_DEFAULT_CONCURRENCY
      }
    );
  }

  /** 检查指定代次的定时触发任务是否已存在于 `workflowAsync` 队列，供交接入队回执丢失后的归属核验。 */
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
    const normalizedAppId = normalizeEntityId(String(appId));
    const normalizedPublishedVersionId =
      publishedVersionId !== undefined ? normalizeEntityId(String(publishedVersionId)) : undefined;
    const jobId = buildWorkflowScheduleJobId({
      appId: normalizedAppId,
      slotTime,
      epoch
    });
    const payload: WorkflowAsyncScheduleTriggerJobData = {
      kind: 'scheduleTrigger',
      appId: normalizedAppId,
      slotTime,
      ...(normalizedPublishedVersionId !== undefined
        ? { publishedVersionId: normalizedPublishedVersionId }
        : {}),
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

  /**
   * 检查指定代次的多定时任务是否已存在于 `workflowAsync` 队列，供交接入队回执丢失后的归属核验。
   */
  async hasScheduledTaskJob({
    appId,
    taskId,
    slotTime,
    epoch
  }: {
    appId: string;
    taskId: string;
    slotTime: number;
    epoch?: number;
  }): Promise<boolean> {
    const jobId = buildWorkflowScheduledTaskJobId({
      appId: String(appId),
      taskId: String(taskId),
      slotTime,
      epoch
    });
    return Boolean(await this.getScheduledTaskQueue().getJob(jobId));
  }

  /**
   * 按 `(appId, taskId, slotTime)` 投递多定时任务工作流：
   * 稳定 jobId + deduplication 保证同一任务同一到期槽位只入队一次。
   * `epoch` 用于停机交接与硬崩接管的接力投递：同一任务的不同代次是不同 job，
   * 但代次缺省时 jobId 与历史保持一致。
   */
  enqueueScheduledTask({
    appId,
    taskId,
    slotTime,
    epoch
  }: {
    appId: string;
    taskId: string;
    slotTime: number;
    epoch?: number;
  }): Promise<Job<WorkflowAsyncJobData>> {
    const normalizedAppId = normalizeEntityId(String(appId));
    const normalizedTaskId = normalizeEntityId(String(taskId));
    const jobId = buildWorkflowScheduledTaskJobId({
      appId: normalizedAppId,
      taskId: normalizedTaskId,
      slotTime,
      epoch
    });
    const payload: WorkflowAsyncScheduledTaskJobData = {
      kind: 'scheduledTask',
      appId: normalizedAppId,
      taskId: normalizedTaskId,
      slotTime,
      ...(epoch !== undefined && epoch > 1 ? { epoch } : {})
    };

    return this.getScheduledTaskQueue().add(WORKFLOW_ASYNC_SCHEDULED_TASK_JOB_NAME, payload, {
      jobId,
      deduplication: {
        id: jobId,
        ttl: WORKFLOW_ENQUEUE_DEDUPLICATION_TTL_MS
      }
    });
  }
}

export const workflowAsyncMQService = new WorkflowAsyncMQService();
