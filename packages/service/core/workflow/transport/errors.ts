import type { WorkflowTransportErrorPayload } from '@fastgpt/dal/redis/workflow/stream';
import { ERROR_RESPONSE } from '@fastgpt/global/common/error/errorCode';

export type WorkflowServiceUnavailableReason =
  | 'queue_timeout'
  | 'redis_memory_pressure'
  | 'stream_truncated'
  | 'enqueue_indeterminate';

/**
 * 工作流调度护栏触发的 503 服务暂不可用异常（排队超时、流式 Redis 内存水位超限、流截断或入队应答未知）。
 *
 * 携带 `httpStatus = 503` 与结构化 `reason`，供 `processError` 与 HTTP 入口按过载告警处理并返回标准 503。
 */
export class WorkflowServiceUnavailableError extends Error {
  readonly code = 503;
  readonly httpStatus = 503;
  readonly statusText = 'serviceUnavailable';
  readonly reason: WorkflowServiceUnavailableReason;

  constructor({
    reason,
    message,
    cause
  }: {
    reason: WorkflowServiceUnavailableReason;
    message: string;
    cause?: unknown;
  }) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'WorkflowServiceUnavailableError';
    this.reason = reason;
  }
}

export const isWorkflowServiceUnavailableError = (
  error: unknown
): error is WorkflowServiceUnavailableError =>
  error instanceof WorkflowServiceUnavailableError ||
  (typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    error.name === 'WorkflowServiceUnavailableError');

/**
 * 跨进程工作流结构化错误重建对象：保留 Worker 经 `processError` 脱敏后的 `code` / `httpStatus` / `statusText` / `data`，
 * 避免 4xx `UserConfigError`、`UserError` 或已知业务错误在跨 BullMQ 边界时被错误降级为 500 或二次泄露敏感信息。
 */
export class WorkflowTransportError extends Error {
  readonly code: number;
  readonly httpStatus: number;
  readonly statusText: string;
  readonly isUserError: boolean;
  readonly data?: unknown;
  readonly zodError?: unknown;

  constructor(payload: WorkflowTransportErrorPayload) {
    super(payload.message || 'Workflow execution failed');
    this.name = 'WorkflowTransportError';
    const statusText = payload.statusText || 'error';
    const fallbackHttpStatus =
      typeof payload.code === 'number' && payload.code >= 400 && payload.code <= 599
        ? payload.code
        : (ERROR_RESPONSE[statusText]?.httpStatus ?? 500);
    this.code = payload.code ?? payload.httpStatus ?? fallbackHttpStatus;
    this.httpStatus = payload.httpStatus ?? fallbackHttpStatus;
    this.statusText = statusText;
    this.isUserError = Boolean(payload.isUserError);
    this.data = payload.data;
    this.zodError = payload.zodError;
  }
}

export const isWorkflowTransportError = (error: unknown): error is WorkflowTransportError =>
  error instanceof WorkflowTransportError ||
  (typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    error.name === 'WorkflowTransportError');

/** 根据 Worker 脱敏错误载荷重建可被 `processError`/`jsonRes`/`sseErrRes` 原样保真消费的错误对象。 */
export const createErrorFromWorkflowTransportPayload = (
  payload?: WorkflowTransportErrorPayload,
  fallbackMessage = 'Workflow execution failed'
): Error => {
  if (!payload) {
    return new Error(fallbackMessage);
  }
  return new WorkflowTransportError({
    ...payload,
    message: payload.message || fallbackMessage
  });
};
