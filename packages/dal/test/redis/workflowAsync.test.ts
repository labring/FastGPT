import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isWorkflowQueueName,
  QueueNames,
  WORKFLOW_QUEUE_NAMES
} from '@fastgpt/dal/redis/bullmq/names';
import {
  DEFAULT_WORKFLOW_SHUTDOWN_GRACE_MS,
  defaultRemoveOnFail,
  WORKFLOW_COMPLETED_JOB_RETENTION_AGE_SECONDS,
  WORKFLOW_ENQUEUE_DEDUPLICATION_TTL_MS,
  WORKFLOW_LOCK_DURATION_MS,
  WORKFLOW_STALLED_INTERVAL_MS,
  workflowJobOptions,
  workflowQueueOptions,
  workflowRemoveOnComplete,
  workflowWorkerOptions
} from '@fastgpt/dal/redis/bullmq/options';
import {
  buildWorkflowScheduleJobId,
  buildWorkflowScheduledTaskJobId,
  WORKFLOW_ASYNC_DEFAULT_CONCURRENCY,
  WORKFLOW_ASYNC_SCHEDULE_TRIGGER_JOB_NAME,
  WORKFLOW_ASYNC_SCHEDULED_TASK_JOB_NAME,
  WorkflowAsyncMQService,
  workflowAsyncMQService
} from '@fastgpt/dal/redis/bullmq/services/workflowAsync';

const mocks = vi.hoisted(() => {
  const add = vi.fn();
  const getJob = vi.fn();
  const worker = { name: 'workflowAsync' };
  return {
    add,
    getJob,
    worker,
    runtime: {
      getQueue: vi.fn(() => ({ add, getJob })),
      getWorker: vi.fn(() => worker)
    },
    redisRuntime: {
      getLogger: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }))
    }
  };
});

vi.mock('@fastgpt/dal/redis/bullmq/context', () => ({
  getRedisBullMQRuntime: () => mocks.runtime
}));

vi.mock('@fastgpt/dal/redis/runtime', () => ({
  getRedisRuntime: () => mocks.redisRuntime
}));

