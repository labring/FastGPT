import _, {
  type AxiosInstance,
  type AxiosRequestConfig,
  type AxiosResponse,
  type InternalAxiosRequestConfig
} from 'axios';
import dns from 'dns/promises';
import http from 'http';
import https from 'https';
import { isIP } from 'net';
import { ProxyAgent, type ProxyAgentOptions } from 'proxy-agent';
import { getProxyForUrl } from 'proxy-from-env';
import { isDevEnv } from '@fastgpt/global/common/system/constants';
import {
  createOutboundProxyConfigError,
  parseSupportedOutboundProxyUrl,
  PROXY_AUTHORIZATION_HEADER
} from '@fastgpt/global/common/proxy/utils';
import { createNodeOutboundProxyAgent } from '../proxy/utils';
import {
  isInternalAddress,
  isInternalResolvedIP,
  isAllowlistedOrigin,
  PRIVATE_URL_TEXT
} from '../system/utils';
import { getServiceAxiosMaxContentLength } from '../system/constants';

/** safe axios 在目标 URL、重定向或 SSRF 策略校验阶段主动拒绝请求时抛出的受控错误。 */
class SafeAxiosTargetRejectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SafeAxiosTargetRejectionError';
  }
}

export const isSafeAxiosTargetRejectionError = (error: unknown): boolean =>
  error instanceof SafeAxiosTargetRejectionError;

/**
 * 给 shared axios 实例添加 SSRF 防护。
 *
 * 这里同时接管 axios 的重定向逻辑: axios/follow-redirects 的自动跳转发生在
 * request interceptor 之后,如果不手动处理,302 Location 指向内网时不会再次进入
 * isInternalAddress()。因此 safe axios 会强制关闭底层自动跳转,再在 response
 * interceptor 中逐跳解析 Location、复用同一套 SSRF 策略校验后再发起下一跳请求。
 */
const addSSRFInterceptor = (instance: AxiosInstance) => {
  instance.interceptors.request.use(async (config): Promise<InternalAxiosRequestConfig> => {
    const safeConfig = config as SafeRedirectInternalConfig;
    const redirectState = safeConfig.__safeRedirect ?? {
      count: 0,
      maxRedirects:
        typeof safeConfig.maxRedirects === 'number'
          ? safeConfig.maxRedirects
          : SAFE_AXIOS_MAX_REDIRECTS,
      proxy: safeConfig.proxy,
      validateStatus: safeConfig.validateStatus
    };
    const preparedConfig = await prepareSafeRequestConfig({
      ...safeConfig,
      __safeRedirect: redirectState
    });

    const nextConfigWithRedirect: SafeRedirectInternalConfig = {
      ...preparedConfig,
      // 禁用底层自动跳转,保留调用方 maxRedirects 语义给手动跳转状态使用。
      maxRedirects: 0,
      validateStatus: getRedirectValidateStatus(
        redirectState.validateStatus,
        redirectState.maxRedirects
      )
    };

    return nextConfigWithRedirect;
  });

  instance.interceptors.response.use(async (response) => {
    if (!shouldRedirect(response)) return response;

    const config = response.config as SafeRedirectConfig;
    const redirectState = config.__safeRedirect;
    // 理论上 request interceptor 会注入状态；缺失时按普通响应返回,避免误处理其它实例响应。
    if (!redirectState) return response;

    const currentUrl = parseSafeRequestUrl(config).toString();

    if (redirectState.count >= redirectState.maxRedirects) {
      return Promise.reject(
        new SafeAxiosTargetRejectionError(
          `Maximum redirects exceeded: ${redirectState.maxRedirects}`
        )
      );
    }

    const redirectUrl = resolveRedirectUrl(response.headers.location, currentUrl);
    if (await isInternalAddress(redirectUrl)) {
      return Promise.reject(new SafeAxiosTargetRejectionError(PRIVATE_URL_TEXT));
    }

    const redirectConfig = getRedirectConfig(config, response, currentUrl, redirectUrl);

    const nextConfig: SafeRedirectConfig = {
      ...redirectConfig,
      proxy: redirectState.proxy,
      validateStatus: redirectState.validateStatus,
      __safeRedirect: {
        ...redirectState,
        count: redirectState.count + 1
      }
    };

    return instance.request(nextConfig);
  });

  return instance;
};

