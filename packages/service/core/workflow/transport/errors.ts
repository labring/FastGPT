import type { WorkflowTransportErrorPayload } from '@fastgpt/dal/redis/workflow/stream';
import { ERROR_RESPONSE } from '@fastgpt/global/common/error/errorCode';
import {
  getRegisteredErrorResponseEntry,
  isServerConfigError,
  isUserConfigError,
  UserError
} from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { PUBLIC_OUTLINK_ERROR_TEXT } from '@fastgpt/global/core/chat/utils';
import {
  ApiHttpError,
  CHAT_RESPONSE_OFFLOAD_UNAVAILABLE_MESSAGE,
  isApiHttpError
} from '../../../common/http/apiError';

export type WorkflowServiceUnavailableReason =
  | 'queue_timeout'
  | 'stream_truncated'
  | 'enqueue_indeterminate';

/** 按工作流调度 503 原因映射静态注册的 i18n 文案 key（`error.message` 保留英文诊断信息供日志记录）。 */
export const WORKFLOW_SERVICE_UNAVAILABLE_I18N_MESSAGES: Record<
  WorkflowServiceUnavailableReason,
  string
> = {
  queue_timeout: i18nT('common:api_error.workflow_queue_timeout'),
  stream_truncated: i18nT('common:api_error.workflow_stream_truncated'),
  enqueue_indeterminate: i18nT('common:api_error.workflow_enqueue_indeterminate')
};

/** 观察者超时且未落库答案时的静态 i18n 中断提示 key。 */
export const WORKFLOW_INTERRUPTED_I18N_MESSAGE = i18nT('common:api_error.workflow_interrupted');

/** 返回面向终端用户的静态 i18n 文案 key（由 `jsonRes` / `getSseErrorResponse` 按请求语言翻译）。 */
export const getWorkflowServiceUnavailableI18nMessage = (
  reason: WorkflowServiceUnavailableReason
): string =>
  WORKFLOW_SERVICE_UNAVAILABLE_I18N_MESSAGES[reason] ?? i18nT('common:api_error.request_failed');

/**
 * 工作流调度护栏触发的 503 服务暂不可用异常（排队超时、流截断或入队应答未知）。
 *
 * 携带 `httpStatus = 503` 与结构化 `reason`，供 `processError` 与 HTTP 入口按过载告警处理并返回标准 503。
 */
export class WorkflowServiceUnavailableError extends Error {
  readonly code = 503;
  readonly httpStatus = 503;
  readonly statusText = 'serviceUnavailable';
  readonly reason: WorkflowServiceUnavailableReason;
  /** 面向终端用户的静态 i18n 文案 key：同时被 `getErrText`（`failChatRound` 落库）与 `processError`（HTTP/SSE 出口）复用；`message` 保留英文诊断信息供日志。 */
  readonly displayMessage: string;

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
    this.displayMessage = getWorkflowServiceUnavailableI18nMessage(reason);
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
  fallbackMessage: string = i18nT('common:api_error.request_failed')
): Error => {
  if (!payload) {
    return new Error(fallbackMessage);
  }
  return new WorkflowTransportError({
    ...payload,
    message: payload.message || fallbackMessage
  });
};

/** 外链场景文本错误脱敏：保留已登记业务码文案，其余内部诊断文本统一替换为公开通用错误文案。 */
export const sanitizeOutLinkErrorMessage = (value: unknown): string =>
  typeof value === 'string' && getRegisteredErrorResponseEntry(value) !== undefined
    ? value
    : PUBLIC_OUTLINK_ERROR_TEXT;

/**
 * 外链出口统一错误脱敏（单事实源复用 `getRegisteredErrorResponseEntry`）：
 * 保留 `UserError`（不含 `ServerConfigError`）、已登记 `ERROR_RESPONSE` 业务码与 HTTP 500/503 状态码，
 * 仅将未登记的内部 5xx/诊断错误消息替换为 `PUBLIC_OUTLINK_ERROR_TEXT`。
 */
export const sanitizeOutLinkError = (error: unknown): unknown => {
  if (error === undefined || error === null) return error;
  if (isServerConfigError(error)) return new Error(PUBLIC_OUTLINK_ERROR_TEXT);
  if (isWorkflowServiceUnavailableError(error)) return error;
  if (isApiHttpError(error)) {
    if (error.statusCode >= 500 && error.message !== CHAT_RESPONSE_OFFLOAD_UNAVAILABLE_MESSAGE) {
      return new ApiHttpError(error.statusCode, PUBLIC_OUTLINK_ERROR_TEXT);
    }
    return error;
  }
  if (isWorkflowTransportError(error)) {
    if (
      error.isUserError ||
      (error.httpStatus < 500 && getRegisteredErrorResponseEntry(error) !== undefined) ||
      error.message === CHAT_RESPONSE_OFFLOAD_UNAVAILABLE_MESSAGE
    ) {
      return error;
    }
    return new WorkflowTransportError({
      code: error.code,
      httpStatus: error.httpStatus,
      statusText: 'error',
      message: PUBLIC_OUTLINK_ERROR_TEXT,
      isUserError: false
    });
  }
  if (
    error instanceof UserError ||
    isUserConfigError(error) ||
    getRegisteredErrorResponseEntry(error) !== undefined
  ) {
    return error;
  }
  return new Error(PUBLIC_OUTLINK_ERROR_TEXT);
};
