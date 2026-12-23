import {
  SESSION_ACCESS_HEADER_NAME,
  SESSION_TRANSPORT_HEADER_NAME
} from '@fastgpt/global/support/user/session/constants';
import { readFile } from 'node:fs/promises';
import ky from 'ky';
import { CliApiError, CliAuthError, CliNetworkError } from '../../shared/errors';
import { redactText } from '../../shared/redact';
import type { CliFetchFn, HttpRequestAuth } from '../../shared/types';
import { createNodeTlsFetch } from './tls-fetch';

export const DEFAULT_TIMEOUT_MS = 15_000;
export const LONG_OPERATION_TIMEOUT_MS = 120_000;

export type SseEvent = {
  event?: string;
  data: string;
  id?: string;
};

export type RawHttpResponse = {
  status: number;
  headers: Headers;
  body?: ReadableStream<Uint8Array> | null;
  text: () => Promise<string>;
  arrayBuffer: () => Promise<ArrayBuffer>;
};

export type FastGptHttpClient = {
  readonly baseUrl: string;
  request: <T = unknown>(params: {
    method: 'GET' | 'POST' | 'PUT' | 'DELETE';
    path: string;
    query?: Record<string, string | number | boolean | undefined>;
    body?: unknown;
    auth?: HttpRequestAuth;
    headers?: Record<string, string>;
    timeoutMs?: number;
    rawJson?: boolean;
  }) => Promise<T>;
  requestRaw: (params: {
    method: 'GET' | 'POST' | 'PUT' | 'DELETE';
    path: string;
    query?: Record<string, string | number | boolean | undefined>;
    body?: BodyInit | null;
    auth?: HttpRequestAuth;
    headers?: Record<string, string>;
    timeoutMs?: number;
  }) => Promise<RawHttpResponse>;
  uploadMultipart: <T = unknown>(params: {
    path: string;
    formData: FormData;
    query?: Record<string, string | number | boolean | undefined>;
    auth?: HttpRequestAuth;
    headers?: Record<string, string>;
    timeoutMs?: number;
  }) => Promise<T>;
  uploadBinary: <T = unknown>(params: {
    path: string;
    body: Uint8Array;
    contentType: string;
    query?: Record<string, string | number | boolean | undefined>;
    auth?: HttpRequestAuth;
    headers?: Record<string, string>;
    timeoutMs?: number;
  }) => Promise<T>;
  putPresignedUrl: (params: {
    url: string;
    body: Uint8Array;
    headers?: Record<string, string>;
    timeoutMs?: number;
  }) => Promise<void>;
  streamSse: (params: {
    method?: 'GET' | 'POST';
    path: string;
    query?: Record<string, string | number | boolean | undefined>;
    body?: unknown;
    auth?: HttpRequestAuth;
    headers?: Record<string, string>;
    signal?: AbortSignal;
    timeoutMs?: number;
  }) => AsyncIterable<SseEvent>;
};

export type HttpClientFactory = (params: {
  baseUrl: string;
  insecure: boolean;
  caCertPath?: string;
  profileName?: string;
  profileBaseUrl?: string;
}) => FastGptHttpClient;

function getRuntimeTag(): string {
  const bunVersion = (process.versions as Record<string, string | undefined>).bun;
  if (bunVersion) {
    return `bun/${bunVersion}`;
  }
  return `node/${process.versions.node}`;
}

/**
 * 构造 FastGPT 标准认证与追踪请求头；CLI 统一走 Header 通道（不带 Cookie，避免触发 GET CSRF），
 * Refresh Token 仅在 /session/refresh 与 /session/logout 请求中按需通过独立请求头附带。
 */
export function buildAuthHeaders({
  auth,
  cliVersion,
  extraHeaders
}: {
  auth?: HttpRequestAuth;
  cliVersion: string;
  extraHeaders?: Record<string, string>;
}): Record<string, string> {
  const headers: Record<string, string> = {
    accept: 'application/json',
    'x-fastgpt-client': `fastgpt-cli/${cliVersion} (${process.platform}-${process.arch}; ${getRuntimeTag()})`,
    [SESSION_TRANSPORT_HEADER_NAME]: 'header',
    ...extraHeaders
  };

  if (auth) {
    if (auth.authType === 'token') {
      headers[SESSION_ACCESS_HEADER_NAME] = auth.secret;
    } else {
      headers.authorization = `Bearer ${auth.secret}`;
    }
  }

  return headers;
}

