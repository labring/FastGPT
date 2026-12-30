/**
 * 后台任务（BullMQ）异常事件留痕与 60s 有界去重（`ops_events`, `domain: 'queue'`, `datasource: 'log'`）。
 *
 * - 通过 `bullMQ.setObserver(...)` 单点挂载至 DAL `BullMQWorkerManager`，无需修改各业务队列处理器；
 * - 补齐 `collectionUpdate` / `datasetVectorIndex` / `wechatPoll` 等 `removeOnFail: true` 队列失败留痕，
 *   并记录所有队列最终失败、任务停滞与 Worker 断连/重启异常；
 * - 所有载荷经 `projectQueueJobData` 白名单投影与 `sanitizeQueueErrorText` 脱敏，全程非阻塞 `try/catch` fail-open。
 */
import { injectRepo } from '@fastgpt/dal/db/container';
import { OpsEventRepoToken } from '@fastgpt/dal/db/repos/opsEvent/repo';
import type { CreateOpsEventWriteInput } from '@fastgpt/dal/db/repos/opsEvent/repo.type';
import { bullMQ, UnrecoverableError } from '@fastgpt/dal/redis/bullmq';
import type { BullMQRuntimeObserver, Job } from '@fastgpt/dal/redis/bullmq/types';
import type { OpsEventLevel } from '@fastgpt/global/common/opsEvent/type';
import {
  isOpsQueueName,
  OPS_QUEUE_METADATA_MAP,
  type OpsQueueErrorCategory,
  type OpsQueueEventOperation,
  type OpsQueueName,
  type OpsQueueRefType
} from '@fastgpt/global/common/opsQueue/constants';
import { getLogger, LogCategories } from '../logger';
import { getTraceLogContext } from '../tracing/client';
import { projectQueueJobData, sanitizeQueueErrorText, sanitizeQueueJobId } from './redactor';

const logger = getLogger(LogCategories.INFRA.QUEUE);

const DEDUP_WINDOW_MS = 60_000;
const DEDUP_MAX_KEYS = 1_000;
const dedupMap = new Map<string, number>();

const shouldEmitEvent = (key: string, nowMs = Date.now()): boolean => {
  const lastMs = dedupMap.get(key);
  if (lastMs !== undefined && nowMs - lastMs < DEDUP_WINDOW_MS) {
    return false;
  }

  if (lastMs === undefined && dedupMap.size >= DEDUP_MAX_KEYS) {
    for (const [existingKey, existingMs] of dedupMap) {
      if (nowMs - existingMs >= DEDUP_WINDOW_MS) {
        dedupMap.delete(existingKey);
      }
    }
    if (dedupMap.size >= DEDUP_MAX_KEYS) {
      const oldestKey = dedupMap.keys().next().value;
      if (oldestKey !== undefined) {
        dedupMap.delete(oldestKey);
      }
    }
  }

  dedupMap.delete(key);
  dedupMap.set(key, nowMs);
  return true;
};

const extractStructuredErrorCode = (error: unknown): string | undefined => {
  if (typeof error !== 'object' || error === null) return undefined;
  if ('code' in error && typeof error.code === 'string' && error.code.trim().length > 0) {
    return error.code.trim().slice(0, 64);
  }
  if ('name' in error && typeof error.name === 'string' && error.name !== 'Error') {
    return error.name.trim().slice(0, 64);
  }
  return undefined;
};

const isJobRemovedOnFail = ({
  queueName,
  job
}: {
  queueName: OpsQueueName;
  job?: Job;
}): boolean => {
  const opt = job?.opts?.removeOnFail;
  if (opt === true) return true;
  if (typeof opt === 'number' && opt <= 0) return true;
  if (typeof opt === 'object' && opt !== null && 'count' in opt && opt.count === 0) return true;
  return OPS_QUEUE_METADATA_MAP[queueName].removesFailedJob;
};

