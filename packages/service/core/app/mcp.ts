import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport, SseError } from '@modelcontextprotocol/sdk/client/sse.js';
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpError } from '@modelcontextprotocol/sdk/types.js';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { isValidEntityId } from '@fastgpt/global/common/string/entityId';
import type { AppEntityType } from '@fastgpt/global/core/app/type';
import type { McpToolConfigType } from '@fastgpt/global/core/app/tool/mcpTool/type';
import {
  StoreSecretValueTypeSchema,
  type StoreSecretValueType
} from '@fastgpt/global/common/secret/type';
import {
  getAbortError,
  isPlainRecord,
  retryFn,
  throwIfAborted
} from '@fastgpt/global/common/system/utils';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { AppToolSourceEnum } from '@fastgpt/global/core/app/tool/constants';
import { migrateSecretValueToCurrent } from '@fastgpt/global/core/workflow/migration/secret';
import { parseSecretValue } from '@fastgpt/global/common/secret/utils';
import type { UserError } from '@fastgpt/global/common/error/utils';
import { isUserConfigError, UserConfigError } from '@fastgpt/global/common/error/utils';
import { ZodError } from 'zod';
import $RefParser from '@apidevtools/json-schema-ref-parser';
import pLimit from 'p-limit';
import { getLogger, LogCategories } from '../../common/logger';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Blob as NodeBlob } from 'node:buffer';
import dns from 'dns/promises';
import { isIP, type LookupFunction } from 'net';
import {
  Agent,
  FormData as UndiciFormData,
  ProxyAgent,
  fetch as undiciFetch,
  type BodyInit as UndiciBodyInit,
  type Dispatcher,
  type RequestInit as UndiciRequestInit,
  type Response as UndiciResponse
} from 'undici';
import { getProxyForUrl } from 'proxy-from-env';
import { createUndiciOutboundProxyAgent } from '../../common/proxy/utils';
import {
  checkUrlSafety,
  isInternalResolvedIP,
  isAllowlistedOrigin,
  PRIVATE_URL_TEXT
} from '../../common/system/utils';
import { decodeMcpToolSetNodesFromStorage } from './jsonSchemaStorage';
import { McpToolSetRuntimeConfigSchema } from '@fastgpt/global/core/workflow/type/node';
import { getAppLatestVersion, type AppPublishedWorkflow } from './version/controller';
import { profileStage } from '../../common/profiling';
import { injectIdempotencyHeaderIfAbsent } from '../workflow/memo/policy';

const McpCallIdempotencyKeyContext = new AsyncLocalStorage<string | undefined>();

const logger = getLogger(LogCategories.MODULE.APP.MCP_TOOLS);

type McpChildToolType = McpToolConfigType & {
  id: string;
  avatar?: string;
  url?: string;
  headerSecret?: StoreSecretValueType;
};

const MCP_SAFE_FETCH_MAX_REDIRECTS = 5;
// SDK 的 DEFAULT_REQUEST_TIMEOUT_MSEC 仅覆盖 initialize 请求，不覆盖 SSEClientTransport.start() 等待 endpoint 事件；
// 30s 上限低于常见 60s 网关超时，防止异常远端长期挂起占用连接或导致网关先断连。
const MCP_SSE_CONNECT_TIMEOUT_MS = 30_000;
const MCP_LIST_TOOLS_MAX_PAGES = 100;
// 对齐接口响应与应用发布体量限制，防止恶意或超大 MCP 工具目录跨页累积耗尽内存。
const MCP_LIST_TOOLS_MAX_TOTAL_BYTES = 4 * 1024 * 1024;
const MCP_LIST_TOOLS_DEREFERENCE_CONCURRENCY = 8;
const MCP_REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const MCP_SENSITIVE_REDIRECT_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization']);
const MCP_NETWORK_ERROR_CODES = new Set([
  'ENOTFOUND',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNABORTED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'UND_ERR_PRX_TLS',
  'MCP_PROXY_TUNNEL_ERROR'
]);

/** 代理握手被拒绝（如 HTTPS CONNECT 非 200 或 HTTP 代理 407 鉴权失败），按外部/配置故障分类。 */
class McpProxyTunnelError extends Error {
  readonly code = 'MCP_PROXY_TUNNEL_ERROR';

  constructor(
    message: string,
    readonly statusCode?: number
  ) {
    super(message);
    this.name = 'McpProxyTunnelError';
  }
}

const toMcpProxyHandshakeError = (error: unknown): McpProxyTunnelError | undefined => {
  const visited = new Set<unknown>();
  let current: unknown = error;

  while (typeof current === 'object' && current !== null && !visited.has(current)) {
    visited.add(current);
    if ('message' in current && typeof current.message === 'string') {
      const tunnelMatch = /^Proxy response \((\d{3})\) !== 200 when HTTP Tunneling$/.exec(
        current.message
      );
      if (tunnelMatch) {
        return new McpProxyTunnelError(current.message, Number(tunnelMatch[1]));
      }
      if (current.message === 'Proxy Authentication Required (407)') {
        return new McpProxyTunnelError(current.message, 407);
      }
    }
    current = 'cause' in current ? current.cause : undefined;
  }

  return undefined;
};

type McpRequestInit = RequestInit & {
  dispatcher?: Dispatcher;
};

type McpFetch = (url: string | URL, init?: McpRequestInit) => Promise<Response>;

type McpSafeFetch = McpFetch & {
  close: () => Promise<void>;
};

type ResolvedAddress = {
  address: string;
  family: 4 | 6;
};

/**
 * 解析 MCP 目标将要使用的地址，并在返回给 socket 前完成最终 SSRF 校验。
 *
 * 预检使用的是独立的 DNS 请求，不能防止 DNS rebinding；这里的地址会被
 * createPinnedLookup 固定交给 Node 建连，因此校验结果和实际连接目标保持一致。
 */
