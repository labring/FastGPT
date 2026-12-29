import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { isAxiosError } from 'axios';
import { getSafeHttpErrorLog } from '../api/httpError';
import type { NodeApiResponse, NodeHttpResponse } from '../../types/http';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { proxyError, ERROR_RESPONSE } from '@fastgpt/global/common/error/errorCode';
import { replaceSensitiveText } from '@fastgpt/global/common/string/tools';
import {
  getErrorMessage,
  isServerConfigError,
  isUserConfigError,
  UserError
} from '@fastgpt/global/common/error/utils';
import type { ZodError } from 'zod';
import type Stream from 'node:stream';
import { getLogger, LogCategories } from '../logger';
import {
  type ApiRequestInputParseError,
  getZodError,
  getZodParseErrorInputSource
} from '../zod/requestParseError';
import { markProfileError } from '../profiling';
import { ChatGeneratingConflictError } from '@fastgpt/global/core/chat/error';
import { getModelErrorRetryable } from '@fastgpt/global/common/error/model';
import { FASTGPT_ERROR_RETRYABLE_HEADER } from '@fastgpt/global/common/system/constants';
import { translateApiMessage } from '../i18n/request';
import {
  getWorkflowServiceUnavailableI18nMessage,
  isWorkflowServiceUnavailableError,
  isWorkflowTransportError
} from '../../core/workflow/transport/errors';
import { isApiHttpError } from '../http/apiError';

const logger = getLogger(LogCategories.HTTP.ERROR);

export type ResponseType<T = any> = {
  code: number;
  message: string;
  data: T;
  errorType?: string;
};

export type ProcessedError = {
  code: number;
  statusText: string;
  message: string;
  httpStatus: number;
  data?: any;
  zodError?: any;
};

/**
 * 业务 JSON `code` 与 HTTP 状态码解耦：多数业务码为 5xxxxx，不能当作 HTTP status。
 * 仅对明确语义映射到 4xx/5xx，其余默认 500。
 */
function resolveHttpStatusForApiError(
  processedError: ProcessedError,
  props: { code?: number; error: any }
): number {
  const { code: propsCode = 200, error } = props;
  const bc = processedError.code;

  if (isServerConfigError(error)) {
    return 500;
  }

  if (isUserConfigError(error)) {
    return 400;
  }

  if (typeof bc === 'number' && bc >= 400 && bc <= 499) {
    return bc;
  }

  if (
    typeof processedError.httpStatus === 'number' &&
    processedError.httpStatus >= 400 &&
    processedError.httpStatus <= 599
  ) {
    return processedError.httpStatus;
  }

  if (typeof propsCode === 'number' && propsCode >= 400 && propsCode <= 499) {
    return propsCode;
  }

  return 500;
}

function parseZodErrorMessage(error: ZodError | ApiRequestInputParseError) {
  const zodSourceError = getZodError(error);

  try {
    return JSON.parse(zodSourceError?.message || error.message);
  } catch {
    return undefined;
  }
}

/**
 * 通用错误处理函数，提取错误信息并分类记录日志
 * @param params - 包含错误对象、URL和默认状态码的参数
 * @returns 处理后的错误对象
 */