const persistQueueOpsEvent = (data: CreateOpsEventWriteInput): void => {
  const handleFailure = (dbError: unknown) => {
    logger.warn('Failed to persist queue ops event', {
      queueName: data.resourceId,
      operation: data.operation,
      category: data.category,
      error: sanitizeQueueErrorText(dbError, 300)
    });
  };

  try {
    const repo = injectRepo(OpsEventRepoToken);
    void Promise.resolve()
      .then(() => repo.create({ data }))
      .catch(handleFailure);
  } catch (dbError) {
    handleFailure(dbError);
  }
};

const recordQueueEvent = (params: {
  queueName: OpsQueueName;
  level: OpsEventLevel;
  operation: OpsQueueEventOperation;
  category: OpsQueueErrorCategory;
  message: string;
  dedupKey: string;
  traceId?: string;
  sourceType?: OpsQueueRefType;
  sourceId?: string;
  teamId?: string;
  userId?: string;
  detail?: Extract<CreateOpsEventWriteInput, { domain: 'queue' }>['detail'];
  nowMs?: number;
}): void => {
  if (!shouldEmitEvent(params.dedupKey, params.nowMs)) {
    return;
  }

  const sanitizedMessage = sanitizeQueueErrorText(params.message) || 'Unknown queue error';
  const traceId = params.traceId?.trim() || getTraceLogContext()?.traceId?.trim() || undefined;

  const data: CreateOpsEventWriteInput = {
    domain: 'queue',
    level: params.level,
    operation: params.operation,
    category: params.category,
    resourceType: 'queue',
    resourceId: params.queueName,
    message: sanitizedMessage,
    ...(params.sourceType !== undefined ? { sourceType: params.sourceType } : {}),
    ...(params.sourceId !== undefined ? { sourceId: params.sourceId } : {}),
    ...(params.teamId !== undefined ? { teamId: params.teamId } : {}),
    ...(params.userId !== undefined ? { userId: params.userId } : {}),
    ...(traceId !== undefined ? { traceId } : {}),
    ...(params.detail ? { detail: params.detail } : {})
  };

  persistQueueOpsEvent(data);
};