const resolveMcpConnectAddress = async (target: URL): Promise<ResolvedAddress> => {
  const normalizedHostname = target.hostname.replace(/^\[|\]$/g, '');
  const ipFamily = isIP(normalizedHostname);

  if (ipFamily) {
    if (isInternalResolvedIP(normalizedHostname, target)) {
      throw new UserConfigError(PRIVATE_URL_TEXT);
    }

    return {
      address: normalizedHostname,
      family: ipFamily as 4 | 6
    };
  }

  const resolved = await dns.lookup(normalizedHostname, {
    all: true,
    verbatim: true
  });

  if (resolved.length === 0) {
    throw new Error('DNS lookup returned no address');
  }

  // lookup 按约定只返回 IP；拒绝异常值，避免把 hostname 再交给底层隐式解析。
  const validatedResolved = resolved.map(({ address, family }) => {
    const addressFamily = isIP(address);
    if (addressFamily !== family || (addressFamily !== 4 && addressFamily !== 6)) {
      throw new Error('DNS lookup returned an invalid address');
    }
    return { address, family: addressFamily } as ResolvedAddress;
  });

  // 不能只检查第一条记录，否则 Node 的地址选择可能落到未校验的内网地址。
  if (validatedResolved.some(({ address }) => isInternalResolvedIP(address, target))) {
    throw new UserConfigError(PRIVATE_URL_TEXT);
  }

  const firstAddress = validatedResolved[0];
  if (!firstAddress) throw new Error('DNS lookup returned no address');

  return {
    address: firstAddress.address,
    family: firstAddress.family
  };
};

/**
 * 返回只提供已校验地址的 lookup，阻止 undici 在真正建连时再次解析 hostname。
 */
const createPinnedLookup = (resolved: ResolvedAddress): LookupFunction => {
  return (_hostname, options, callback) => {
    if (options.all) {
      callback(null, [resolved]);
      return;
    }

    callback(null, resolved.address, resolved.family);
  };
};

/**
 * 校验 MCP 服务地址：必须是合法的 http/https URL，且不能指向内部或元数据地址。
 * 校验失败统一抛出 UserConfigError，归类为用户配置错误。
 */
export const assertMCPUrlNotInternal = async (url: string) => {
  await checkUrlSafety(url, 'MCP URL');
};

const headersInitToRecord = (headers?: HeadersInit): Record<string, string> => {
  const record: Record<string, string> = {};

  if (!headers) return record;

  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      record[key] = value;
    });
    return record;
  }

  if (Array.isArray(headers)) {
    headers.forEach(([key, value]) => {
      record[key] = value;
    });
    return record;
  }

  Object.entries(headers).forEach(([key, value]) => {
    record[key] = String(value);
  });
  return record;
};

const isMcpRedirectResponse = (response: Response) => {
  return MCP_REDIRECT_STATUS_CODES.has(response.status) && !!response.headers.get('location');
};

const resolveMcpRedirectUrl = (location: string, currentUrl: string) => {
  let redirectUrl: URL;
  try {
    redirectUrl = new URL(location, currentUrl);
  } catch {
    throw new UserConfigError('MCP redirect target must be a valid URL');
  }

  if (redirectUrl.protocol !== 'http:' && redirectUrl.protocol !== 'https:') {
    throw new UserConfigError('MCP redirect target only supports http/https protocol');
  }

  return redirectUrl.toString();
};

const getMcpRedirectHeaders = ({
  headers,
  currentUrl,
  redirectUrl,
  shouldSwitchToGet
}: {
  headers?: HeadersInit;
  currentUrl: string;
  redirectUrl: string;
  shouldSwitchToGet: boolean;
}) => {
  const current = new URL(currentUrl);
  const redirect = new URL(redirectUrl);
  const shouldDropSensitiveHeaders =
    current.protocol !== redirect.protocol || current.host !== redirect.host;

  return Object.entries(headersInitToRecord(headers)).reduce<Record<string, string>>(
    (acc, [key, value]) => {
      const lowerKey = key.toLowerCase();

      // 301/302 POST 与 303 会转成 GET，继续携带 content-* 容易让目标端误判请求体。
      if (shouldSwitchToGet && lowerKey.startsWith('content-')) {
        return acc;
      }

      // MCP header 中常带有鉴权密钥，跨 host/protocol 重定向时不能泄露给新目标。
      if (shouldDropSensitiveHeaders && MCP_SENSITIVE_REDIRECT_HEADERS.has(lowerKey)) {
        return acc;
      }

      if (lowerKey === 'host') {
        return acc;
      }

      acc[key] = value;
      return acc;
    },
    {}
  );
};

const getMcpRedirectRequestInit = ({
  init,
  response,
  currentUrl,
  redirectUrl
}: {
  init?: RequestInit;
  response: Response;
  currentUrl: string;
  redirectUrl: string;
}): RequestInit => {
  const method = (init?.method || 'GET').toUpperCase();
  const shouldSwitchToGet =
    ((response.status === 301 || response.status === 302) && method === 'POST') ||
    (response.status === 303 && method !== 'GET' && method !== 'HEAD');

  return {
    ...init,
    // Node fetch 默认会自动跟随重定向；这里必须保持 manual，才能逐跳做 SSRF 校验。
    redirect: 'manual',
    method: shouldSwitchToGet ? 'GET' : init?.method,
    body: shouldSwitchToGet ? undefined : init?.body,
    headers: getMcpRedirectHeaders({
      headers: init?.headers,
      currentUrl,
      redirectUrl,
      shouldSwitchToGet
    })
  };
};

const toUndiciHeaders = (headers?: HeadersInit): UndiciRequestInit['headers'] => {
  if (!headers) return undefined;
  if (Array.isArray(headers)) {
    return headers.map(([key, value]): [string, string] => [key, value]);
  }
  return headersInitToRecord(headers);
};

const toUndiciBody = async (
  body: BodyInit | null | undefined
): Promise<UndiciBodyInit | undefined> => {
  if (body === undefined) return undefined;
  if (
    body === null ||
    typeof body === 'string' ||
    body instanceof ArrayBuffer ||
    body instanceof URLSearchParams
  ) {
    return body;
  }
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  if (body instanceof Blob) {
    return body.arrayBuffer();
  }
  if (body instanceof FormData) {
    const formData = new UndiciFormData();
    for (const [key, value] of body.entries()) {
      if (typeof value === 'string') {
        formData.append(key, value);
      } else {
        formData.append(
          key,
          new NodeBlob([await value.arrayBuffer()], { type: value.type }),
          value.name
        );
      }
    }
    return formData;
  }
  if (body instanceof ReadableStream) {
    const reader = body.getReader();
    return (async function* () {
      let completed = false;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            completed = true;
            return;
          }
          if (value instanceof Uint8Array) {
            yield value;
          }
        }
      } finally {
        if (!completed) {
          await reader.cancel().catch(() => {});
        }
        reader.releaseLock();
      }
    })();
  }
  return undefined;
};