const createProxyAgent = (options?: ProxyAgentOptions) => new ProxyAgent(options);

const SAFE_AXIOS_MAX_REDIRECTS = 5;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

export type SafeAxiosRequestOptions = {
  /** 请求前及每次重定向时执行入口专属的 URL 策略。 */
  validateUrl?: (url: string) => boolean;
  rejectUnauthorized?: boolean;
};

export type SafeAxiosRequestConfig = AxiosRequestConfig & {
  __safeAxios?: SafeAxiosRequestOptions;
};

/**
 * 手动重定向状态。
 *
 * count/maxRedirects 用于替代 axios/follow-redirects 的跳转次数控制。
 * proxy 保存显式代理设置，避免下一跳继承为关闭 axios 自动代理设置的 false。
 * validateStatus 保存调用方原始成功状态判定,因为 request interceptor 会临时允许
 * 3xx 进入 response interceptor,最终非重定向响应仍需按调用方语义判断成功/失败。
 */
type SafeRedirectState = {
  count: number;
  maxRedirects: number;
  proxy?: AxiosRequestConfig['proxy'];
  getProxyAuthorization?: (origin: string) => string | undefined;
  validateStatus?: AxiosRequestConfig['validateStatus'];
};

type SafeRedirectConfig = AxiosRequestConfig & {
  __safeRedirect?: SafeRedirectState;
  __safeAxios?: SafeAxiosRequestOptions;
};

type SafeRedirectInternalConfig = InternalAxiosRequestConfig & {
  __safeRedirect?: SafeRedirectState;
  __safeAxios?: SafeAxiosRequestOptions;
};

type ResolvedAddress = {
  address: string;
  family: 4 | 6;
};

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | ResolvedAddress[],
  family?: number
) => void;

/**
 * 对 safe axios 的请求做统一 SSRF 预检，并按本跳路由统一选择直连或代理 transport。
 *
 * URL 无法解析、协议非 http/https 或携带 socketPath 时统一 fail-closed 拒绝，避免跳过预检与 IP pinning。
 * 代理路径保留本机 isInternalAddress() best-effort 预检，域名解析与出站 ACL 交由代理层处理；
 * 直连路径（含命中 NO_PROXY）在建连前固定校验后的 IP，避免 DNS rebinding。
 */
const prepareSafeRequestConfig = async (
  config: SafeRedirectInternalConfig
): Promise<SafeRedirectInternalConfig> => {
  const parsedUrl = parseSafeRequestUrl(config);
  const requestUrl = parsedUrl.toString();

  if (config.__safeAxios?.validateUrl && !config.__safeAxios.validateUrl(requestUrl)) {
    throw new SafeAxiosTargetRejectionError('Invalid file URL domain');
  }

  if (await isInternalAddress(requestUrl)) {
    return Promise.reject(new SafeAxiosTargetRejectionError(PRIVATE_URL_TEXT));
  }

  if (config.headers.has('host') && isAllowlistedOrigin(parsedUrl)) {
    config.headers.delete('host');
  }
  return attachRequestAgent(config, parsedUrl);
};

/**
 * 根据原始请求 URL 选择显式代理或命中的环境代理（显式代理优先于环境代理）。
 *
 * 工厂默认的 proxy: false 仅用于关闭 axios 自动代理，环境变量由本入口统一处理。
 */
