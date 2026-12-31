import {
  WORKFLOW_ASYNC_DEFAULT_CONCURRENCY,
  workflowAsyncMQService,
  type WorkflowAsyncJobData,
  type WorkflowAsyncScheduledTaskJobData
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
    taskId: job?.data && job.data.kind === 'scheduledTask' ? job.data.taskId : undefined,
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
  } else if (job.data.kind === 'scheduledTask') {
    // 多定时任务与旧单定时器共用同一套代次接管 / 结算机制：
    // 透传 attemptsStarted 与代次，Worker 在执行确认前崩溃时由 stall 重投接管原对话，不再新开一轮。
    await runScheduledTriggerApp({
      appId: job.data.appId,
      taskId: job.data.taskId,
      slotTime: job.data.slotTime,
      epoch: job.data.epoch ?? 1,
      attemptsStarted: job.attemptsStarted ?? 1,
      enableRecovery: true
    });
  }
};

/**
 * 注册并启动后台异步工作流 Worker（`QueueNames.workflowAsync`，纳入两阶段优雅停机排空）。
 */
export const initWorkflowAsyncWorker = (): Worker<WorkflowAsyncJobData> => {
  const worker = workflowAsyncMQService.getWorker(processWorkflowAsyncJob, {
    concurrency: WORKFLOW_ASYNC_DEFAULT_CONCURRENCY
  });
  // `getWorker` 会复用同一单例 Worker；先 off 再 on 确保重复初始化不会叠加失败监听器。
  worker.off('failed', onWorkflowAsyncJobFailed).on('failed', onWorkflowAsyncJobFailed);
  return worker;
};

/**
 * 注册并启动多定时任务 Worker（`QueueNames.workflowScheduledTask`，纳入两阶段优雅停机排空）。
 * 与 `workflowAsync` 物理隔离：旧版本 Worker 只消费 `workflowAsync`，
 * 滚动升级窗口内不会把多定时任务当成未知任务直接丢弃。
 */
export const initWorkflowScheduledTaskWorker = (): Worker<WorkflowAsyncScheduledTaskJobData> => {
  const worker = workflowAsyncMQService.getScheduledTaskWorker(processWorkflowAsyncJob, {
    concurrency: WORKFLOW_ASYNC_DEFAULT_CONCURRENCY
  });
  worker.off('failed', onWorkflowAsyncJobFailed).on('failed', onWorkflowAsyncJobFailed);
  return worker;
};