function mapServerError({
  httpStatus,
  serverCode,
  statusText,
  message,
  url
}: {
  httpStatus: number;
  serverCode?: number;
  statusText?: string;
  message: string;
  url: string;
}): CliAuthError | CliApiError {
  const safeMessage = redactText(message);
  const safeUrl = redactText(url);

  // 会话身份/权限拒绝是业务码 504000，HTTP 可能是 500；不能误导用户重试生成或重新登录。
  if (statusText === 'unAuthChat' || serverCode === 504000) {
    return new CliAuthError({
      code: 'AUTH_FORBIDDEN',
      message: safeMessage,
      hint: 'Check App access and keep customUid or authProxy consistent with the original conversation.',
      details: { httpStatus, serverCode, statusText, url: safeUrl }
    });
  }

  if (/API Key is expired/i.test(safeMessage)) {
    return new CliAuthError({
      code: 'AUTH_EXPIRED',
      message: safeMessage,
      hint: 'Generate a new API Key or extend its expiration in the FastGPT console.',
      details: { httpStatus, serverCode, statusText, url: safeUrl }
    });
  }

  if (/API Key is over usage/i.test(safeMessage)) {
    return new CliAuthError({
      code: 'AUTH_QUOTA_EXCEEDED',
      message: safeMessage,
      hint: 'Increase maxUsagePoints for this API Key or switch to another key.',
      details: { httpStatus, serverCode, statusText, url: safeUrl }
    });
  }

  // whoami 的账号拒绝仍是认证错误。账号不可用时，重新登录同一账号无法解决问题。
  if (statusText === 'userForbidden') {
    return new CliAuthError({
      code: 'AUTH_INVALID',
      message: 'This account is unavailable.',
      hint: 'Check your account status with an administrator or switch to another account.',
      details: { httpStatus, serverCode, statusText, url: safeUrl }
    });
  }

  // 明确的凭证失效/认证拒绝（含老版本以 HTTP 500 包装业务码 514 的场景），提示重新登录或检查 API Key。
  if (
    httpStatus === 401 ||
    serverCode === 401 ||
    serverCode === 514 ||
    statusText === 'unAuthorization' ||
    statusText === 'unAuthApiKey' ||
    statusText === 'unAuthProToken' ||
    statusText === 'unAuthTeam' ||
    statusText === 'unAuthSso' ||
    statusText === 'unAuthUser' ||
    statusText === 'accountCancellationPending' ||
    /accountCancellationPending/i.test(safeMessage)
  ) {
    const isApiKey = serverCode === 514 || statusText === 'unAuthApiKey';
    return new CliAuthError({
      code: 'AUTH_INVALID',
      message: safeMessage || 'Authentication failed',
      hint: isApiKey
        ? 'Verify your API Key or check whether it has been deleted/restricted. Run "fastgpt doctor" for diagnostics.'
        : 'Your session is invalid or cannot be renewed. Run "fastgpt login" to re-authenticate.',
      details: { httpStatus, serverCode, statusText, url: safeUrl }
    });
  }

  // 资源权限拒绝（非套餐/配额上限）归类为 AUTH_FORBIDDEN，不误导用户重新登录；
  // 套餐数量上限、商业版功能受限等带明确业务 statusText 的 HTTP 403 保留为 CliApiError（API_ERROR）。
  const isPermissionRefusal =
    (statusText !== undefined &&
      /^(?:unAuth|canNotEditAdminPermission$|unPermission$|rootOnlyPermit$|agentSandboxPermissionDenied$|inheritPermissionError$|openapiUnAuth$|pluginUnAuth$|collectionPermissionDisabled$)/.test(
        statusText
      )) ||
    ((httpStatus === 403 || serverCode === 403) && (!statusText || statusText === 'error'));

  if (isPermissionRefusal) {
    return new CliAuthError({
      code: 'AUTH_FORBIDDEN',
      message: safeMessage || 'Permission denied',
      hint: 'You do not have permission for this resource or action. Verify team and resource permissions.',
      details: { httpStatus, serverCode, statusText, url: safeUrl }
    });
  }

  return new CliApiError({
    message: safeMessage || `Request failed with status ${httpStatus}`,
    httpStatus,
    serverCode,
    statusText,
    details: { url: safeUrl }
  });
}