const resolveProxyUrl = (
  requestUrl: string,
  explicitProxy: AxiosRequestConfig['proxy']
): string | URL | undefined => {
  if (!explicitProxy) {
    return getProxyForUrl(requestUrl) || undefined;
  }

  try {
    const { host, port, auth, protocol = 'http' } = explicitProxy;
    const proxyHost = isIP(host) === 6 ? `[${host}]` : host;
    const proxyUrl = new URL(`${protocol.replace(/:$/, '')}://${proxyHost}`);
    if (port) proxyUrl.port = String(port);
    if (auth) {
      proxyUrl.username = encodeURIComponent(auth.username ?? '');
      proxyUrl.password = encodeURIComponent(auth.password ?? '');
    }
    return proxyUrl;
  } catch (error) {
    throw createOutboundProxyConfigError('Invalid outbound proxy configuration', error);
  }
};

const createSingleHopAgent = async ({
  parsedUrl,
  proxyUrl,
  rejectUnauthorized,
  proxyAuthorization
}: {
  parsedUrl: URL;
  proxyUrl?: URL;
  rejectUnauthorized: boolean;
  proxyAuthorization?: string;
}): Promise<http.Agent> => {
  if (proxyUrl) {
    return createNodeOutboundProxyAgent({
      targetUrl: parsedUrl,
      proxyUrl,
      rejectUnauthorized,
      proxyAuthorization
    });
  }

  const resolved = await resolveSafeConnectAddress(parsedUrl);
  const lookup = createPinnedLookup(resolved);
  return parsedUrl.protocol === 'https:'
    ? new https.Agent({ lookup, rejectUnauthorized })
    : new http.Agent({ lookup });
};

export type SafeRequestAgents = {
  http?: http.Agent;
  https?: https.Agent;
  http2?: undefined;
};

/**
 * 为单跳 HTTP/HTTPS 请求执行统一 SSRF 预检并构造对应的 Node Agent（适用于 crawlee/got 等非 Axios 客户端）。
 *
 * 与 safe axios 保持同一出站语义：
 * - 仅允许 http/https 协议，并先执行本机 isInternalAddress() best-effort 预检；
 * - 命中环境代理时复用 createNodeOutboundProxyAgent（支持 http/https/socks/socks5/socks5h），
 *   非法或不支持的代理配置统一抛出脱敏后的 ServerConfigError；
 * - 直连（含命中 NO_PROXY）时固定解析并二次校验后的目标 IP，防止 DNS rebinding。
 * 返回完整包含 http/https/http2 三个槽位的对象，方便重定向时整组覆盖，避免残留上一跳的代理状态。
 */
export const resolveSafeRequestAgents = async ({
  url,
  rejectUnauthorized = true
}: {
  url: string;
  rejectUnauthorized?: boolean;
}): Promise<SafeRequestAgents> => {
  const parsedUrl = parseSafeHttpUrl(url);

  if (await isInternalAddress(url)) {
    throw new SafeAxiosTargetRejectionError(PRIVATE_URL_TEXT);
  }

  const rawProxyUrl = getProxyForUrl(url) || undefined;
  const proxyUrl = rawProxyUrl ? parseSupportedOutboundProxyUrl(rawProxyUrl) : undefined;
  const isHttps = parsedUrl.protocol === 'https:';
  const agent = await createSingleHopAgent({
    parsedUrl,
    proxyUrl,
    rejectUnauthorized
  });

  return {
    http: isHttps ? undefined : agent,
    https: isHttps ? (agent as https.Agent) : undefined,
    http2: undefined
  };
};