/**
 * 桥接 `undici` 包与 DOM `fetch` 契约：
 * - 运行时必须配对同一 `undici` 包的 `fetch` 与 `Agent`/`ProxyAgent`，确保 pinned lookup 与代理 dispatcher 生效；
 * - TypeScript 侧 `undici` 声明的 `SpecIterableIterator` 缺少 `lib.dom` 新增的 `[Symbol.dispose]`，
 *   Node 22+ 迭代器原型运行时已实现该协议，此处通过显式参数适配与重载收敛边界。
 */
async function callUndiciFetch(url: string | URL, init?: McpRequestInit): Promise<Response>;
async function callUndiciFetch(
  url: string | URL,
  init?: McpRequestInit
): Promise<Response | UndiciResponse> {
  if (!init) return undiciFetch(url);
  const body = await toUndiciBody(init.body);
  const undiciInit: UndiciRequestInit = {
    body,
    cache: init.cache,
    credentials: init.credentials,
    dispatcher: init.dispatcher,
    headers: toUndiciHeaders(init.headers),
    integrity: init.integrity,
    keepalive: init.keepalive,
    method: init.method,
    mode: init.mode,
    redirect: init.redirect,
    referrer: init.referrer,
    referrerPolicy: init.referrerPolicy,
    signal: init.signal,
    ...(init.body instanceof ReadableStream ? { duplex: 'half' as const } : {})
  };
  return undiciFetch(url, undiciInit);
}

/**
 * 为 MCP SDK transport 注入安全 fetch。
 *
 * MCP 连接本身会先校验初始 URL，但 SDK 内部默认使用 fetch 自动跟随重定向。
 * 这会让“初始 URL 合法，Location 跳到内网地址”的场景绕过 SSRF 防护。
 * 该 fetch 通过 `redirect: manual` 接管重定向流程，并对每一跳目标重新执行
 * 内网地址校验；跨 host/protocol 跳转时还会移除鉴权类 header，避免 MCP 密钥泄露。
 * 直连请求（含命中 NO_PROXY 的目标）会把最终校验过的 DNS 地址固定到 undici Agent，
 * 避免“检查时是公网 IP、建连时变成内网 IP”的 DNS rebinding TOCTOU；
 * 命中环境代理时委托给 undici ProxyAgent，目标域名解析与代理侧出站访问控制由代理层负责。
 */
export const createMcpSafeFetch = ({
  maxRedirects = MCP_SAFE_FETCH_MAX_REDIRECTS,
  fetchImpl = callUndiciFetch
}: {
  maxRedirects?: number;
  fetchImpl?: McpFetch;
} = {}): McpSafeFetch => {
  const redirectLimit = Math.max(0, maxRedirects);
  const dispatchers = new Map<string, Dispatcher>();

  const getDispatcher = async (url: string): Promise<Dispatcher> => {
    const parsedUrl = new URL(url);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new UserConfigError('MCP URL only supports http/https protocol');
    }

    // 优先按 proxy-from-env 判断是否走环境代理（已内置 NO_PROXY / no_proxy 匹配）；命中直连返回空串。
    const proxyUrl = getProxyForUrl(url);
    if (proxyUrl !== '') {
      const key = `proxy|${proxyUrl}`;
      const existing = dispatchers.get(key);
      if (existing) return existing;

      let dispatcher: ProxyAgent;
      try {
        dispatcher = createUndiciOutboundProxyAgent(proxyUrl);
      } catch (error) {
        throw new McpProxyTunnelError(error instanceof Error ? error.message : String(error));
      }
      dispatchers.set(key, dispatcher);
      return dispatcher;
    }

    const resolved = await resolveMcpConnectAddress(parsedUrl);
    const key = `${parsedUrl.origin}|${resolved.address}|${resolved.family}`;
    const existing = dispatchers.get(key);
    if (existing) return existing;

    const dispatcher = new Agent({
      connect: {
        lookup: createPinnedLookup(resolved)
      }
    });
    dispatchers.set(key, dispatcher);
    return dispatcher;
  };

  const close = async () => {
    const currentDispatchers = [...dispatchers.values()];
    dispatchers.clear();
    await Promise.all(currentDispatchers.map((dispatcher) => dispatcher.close().catch(() => {})));
  };

  const safeFetch = (async (url, init) => {
    const rawUrl = url.toString();
    await assertMCPUrlNotInternal(rawUrl);
    let currentUrl = new URL(rawUrl).toString();
    const idempotencyKey = McpCallIdempotencyKeyContext.getStore();
    const effectiveHeaders = idempotencyKey
      ? injectIdempotencyHeaderIfAbsent(headersInitToRecord(init?.headers), idempotencyKey)
      : init?.headers;
    // 白名单限定的虚拟主机由已校验的 URL 决定。后续跳转已有独立的 Host 清理。
    const requestHeaders =
      effectiveHeaders && isAllowlistedOrigin(new URL(currentUrl))
        ? Object.fromEntries(
            Object.entries(headersInitToRecord(effectiveHeaders)).filter(
              ([key]) => key.toLowerCase() !== 'host'
            )
          )
        : effectiveHeaders;
    let currentInit: McpRequestInit = {
      ...init,
      ...(requestHeaders !== undefined ? { headers: requestHeaders } : {}),
      redirect: 'manual'
    };

    for (let redirectCount = 0; redirectCount <= redirectLimit; redirectCount++) {
      const dispatcher = await getDispatcher(currentUrl);
      // dispatcher 必须覆盖调用方传入值，避免自定义 dispatcher 绕过安全 lookup。
      let response: Response;
      try {
        response = await fetchImpl(currentUrl, {
          ...currentInit,
          dispatcher
        });
      } catch (error) {
        // 仅在代理路径识别 undici 代理握手拒绝，避免误将直连通用取消/参数错误归类为外部配置错误。
        if (dispatcher instanceof ProxyAgent) {
          const proxyError = toMcpProxyHandshakeError(error);
          if (proxyError) {
            throw proxyError;
          }
        }
        throw error;
      }

      if (!isMcpRedirectResponse(response)) {
        return response;
      }

      if (redirectCount === redirectLimit) {
        throw new UserConfigError(`Maximum MCP redirects exceeded: ${redirectLimit}`);
      }

      const redirectUrl = resolveMcpRedirectUrl(response.headers.get('location')!, currentUrl);
      await assertMCPUrlNotInternal(redirectUrl);

      currentInit = getMcpRedirectRequestInit({
        init: currentInit,
        response,
        currentUrl,
        redirectUrl
      });
      currentUrl = redirectUrl;

      await response.body?.cancel().catch(() => undefined);
    }

    throw new UserConfigError(`Maximum MCP redirects exceeded: ${redirectLimit}`);
  }) as McpSafeFetch;

  safeFetch.close = close;
  return safeFetch;
};

