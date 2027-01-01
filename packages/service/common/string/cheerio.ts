import { isServerConfigError } from '@fastgpt/global/common/error/utils';
import { type UrlFetchParams, type UrlFetchResponse } from '@fastgpt/global/common/file/api';
import { createOutboundProxyConfigError } from '@fastgpt/global/common/proxy/utils';
import { replaceSensitiveText } from '@fastgpt/global/common/string/tools';
import { isAxiosError } from 'axios';
import * as cheerio from 'cheerio';
import { getProxyForUrl } from 'proxy-from-env';
import { axios } from '../api/axios';
import { getSafeHttpErrorLog } from '../api/httpError';
import { getNodeOutboundProxyKind } from '../proxy/utils';
import { htmlToMarkdown } from './utils';
import { isInternalAddress, PRIVATE_URL_TEXT } from '../system/utils';
import { getLogger, LogCategories } from '../logger';

const logger = getLogger(LogCategories.HTTP.ERROR);

const MAX_ERROR_CHAIN_DEPTH = 16;

/** 明确表示宿主机/进程资源耗尽的错误码，命中任意一层 cause 即保留为系统故障。 */
const LOCAL_SYSTEM_ERROR_CODES = new Set(['EMFILE', 'ENFILE', 'ENOSPC', 'ENOMEM', 'EAI_MEMORY']);

/** 外部目标不可达、超时、TLS 异常或协议错误码；仅在链路无本地系统错误码且非代理故障时按外部失败降级。 */
const EXTERNAL_FETCH_ERROR_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'EAI_NONAME',
  'EAI_NODATA',
  'EAI_FAIL',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNABORTED',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EHOSTDOWN',
  'ENETDOWN',
  'ENETRESET',
  'EPROTO',
  'ESHUTDOWN',
  'ERR_NETWORK',
  'ERR_BAD_REQUEST',
  'ERR_BAD_RESPONSE',
  'ERR_FR_TOO_MANY_REDIRECTS',
  'ERR_CANCELED',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'Z_DATA_ERROR',
  'Z_BUF_ERROR',
  'Z_HEADER_ERROR',
  'Z_NEED_DICT'
]);

const isExternalErrorCode = (code: string): boolean =>
  EXTERNAL_FETCH_ERROR_CODES.has(code) ||
  code.startsWith('ERR_TLS_') ||
  code.startsWith('ERR_SSL_') ||
  code.startsWith('HPE_');

/** 共享 safe axios 拦截器拒绝目标 URL/重定向/SSRF 时抛出的受控错误文案。 */
const isSafeAxiosTargetRejection = (message: string): boolean =>
  message === PRIVATE_URL_TEXT ||
  message === 'Invalid request URL' ||
  message === 'Invalid file URL domain' ||
  message === 'DNS lookup returned no address' ||
  message.startsWith('Maximum redirects exceeded:') ||
  message.startsWith('Unsupported redirect protocol:') ||
  message.startsWith('Unsupported request protocol:') ||
  message.startsWith('Socks5 proxy rejected connection');