const attachRequestAgent = async (
  config: SafeRedirectInternalConfig,
  parsedUrl: URL
): Promise<SafeRedirectInternalConfig> => {
  const requestUrl = parsedUrl.toString();
  const rawProxyUrl = resolveProxyUrl(requestUrl, config.proxy);
  const proxyUrl = rawProxyUrl ? parseSupportedOutboundProxyUrl(rawProxyUrl) : undefined;
  const rejectUnauthorized = config.__safeAxios?.rejectUnauthorized ?? true;

  // Axios 每次跳转都会重新合并默认请求头。代理认证只在首跳绑定到对应代理 origin，每跳都从目标请求移除。
  const proxyHeader = config.headers.get(PROXY_AUTHORIZATION_HEADER);
  config.headers.delete(PROXY_AUTHORIZATION_HEADER);
  const redirectState = config.__safeRedirect;
  if (redirectState?.count === 0 && proxyUrl && typeof proxyHeader === 'string') {
    http.validateHeaderValue(PROXY_AUTHORIZATION_HEADER, proxyHeader);
    const proxyOrigin = proxyUrl.origin;
    // 凭据保存在闭包里，避免出现在 Axios 可序列化的请求配置中。
    redirectState.getProxyAuthorization = (origin) =>
      origin === proxyOrigin ? proxyHeader : undefined;
  }

  const isHttps = parsedUrl.protocol === 'https:';
  const agent = await createSingleHopAgent({
    parsedUrl,
    proxyUrl,
    rejectUnauthorized,
    proxyAuthorization: proxyUrl
      ? redirectState?.getProxyAuthorization?.(proxyUrl.origin)
      : undefined
  });

  return {
    ...config,
    proxy: false,
    httpAgent: isHttps ? undefined : agent,
    httpsAgent: isHttps ? agent : undefined
  };
};

const resolveSafeConnectAddress = async (target: URL): Promise<ResolvedAddress> => {
  const normalizedHostname = target.hostname.replace(/^\[|\]$/g, '');
  const ipFamily = isIP(normalizedHostname);
  if (ipFamily) {
    return {
      address: normalizedHostname,
      family: ipFamily as 4 | 6
    };
  }

  const resolved = await dns.lookup(normalizedHostname, { all: true, verbatim: true });
  if (resolved.length === 0) {
    return Promise.reject(new SafeAxiosTargetRejectionError('DNS lookup returned no address'));
  }

  if (resolved.some(({ address }) => isInternalResolvedIP(address, target))) {
    return Promise.reject(new SafeAxiosTargetRejectionError(PRIVATE_URL_TEXT));
  }

  return resolved[0] as ResolvedAddress;
};

const createPinnedLookup =
  (resolved: ResolvedAddress) =>
  (_hostname: string, optionsOrCallback: unknown, maybeCallback?: LookupCallback): void => {
    const options = typeof optionsOrCallback === 'function' ? {} : optionsOrCallback || {};
    const callback =
      typeof optionsOrCallback === 'function'
        ? (optionsOrCallback as LookupCallback)
        : maybeCallback;

    if (!callback) return;

    if ((options as { all?: boolean }).all) {
      callback(null, [resolved]);
      return;
    }

    callback(null, resolved.address, resolved.family);
  };

const shouldRedirect = (response: AxiosResponse): boolean =>
  REDIRECT_STATUS_CODES.has(response.status) && typeof response.headers.location === 'string';

/** 严格解析绝对 HTTP(S) 请求 URL，非法地址或非 HTTP(S) 协议一律 fail-closed 拒绝。 */
const parseSafeHttpUrl = (rawUrl: string): URL => {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new SafeAxiosTargetRejectionError('Invalid request URL');
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new SafeAxiosTargetRejectionError(`Unsupported request protocol: ${parsedUrl.protocol}`);
  }

  return parsedUrl;
};

/**
 * 解析并校验 safe axios 单跳请求目标：
 * - 复用 Axios 公共 `getUri`（仅传 baseURL/url/allowAbsoluteUrls，避免重复序列化 params），
 *   与底层 adapter 保持一致的空 baseURL、强制拼接及协议格式（如 `https:host` 缺 `//`）校验；
 * - 阻止通过 `socketPath` 绕过网络与 DNS 校验，所有解析错误与非 HTTP(S) 协议统一 fail-closed 拒绝。
 */