function unpackFastGptResponse<T>({
  response,
  rawText,
  displayUrl,
  rawJson = false
}: {
  response: Response;
  rawText: string;
  displayUrl: string;
  rawJson?: boolean;
}): T {
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers?.get?.('location');
    throw new CliNetworkError(
      `Unhandled HTTP ${response.status} redirect${location ? ` to "${redactText(location)}"` : ''}.`,
      'Ensure FASTGPT_BASE_URL points directly to the canonical API endpoint.'
    );
  }

  const trimmedText = rawText.trim();
  if (trimmedText.length === 0) {
    if (response.status >= 400) {
      throw mapServerError({
        httpStatus: response.status,
        message: `Request failed (HTTP ${response.status})`,
        url: displayUrl
      });
    }
    if (response.status === 204) {
      return undefined as T;
    }
    throw new CliNetworkError(
      `Expected JSON response from ${redactText(displayUrl)}, but received an empty HTTP ${response.status} body.`,
      'Verify FASTGPT_BASE_URL and check whether a proxy intercepted the request.',
      { url: redactText(displayUrl), httpStatus: response.status, phase: 'invalid_response' }
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmedText);
  } catch {
    if (response.status >= 400) {
      throw mapServerError({
        httpStatus: response.status,
        message: rawText.slice(0, 300) || `HTTP ${response.status}`,
        url: displayUrl
      });
    }
    throw new CliNetworkError(
      `Expected JSON response from ${redactText(displayUrl)}, but received non-JSON HTTP ${response.status} body.`,
      'Verify FASTGPT_BASE_URL and check whether a proxy/SSO login page intercepted the request.',
      { url: redactText(displayUrl), httpStatus: response.status, phase: 'invalid_response' }
    );
  }

  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const envelope = parsed as {
      code?: unknown;
      statusText?: unknown;
      message?: unknown;
      data?: unknown;
      error?: unknown;
      error_description?: unknown;
    };
    const serverCode = typeof envelope.code === 'number' ? envelope.code : undefined;
    const statusText =
      typeof envelope.statusText === 'string'
        ? envelope.statusText
        : typeof envelope.error === 'string'
          ? envelope.error
          : undefined;
    const serverMessage =
      typeof envelope.message === 'string' && envelope.message.length > 0
        ? envelope.message
        : typeof envelope.error_description === 'string' && envelope.error_description.length > 0
          ? envelope.error_description
          : statusText || `Request failed (HTTP ${response.status})`;

    if (response.status >= 400 || (serverCode !== undefined && serverCode >= 400)) {
      throw mapServerError({
        httpStatus: response.status,
        serverCode,
        statusText,
        message: serverMessage,
        url: displayUrl
      });
    }

    if (serverCode !== undefined) {
      if (serverCode === 200 && 'data' in envelope) {
        return envelope.data as T;
      }
      throw new CliNetworkError(
        `Expected FastGPT success code 200 from ${redactText(displayUrl)}, but received code ${serverCode}.`,
        'Verify FASTGPT_BASE_URL and check whether a proxy intercepted the request.',
        {
          url: redactText(displayUrl),
          httpStatus: response.status,
          serverCode,
          phase: 'invalid_response'
        }
      );
    }
  }

  if (response.status >= 400) {
    throw mapServerError({
      httpStatus: response.status,
      message: `Request failed (HTTP ${response.status})`,
      url: displayUrl
    });
  }

  // FastGPT 标准接口统一返回 `{ code: 200, data }` 信封；仅 OpenAI 兼容等显式声明 `rawJson: true` 的接口原样返回 JSON。
  if (rawJson) {
    return parsed as T;
  }

  throw new CliNetworkError(
    `Expected a FastGPT JSON envelope ({ code: 200, data }) from ${redactText(displayUrl)}, but received an unrecognized HTTP ${response.status} payload.`,
    'Verify FASTGPT_BASE_URL and check whether a proxy intercepted the request.',
    { url: redactText(displayUrl), httpStatus: response.status, phase: 'invalid_response' }
  );
}