const shouldFallbackToSSE = (error: unknown): boolean => {
  return (
    error instanceof StreamableHTTPError &&
    typeof error.code === 'number' &&
    error.code >= 400 &&
    error.code < 500 &&
    error.code !== 429
  );
};

const getErrorMessage = (error: unknown) => {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
};

/** 保留 SSE transport 内部丢弃的 HTTP 状态码，供 MCP 错误分类统一读取。 */
class McpHttpStatusError extends Error {
  constructor(
    readonly code: number,
    statusText?: string,
    readonly responseBody?: string
  ) {
    super(
      `MCP HTTP request failed: ${code}${statusText ? ` ${statusText}` : ''}${
        responseBody ? `: ${responseBody}` : ''
      }`
    );
    this.name = 'McpHttpStatusError';
  }
}

type McpSseFetch = McpFetch & {
  getLastHandshakeError: () => unknown;
};

/**
 * SSE transport 在 send() 中会把非 2xx POST 转成无状态码的普通 Error，
 * 且 GET 握手经 EventSource 捕获 fetch 异常后会把错误扁平化为纯文本，丢失原始类型、code 与 cause。
 * POST 边界提前转成带 code 的错误；GET 握手保留 Response（供 SseError.code 传递状态码），
 * 并在 fetch 抛错时记录本次握手原始异常，供连接层还原错误分类。
 */
export const createMcpSseFetch = (fetchImpl: McpFetch): McpSseFetch => {
  let lastHandshakeError: unknown;

  return Object.assign(
    async (url: string | URL, init?: McpRequestInit): Promise<Response> => {
      const isPost = init?.method?.toUpperCase() === 'POST';
      if (!isPost) {
        lastHandshakeError = undefined;
      }

      try {
        const response = await fetchImpl(url, init);
        if (isPost && !response.ok) {
          const responseBody = await response
            .text()
            .then((text) => text.slice(0, 4096))
            .catch(() => undefined);
          throw new McpHttpStatusError(response.status, response.statusText, responseBody);
        }

        return response;
      } catch (error) {
        if (!isPost) {
          lastHandshakeError = error;
        }
        throw error;
      }
    },
    {
      getLastHandshakeError: () => lastHandshakeError
    }
  );
};

const isEmptySseErrorMessage = (error: SseError): boolean => {
  const eventMessage =
    typeof error.event === 'object' && error.event !== null && 'message' in error.event
      ? error.event.message
      : undefined;
  if (typeof eventMessage === 'string' && eventMessage.trim() !== '') {
    return false;
  }
  return error.message === 'SSE error: undefined' || error.message.trim() === 'SSE error:';
};

/**
 * 还原并归一化 SSE transport 抛出的无状态码 SseError：
 * 1. EventSource 捕获 GET 握手 fetch 异常时会把错误扁平化为纯文本并构造无 code/cause 的 SseError，
 *    必须优先还原本次握手的原始 fetch 异常，确保 UserConfigError 与 EMFILE/DNS 等系统异常分类不丢失。
 * 2. 若 GET 握手本身未抛错（handshakeError === undefined），说明异常来自远端 SSE 流阶段
 *    （例如返回 200 text/event-stream 后未下发 endpoint 事件即 EOF 产生 `SSE error: undefined`，或流读取中断），
 *    统一归一化为可读的 UserConfigError，避免误报 HTTP 500 系统异常。
 */
const resolveSseError = ({
  error,
  handshakeError,
  stage
}: {
  error: unknown;
  handshakeError: unknown;
  stage: 'handshake' | 'connection';
}): unknown => {
  if (!(error instanceof SseError) || error.code !== undefined) {
    return error;
  }
  if (handshakeError !== undefined) {
    return handshakeError;
  }

  const message = isEmptySseErrorMessage(error)
    ? stage === 'handshake'
      ? 'MCP SSE stream closed before returning an endpoint event'
      : 'MCP SSE stream closed unexpectedly'
    : error.message;

  return new UserConfigError(message, undefined, { cause: error });
};

/**
 * 提取 MCP transport 暴露的 HTTP 状态码。
 * MCP 工具请求的目标地址由用户配置，上游返回任何 4xx/5xx 都属于外部服务问题。
 */
const getMcpHttpStatus = (error: unknown, visited = new Set<unknown>()): number | undefined => {
  if (typeof error !== 'object' || error === null || visited.has(error)) {
    return;
  }
  visited.add(error);

  if (
    (error instanceof StreamableHTTPError ||
      error instanceof McpHttpStatusError ||
      error instanceof SseError) &&
    typeof error.code === 'number'
  ) {
    return error.code;
  }
  if ('cause' in error) {
    return getMcpHttpStatus(error.cause, visited);
  }
};

/**
 * 校验是否属于 MCP JSON-RPC 协议错误（如 -32003 协议版本协商不兼容或远端工具报错）。
 */
