import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isWorkflowQueueName,
  QueueNames,
  WORKFLOW_QUEUE_NAMES
} from '@fastgpt/dal/redis/bullmq/names';
import {
  defaultRemoveOnComplete,
  defaultRemoveOnFail,
  WORKFLOW_LOCK_DURATION_MS,
  workflowJobOptions,
  workflowQueueOptions,
  workflowWorkerOptions
} from '@fastgpt/dal/redis/bullmq/options';
import {
  buildWorkflowScheduleJobId,
  WORKFLOW_ASYNC_DEFAULT_CONCURRENCY,
  WORKFLOW_ASYNC_SCHEDULE_TRIGGER_JOB_NAME,
  WorkflowAsyncMQService,
  workflowAsyncMQService
} from '@fastgpt/dal/redis/bullmq/services/workflowAsync';

const mocks = vi.hoisted(() => {
  const add = vi.fn();
  const worker = { name: 'workflowAsync' };
  return {
    add,
    worker,
    runtime: {
      getQueue: vi.fn(() => ({ add })),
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
    expect(WORKFLOW_QUEUE_NAMES).toEqual([QueueNames.workflowRealtime, QueueNames.workflowAsync]);

    expect(isWorkflowQueueName(QueueNames.workflowRealtime)).toBe(true);
    expect(isWorkflowQueueName(QueueNames.workflowAsync)).toBe(true);
    expect(isWorkflowQueueName(QueueNames.datasetSync)).toBe(false);
    expect(isWorkflowQueueName(QueueNames.evaluation)).toBe(false);
    expect(isWorkflowQueueName(QueueNames.wechatReply)).toBe(false);
    expect(isWorkflowQueueName('unknownQueue')).toBe(false);
  });

  it('enforces At-Most-Once workflow job and worker options without silent retries or stall requeue', () => {
    expect(WORKFLOW_LOCK_DURATION_MS).toBe(120_000);
    expect(workflowJobOptions).toEqual({
      attempts: 1,
      removeOnComplete: defaultRemoveOnComplete,
      removeOnFail: defaultRemoveOnFail
    });
    expect(workflowJobOptions.backoff).toBeUndefined();
    expect(workflowQueueOptions).toEqual({
      defaultJobOptions: workflowJobOptions
    });
    expect(workflowWorkerOptions).toEqual({
      maxStalledCount: 0,
      lockDuration: 120_000,
      removeOnComplete: { count: 0 },
      removeOnFail: defaultRemoveOnFail
    });
  });

  it('builds BullMQ-safe schedule trigger jobId and enqueues lightweight schedule trigger jobs', async () => {
    expect(workflowAsyncMQService).toBeInstanceOf(WorkflowAsyncMQService);

    const appId = '65f000000000000000000001';
    const slotTime = 1765872000000;
    const expectedJobId = `workflow-schedule-${appId}-${slotTime}`;

    expect(buildWorkflowScheduleJobId({ appId, slotTime })).toBe(expectedJobId);
    expect(expectedJobId).not.toContain(':');

    await expect(
      workflowAsyncMQService.enqueueScheduleTrigger({ appId, slotTime })
    ).resolves.toEqual({ id: 'job-1' });

    expect(mocks.runtime.getQueue).toHaveBeenCalledWith(
      QueueNames.workflowAsync,
      workflowQueueOptions
    );
    expect(mocks.add).toHaveBeenCalledWith(
      WORKFLOW_ASYNC_SCHEDULE_TRIGGER_JOB_NAME,
      {
        kind: 'scheduleTrigger',
        appId,
        slotTime
      },
      {
        jobId: expectedJobId
      }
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
        maxStalledCount: 0,
        lockDuration: 120_000,
        removeOnComplete: { count: 0 },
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
        maxStalledCount: 0,
        lockDuration: 180_000,
        removeOnComplete: { count: 0 },
        removeOnFail: defaultRemoveOnFail
      })
    );
  });
});