export function processError(params: {
  error: any;
  url?: string;
  defaultCode?: number;
}): ProcessedError {
  const { error, url, defaultCode = 500 } = params;
  let zodError;

  // 0. 优先处理工作流调度 503 过载保护与跨进程已脱敏结构化错误（不重复刷 ERROR 级系统日志）
  if (isWorkflowServiceUnavailableError(error)) {
    const diagnosticMessage = replaceSensitiveText(error.message);
    logger.warn('Workflow service unavailable', {
      url,
      code: error.code,
      reason: error.reason,
      message: diagnosticMessage
    });
    return {
      code: error.code,
      statusText: error.statusText,
      message: error.displayMessage || getWorkflowServiceUnavailableI18nMessage(error.reason),
      data: { reason: error.reason },
      httpStatus: error.httpStatus
    };
  }
  if (isWorkflowTransportError(error)) {
    const safeMessage = replaceSensitiveText(error.message);
    return {
      code: error.code,
      statusText: error.statusText,
      message: safeMessage,
      data: error.data,
      httpStatus: error.httpStatus,
      zodError: error.zodError
    };
  }
  if (isApiHttpError(error)) {
    const safeMessage = replaceSensitiveText(error.message);
    if (error.statusCode >= 500) {
      logger.warn('API HTTP error', { url, code: error.statusCode, message: safeMessage });
    } else {
      logger.info('API HTTP error', { url, code: error.statusCode, message: safeMessage });
    }
    return {
      code: error.statusCode,
      statusText: 'error',
      message: safeMessage,
      httpStatus: error.statusCode
    };
  }

  // 服务间响应的 message 可能已经翻译；只有业务码与登记项同时匹配才按 statusText 识别。
  const errResponseKey =
    typeof error?.statusText === 'string' &&
    typeof error.code === 'number' &&
    Object.hasOwn(ERROR_RESPONSE, error.statusText) &&
    ERROR_RESPONSE[error.statusText]?.code === error.code
      ? error.statusText
      : typeof error === 'string'
        ? error
        : error?.message;

  // 1. 处理特定的业务错误（ERROR_RESPONSE）
  if (ERROR_RESPONSE[errResponseKey]) {
    const message =
      error instanceof UserError && error.displayMessage
        ? replaceSensitiveText(error.displayMessage)
        : ERROR_RESPONSE[errResponseKey].message;
    // 只允许已知的生成冲突错误携带恢复信息，其他业务错误继续使用固定映射，避免透传任意数据。
    const data =
      error instanceof ChatGeneratingConflictError
        ? error.data
        : ERROR_RESPONSE[errResponseKey].data;

    // 记录业务侧错误日志
    logger.info('API response error', {
      url,
      code: ERROR_RESPONSE[errResponseKey].code,
      message,
      statusText: ERROR_RESPONSE[errResponseKey].statusText,
      data: ERROR_RESPONSE[errResponseKey].data
    });

    // 优先尊重 ServerConfigError(500)、UserConfigError(400) 与 ChatGeneratingConflictError(409)，
    // 其次使用登记的 HTTP 状态码；若扩展条目缺失有效值，则保留调用方显式传入的 4xx defaultCode，避免被误覆盖为 500。
    const configuredHttpStatus = ERROR_RESPONSE[errResponseKey].httpStatus;
    const resolvedHttpStatus = (() => {
      if (isServerConfigError(error)) {
        return 500;
      }
      if (isUserConfigError(error)) {
        return 400;
      }
      if (error instanceof ChatGeneratingConflictError) {
        return 409;
      }
      if (
        typeof configuredHttpStatus === 'number' &&
        configuredHttpStatus >= 400 &&
        configuredHttpStatus <= 599
      ) {
        return configuredHttpStatus;
      }
      if (typeof defaultCode === 'number' && defaultCode >= 400 && defaultCode <= 499) {
        return defaultCode;
      }
      return 500;
    })();

    return {
      code: ERROR_RESPONSE[errResponseKey].code || defaultCode,
      statusText: ERROR_RESPONSE[errResponseKey].statusText || 'error',
      message,
      data,
      httpStatus: resolvedHttpStatus
    };
  }

  // 2. 提取通用错误消息
  // 上游响应体的具体原因优先于 statusText；保留既有网络错误提示和业务码语义。
  let msg = getErrorMessage(error, i18nT('common:api_error.request_failed'));
  if (typeof error !== 'string' && proxyError[error?.code]) {
    msg = i18nT('common:api_error.network_error');
  }

  // 3. 根据错误类型记录不同级别的日志
  // ServerConfigError 继承自 UserError，必须先于 UserError 匹配，保留 5xx 告警日志。
  if (isServerConfigError(error)) {
    msg = error.displayMessage || msg;
    logger.error('System unexpected error', { url, message: msg, error });
  } else if (isUserConfigError(error)) {
    msg = typeof error.displayMessage === 'string' ? error.displayMessage || msg : msg;
  } else if (error instanceof UserError) {
    msg = error.displayMessage || msg;
    logger.info('Request error', { url, message: msg });
  } else if (getZodError(error)) {
    zodError = parseZodErrorMessage(error);

    // Next/Turbopack 的多个 bundle 可能持有不同类实例，沿用请求错误的稳定标识。
    if (!getZodParseErrorInputSource(error)) {
      logger.error('Zod validation error', { url, data: zodError, error });
    }

    msg = error.message;
  } else if (isAxiosError(error)) {
    logger.error('System unexpected error', getSafeHttpErrorLog(error));
  } else {
    logger.error('System unexpected error', { url, message: msg, error });
  }

  const defaultResolvedCode = isUserConfigError(error) ? 400 : defaultCode;

  // 4. 返回处理后的错误信息
  return {
    code: defaultResolvedCode,
    statusText: 'error',
    message: replaceSensitiveText(msg),
    httpStatus: defaultResolvedCode,
    zodError
  };
}