const isMcpJsonRpcError = (error: unknown, visited = new Set<unknown>()): boolean => {
  if (typeof error !== 'object' || error === null || visited.has(error)) {
    return false;
  }
  visited.add(error);

  if (error instanceof McpError || ('name' in error && error.name === 'McpError')) {
    return true;
  }
  if (
    'message' in error &&
    typeof error.message === 'string' &&
    error.message.startsWith('MCP error ')
  ) {
    return true;
  }
  if ('cause' in error) {
    return isMcpJsonRpcError(error.cause, visited);
  }
  return false;
};

/**
 * 判断外部 MCP 网络故障，优先使用 cause 链上最底层的明确错误码。
 * 未识别的结构化错误保留系统分类；无错误码时才使用受限网络/协议文案兜底。
 * fetch failed 只是通用包装，不能据此隐藏 EMFILE 等本机资源故障。
 */
const isMcpNetworkFailure = (error: unknown): boolean => {
  const visited = new Set<unknown>();
  let current = error;
  let codeClassification: boolean | undefined;
  let matchesNetworkMessage = false;

  while (typeof current === 'object' && current !== null && !visited.has(current)) {
    visited.add(current);
    if ('code' in current && typeof current.code === 'string') {
      codeClassification = MCP_NETWORK_ERROR_CODES.has(current.code);
    }
    if ('name' in current && (current.name === 'AbortError' || current.name === 'TimeoutError')) {
      matchesNetworkMessage = true;
    }
    if ('message' in current && typeof current.message === 'string') {
      const msg = current.message;
      matchesNetworkMessage ||=
        msg.includes('network unreachable') ||
        msg.includes('handshake failed') ||
        msg.includes('Invalid content type') ||
        msg.includes('Non-200 status code') ||
        msg.includes(PRIVATE_URL_TEXT) ||
        msg.includes('Maximum MCP redirects exceeded') ||
        msg.includes('connect ECONNREFUSED') ||
        msg.includes('connect ETIMEDOUT') ||
        msg.includes('getaddrinfo ENOTFOUND');
    }
    current = 'cause' in current ? current.cause : undefined;
  }

  return codeClassification ?? matchesNetworkMessage;
};

/**
 * 检查外部 MCP server 是否返回了不符合 JSON-RPC 2.0 规范的响应。
 * 这类错误属于 MCP 服务实现问题，应按用户配置错误处理。
 */
const isMcpResponseFormatError = (error: unknown): boolean => {
  // ZodError 通常表示响应格式不符合 JSON-RPC 2.0 规范
  if (error instanceof ZodError) {
    return true;
  }

  // 检查错误消息中是否包含 Zod 验证相关的关键词
  const errorMessage = getErrorMessage(error);
  return (
    errorMessage.includes('invalid_union') ||
    errorMessage.includes('unrecognized_keys') ||
    errorMessage.includes('Invalid input')
  );
};

/**
 * 综合判定当前错误是否属于用户配置或外部 MCP 服务不可用/协议错误。
 */
const isMcpExternalFailure = (error: unknown): boolean => {
  if (isUserConfigError(error)) return true;
  if (isMcpJsonRpcError(error)) return true;
  if (isMcpResponseFormatError(error)) return true;
  if ((getMcpHttpStatus(error) ?? 0) >= 400) return true;
  if (isMcpNetworkFailure(error)) return true;
  return false;
};

/** 仅提取 host，避免把可能包含临时 token 的完整 MCP 地址写入日志。 */
const getMcpLogHost = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return 'invalid-url';
  }
};

const normalizeMcpClientError = (error: unknown) => {
  if (isUserConfigError(error)) {
    return error;
  }
  if (isMcpExternalFailure(error)) {
    return new UserConfigError(getErrorMessage(error), undefined, { cause: error });
  }
  return error;
};

/**
 * 将 MCP 协议格式错误转换为用户友好的错误提示。
 */
const toMcpProtocolUserError = (error: unknown): UserError => {
  return new UserConfigError(
    'MCP server returned invalid response',
    'MCP 服务器返回的响应格式不符合 JSON-RPC 2.0 规范，请检查 MCP 服务器配置是否正确',
    { cause: error }
  );
};

export class MCPClient {
  private client: Client;
  private url: string;
  private headers: Record<string, any> = {};
  private connectionPromise: Promise<Client> | null = null;
  private safeFetch: McpSafeFetch | null = null;

  constructor(config: { url: string; headers: Record<string, any> }) {
    this.url = config.url;
    this.headers = config.headers;
    this.client = new Client({
      name: 'FastGPT-MCP-client',
      version: '1.0.0'
    });
  }

  private async getConnection(signal?: AbortSignal): Promise<Client> {
    if (this.connectionPromise) {
      return this.connectionPromise;
    }

    // 旧 transport 在重连期间关闭时，不能清除已经缓存的新连接。
    const clearConnection = () => {
      if (this.connectionPromise === connection) this.connectionPromise = null;
    };
    const connection = this.doConnect({ clearConnection, signal }).catch((error) => {
      clearConnection();
      throw error;
    });
    this.connectionPromise = connection;
    return connection;
  }