/** 日志记录前剔除 URL 中的凭据、查询参数与锚点，避免泄露签名或敏感参数。 */
const sanitizeUrlForLog = (rawUrl: string): string => {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return replaceSensitiveText(rawUrl.replace(/[?#].*$/, ''));
  }
};

const collectErrorChain = (root: unknown): unknown[] => {
  const result: unknown[] = [];
  const queue: unknown[] = [root];
  const visited = new Set<unknown>();

  while (queue.length > 0 && result.length < MAX_ERROR_CHAIN_DEPTH) {
    const current = queue.shift();
    if (typeof current !== 'object' || current === null || visited.has(current)) {
      continue;
    }
    visited.add(current);
    result.push(current);

    if ('cause' in current && current.cause !== undefined) {
      queue.push(current.cause);
    }
    if ('errors' in current && Array.isArray(current.errors)) {
      for (const item of current.errors) {
        queue.push(item);
      }
    }
  }

  return result;
};

const readErrorCode = (error: unknown): string | undefined => {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return typeof error.code === 'string' && error.code ? error.code : undefined;
  }
  return undefined;
};

const readErrorMessage = (error: unknown): string | undefined => {
  if (typeof error === 'string') return error;
  if (typeof error === 'object' && error !== null && 'message' in error) {
    return typeof error.message === 'string' ? error.message : undefined;
  }
  return undefined;
};

const readHttpStatus = (error: unknown): number | undefined => {
  if (!isAxiosError(error)) return undefined;
  const status = error.response?.status ?? error.status;
  return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
    ? status
    : undefined;
};

const resolveHopProxyKind = (
  error: unknown,
  fallbackUrl: string
): 'http' | 'https' | 'socks' | undefined => {
  if (isAxiosError(error) && error.config) {
    const activeAgent: unknown = error.config.httpsAgent ?? error.config.httpAgent;
    if (activeAgent !== undefined) {
      return getNodeOutboundProxyKind(activeAgent);
    }
  }

  const hopUrl =
    isAxiosError(error) && typeof error.config?.url === 'string' && error.config.url
      ? error.config.url
      : fallbackUrl;
  const envProxy = getProxyForUrl(hopUrl);
  if (!envProxy) return undefined;

  const lower = envProxy.trim().toLowerCase();
  if (lower.startsWith('https://')) return 'https';
  if (lower.startsWith('http://')) return 'http';
  if (
    lower.startsWith('socks://') ||
    lower.startsWith('socks5://') ||
    lower.startsWith('socks5h://')
  ) {
    return 'socks';
  }
  return undefined;
};

const createSanitizedSystemFetchError = (message: string, code?: string): Error => {
  const err = new Error(message);
  if (code && /^[A-Z0-9_]+$/.test(code)) {
    Object.assign(err, { code });
  }
  return err;
};

/**
 * 区分 HTTP 抓取阶段的「系统/代理/本机故障」与「外部目标源失败」：
 * 1. 显式 ServerConfigError 直接透传；
 * 2. 任意 cause/errors 命中本机资源耗尽码（EMFILE/ENFILE/ENOSPC/ENOMEM/EAI_MEMORY）→ 脱敏系统错误；
 * 3. 实际经 HTTP/HTTPS 实例代理路由且返回 407、经实例代理发生 SOCKS5 鉴权失败，
 *    或真实 HTTP/HTTPS 代理 Agent 建连被拒/无法解析代理主机 → 脱敏 ServerConfigError；
 * 4. 其余非代理 407 的 HTTP 状态码、明确外部网络/TLS/协议错误码、或 safe axios 目标拒绝 → 返回 undefined（按外部失败降级为空正文）；
 * 5. 未识别的本地/通用异常（含无外部错误码的 `fetch failed`）→ 脱敏系统错误，不静默降级为 400。
 */
const classifyHttpFetchSystemError = (error: unknown, fallbackUrl: string): Error | undefined => {
  if (isServerConfigError(error)) {
    return error;
  }

  const chain = collectErrorChain(error);
  const codes = chain.map(readErrorCode).filter((code): code is string => code !== undefined);
  const messages = chain.map(readErrorMessage).filter((msg): msg is string => Boolean(msg));

  // 1. 本机资源耗尽优先保留系统错误，防止外层 Axios/undici 错误码掩盖底层 cause。
  const localSystemCode = codes.find((code) => LOCAL_SYSTEM_ERROR_CODES.has(code));
  if (localSystemCode) {
    return createSanitizedSystemFetchError(
      `Failed to fetch url due to local system error (${localSystemCode})`,
      localSystemCode
    );
  }

  // 2. 实例级出站代理拒绝或建连故障：依据实际代理路由和响应判定，构造不含凭据/URL 的 ServerConfigError。
  const status = readHttpStatus(error);
  const proxyKind = resolveHopProxyKind(error, fallbackUrl);
  const activeAgent: unknown =
    isAxiosError(error) && error.config
      ? (error.config.httpsAgent ?? error.config.httpAgent)
      : undefined;
  const activeAgentProxyKind = getNodeOutboundProxyKind(activeAgent);
  const hasRealHttpProxyAgent = activeAgentProxyKind === 'http' || activeAgentProxyKind === 'https';

  if (status === 407 && (proxyKind === 'http' || proxyKind === 'https')) {
    return createOutboundProxyConfigError('Outbound proxy authentication required (407)', error);
  }

  if (
    proxyKind === 'socks' &&
    messages.some((msg) => msg.includes('Socks5 Authentication failed'))
  ) {
    return createOutboundProxyConfigError('Outbound proxy authentication failed', error);
  }

  if (
    hasRealHttpProxyAgent &&
    status === undefined &&
    codes.some((code) => code === 'ECONNREFUSED' || code === 'ENOTFOUND')
  ) {
    const proxyCode = codes.find((code) => code === 'ECONNREFUSED' || code === 'ENOTFOUND');
    return createOutboundProxyConfigError('Outbound proxy connection failed', {
      code: proxyCode
    });
  }

  // 3. 外部目标返回了 HTTP 状态码（含直连目标自行返回 407）：按外部源失败降级。
  if (status !== undefined) {
    return undefined;
  }

  // 4. 明确的外部网络/DNS/TLS/协议错误码或 safe axios 目标策略拒绝：按外部源失败降级。
  if (codes.length > 0 && codes.every(isExternalErrorCode)) {
    return undefined;
  }
  if (codes.length === 0 && messages.some(isSafeAxiosTargetRejection)) {
    return undefined;
  }

  // 5. 未识别异常（含无外部错误码的通用 fetch failed 或本地运行错误）：保留脱敏系统错误。
  const safeCode = codes[0];
  return createSanitizedSystemFetchError(
    safeCode
      ? `Unexpected error while fetching url (${safeCode})`
      : 'Unexpected error while fetching url',
    safeCode
  );
};

export const cheerioToHtml = ({
  fetchUrl,
  $,
  selector
}: {
  fetchUrl: string;
  $: cheerio.CheerioAPI;
  selector?: string;
}) => {
  const { origin, protocol } = new URL(fetchUrl);

  const usedSelector = selector || 'body';
  const selectDom = $(usedSelector);

  // 先移除无关节点，只有图标的链接清理后也应被判空。
  selectDom.find('i,script,style').remove();

  /**
   * 把页面里的相对地址补全为绝对地址。
   * `//`、`/` 开头的沿用原来的拼接方式；`a.png`、`./a.png`、`../a.png` 这类路径相对地址
   * 要相对当前页面解析，否则写进知识库后会被当成相对 FastGPT 自己的地址，图片和链接都会失效。
   * 已带协议（https:、mailto:、data: 等）的地址和页内锚点 `#xxx` 保持不变。
   */
  const toAbsoluteUrl = (value: string) => {
    if (value.startsWith('//')) return protocol + value;
    if (value.startsWith('/')) return origin + value;
    if (value.startsWith('#') || /^[a-z][a-z\d+.-]*:/i.test(value)) return value;
    try {
      return new URL(value, fetchUrl).href;
    } catch {
      return value;
    }
  };

  // 合并链接和媒体遍历，直接读写 DOM 属性，避免为每次取值和赋值创建 Cheerio 包装对象。
  selectDom.find('a,img,video,source,audio,iframe').each((_, el) => {
    const isLink = el.name === 'a';
    // 有子元素的链接（如图片链接）始终保留，无需再遍历整棵子树提取文本。
    if (isLink && !el.children.some((child) => 'attribs' in child) && !$.text(el.children).trim()) {
      $(el).remove();
      return;
    }

    const attr = isLink ? 'href' : 'src';
    const value = el.attribs[attr];
    if (value) el.attribs[attr] = toAbsoluteUrl(value);
  });

  const html = selectDom
    .map((item, dom) => {
      return $(dom).html();
    })
    .get()
    .join('\n');

  const title = $('head title').text() || $('h1:first').text() || fetchUrl;

  return {
    html,
    title,
    usedSelector
  };
};
export const urlsFetch = async ({
  urlList,
  selector
}: UrlFetchParams): Promise<UrlFetchResponse> => {
  urlList = urlList.filter((url) => /^(http|https):\/\/[^ "]+$/.test(url));

  const response = await Promise.all(
    urlList.map(async (url) => {
      const isInternal = await isInternalAddress(url);
      if (isInternal) {
        return {
          url,
          title: '',
          content: 'Cannot fetch internal url',
          selector: ''
        };
      }

      const fetchRes = await (async () => {
        try {
          return await axios.get(url, {
            timeout: 30000
          });
        } catch (error) {
          const systemError = classifyHttpFetchSystemError(error, url);
          if (systemError) {
            throw systemError;
          }
          logger.warn('Failed to fetch url content', {
            url: sanitizeUrlForLog(url),
            error: getSafeHttpErrorLog(error)
          });
          return undefined;
        }
      })();
      if (!fetchRes) {
        return {
          url,
          title: '',
          content: '',
          selector: ''
        };
      }

      if (typeof fetchRes.data !== 'string') {
        logger.warn('Fetched url response is not HTML text', {
          url: sanitizeUrlForLog(url),
          status: fetchRes.status
        });
        return {
          url,
          title: '',
          content: '',
          selector: ''
        };
      }

      const parsed = (() => {
        try {
          const $ = cheerio.load(fetchRes.data);
          return cheerioToHtml({
            fetchUrl: url,
            $,
            selector
          });
        } catch (error) {
          const localSystemCode = collectErrorChain(error)
            .map(readErrorCode)
            .find(
              (code): code is string => code !== undefined && LOCAL_SYSTEM_ERROR_CODES.has(code)
            );
          if (localSystemCode) {
            throw createSanitizedSystemFetchError(
              `Failed to parse fetched HTML due to local system error (${localSystemCode})`,
              localSystemCode
            );
          }
          logger.warn('Failed to parse fetched HTML content', {
            url: sanitizeUrlForLog(url),
            status: fetchRes.status,
            hasCustomSelector: Boolean(selector && selector.trim() !== 'body'),
            errorName: error instanceof Error ? error.name : 'Error'
          });
          return undefined;
        }
      })();
      if (!parsed) {
        return {
          url,
          title: '',
          content: '',
          selector: ''
        };
      }

      const { title, html, usedSelector } = parsed;
      // HTML 转 Markdown 在本地 Worker 池执行；排队超时、执行超时、资源超限或线程故障均属本地系统错误，直接向上抛出。
      const md = await htmlToMarkdown(html);
      if (!md) {
        logger.warn('Fetched url content is empty after markdown conversion', {
          url: sanitizeUrlForLog(url),
          status: fetchRes.status,
          htmlLength: html.length,
          hasCustomSelector: usedSelector.trim() !== 'body'
        });
      }

      return {
        url,
        title,
        content: md,
        selector: usedSelector
      };
    })
  );

  return response;
};

/** 默认按 HTML5 解析，网站同步可指定原有的 htmlparser2 解析模式。 */
export const loadContentByCheerio = async (content: string, options?: cheerio.CheerioOptions) =>
  cheerio.load(content, options);
