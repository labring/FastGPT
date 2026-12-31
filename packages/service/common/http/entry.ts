import { i18nT } from '@fastgpt/global/common/i18n/utils';
import {
  getRegisteredErrorResponseEntry,
  isExpectedBusinessError,
  isServerConfigError,
  isUserConfigError
} from '@fastgpt/global/common/error/utils';
import { FASTGPT_PRO_TOKEN_HEADER } from '@fastgpt/global/common/system/constants';
import { isAxiosError } from 'axios';
import { jsonRes } from '../response';
import type { NodeApiRequest, NodeApiResponse } from '../../types/http';
import { getLogger, LogCategories, withContext } from '../logger';
import { setSpanError, withActiveSpan } from '../tracing';
import { ZodError } from 'zod';
import { randomUUID, timingSafeEqual } from 'crypto';
import { serviceEnv } from '../../env';
import { getClientIpFromRequest } from '../security/clientIp';
import { getZodParseErrorInputSource } from '../zod/requestParseError';
import { withHttpRequestProfile } from './requestProfile';
import { markProfileError } from '../profiling';
import { isApiHttpError } from './apiError';
import type { ApiI18n } from '../i18n/request';
import { getSafeHttpErrorLog } from '../api/httpError';
import {
  isWorkflowServiceUnavailableError,
  isWorkflowTransportError
} from '../../core/workflow/transport/errors';

export type ApiHandler<
  T = any,
  Request extends NodeApiRequest = NodeApiRequest,
  Response extends NodeApiResponse = NodeApiResponse<T>
> = (
  req: Omit<Request, 'body' | 'query'> & NodeApiRequest,
  res: Response
) => unknown | Promise<unknown>;

function isIdLikeRouteSegment(segment: string) {
  return (
    /^\d{4,}$/.test(segment) ||
    /^[0-9a-f]{24}$/i.test(segment) ||
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(segment) ||
    /^[A-Za-z0-9_-]{16,}$/.test(segment)
  );
}

function normalizeRouteSegment(segment: string) {
  return isIdLikeRouteSegment(segment) ? ':id' : segment;
}