  private async doConnect({
    clearConnection,
    signal
  }: {
    clearConnection: () => void;
    signal?: AbortSignal;
  }): Promise<Client> {
    throwIfAborted(signal);
    await assertMCPUrlNotInternal(this.url);
    throwIfAborted(signal);

    this.client.onerror = undefined;
    // 避免连接重复，强制关闭一次
    await this.client.close().catch(() => {});
    const safeFetch = createMcpSafeFetch();
    this.safeFetch = safeFetch;
    let activeSseFetch: McpSseFetch | undefined;

    logger.debug('Start connect mcp client', { urlHost: getMcpLogHost(this.url) });
    await profileStage({ event: 'mcpClient.connect' }, async () => {
      try {
        const transport = new StreamableHTTPClientTransport(new URL(this.url), {
          fetch: safeFetch,
          requestInit: {
            headers: this.headers
          }
        });
        await (signal
          ? this.client.connect(transport, { signal })
          : this.client.connect(transport));
      } catch (streamableError: any) {
        if (signal?.aborted) {
          await this.client.close().catch(() => {});
          await this.closeSafeFetch(safeFetch);
          throw getAbortError(signal);
        }

        // 外部 server 返回不合规响应时，直接转换为用户配置错误，避免继续探测 SSE。
        if (isMcpResponseFormatError(streamableError)) {
          await this.closeSafeFetch(safeFetch);
          throw toMcpProtocolUserError(streamableError);
        }

        if (!shouldFallbackToSSE(streamableError)) {
          await this.closeSafeFetch(safeFetch);
          logger.info('Streamable HTTP error', {
            error: streamableError,
            ...(isMcpExternalFailure(streamableError) ? { otel: false } : {})
          });
          throw streamableError;
        }

        const sseFetch = createMcpSseFetch(safeFetch);
        activeSseFetch = sseFetch;
        const sseTransport = new SSEClientTransport(new URL(this.url), {
          fetch: sseFetch,
          requestInit: {
            headers: this.headers
          }
        });

        const connectSseWithTimeout = async () => {
          throwIfAborted(signal);
          const connectPromise = this.client.connect(sseTransport, {
            timeout: MCP_SSE_CONNECT_TIMEOUT_MS,
            ...(signal ? { signal } : {})
          });
          // SSEClientTransport.start() 在 close() 时不会 settle，且超时/取消后底层 connect 可能延迟拒绝，
          // 挂载兜底避免触发 UnhandledPromiseRejection。
          connectPromise.catch(() => {});

          return await new Promise<void>((resolve, reject) => {
            let settled = false;
            const cleanup = () => {
              clearTimeout(timeoutId);
              signal?.removeEventListener('abort', onAbort);
            };
            const finishResolve = () => {
              if (settled) return;
              settled = true;
              cleanup();
              resolve();
            };
            const finishReject = (error: unknown, shouldCloseTransport = false) => {
              if (settled) return;
              settled = true;
              cleanup();
              if (shouldCloseTransport) {
                void sseTransport.close().catch(() => {});
              }
              reject(error);
            };
            const onAbort = () => {
              finishReject(getAbortError(signal!), true);
            };
            const timeoutId = setTimeout(() => {
              finishReject(
                new UserConfigError(
                  `MCP SSE connection timed out after ${MCP_SSE_CONNECT_TIMEOUT_MS}ms`
                ),
                true
              );
            }, MCP_SSE_CONNECT_TIMEOUT_MS);

            signal?.addEventListener('abort', onAbort, { once: true });
            connectPromise.then(finishResolve, (error) => finishReject(error));
          });
        };

        try {
          await connectSseWithTimeout();
        } catch (sseError: any) {
          const handshakeError = sseFetch.getLastHandshakeError();
          await this.client.close().catch(() => {});
          await this.closeSafeFetch(safeFetch);
          if (signal?.aborted) {
            throw getAbortError(signal);
          }

          const resolvedSseError = resolveSseError({
            error: sseError,
            handshakeError,
            stage: 'handshake'
          });
          if (isMcpResponseFormatError(resolvedSseError)) {
            throw toMcpProtocolUserError(resolvedSseError);
          }

          const message = `MCP connection failed. Streamable HTTP: ${getErrorMessage(
            streamableError
          )}; SSE: ${getErrorMessage(resolvedSseError)}`;
          // HTTP 探测未命中只触发协议回退，最终分类仅取决于 SSE 异常，避免探测 4xx 掩盖内部故障。
          if (isMcpExternalFailure(resolvedSseError)) {
            throw new UserConfigError(message, undefined, { cause: resolvedSseError });
          }

          logger.info('SSE error', { error: resolvedSseError });
          // 保留最终异常，避免上层重新分类时把正常 HTTP 探测的文案当成失败原因。
          throw resolvedSseError;
        }
      }
    });

    const transport = this.client.transport;
    const releaseConnection = () => {
      clearConnection();
      void this.closeSafeFetch(safeFetch);
    };
    const handleConnectionError = (error: Error) => {
      if (error?.message?.includes('SSE stream: Not Found')) return;
      // 只忽略已关闭的 Streamable HTTP 连接中止 SSE 读取产生的异常。
      if (
        transport instanceof StreamableHTTPClientTransport &&
        this.client.transport !== transport &&
        error.message.startsWith('SSE stream disconnected: AbortError:')
      ) {
        return;
      }
      const resolvedError = resolveSseError({
        error,
        handshakeError: activeSseFetch?.getLastHandshakeError(),
        stage: 'connection'
      });
      logger.warn('MCP client connection error', {
        urlHost: getMcpLogHost(this.url),
        error: normalizeMcpClientError(resolvedError)
      });
      releaseConnection();
    };

    this.client.onerror = handleConnectionError;
    this.client.onclose = () => {
      // SDK 会把旧流的延迟异常转发给复用中的 Client。关闭后只保留本次连接的日志处理。
      if (transport) {
        transport.onclose = undefined;
        transport.onerror = handleConnectionError;
      }
      releaseConnection();
    };

    return this.client;
  }

  /**
   * 关闭 MCP fetch 使用的 dispatcher。
   * MCP 工作流可能复用同一个 client，因此 dispatcher 必须跟随 client 生命周期释放。
   */
  private async closeSafeFetch(safeFetch: McpSafeFetch | null) {
    if (this.safeFetch !== safeFetch) return;
    this.safeFetch = null;
    await safeFetch?.close().catch(() => {});
  }

  // 内部方法：关闭连接
  async closeConnection() {
    this.connectionPromise = null;
    const safeFetch = this.safeFetch;
    const transport = this.client.transport;
    try {
      await retryFn(async () => {
        // 重试间隔内可能已经重连，不能让旧关闭请求作用到新 transport。
        if (this.client.transport === transport) await this.client.close();
      }, 3);
      logger.debug('MCP client connection closed', { urlHost: getMcpLogHost(this.url) });
    } catch (error) {
      logger.error('MCP client failed to close connection', {
        urlHost: getMcpLogHost(this.url),
        error
      });
    } finally {
      await this.closeSafeFetch(safeFetch);
    }
  }