/** 构造可复用的 BullMQ 异常观测器（便于单测直接验证事件过滤、脱敏与去重语义）。 */
export const createQueueOpsObserver = (options?: { now?: () => number }): BullMQRuntimeObserver => {
  const getNow = options?.now ?? (() => Date.now());

  return {
    onJobFailed: ({ queueName, job, error }) => {
      if (!isOpsQueueName(queueName)) return;

      const maxAttempts = Math.max(1, job?.opts?.attempts ?? 1);
      const attemptsMade = job?.attemptsMade ?? 0;
      const removeOnFail = isJobRemovedOnFail({ queueName, job });
      const isUnrecoverable = error instanceof UnrecoverableError;
      // job 为 undefined（如超 maxStalledCount 后 Redis 键已删）视为不可恢复终态失败，绝不静默丢弃。
      const isFinalAttempt = !job || attemptsMade >= maxAttempts || isUnrecoverable;

      // 仅记录最终失败或失败即从 Redis 清除的任务，避免普通队列中间退避重试刷屏。
      if (!isFinalAttempt && !removeOnFail) {
        return;
      }

      const projected = projectQueueJobData(queueName, job?.data);
      const safeJobId = job?.id ? sanitizeQueueJobId(queueName, String(job.id)) : undefined;
      const durationMs =
        typeof job?.processedOn === 'number' &&
        typeof job?.finishedOn === 'number' &&
        job.finishedOn >= job.processedOn
          ? job.finishedOn - job.processedOn
          : undefined;
      const errorCode = extractStructuredErrorCode(error);
      // 最终失败统一归类为 job_final_failed（同时通过 detail.removeOnFail 保留清除属性），
      // 避免 collectionUpdate 等多次重试 + removeOnFail 队列的最终失败与首次重试撞同一 dedupKey 被吞掉。
      const category: OpsQueueErrorCategory = isFinalAttempt
        ? 'job_final_failed'
        : 'job_transient_failed';

      // wechatPoll 等高频轮询队列按 shareId 维度 60s 去重，普通队列按脱敏 jobId/targetSummary 去重。
      const dedupScope =
        queueName === 'wechatPoll'
          ? (projected.primarySource?.id ?? safeJobId ?? 'global')
          : (safeJobId ?? projected.targetSummary ?? errorCode ?? 'global');

      recordQueueEvent({
        queueName,
        level: 'error',
        operation: 'job_failed',
        category,
        message: sanitizeQueueErrorText(error) || job?.failedReason || 'Job execution failed',
        dedupKey: `job_failed:${queueName}:${category}:${dedupScope}`,
        traceId: projected.traceId,
        sourceType: projected.primarySource?.type,
        sourceId: projected.primarySource?.id,
        teamId: projected.teamId,
        userId: projected.userId,
        detail: {
          ...(safeJobId ? { jobId: safeJobId } : {}),
          ...(job?.name ? { jobName: job.name } : {}),
          attemptsMade,
          maxAttempts,
          removeOnFail,
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(errorCode ? { errorCode } : {}),
          ...(projected.targetSummary ? { targetSummary: projected.targetSummary } : {})
        },
        nowMs: getNow()
      });
    },

    onJobStalled: ({ queueName, jobId }) => {
      if (!isOpsQueueName(queueName)) return;
      const safeJobId = sanitizeQueueJobId(queueName, jobId);
      recordQueueEvent({
        queueName,
        level: 'warn',
        operation: 'job_stalled',
        category: 'job_stalled',
        message: safeJobId
          ? `Job ${safeJobId} stalled (lock expired)`
          : 'BullMQ job stalled (lock expired)',
        dedupKey: `job_stalled:${queueName}:${safeJobId || 'global'}`,
        detail: safeJobId ? { jobId: safeJobId } : undefined,
        nowMs: getNow()
      });
    },

    onWorkerError: ({ queueName, error }) => {
      if (!isOpsQueueName(queueName)) return;
      const errorCode = extractStructuredErrorCode(error);
      recordQueueEvent({
        queueName,
        level: 'error',
        operation: 'worker_error',
        category: 'worker_error',
        message: sanitizeQueueErrorText(error) || 'BullMQ worker error',
        dedupKey: `worker_error:${queueName}:${errorCode ?? 'default'}`,
        detail: errorCode ? { errorCode } : undefined,
        nowMs: getNow()
      });
    },

    onWorkerClosed: ({ queueName, willRestart }) => {
      if (!isOpsQueueName(queueName)) return;
      recordQueueEvent({
        queueName,
        level: 'warn',
        operation: 'worker_closed',
        category: 'worker_disconnected',
        message: willRestart
          ? 'BullMQ worker closed unexpectedly, attempting automatic restart'
          : 'BullMQ worker closed unexpectedly',
        dedupKey: `worker_closed:${queueName}`,
        nowMs: getNow()
      });
    },

    onWorkerRestartFailed: ({ queueName, error }) => {
      if (!isOpsQueueName(queueName)) return;
      const errorCode = extractStructuredErrorCode(error);
      recordQueueEvent({
        queueName,
        level: 'error',
        operation: 'worker_restart_failed',
        category: 'worker_restart_failed',
        message: sanitizeQueueErrorText(error) || 'BullMQ worker restart failed',
        dedupKey: `worker_restart_failed:${queueName}`,
        detail: errorCode ? { errorCode } : undefined,
        nowMs: getNow()
      });
    }
  };
};

/** 向进程级 BullMQ Binding 挂载后台任务异常观测器（启动 Workers 前调用，幂等覆盖）。 */
export const registerQueueOpsObserver = (): void => {
  bullMQ.setObserver(createQueueOpsObserver());
};

/** 重置 60s 进程内去重窗口（仅供单测调用）。 */
export const resetQueueOpsEventDedupeForTest = (): void => {
  dedupMap.clear();
};
