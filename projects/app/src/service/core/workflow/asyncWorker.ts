import {
  WORKFLOW_ASYNC_DEFAULT_CONCURRENCY,
  workflowAsyncMQService,
  type WorkflowAsyncJobData
} from '@fastgpt/dal/redis/bullmq/services/workflowAsync';
import type { Job, Worker } from '@fastgpt/dal/redis/bullmq/types';
import { isExpectedBusinessError } from '@fastgpt/global/common/error/utils';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { runScheduledTriggerApp } from '@/service/core/app/utils';

const logger = getLogger(LogCategories.MODULE.WORKFLOW.DISPATCH);

/** 记录异步工作流任务失败现场（配合队列 `attempts: 1` 不再重试，预期业务错误降级为 info）。 */
const onWorkflowAsyncJobFailed = (
  job: Pick<Job<WorkflowAsyncJobData>, 'id' | 'data'> | undefined,
  error: Error
) => {
  const payload = {
    jobId: job?.id,
    kind: job?.data?.kind,
    appId: job?.data?.appId,
    slotTime: job?.data?.slotTime,
    error
  };
  if (isExpectedBusinessError(error)) {
    logger.info('Workflow async job failed', payload);
  } else {
    logger.error('Workflow async job failed', payload);
  }
};

/**
 * 后台异步工作流队列任务处理器（按 `kind` 分发定时触发等纯异步工作流任务）。
 */
export const processWorkflowAsyncJob = async (
  job: Pick<Job<WorkflowAsyncJobData>, 'id' | 'data'> & { attemptsStarted?: number }
): Promise<void> => {
  if (job.data.kind === 'scheduleTrigger') {
    await runScheduledTriggerApp({
      appId: job.data.appId,
      slotTime: job.data.slotTime,
      publishedVersionId: job.data.publishedVersionId,
      epoch: job.data.epoch ?? 1,
      attemptsStarted: job.attemptsStarted ?? 1,
      enableRecovery: true
    });
  }
};

/**
 * 滚动升级兼容：消费旧版 `workflowAsync` 队列任务的只排空处理器（严格关闭交接与 stall 重投，防旧消费者重复触发 POST）。
 */
export const processLegacyWorkflowAsyncJob = async (
  job: Pick<Job<WorkflowAsyncJobData>, 'id' | 'data'>
): Promise<void> => {
  if (job.data.kind === 'scheduleTrigger') {
    await runScheduledTriggerApp({
      appId: job.data.appId,
      slotTime: job.data.slotTime,
      publishedVersionId: job.data.publishedVersionId,
      enableRecovery: false
    });
  }
};

/**
 * 注册并启动阶段二 `workflowAsyncV2` 与旧版 `workflowAsync` 只排空 Worker（均纳入两阶段优雅停机排空）。
 */
export const initWorkflowAsyncWorker = (): Worker<WorkflowAsyncJobData> => {
  const legacyWorker = workflowAsyncMQService.getLegacyDrainWorker(processLegacyWorkflowAsyncJob, {
    concurrency: WORKFLOW_ASYNC_DEFAULT_CONCURRENCY
  });
  legacyWorker.off('failed', onWorkflowAsyncJobFailed).on('failed', onWorkflowAsyncJobFailed);

  const worker = workflowAsyncMQService.getWorker(processWorkflowAsyncJob, {
    concurrency: WORKFLOW_ASYNC_DEFAULT_CONCURRENCY
  });
  // `getWorker` 会复用同一单例 Worker；先 off 再 on 确保重复初始化不会叠加失败监听器。
  worker.off('failed', onWorkflowAsyncJobFailed).on('failed', onWorkflowAsyncJobFailed);
  return worker;
};