  /**
   * Get available tools list across all MCP `tools/list` pages.
   * @returns List of tools
   */
  public async getTools(options?: { signal?: AbortSignal }): Promise<McpToolConfigType[]> {
    type RawMcpTool = Awaited<ReturnType<Client['listTools']>>['tools'][number];
    const signal = options?.signal;
    throwIfAborted(signal);

    const onAbort = () => {
      void this.closeConnection();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const measureJsonBytes = (value: unknown): number => {
      const serialized = JSON.stringify(value);
      return serialized ? Buffer.byteLength(serialized, 'utf8') : 0;
    };

    const createToolsSizeLimitError = () =>
      new UserConfigError(
        `[MCP Client] Maximum tools/list payload size exceeded: ${MCP_LIST_TOOLS_MAX_TOTAL_BYTES} bytes`
      );

    const normalizeMcpTool = async (tool: RawMcpTool): Promise<McpToolConfigType> => {
      const processedSchema = await (async () => {
        if (tool.inputSchema) {
          try {
            // Deep clone to avoid dereference() mutating the original object
            const schemaClone = JSON.parse(JSON.stringify(tool.inputSchema));
            return await $RefParser.dereference(schemaClone, {
              // 递归 $ref 展开后会形成循环引用对象，接口返回时 res.json 序列化会抛
              // "Converting circular structure to JSON"；保留为 $ref 指针即可保证结果无环。
              dereference: {
                circular: 'ignore'
              },
              resolve: {
                // Disable file and HTTP $ref resolution to prevent SSRF
                file: false,
                http: false
              }
            });
          } catch (error) {
            logger.error(`Failed to dereference schema for tool "${tool.name}":`, { error });
            return tool.inputSchema;
          }
        }
      })();

      const inputSchema: McpToolConfigType['inputSchema'] = (() => {
        if (!processedSchema) {
          return {
            type: 'object',
            properties: {}
          };
        }
        const { properties: rawProperties, required: rawRequired, ...restSchema } = processedSchema;
        const properties: NonNullable<McpToolConfigType['inputSchema']>['properties'] = {};
        if (rawProperties && typeof rawProperties === 'object') {
          for (const [key, propSchema] of Object.entries(rawProperties)) {
            if (propSchema && typeof propSchema === 'object') {
              properties[key] = propSchema;
            }
          }
        }
        return {
          type: 'object',
          ...restSchema,
          properties,
          ...(Array.isArray(rawRequired)
            ? {
                required: rawRequired.filter((item): item is string => typeof item === 'string')
              }
            : {})
        };
      })();

      return {
        name: tool.name,
        description: tool.description || '',
        inputSchema
      };
    };

    try {
      const client = await this.getConnection(signal);
      throwIfAborted(signal);
      const tools: McpToolConfigType[] = [];
      const seenCursors = new Set<string>();
      const limit = pLimit(MCP_LIST_TOOLS_DEREFERENCE_CONCURRENCY);
      let cursor: string | undefined;
      let rawTotalBytes = 0;
      let normalizedTotalBytes = 0;

      // 逐页拉取、校验大小预算并按受控并发展开 Schema，只按序保留归一化结果。
      for (let page = 0; page < MCP_LIST_TOOLS_MAX_PAGES; page++) {
        throwIfAborted(signal);
        const response = signal
          ? await client.listTools(cursor !== undefined ? { cursor } : undefined, { signal })
          : cursor !== undefined
            ? await client.listTools({ cursor })
            : await client.listTools();

        if (!Array.isArray(response?.tools)) {
          throw new UserConfigError('[MCP Client] Get tools response is not an array');
        }

        // 1. 先校验分页游标和页数上限，避免在异常分页响应上浪费 Schema 展开开销。
        const rawNextCursor: unknown = response.nextCursor;
        const nextCursor = (() => {
          if (rawNextCursor === undefined || rawNextCursor === '') {
            return undefined;
          }
          if (typeof rawNextCursor !== 'string') {
            throw new UserConfigError('[MCP Client] Invalid tools pagination cursor');
          }
          if (seenCursors.has(rawNextCursor)) {
            throw new UserConfigError(
              '[MCP Client] Duplicate pagination cursor detected while listing tools'
            );
          }
          if (page + 1 >= MCP_LIST_TOOLS_MAX_PAGES) {
            throw new UserConfigError(
              `[MCP Client] Maximum tools/list pages exceeded: ${MCP_LIST_TOOLS_MAX_PAGES}`
            );
          }
          return rawNextCursor;
        })();

        // 2. 展开前先校验跨页累计原始定义大小，超限立即终止并拒绝后续翻页。
        for (const tool of response.tools) {
          rawTotalBytes += measureJsonBytes(tool);
          if (rawTotalBytes > MCP_LIST_TOOLS_MAX_TOTAL_BYTES) {
            throw createToolsSizeLimitError();
          }
        }

        // 3. 逐页受控并发展开 $ref 并计入归一化后体积预算，防止 $ref 展开放大内存。
        if (response.tools.length > 0) {
          let pageBudgetExceeded = false;
          const pageTools = await Promise.all(
            response.tools.map((tool) =>
              limit(async () => {
                if (pageBudgetExceeded) return undefined;
                const normalizedTool = await normalizeMcpTool(tool);
                if (pageBudgetExceeded) return undefined;
                normalizedTotalBytes += measureJsonBytes(normalizedTool);
                if (normalizedTotalBytes > MCP_LIST_TOOLS_MAX_TOTAL_BYTES) {
                  pageBudgetExceeded = true;
                  throw createToolsSizeLimitError();
                }
                return normalizedTool;
              })
            )
          );
          for (const tool of pageTools) {
            if (tool) {
              tools.push(tool);
            }
          }
        }

        if (nextCursor === undefined) {
          break;
        }

        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }

      return tools;
    } catch (error) {
      if (signal?.aborted) {
        return Promise.reject(getAbortError(signal));
      }
      const normalizedError = normalizeMcpClientError(error);
      logger.warn('MCP client failed to get tools', {
        urlHost: getMcpLogHost(this.url),
        error: normalizedError
      });
      return Promise.reject(normalizedError);
    } finally {
      signal?.removeEventListener('abort', onAbort);
      await this.closeConnection();
    }
  }

  /**
   * Call tool
   * @param toolName Tool name
   * @param params Parameters
   * @returns Tool execution result
   */
  public async toolCall({
    toolName,
    params,
    closeConnection = true,
    signal,
    idempotencyKey
  }: {
    toolName: string;
    params: Record<string, any>;
    closeConnection?: boolean;
    signal?: AbortSignal;
    idempotencyKey?: string;
  }): Promise<any> {
    throwIfAborted(signal);

    const onAbort = () => {
      void this.closeConnection();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const client = await this.getConnection(signal);
      throwIfAborted(signal);
      logger.debug('MCP client calling tool', {
        urlHost: getMcpLogHost(this.url),
        toolName,
        params
      });

      const runCall = () =>
        profileStage({ event: 'mcpClient.call', params: { toolName } }, () =>
          client.callTool(
            {
              name: toolName,
              arguments: params
            },
            undefined,
            {
              timeout: 300000,
              ...(signal ? { signal } : {})
            }
          )
        );
      return await (idempotencyKey
        ? McpCallIdempotencyKeyContext.run(idempotencyKey, runCall)
        : runCall());
    } catch (error) {
      if (signal?.aborted) {
        return Promise.reject(getAbortError(signal));
      }
      const normalizedError = normalizeMcpClientError(error);
      logger.warn('MCP client tool call failed', {
        urlHost: getMcpLogHost(this.url),
        toolName,
        error: normalizedError
      });
      return Promise.reject(normalizedError);
    } finally {
      signal?.removeEventListener('abort', onAbort);
      if (closeConnection || signal?.aborted) {
        await this.closeConnection();
      }
    }
  }
}

/**
 * 规范化历史单个 token 或 Map 形式的请求头。
 * 旧版本同时存在命名请求头映射和单个密钥；映射优先，避免重复包装 Authorization。
 */
export const normalizeLegacyMcpHeaderSecret = (
  headerSecret: unknown
): StoreSecretValueType | undefined => {
  if (!headerSecret || typeof headerSecret !== 'object') return undefined;
  if (Object.keys(headerSecret).length === 0) return undefined;

  const migratedHeaderMap = Object.fromEntries(
    Object.entries(headerSecret).map(([key, value]) => [key, migrateSecretValueToCurrent(value)])
  );
  const headerMap = StoreSecretValueTypeSchema.safeParse(migratedHeaderMap);
  if (headerMap.success && Object.keys(headerMap.data).length > 0) return headerMap.data;

  const singleToken = parseSecretValue(headerSecret);
  if (singleToken) {
    return { Authorization: singleToken };
  }

  return undefined;
};

/**
 * 从历史 MongoApp 子文档列表中聚合出标准 MCP ToolSet 配置。
 * 用于未迁移历史数据读取和 4171 迁移任务建版。
 */
export const parseLegacyMcpChildApps = (
  children: Array<{
    name?: string;
    intro?: string;
    modules?: unknown[];
  }>
): {
  url?: string;
  headerSecret?: StoreSecretValueType;
  toolList: Array<McpToolConfigType & { url?: string; headerSecret?: StoreSecretValueType }>;
} => {
  let url: string | undefined;
  let headerSecret: StoreSecretValueType | undefined;
  const toolList: Array<McpToolConfigType & { url?: string; headerSecret?: StoreSecretValueType }> =
    [];

  for (const child of children) {
    const firstModule = Array.isArray(child.modules) ? child.modules[0] : undefined;
    const firstInput =
      isPlainRecord(firstModule) && Array.isArray(firstModule.inputs)
        ? firstModule.inputs[0]
        : undefined;
    const rawVal = isPlainRecord(firstInput) ? firstInput.value : undefined;
    if (!isPlainRecord(rawVal)) continue;

    const childHeaderSecret = normalizeLegacyMcpHeaderSecret(rawVal.headerSecret);
    const name = String(rawVal.name || child.name || '');
    const description = String(rawVal.description || child.intro || '');
    const urlVal = typeof rawVal.url === 'string' ? rawVal.url : undefined;
    const inputSchema = rawVal.inputSchema as McpToolConfigType['inputSchema'];

    if (!name) continue;

    if (!url && urlVal) url = urlVal;
    if (!headerSecret && childHeaderSecret) {
      headerSecret = childHeaderSecret;
    }

    toolList.push({
      name,
      description,
      inputSchema,
      url: urlVal,
      ...(childHeaderSecret ? { headerSecret: childHeaderSecret } : {})
    });
  }

  return { url, headerSecret, toolList };
};

/** Read the current or legacy MCP child tools from a toolset app. */
export const getMCPChildren = async (
  app: AppEntityType,
  workflow?: AppPublishedWorkflow
): Promise<McpChildToolType[]> => {
  if (app.type !== AppTypeEnum.mcpToolSet) return [];

  const id = String(app._id);
  const nodes = decodeMcpToolSetNodesFromStorage(
    (workflow ?? (await getAppLatestVersion(id, app))).nodes
  );
  const node = nodes[0];

  const toolSet = McpToolSetRuntimeConfigSchema.safeParse(node?.toolConfig?.mcpToolSet).data;

  if (toolSet) {
    return (toolSet.toolList ?? []).map((item) => ({
      ...item,
      id: `${AppToolSourceEnum.mcp}-${id}/${item.name}`,
      avatar: app.avatar ?? undefined,
      url: toolSet.url,
      headerSecret: toolSet.headerSecret ?? undefined
    }));
  }

  // 兜底：未迁移或无 Version 的历史数据，按 parentId 回退查询旧子 App
  if (!isValidEntityId(id)) return [];

  const legacyChildren = await injectRepo(AppRepoToken).listLegacyMcpChildApps({
    teamId: app.teamId,
    parentId: id
  });

  const { url, headerSecret, toolList } = parseLegacyMcpChildApps(legacyChildren);
  return toolList.map((item) => ({
    name: item.name,
    description: item.description,
    inputSchema: item.inputSchema,
    id: `${AppToolSourceEnum.mcp}-${id}/${item.name}`,
    avatar: app.avatar ?? undefined,
    url: item.url || url,
    headerSecret: item.headerSecret || headerSecret
  }));
};