function parseHeaderNumber(value: string | string[] | undefined) {
  const normalized = Array.isArray(value) ? value[0] : value;
  if (!normalized) return undefined;

  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * 校验请求是否携带与当前实例 `PRO_TOKEN` 匹配的服务间凭证，
 * 仅对已鉴权的内部 Pro RPC 响应开放内部错误重试标记头，避免泄漏到公开 API。
 */
function isAuthenticatedInternalProRequest(headers: NodeApiRequest['headers']): boolean {
  const configuredToken = serviceEnv.PRO_TOKEN;
  if (!configuredToken) return false;
  const rawHeader = headers[FASTGPT_PRO_TOKEN_HEADER];
  const token = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (typeof token !== 'string' || token.length === 0) return false;
  const expectedBuf = Buffer.from(configuredToken, 'utf8');
  const actualBuf = Buffer.from(token, 'utf8');
  return expectedBuf.length === actualBuf.length && timingSafeEqual(expectedBuf, actualBuf);
}

function getRequestRoute(url: string) {
  const [route = '/'] = url.split('?');
  if (!route || route === '/') return '/';

  return route
    .split('/')
    .map((segment) => normalizeRouteSegment(segment))
    .join('/');
}

/**
 * 对响应已开始或连接已关闭时捕获的异常做轻量分级，复用于日志级别、Span 错误标记与未发头时的状态码属性。
 *
 * 判定优先级与正常 `createApiEntry` + `processError` 路径保持一致：
 * 1. `ApiHttpError`：按声明的 `statusCode` 判定（4xx 为预期客户端错误，5xx 为服务端错误）；
 * 2. 显式 API 入参 `ApiRequestInputParseError`：400（预期）；普通内部 `ZodError`：500（非预期）；
 * 3. `WorkflowServiceUnavailableError`：503（非预期）；`WorkflowTransportError`：按 `httpStatus` 判定；
 * 4. `ServerConfigError`：500（非预期，必须先于 `UserError` 与 `ERROR_RESPONSE`）；
 * 5. `UserConfigError`：400（预期，优先于其包装的 `ERROR_RESPONSE`）；
 * 6. 已登记 `ERROR_RESPONSE`（含 `ChatGeneratingConflictError`、字符串码、`new UserError(code)` 等）：按 `httpStatus` 判定；
 * 7. 其余命中 `isExpectedBusinessError(error)` 的未登记 `UserError`：归为预期 400；
 * 8. 其他未知异常：500（非预期）。
 */
function classifyClosedResponseError(error: unknown): {
  statusCode: number;
  isExpectedClientError: boolean;
} {
  if (isApiHttpError(error)) {
    return {
      statusCode: error.statusCode,
      isExpectedClientError: error.statusCode >= 400 && error.statusCode < 500
    };
  }

  if (getZodParseErrorInputSource(error)) {
    return { statusCode: 400, isExpectedClientError: true };
  }
  if (error instanceof ZodError) {
    return { statusCode: 500, isExpectedClientError: false };
  }

  if (isWorkflowServiceUnavailableError(error)) {
    return { statusCode: error.httpStatus, isExpectedClientError: false };
  }
  if (isWorkflowTransportError(error)) {
    const statusCode =
      typeof error.httpStatus === 'number' && error.httpStatus >= 400 && error.httpStatus <= 599
        ? error.httpStatus
        : 500;
    return {
      statusCode,
      isExpectedClientError: statusCode >= 400 && statusCode < 500
    };
  }

  if (isServerConfigError(error)) {
    return { statusCode: 500, isExpectedClientError: false };
  }
  if (isUserConfigError(error)) {
    return { statusCode: 400, isExpectedClientError: true };
  }

  const registeredEntry = getRegisteredErrorResponseEntry(error);
  if (registeredEntry !== undefined) {
    const statusCode = registeredEntry.httpStatus;
    return {
      statusCode,
      isExpectedClientError: statusCode >= 400 && statusCode < 500
    };
  }

  if (isExpectedBusinessError(error)) {
    return { statusCode: 400, isExpectedClientError: true };
  }

  return { statusCode: 500, isExpectedClientError: false };
}

/** 将声明为敏感信息的 query 参数值替换后再用于日志和错误上下文。 */
export function redactRequestUrl(url: string, redactQueryParams: string[]) {
  if (!url || redactQueryParams.length === 0) return url;

  const queryStart = url.indexOf('?');
  if (queryStart < 0) return url;

  const path = url.slice(0, queryStart);
  const query = url.slice(queryStart + 1);
  if (!query) return url;

  const params = new URLSearchParams(query);
  for (const name of redactQueryParams) {
    if (!params.has(name)) continue;
    params.delete(name);
    params.append(name, 'REDACTED');
  }

  return `${path}?${params.toString()}`;
}

/**
 * 创建与 Web 框架无关的 API handler 管线，统一处理日志、追踪、错误和默认 JSON 响应。
 * 框架适配器通过 beforeCallback 注入 CORS 等运行时能力。
 * 应用必须注入 requestI18n，确保所有请求在进入管线前建立翻译上下文。
 * handler 自行写回包时，以响应生命周期为准，不向已开始或已关闭的响应追加 JSON。
 */
export const createApiEntry = <
  Request extends NodeApiRequest = NodeApiRequest,
  Response extends NodeApiResponse = NodeApiResponse
>({
  beforeCallback = [],
  redactQueryParams = [],
  requestI18n
}: {
  beforeCallback?: ((req: Request, res: Response) => Promise<unknown>)[];
  redactQueryParams?: string[];
  requestI18n: ApiI18n;
}) => {
  return (...args: ApiHandler<any, Request, Response>[]): ApiHandler<any, Request, Response> => {
    const api = async function api(
      req: Omit<Request, 'body' | 'query'> & NodeApiRequest,
      res: Response
    ) {
      const start = Date.now();
      /** end() 后可能尚未 finish，断开的连接也不能再写默认响应或错误响应。 */
      const isResponseClosed = () => res.writableEnded || res.writableFinished || res.destroyed;
      const requestId = randomUUID();
      res.setHeader('x-request-id', requestId);

      const requestLogger = getLogger(LogCategories.HTTP.REQUEST);
      const responseLogger = getLogger(LogCategories.HTTP.RESPONSE);

      const url = req.url || '';
      const logUrl = redactRequestUrl(url, redactQueryParams);
      const route = getRequestRoute(url);
      const method = req.method?.toUpperCase() || '';
      const ip = getClientIpFromRequest(req);
      const userAgent = req.headers['user-agent'];
      const contentLength = req.headers['content-length'];
      const requestBodySize = parseHeaderNumber(contentLength);

      return withContext({ requestId }, async () =>
        withHttpRequestProfile({ headers: req.headers, kind: `${method} ${route}` }, () =>
          withActiveSpan(
            {
              name: 'http.request',
              tracerName: 'fastgpt.http',
              attributes: {
                'http.request.method': method,
                'http.route': route,
                'http.request.body.size': requestBodySize
              }
            },
            async (span) => {
              requestLogger.info(`[${method}] ${logUrl}`, {
                verbose: false,
                requestId,
                method,
                url: logUrl,
                ip,
                userAgent,
                contentLength
              });

              let responseLogged = false;
              const logResponse = (event: 'request-finish' | 'request-close') => {
                if (responseLogged) return;
                responseLogged = true;
                const durationMs = Date.now() - start;
                const httpStatusCode = res.statusCode;

                responseLogger.info(
                  `[${method}] ${logUrl} - ${httpStatusCode} in ${durationMs}ms`,
                  {
                    verbose: false,
                    requestId,
                    method,
                    httpStatusCode,
                    event
                  }
                );
              };

              res.once('finish', () => logResponse('request-finish'));
              res.once('close', () => logResponse('request-close'));

              try {
                await Promise.all(beforeCallback.map((item) => item(req as Request, res)));
                if (isResponseClosed()) {
                  return;
                }

                let response = null;
                for await (const handler of args) {
                  response = await handler(req, res);
                  if (isResponseClosed()) {
                    break;
                  }
                }

                const contentType = res.getHeader('Content-Type');
                if (
                  (!contentType || contentType === 'application/json') &&
                  !res.headersSent &&
                  !isResponseClosed()
                ) {
                  const jsonResponse = await jsonRes(res, {
                    code: 200,
                    data: response
                  });

                  span.setAttribute('http.response.status_code', res.statusCode);
                  return jsonResponse;
                }

                span.setAttribute('http.response.status_code', res.statusCode);
              } catch (error) {
                markProfileError(error);
                // 响应一旦开始或连接已关闭就不能改成 JSON 错误；保留已发送内容并结束失效连接。
                if (res.headersSent || isResponseClosed()) {
                  const { statusCode, isExpectedClientError } = classifyClosedResponseError(error);
                  // 已发响应头时保留已写出的真实状态码；未发头前断连时写入映射后的错误状态码，避免落为默认 200。
                  span.setAttribute(
                    'http.response.status_code',
                    res.headersSent ? res.statusCode : statusCode
                  );

                  const httpErrorLogger = getLogger(LogCategories.HTTP.ERROR);
                  const logMessage = res.headersSent
                    ? 'API response stream failed'
                    : 'API request failed after connection closed';
                  const logPayload = {
                    url: logUrl,
                    statusCode,
                    error: isAxiosError(error) ? getSafeHttpErrorLog(error) : error
                  };

                  if (isExpectedClientError) {
                    httpErrorLogger.info(logMessage, logPayload);
                  } else {
                    setSpanError({ span, error });
                    httpErrorLogger.error(logMessage, logPayload);
                  }

                  if (!isResponseClosed()) res.destroy();
                  return;
                }

                if (isApiHttpError(error)) {
                  span.setAttribute('http.response.status_code', error.statusCode);
                  return jsonRes(res, {
                    code: error.statusCode,
                    message: error.message,
                    url: logUrl
                  });
                }

                // Handle Zod validation errors. Only explicit API input parse errors can be downgraded.
                const requestInputErrorContext = getZodParseErrorInputSource(error);
                if (error instanceof ZodError || requestInputErrorContext) {
                  if (!requestInputErrorContext) {
                    span.setAttribute('http.response.status_code', 500);
                    setSpanError({ span, error });

                    return jsonRes(res, {
                      code: 500,
                      error,
                      url: logUrl
                    });
                  }

                  span.setAttribute('http.response.status_code', 400);
                  return jsonRes(res, {
                    code: 400,
                    message: i18nT('common:api_error.validation_error'),
                    error,
                    url: logUrl
                  });
                }

                const response = jsonRes(res, {
                  code: 500,
                  error,
                  url: logUrl,
                  includeRetryableHeader: isAuthenticatedInternalProRequest(req.headers)
                });
                span.setAttribute('http.response.status_code', res.statusCode);
                if (res.statusCode >= 500) {
                  setSpanError({ span, error });
                }

                return response;
              } finally {
                // 业务自行写回错误响应时不会抛异常，也必须排除出成功请求的统计。
                if (res.statusCode >= 400 || (res.destroyed && !res.writableEnded)) {
                  markProfileError();
                }
              }
            }
          )
        )
      );
    };

    return (req, res) => requestI18n({ req, res }, () => api(req, res));
  };
};