export const jsonRes = <T = any>(
  res: NodeApiResponse,
  props?: {
    code?: number;
    message?: string;
    data?: T;
    error?: any;
    url?: string;
    /** 仅在已通过内部服务间鉴权的 RPC 边界显式启用，避免向公开接口透出内部重试标记头。 */
    includeRetryableHeader?: boolean;
  }
) => {
  const {
    code = 200,
    message = '',
    data = null,
    error,
    url,
    includeRetryableHeader = false
  } = props || {};

  // 如果有错误，使用统一的错误处理逻辑
  if (error) {
    const processedError = processError({ error, url, defaultCode: code });
    const httpStatus = resolveHttpStatusForApiError(processedError, { code, error });
    if (includeRetryableHeader) {
      const modelErrorRetryable = getModelErrorRetryable(error);
      // 仅对已通过服务间鉴权的内部 RPC 模型请求错误写入重试标记头，不改动公共 JSON 响应结构。
      if (
        modelErrorRetryable !== undefined &&
        !res.headersSent &&
        typeof res.setHeader === 'function'
      ) {
        res.setHeader(FASTGPT_ERROR_RETRYABLE_HEADER, String(modelErrorRetryable));
      }
    }

    res.status(httpStatus).json({
      code: processedError.code,
      statusText: processedError.statusText,
      message: translateApiMessage(message || processedError.message, res),
      data: processedError.data !== undefined ? processedError.data : null,
      zodError: processedError.zodError,
      errorType:
        error instanceof UserError || (isWorkflowTransportError(error) && error.isUserError)
          ? 'UserError'
          : undefined
    });

    return;
  }

  // 成功响应
  res.status(code).json({
    code,
    statusText: '',
    message: translateApiMessage(replaceSensitiveText(message), res),
    data: data !== undefined ? data : null
  });
};

export const sseErrRes = (res: NodeHttpResponse, error: any) => {
  // 鉴权/校验在建流前失败时响应头尚未写入，补齐 SSE 头，
  // 让前端 fetchWithSession 按 text/event-stream 首帧识别过期并触发续约重试。
  if (!res.headersSent && typeof res.setHeader === 'function') {
    res.setHeader('Content-Type', 'text/event-stream;charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
  }
  const { event, data } = getSseErrorResponse(error, res);
  responseWrite({
    res,
    event,
    data
  });
};

export const getSseErrorResponse = (
  error: any,
  res?: NodeHttpResponse
): {
  event: SseResponseEventEnum.error;
  data: string;
} => {
  // SSE 错误按协议以 HTTP 200 正常结束，共享入口只能按状态码/断流判断成败，
  // 因此在这个唯一的 SSE 错误载荷出口标记采集失败（v1、v2、pro 等入口共享）。
  // 只影响观测口径，不改变响应内容。
  markProfileError(error);

  const processedError = processError({ error });
  const errorResponse = ERROR_RESPONSE[processedError.statusText];

  if (errorResponse) {
    // SSE 建连后 HTTP 响应头固定为 200，在 error 帧中显式携带等价 httpStatus，
    // 保持与 v1/v2 Chat OpenAPI 示例兼容并方便客户端区分流内 4xx/5xx 语义。
    return {
      event: SseResponseEventEnum.error,
      data: JSON.stringify({
        code: errorResponse.code,
        statusText: errorResponse.statusText,
        message: translateApiMessage(processedError.message, res),
        data: processedError.data,
        httpStatus: processedError.httpStatus
      })
    };
  }

  if (
    isApiHttpError(error) ||
    isWorkflowServiceUnavailableError(error) ||
    isWorkflowTransportError(error)
  ) {
    return {
      event: SseResponseEventEnum.error,
      data: JSON.stringify({
        code: processedError.code,
        httpStatus: processedError.httpStatus,
        message: translateApiMessage(processedError.message, res)
      })
    };
  }

  return {
    event: SseResponseEventEnum.error,
    data: JSON.stringify({ message: translateApiMessage(processedError.message, res) })
  };
};

export function responseWriteController({
  res,
  readStream
}: {
  res: NodeHttpResponse;
  readStream: Stream.Readable;
}) {
  res.on('drain', () => {
    readStream?.resume?.();
  });

  return (text: string | Buffer) => {
    const writeResult = res.write(text);
    if (!writeResult) {
      readStream?.pause?.();
    }
  };
}

export function responseWrite({
  res,
  event,
  data
}: {
  res?: NodeHttpResponse;
  event?: string;
  data: string;
}) {
  if (!res?.write) return;

  // 直接写出 error 事件（如 workflowSseEvent.error）同样意味着请求失败；
  // 与 getSseErrorResponse 的标记互为兜底，重复调用只保留第一个错误。
  if (event === SseResponseEventEnum.error) {
    markProfileError(data);
  }

  let ok = true;
  if (event) {
    if (res.write(`event: ${event}\n`) === false) ok = false;
  }
  if (res.write(`data: ${data}\n\n`) === false) ok = false;
  return ok;
}

export const responseWriteNodeStatus = ({
  res,
  status = 'running',
  name
}: {
  res?: NodeHttpResponse;
  status?: 'running';
  name: string;
}) => {
  responseWrite({
    res,
    event: SseResponseEventEnum.flowNodeStatus,
    data: JSON.stringify({
      status,
      name
    })
  });
};