function sanitizePresignedUrlForError(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return redactText(rawUrl.split(/[?#]/, 1)[0] ?? rawUrl);
  }
}

/**
 * 读取 HTTP 响应体；若在收到响应头后发生断连或流超时，统一转换为 `CliNetworkError`（调用方据此识别写入结果未知）。
 */
async function readResponseTextOrThrow(response: Response, url: string): Promise<string> {
  try {
    return await response.text();
  } catch (error) {
    if (error instanceof CliNetworkError) throw error;
    const msg = redactText(error instanceof Error ? error.message : String(error));
    throw new CliNetworkError(
      `Failed to read response body from ${redactText(url)}: ${msg}`,
      'The server may have already processed the request; inspect authoritative state before retrying.',
      { url: redactText(url), httpStatus: response.status, phase: 'response_body' }
    );
  }
}

/**
 * 统一为写操作（非 GET）的未确认异常（网络断连/超时/无效信封/5xx/408）标记 `outcome: "unknown"`，
 * 避免每个领域命令各自重复判断网关或传输层不确定状态。
 */
function rethrowWithWriteOutcome(method: 'GET' | 'POST' | 'PUT' | 'DELETE', error: unknown): never {
  if (method === 'GET') {
    throw error;
  }
  const unknownHint =
    'The server may have already processed this write; inspect authoritative state before retrying.';
  if (error instanceof CliNetworkError) {
    throw new CliNetworkError(error.message, error.hint ?? unknownHint, {
      ...error.details,
      outcome: 'unknown'
    });
  }
  if (
    error instanceof CliApiError &&
    (error.httpStatus === undefined || error.httpStatus === 408 || error.httpStatus >= 500)
  ) {
    throw new CliApiError({
      message: error.message,
      hint: error.hint ?? unknownHint,
      httpStatus: error.httpStatus,
      serverCode: error.serverCode,
      statusText: error.statusText,
      details: {
        ...error.details,
        outcome: 'unknown'
      }
    });
  }
  throw error;
}

async function readChunkWithAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal?: AbortSignal
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (!signal) {
    return reader.read();
  }
  if (signal.aborted) {
    void reader.cancel(signal.reason).catch(() => {});
    throw signal.reason instanceof Error
      ? signal.reason
      : new CliNetworkError('SSE stream aborted.');
  }

  return await new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
    const onAbort = () => {
      void reader.cancel(signal.reason).catch(() => {});
      reject(
        signal.reason instanceof Error ? signal.reason : new CliNetworkError('SSE stream aborted.')
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
    reader.read().then(
      (result) => {
        signal.removeEventListener('abort', onAbort);
        resolve(result);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(signal.aborted && signal.reason instanceof Error ? signal.reason : err);
      }
    );
  });
}

async function* parseSseStream(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal
): AsyncIterable<SseEvent> {
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let currentEvent: string | undefined;
  let currentId: string | undefined;
  let currentDataLines: string[] = [];

  let streamDone = false;

  try {
    while (true) {
      const { done, value } = await readChunkWithAbort(reader, signal);
      if (done) {
        streamDone = true;
        break;
      }
      buffer += decoder.decode(value, { stream: true });

      let newlineIndex: number;
      while ((newlineIndex = buffer.indexOf('\n')) >= 0) {
        const rawLine = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;

        if (line === '') {
          if (currentDataLines.length > 0) {
            const data = currentDataLines.join('\n');
            yield {
              ...(currentEvent !== undefined ? { event: currentEvent } : {}),
              ...(currentId !== undefined ? { id: currentId } : {}),
              data
            };
            currentEvent = undefined;
            currentId = undefined;
            currentDataLines = [];
          }
          continue;
        }

        if (line.startsWith(':')) {
          continue;
        }

        if (line.startsWith('event:')) {
          currentEvent = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          const content = line.startsWith('data: ') ? line.slice(6) : line.slice(5);
          currentDataLines.push(content);
        } else if (line.startsWith('id:')) {
          currentId = line.slice(3).trim();
        }
      }
    }

    // 处理末尾无换行或无空行的残留内容（含 [DONE] 或后置 error 帧）
    const remaining = `${buffer}${decoder.decode()}`.trim();
    if (remaining) {
      const line = remaining.endsWith('\r') ? remaining.slice(0, -1) : remaining;
      if (line.startsWith('event:')) {
        currentEvent = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        const content = line.startsWith('data: ') ? line.slice(6) : line.slice(5);
        currentDataLines.push(content);
      } else if (line.startsWith('id:')) {
        currentId = line.slice(3).trim();
      }
    }

    if (currentDataLines.length > 0) {
      const data = currentDataLines.join('\n');
      yield {
        ...(currentEvent !== undefined ? { event: currentEvent } : {}),
        ...(currentId !== undefined ? { id: currentId } : {}),
        data
      };
    }
  } finally {
    // 消费方提前 break 或抛出异常时主动取消底层可读流，避免连接泄漏
    if (!streamDone) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}

/**
 * 基于 `ky` 封装的 FastGPT HTTP 客户端：提供标准 `fetch` 适配、追踪头注入、FastGPT 信封解包与错误分级映射。
 */
export function createFastGptHttpClient({
  baseUrl,
  cliVersion,
  fetchFn = globalThis.fetch,
  insecure = false,
  caCertPath,
  timeoutMs = DEFAULT_TIMEOUT_MS
}: {
  baseUrl: string;
  cliVersion: string;
  fetchFn?: CliFetchFn;
  insecure?: boolean;
  caCertPath?: string;
  timeoutMs?: number;
}): FastGptHttpClient {
  const normalizedBaseUrl = baseUrl.replace(/\/+$/, '');
  const baseOrigin = new URL(normalizedBaseUrl).origin;
  let cachedCaPem: string | undefined;

  async function resolveTransportFetch(): Promise<CliFetchFn> {
    if (!insecure && !caCertPath) {
      return fetchFn;
    }
    if (caCertPath && cachedCaPem === undefined) {
      cachedCaPem = await readFile(caCertPath, 'utf8');
    }
    return createNodeTlsFetch({ insecure, caPem: cachedCaPem });
  }

  function filterQuery(
    query?: Record<string, string | number | boolean | undefined>
  ): Record<string, string | number | boolean> | undefined {
    if (!query) {
      return undefined;
    }
    const filtered = Object.fromEntries(
      Object.entries(query).filter(([, value]) => value !== undefined) as Array<
        [string, string | number | boolean]
      >
    );
    return Object.keys(filtered).length > 0 ? filtered : undefined;
  }

  async function buildKyClient({
    timeout,
    auth,
    extraHeaders,
    stripAccept = false
  }: {
    timeout: number;
    auth?: HttpRequestAuth;
    extraHeaders?: Record<string, string>;
    stripAccept?: boolean;
  }) {
    const activeFetch = await resolveTransportFetch();
    return ky.create({
      timeout,
      retry: 0,
      throwHttpErrors: false,
      redirect: 'manual',
      fetch: activeFetch,
      hooks: {
        beforeRequest: [
          (req) => {
            const reqOrigin = new URL(req.url).origin;
            // 校验请求目标是否跨域，防范重定向将自定义 token/Authorization 凭据泄漏到其他服务
            if (reqOrigin !== baseOrigin) {
              throw new CliNetworkError(
                `Cross-origin redirect to "${redactText(req.url)}" blocked to prevent credential leakage.`,
                'Verify FASTGPT_BASE_URL and check for unintended external redirects.'
              );
            }
            const builtHeaders = buildAuthHeaders({ auth, cliVersion, extraHeaders });
            if (stripAccept) {
              delete builtHeaders.accept;
            }
            for (const [key, value] of Object.entries(builtHeaders)) {
              req.headers.set(key, value);
            }
          }
        ]
      }
    });
  }

  const executeWithRedirects = async ({
    client,
    initialPath,
    method: initialMethod,
    searchParams,
    jsonBody,
    rawBody,
    contentType,
    contentLength,
    signal
  }: {
    client: any;
    initialPath: string;
    method: 'GET' | 'POST' | 'PUT' | 'DELETE';
    searchParams?: Record<string, string | number | boolean>;
    jsonBody?: unknown;
    rawBody?: BodyInit | null;
    contentType?: string;
    contentLength?: number;
    signal?: AbortSignal;
  }): Promise<{ response: Response; finalUrl: string }> => {
    const baseWithSlash = normalizedBaseUrl.endsWith('/')
      ? normalizedBaseUrl
      : `${normalizedBaseUrl}/`;
    let currentUrl = new URL(initialPath, baseWithSlash).toString();
    let currentMethod = initialMethod;
    let currentJson = jsonBody;
    let currentRawBody = rawBody;
    let currentContentType = contentType;
    let currentContentLength = contentLength;
    let currentSearchParams = searchParams;

    for (let hop = 0; hop <= 5; hop += 1) {
      let response: Response;
      const bodyHeaders: Record<string, string> = {};
      if (currentRawBody !== undefined && currentRawBody !== null) {
        if (currentContentType !== undefined) {
          bodyHeaders['content-type'] = currentContentType;
        }
        if (currentContentLength !== undefined) {
          bodyHeaders['content-length'] = String(currentContentLength);
        }
      }
      try {
        response = await client(currentUrl, {
          method: currentMethod,
          ...(signal ? { signal } : {}),
          ...(currentSearchParams ? { searchParams: currentSearchParams } : {}),
          ...(currentJson !== undefined ? { json: currentJson } : {}),
          ...(currentRawBody !== undefined && currentRawBody !== null
            ? { body: currentRawBody }
            : {}),
          ...(Object.keys(bodyHeaders).length > 0 ? { headers: bodyHeaders } : {})
        });
      } catch (error) {
        if (error instanceof CliNetworkError) throw error;
        const msg = redactText(error instanceof Error ? error.message : String(error));
        const isTls = /cert|tls|ssl|self[- ]signed|unable to verify/i.test(msg);
        throw new CliNetworkError(
          `Network request failed for ${redactText(currentUrl)}: ${msg}`,
          isTls
            ? 'Verify your TLS certificate, or pass --ca-cert <pem> (or --insecure for debugging).'
            : 'Check FASTGPT_BASE_URL and confirm the FastGPT server is reachable.',
          { url: redactText(currentUrl) }
        );
      }

      if (response.status >= 300 && response.status < 400) {
        if (hop === 5) {
          throw new CliNetworkError(
            `Too many redirects (exceeded maximum of 5 hops).`,
            'Verify server redirect configuration.'
          );
        }

        const location = response.headers.get('location');
        if (!location) {
          throw new CliNetworkError(
            `Server returned HTTP ${response.status} redirect without a Location header.`,
            'Verify server routing configuration.'
          );
        }

        const targetUrl = new URL(location, currentUrl);
        if (targetUrl.origin !== baseOrigin) {
          throw new CliNetworkError(
            `Cross-origin redirect to "${redactText(location)}" blocked to prevent credential leakage.`,
            'Verify FASTGPT_BASE_URL and check for unintended external redirects.'
          );
        }

        // 以解析后的完整绝对 URL 发出下一跳请求，避免 prefixUrl 干扰
        currentUrl = targetUrl.toString();
        currentSearchParams = undefined;

        // WHATWG HTTP-redirect fetch §4.5 规则：
        // 303 将非 GET 请求重写为 GET 并清理请求体
        if (response.status === 303) {
          if (currentMethod !== 'GET') {
            currentMethod = 'GET';
            currentJson = undefined;
            currentRawBody = null;
            currentContentType = undefined;
            currentContentLength = undefined;
          }
        } else if (response.status === 301 || response.status === 302) {
          // 301 / 302 仅对 POST 重写为 GET；PUT、DELETE 等保留原有方法和请求体
          if (currentMethod === 'POST') {
            currentMethod = 'GET';
            currentJson = undefined;
            currentRawBody = null;
            currentContentType = undefined;
            currentContentLength = undefined;
          }
        }
        // 307 与 308 保留原始 HTTP 方法与请求载荷
        continue;
      }

      return { response, finalUrl: currentUrl };
    }

    throw new CliNetworkError('Too many redirects.');
  };

  return {
    baseUrl: normalizedBaseUrl,
    request: async <T = unknown>({
      method,
      path,
      query,
      body,
      auth,
      headers: extraHeaders,
      timeoutMs: requestTimeout = timeoutMs,
      rawJson = false
    }: {
      method: 'GET' | 'POST' | 'PUT' | 'DELETE';
      path: string;
      query?: Record<string, string | number | boolean | undefined>;
      body?: unknown;
      auth?: HttpRequestAuth;
      headers?: Record<string, string>;
      timeoutMs?: number;
      rawJson?: boolean;
    }): Promise<T> => {
      const relativePath = path.replace(/^\/+/, '');
      const searchParams = filterQuery(query);
      const client = await buildKyClient({ timeout: requestTimeout, auth, extraHeaders });

      try {
        const isFormBody = body instanceof URLSearchParams;
        const { response, finalUrl } = await executeWithRedirects({
          client,
          initialPath: relativePath,
          method,
          searchParams,
          ...(isFormBody
            ? {
                rawBody: body.toString(),
                contentType: 'application/x-www-form-urlencoded'
              }
            : { jsonBody: body })
        });

        const rawText = await readResponseTextOrThrow(response, finalUrl);
        return unpackFastGptResponse<T>({
          response,
          rawText,
          displayUrl: finalUrl,
          rawJson
        });
      } catch (error) {
        rethrowWithWriteOutcome(method, error);
      }
    },

    requestRaw: async ({
      method,
      path,
      query,
      body,
      auth,
      headers: extraHeaders,
      timeoutMs: requestTimeout = timeoutMs
    }): Promise<RawHttpResponse> => {
      const relativePath = path.replace(/^\/+/, '');
      const searchParams = filterQuery(query);
      const client = await buildKyClient({ timeout: requestTimeout, auth, extraHeaders });

      const { response, finalUrl } = await executeWithRedirects({
        client,
        initialPath: relativePath,
        method,
        searchParams,
        rawBody: body
      });

      if (response.status >= 400) {
        const rawText = await readResponseTextOrThrow(response, finalUrl);
        unpackFastGptResponse<never>({ response, rawText, displayUrl: finalUrl });
      }

      return {
        status: response.status,
        headers: response.headers,
        body: response.body,
        text: () => response.text(),
        arrayBuffer: () => response.arrayBuffer()
      };
    },

    uploadMultipart: async <T = unknown>({
      path,
      formData,
      query,
      auth,
      headers: extraHeaders,
      timeoutMs: requestTimeout = timeoutMs
    }: {
      path: string;
      formData: FormData;
      query?: Record<string, string | number | boolean | undefined>;
      auth?: HttpRequestAuth;
      headers?: Record<string, string>;
      timeoutMs?: number;
    }): Promise<T> => {
      const relativePath = path.replace(/^\/+/, '');
      const searchParams = filterQuery(query);
      const client = await buildKyClient({
        timeout: requestTimeout,
        auth,
        extraHeaders,
        stripAccept: true
      });

      // 预先将 FormData 序列化为字节负载，避免未消费的 undici multipart 流在 ky finally cancel() 时于 Node 24 抛出 ERR_INVALID_STATE
      const serializedForm = new Response(formData);
      const multipartContentType = serializedForm.headers.get('content-type') ?? undefined;
      const multipartBody = new Uint8Array(await serializedForm.arrayBuffer());

      try {
        const { response, finalUrl } = await executeWithRedirects({
          client,
          initialPath: relativePath,
          method: 'POST',
          searchParams,
          rawBody: multipartBody,
          contentType: multipartContentType
        });

        const rawText = await readResponseTextOrThrow(response, finalUrl);
        return unpackFastGptResponse<T>({
          response,
          rawText,
          displayUrl: finalUrl
        });
      } catch (error) {
        rethrowWithWriteOutcome('POST', error);
      }
    },

    uploadBinary: async <T = unknown>({
      path,
      body,
      contentType,
      query,
      auth,
      headers: extraHeaders,
      timeoutMs: requestTimeout = LONG_OPERATION_TIMEOUT_MS
    }: {
      path: string;
      body: Uint8Array;
      contentType: string;
      query?: Record<string, string | number | boolean | undefined>;
      auth?: HttpRequestAuth;
      headers?: Record<string, string>;
      timeoutMs?: number;
    }): Promise<T> => {
      const relativePath = path.replace(/^\/+/, '');
      const searchParams = filterQuery(query);
      const client = await buildKyClient({
        timeout: requestTimeout,
        auth,
        extraHeaders
      });

      try {
        const { response, finalUrl } = await executeWithRedirects({
          client,
          initialPath: relativePath,
          method: 'POST',
          searchParams,
          rawBody: body as BodyInit,
          contentType,
          contentLength: body.byteLength
        });

        const rawText = await readResponseTextOrThrow(response, finalUrl);
        return unpackFastGptResponse<T>({
          response,
          rawText,
          displayUrl: finalUrl
        });
      } catch (error) {
        rethrowWithWriteOutcome('POST', error);
      }
    },

    putPresignedUrl: async ({
      url,
      body,
      headers: extraHeaders,
      timeoutMs: requestTimeout = LONG_OPERATION_TIMEOUT_MS
    }): Promise<void> => {
      const targetUrl = new URL(url, normalizedBaseUrl).toString();
      const safeTargetUrl = sanitizePresignedUrlForError(targetUrl);
      const activeFetch = await resolveTransportFetch();
      const requestHeaders: Record<string, string> = {
        ...extraHeaders,
        'content-length': String(body.byteLength)
      };

      // 预签名直传地址可能是跨域对象存储，绝不注入 FastGPT token/Authorization 凭据头，避免凭据泄漏或破坏 S3 签名。
      let response: Response;
      try {
        response = await activeFetch(targetUrl, {
          method: 'PUT',
          headers: requestHeaders,
          body: body as BodyInit,
          signal: AbortSignal.timeout(requestTimeout)
        });
      } catch (error) {
        if (error instanceof CliNetworkError) throw error;
        const msg = redactText(error instanceof Error ? error.message : String(error));
        const isTls = /cert|tls|ssl|self[- ]signed|unable to verify/i.test(msg);
        throw new CliNetworkError(
          `Presigned upload failed for ${safeTargetUrl}: ${msg}`,
          isTls
            ? 'Verify your TLS certificate, or pass --ca-cert <pem> (or --insecure for debugging).'
            : 'Verify the presigned upload URL is reachable from this machine.',
          { url: safeTargetUrl }
        );
      }

      if (!response.ok) {
        const rawText = await response.text().catch(() => '');
        // 对象存储错误 XML 可能包含签名字符串或请求细节，仅提取安全错误码并输出状态摘要。
        const xmlCode = rawText.match(/<Code>([A-Za-z0-9._-]{1,64})<\/Code>/)?.[1];
        throw new CliApiError({
          message: xmlCode
            ? `Presigned upload failed with HTTP ${response.status} (${xmlCode})`
            : `Presigned upload failed with HTTP ${response.status}`,
          httpStatus: response.status,
          details: { url: safeTargetUrl, ...(xmlCode ? { errorCode: xmlCode } : {}) }
        });
      }
    },

    streamSse: async function* ({
      method = 'POST',
      path,
      query,
      body,
      auth,
      headers: extraHeaders,
      signal,
      timeoutMs: requestTimeout = timeoutMs
    }): AsyncIterable<SseEvent> {
      const relativePath = path.replace(/^\/+/, '');
      const searchParams = filterQuery(query);
      const streamController = new AbortController();
      const timer =
        Number.isFinite(requestTimeout) && requestTimeout > 0
          ? setTimeout(() => {
              streamController.abort(
                new CliNetworkError(
                  `SSE stream timed out after ${requestTimeout}ms.`,
                  'Increase --timeout or verify the server completed execution.'
                )
              );
            }, requestTimeout)
          : undefined;

      const combinedSignal = signal
        ? AbortSignal.any([signal, streamController.signal])
        : streamController.signal;

      try {
        const client = await buildKyClient({
          timeout: requestTimeout,
          auth,
          extraHeaders: {
            accept: 'text/event-stream',
            ...extraHeaders
          }
        });

        const { response, finalUrl } = await executeWithRedirects({
          client,
          initialPath: relativePath,
          method,
          searchParams,
          jsonBody: body,
          signal: combinedSignal
        });

        if (response.status >= 400) {
          const rawText = await readResponseTextOrThrow(response, finalUrl);
          unpackFastGptResponse<never>({ response, rawText, displayUrl: finalUrl });
        }

        if (!response.body) {
          return;
        }

        yield* parseSseStream(response.body, combinedSignal);
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
    }
  };
}