const parseSafeRequestUrl = (config: AxiosRequestConfig): URL => {
  if (config.socketPath) {
    throw new Error('Unsupported request socketPath');
  }

  let requestTarget: string;
  try {
    requestTarget = _.getUri({
      baseURL: config.baseURL,
      url: config.url,
      allowAbsoluteUrls: config.allowAbsoluteUrls
    });
  } catch {
    throw new SafeAxiosTargetRejectionError('Invalid request URL');
  }

  return parseSafeHttpUrl(requestTarget || '');
};

/**
 * 解析 Location 头为下一跳绝对 URL,并限制协议。
 *
 * file://、gopher:// 等非 HTTP 协议与无法解析的 Location 都不能进入后续请求流程,
 * 统一以受控目标拒绝错误 fail-closed,避免暴露底层 URL 解析异常或被误判为系统故障。
 */
const resolveRedirectUrl = (location: string, currentUrl: string): string => {
  let redirectUrl: URL;
  try {
    redirectUrl = new URL(location, currentUrl);
  } catch {
    throw new SafeAxiosTargetRejectionError('Invalid redirect URL');
  }
  if (redirectUrl.protocol !== 'http:' && redirectUrl.protocol !== 'https:') {
    throw new SafeAxiosTargetRejectionError(
      `Unsupported redirect protocol: ${redirectUrl.protocol}`
    );
  }
  return redirectUrl.toString();
};

/**
 * 生成重定向请求头。
 *
 * 行为对齐 follow-redirects 的安全取向:
 *  - Host 必须丢弃,由下一跳真实目标重新生成
 *  - 301/302 POST 和 303 非 GET/HEAD 转 GET 时,不能继续携带 content-* 请求体头
 *  - 跨 host/protocol 跳转时移除凭证类 header,避免用户配置的密钥被带到新域名
 */
const filterRedirectHeaders = ({
  headers,
  currentUrl,
  redirectUrl,
  shouldSwitchToGet
}: {
  headers: AxiosRequestConfig['headers'];
  currentUrl: string;
  redirectUrl: string;
  shouldSwitchToGet: boolean;
}): AxiosRequestConfig['headers'] => {
  const nextHeaders = { ...(headers as Record<string, any>) };
  const current = new URL(currentUrl);
  const redirect = new URL(redirectUrl);
  const shouldDropSensitiveHeaders =
    current.protocol !== redirect.protocol || current.host !== redirect.host;

  for (const key of Object.keys(nextHeaders)) {
    const normalizedKey = key.toLowerCase();
    if (normalizedKey === 'host') {
      delete nextHeaders[key];
      continue;
    }
    if (shouldSwitchToGet && normalizedKey.startsWith('content-')) {
      delete nextHeaders[key];
      continue;
    }
    if (
      shouldDropSensitiveHeaders &&
      ['authorization', 'cookie', 'proxy-authorization'].includes(normalizedKey)
    ) {
      delete nextHeaders[key];
    }
  }

  return nextHeaders;
};

/**
 * 根据 HTTP 重定向响应构造下一跳请求配置。
 *
 * 仅实现服务端常见 301/302/303/307/308 语义:
 *  - 301/302 且原方法为 POST 时转 GET
 *  - 303 且原方法不是 GET/HEAD 时转 GET
 *  - 307/308 保留原方法和请求体
 */
const getRedirectConfig = (
  config: AxiosRequestConfig,
  response: AxiosResponse,
  currentUrl: string,
  redirectUrl: string
): AxiosRequestConfig => {
  const currentMethod = (config.method || 'get').toUpperCase();
  const shouldSwitchToGet =
    ((response.status === 301 || response.status === 302) && currentMethod === 'POST') ||
    (response.status === 303 && currentMethod !== 'GET' && currentMethod !== 'HEAD');

  return {
    ...config,
    baseURL: undefined,
    url: redirectUrl,
    maxRedirects: 0,
    method: shouldSwitchToGet ? 'GET' : config.method,
    data: shouldSwitchToGet ? undefined : config.data,
    headers: filterRedirectHeaders({
      headers: config.headers,
      currentUrl,
      redirectUrl,
      shouldSwitchToGet
    })
  };
};