describe('Workflow dual-lane BullMQ config and WorkflowAsyncMQService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.add.mockResolvedValue({ id: 'job-1' });
  });

  it('registers workflowRealtime and workflowAsync dual-lane queue names and predicate', () => {
    expect(QueueNames.workflowRealtime).toBe('workflowRealtime');
    expect(QueueNames.workflowAsync).toBe('workflowAsync');
    expect(QueueNames.workflowScheduledTask).toBe('workflowScheduledTask');
    expect(WORKFLOW_QUEUE_NAMES).toEqual([
      QueueNames.workflowRealtime,
      QueueNames.workflowAsync,
      QueueNames.workflowScheduledTask
    ]);

    expect(isWorkflowQueueName(QueueNames.workflowRealtime)).toBe(true);
    expect(isWorkflowQueueName(QueueNames.workflowAsync)).toBe(true);
    expect(isWorkflowQueueName(QueueNames.workflowScheduledTask)).toBe(true);
    expect(isWorkflowQueueName(QueueNames.datasetSync)).toBe(false);
    expect(isWorkflowQueueName(QueueNames.evaluation)).toBe(false);
    expect(isWorkflowQueueName(QueueNames.wechatReply)).toBe(false);
    expect(isWorkflowQueueName('unknownQueue')).toBe(false);
  });

  it('enforces At-Most-Once workflow job and bounded stall detection budget strictly below lease/observer timeouts', () => {
    expect(WORKFLOW_LOCK_DURATION_MS).toBe(30_000);
    expect(WORKFLOW_STALLED_INTERVAL_MS).toBe(10_000);
    expect(DEFAULT_WORKFLOW_SHUTDOWN_GRACE_MS).toBe(5_000);
    expect(WORKFLOW_COMPLETED_JOB_RETENTION_AGE_SECONDS).toBe(300);
    expect(WORKFLOW_ENQUEUE_DEDUPLICATION_TTL_MS).toBe(10 * 60_000);
    expect(workflowRemoveOnComplete).toEqual({
      age: 300,
      count: 10000
    });
    expect(workflowJobOptions).toEqual({
      attempts: 1,
      removeOnComplete: workflowRemoveOnComplete,
      removeOnFail: defaultRemoveOnFail
    });
    expect(workflowJobOptions.backoff).toBeUndefined();
    expect(workflowQueueOptions).toEqual({
      defaultJobOptions: workflowJobOptions
    });
    expect(workflowWorkerOptions).toEqual({
      maxStalledCount: 1,
      lockDuration: 30_000,
      stalledInterval: 10_000,
      removeOnComplete: workflowRemoveOnComplete,
      removeOnFail: defaultRemoveOnFail
    });
  });

  it('builds BullMQ-safe schedule trigger jobId and enqueues lightweight schedule trigger jobs with deduplication TTL', async () => {
    expect(workflowAsyncMQService).toBeInstanceOf(WorkflowAsyncMQService);

    const appId = '65f000000000000000000001';
    const slotTime = 1765872000000;
    const expectedJobId = `workflow-schedule-${appId}-${slotTime}`;
    const expectedJobOpts = {
      jobId: expectedJobId,
      deduplication: { id: expectedJobId, ttl: WORKFLOW_ENQUEUE_DEDUPLICATION_TTL_MS }
    };

    expect(buildWorkflowScheduleJobId({ appId, slotTime })).toBe(expectedJobId);
    expect(expectedJobId).not.toContain(':');

    await expect(
      workflowAsyncMQService.enqueueScheduleTrigger({
        appId,
        slotTime,
        publishedVersionId: '65f000000000000000000099'
      })
    ).resolves.toEqual({ id: 'job-1' });
    await workflowAsyncMQService.enqueueScheduleTrigger({ appId, slotTime });

    expect(mocks.runtime.getQueue).toHaveBeenCalledWith(
      QueueNames.workflowAsync,
      workflowQueueOptions
    );
    expect(mocks.add).toHaveBeenNthCalledWith(
      1,
      WORKFLOW_ASYNC_SCHEDULE_TRIGGER_JOB_NAME,
      { kind: 'scheduleTrigger', appId, slotTime, publishedVersionId: '65f000000000000000000099' },
      expectedJobOpts
    );
    expect(mocks.add).toHaveBeenNthCalledWith(
      2,
      WORKFLOW_ASYNC_SCHEDULE_TRIGGER_JOB_NAME,
      { kind: 'scheduleTrigger', appId, slotTime },
      expectedJobOpts
    );

    mocks.getJob.mockResolvedValueOnce({ id: `${expectedJobId}-e2` }).mockResolvedValueOnce(null);
    await expect(
      workflowAsyncMQService.hasScheduleJob({ appId, slotTime, epoch: 2 })
    ).resolves.toBe(true);
    await expect(
      workflowAsyncMQService.hasScheduleJob({ appId, slotTime, epoch: 2 })
    ).resolves.toBe(false);
    expect(mocks.getJob).toHaveBeenCalledWith(`${expectedJobId}-e2`);
  });

  it('normalizes uppercase 24-hex appId and publishedVersionId while preserving non-hex case', async () => {
    const upperAppId = '65F000000000000000000A04';
    const lowerAppId = upperAppId.toLowerCase();
    const upperVersionId = '65F000000000000000000B09';
    const lowerVersionId = upperVersionId.toLowerCase();
    const slotTime = 1765872000000;
    const expectedJobId = `workflow-schedule-${lowerAppId}-${slotTime}`;

    expect(buildWorkflowScheduleJobId({ appId: upperAppId, slotTime })).toBe(expectedJobId);
    expect(buildWorkflowScheduleJobId({ appId: 'CustomApp-Case', slotTime })).toBe(
      `workflow-schedule-CustomApp-Case-${slotTime}`
    );

    await workflowAsyncMQService.enqueueScheduleTrigger({
      appId: upperAppId,
      slotTime,
      publishedVersionId: upperVersionId
    });

    expect(mocks.add).toHaveBeenCalledWith(
      WORKFLOW_ASYNC_SCHEDULE_TRIGGER_JOB_NAME,
      {
        kind: 'scheduleTrigger',
        appId: lowerAppId,
        slotTime,
        publishedVersionId: lowerVersionId
      },
      {
        jobId: expectedJobId,
        deduplication: { id: expectedJobId, ttl: WORKFLOW_ENQUEUE_DEDUPLICATION_TTL_MS }
      }
    );
  });

  it('builds epoch-aware scheduled task jobIds and checks scheduled task job existence', async () => {
    const appId = '65f000000000000000000001';
    const taskId = '65f000000000000000000002';
    const otherTaskId = '65f000000000000000000003';
    const slotTime = 1765872000000;
    const baseJobId = `workflow-scheduled-task-${appId}-${taskId}-${slotTime}`;
    const epochJobId = `${baseJobId}-e2`;

    // 代次缺省或为 1 时 jobId 与历史保持一致；代次大于 1 时追加后缀。
    expect(buildWorkflowScheduledTaskJobId({ appId, taskId, slotTime })).toBe(baseJobId);
    expect(buildWorkflowScheduledTaskJobId({ appId, taskId, slotTime, epoch: 1 })).toBe(baseJobId);
    expect(buildWorkflowScheduledTaskJobId({ appId, taskId, slotTime, epoch: 2 })).toBe(epochJobId);
    // 同槽不同任务的 jobId 彼此独立。
    expect(buildWorkflowScheduledTaskJobId({ appId, taskId: otherTaskId, slotTime })).not.toBe(
      baseJobId
    );

    await workflowAsyncMQService.enqueueScheduledTask({ appId, taskId, slotTime });
    // 多定时任务投递到独立队列：旧版本 Worker 只消费 workflowAsync，不会静默吞掉新任务。
    expect(mocks.runtime.getQueue).toHaveBeenCalledWith(
      QueueNames.workflowScheduledTask,
      workflowQueueOptions
    );
    expect(mocks.add).toHaveBeenNthCalledWith(
      1,
      WORKFLOW_ASYNC_SCHEDULED_TASK_JOB_NAME,
      { kind: 'scheduledTask', appId, taskId, slotTime },
      {
        jobId: baseJobId,
        deduplication: { id: baseJobId, ttl: WORKFLOW_ENQUEUE_DEDUPLICATION_TTL_MS }
      }
    );

    // 停机交接 / 硬崩接管的接力投递：代次写入载荷，jobId 带代次后缀。
    await workflowAsyncMQService.enqueueScheduledTask({ appId, taskId, slotTime, epoch: 2 });
    expect(mocks.add).toHaveBeenNthCalledWith(
      2,
      WORKFLOW_ASYNC_SCHEDULED_TASK_JOB_NAME,
      { kind: 'scheduledTask', appId, taskId, slotTime, epoch: 2 },
      {
        jobId: epochJobId,
        deduplication: { id: epochJobId, ttl: WORKFLOW_ENQUEUE_DEDUPLICATION_TTL_MS }
      }
    );

    mocks.getJob.mockResolvedValueOnce({ id: epochJobId }).mockResolvedValueOnce(null);
    await expect(
      workflowAsyncMQService.hasScheduledTaskJob({ appId, taskId, slotTime, epoch: 2 })
    ).resolves.toBe(true);
    await expect(
      workflowAsyncMQService.hasScheduledTaskJob({ appId, taskId, slotTime, epoch: 2 })
    ).resolves.toBe(false);
    expect(mocks.getJob).toHaveBeenCalledWith(epochJobId);
  });

  it('registers the dedicated scheduled task worker on its own queue', () => {
    const processor = vi.fn();

    expect(workflowAsyncMQService.getScheduledTaskWorker(processor)).toBe(mocks.worker);
    expect(mocks.runtime.getWorker).toHaveBeenCalledWith(
      QueueNames.workflowScheduledTask,
      processor,
      expect.objectContaining({
        concurrency: 10,
        maxStalledCount: 1,
        lockDuration: 30_000,
        stalledInterval: 10_000
      })
    );
  });

  it('configures workflowAsync worker with default concurrency 10 and overrides BullMQBinding stall/lock defaults', () => {
    expect(WORKFLOW_ASYNC_DEFAULT_CONCURRENCY).toBe(10);
    const processor = vi.fn();

    expect(workflowAsyncMQService.getWorker(processor)).toBe(mocks.worker);
    expect(mocks.runtime.getWorker).toHaveBeenNthCalledWith(
      1,
      QueueNames.workflowAsync,
      processor,
      expect.objectContaining({
        concurrency: 10,
        maxStalledCount: 1,
        lockDuration: 30_000,
        stalledInterval: 10_000,
        removeOnComplete: workflowRemoveOnComplete,
        removeOnFail: defaultRemoveOnFail
      })
    );

    workflowAsyncMQService.getWorker(processor, { concurrency: 4, lockDuration: 180_000 });
    expect(mocks.runtime.getWorker).toHaveBeenNthCalledWith(
      2,
      QueueNames.workflowAsync,
      processor,
      expect.objectContaining({
        concurrency: 4,
        maxStalledCount: 1,
        lockDuration: 180_000,
        stalledInterval: 10_000,
        removeOnComplete: workflowRemoveOnComplete,
        removeOnFail: defaultRemoveOnFail
      })
    );
  });
});