/**
 * 临时放行重定向状态码,让 response interceptor 能拿到 3xx 响应并校验 Location。
 *
 * maxRedirects=0 表示调用方明确禁止跟随重定向,此时完全保留调用方 validateStatus,
 * 不把 3xx 转成“成功响应”。
 */
const getRedirectValidateStatus = (
  validateStatus: AxiosRequestConfig['validateStatus'],
  maxRedirects: number
): AxiosRequestConfig['validateStatus'] => {
  if (maxRedirects === 0) {
    return validateStatus;
  }

  return (status) => {
    if (REDIRECT_STATUS_CODES.has(status)) return true;
    return validateStatus ? validateStatus(status) : status >= 200 && status < 300;
  };
};

/**
 * 兼容旧调用方的跳过 HTTPS 证书校验专用 agent。
 *
 * safe axios 的直连路径会覆盖调用方 agent；新代码需要通过 `__safeAxios`
 * 传递受控 TLS 选项，避免自定义 agent 绕过 DNS pinning。
 */
export const httpsCertificateIgnoreAgent = createProxyAgent({
  rejectUnauthorized: false
});

/**
 * 为共享实例补充默认响应体上限。
 *
 * axios 1.18 起对 responseType=stream 也会执行 maxContentLength，而流式下载入口
 * 已经有各自的业务配额，并在消费流时限制字节数。如果把上限放在实例默认值上，
 * 会先于业务配额截断合法的附件下载（例如 Pro 渠道按团队配额允许 100 MiB）。
 * 因此这里只在调用方没有显式限制（保持 axios 默认 -1）且非流式响应时注入默认值，
 * 仍覆盖网页、OpenAPI 等会完整缓冲响应的入口。
 */
const addResponseSizeLimitInterceptor = (instance: AxiosInstance) => {
  instance.interceptors.request.use((config) => {
    // undefined 表示调用方没有提供上限（工厂会清空 axios 的 -1 默认值），
    // 以便与调用方显式传入 -1 取消限制的语义区分开。
    if (config.maxContentLength === undefined) {
      config.maxContentLength =
        config.responseType === 'stream' ? -1 : getServiceAxiosMaxContentLength();
    }
    return config;
  });

  return instance;
};

/**
 * 创建共享 axios 实例。
 *
 * 缓冲型响应默认限制解压后的响应体大小，避免请求攻击者控制的 URL 时被 gzip
 * 炸弹等高压缩比响应耗尽内存；调用方可按请求传入 maxContentLength 覆盖。
 * 流式响应保持调用方或业务层自己的配额限制。
 * 这里不限制 maxBodyLength：共享实例还承担大文件上传（文档解析、API 数据集等）。
 */
export function createProxyAxios(config?: AxiosRequestConfig, ssrfCheck = true) {
  const agent = createProxyAgent();

  const instance = isDevEnv
    ? _.create(config)
    : _.create({
        proxy: false,
        httpAgent: agent,
        httpsAgent: agent,
        ...config
      });

  // axios 自身默认 maxContentLength=-1，仅看合并后的配置无法区分“未提供”和
  // “显式取消限制”。未显式提供时清空实例默认值，交给请求拦截器按响应类型注入。
  if (typeof config?.maxContentLength !== 'number') {
    instance.defaults.maxContentLength = undefined;
  }

  const instanceWithSizeLimit = addResponseSizeLimitInterceptor(instance);

  return ssrfCheck ? addSSRFInterceptor(instanceWithSizeLimit) : instanceWithSizeLimit;
}

/** @see https://github.com/axios/axios/issues/4531 */
export const axios = createProxyAxios();
export const axiosWithoutSSRF = createProxyAxios(undefined, false);
