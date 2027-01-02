import { isServerConfigError } from '@fastgpt/global/common/error/utils';
import { type UrlFetchParams, type UrlFetchResponse } from '@fastgpt/global/common/file/api';
import { createOutboundProxyConfigError } from '@fastgpt/global/common/proxy/utils';
import { replaceSensitiveText } from '@fastgpt/global/common/string/tools';
import { isAxiosError } from 'axios';
import * as cheerio from 'cheerio';
import { axios, isSafeAxiosTargetRejectionError } from '../api/axios';
import { getSafeHttpErrorFields, getSafeHttpErrorLog } from '../api/httpError';
import { isHttpOutboundProxyAgent, isOutboundProxyTargetRejectionError } from '../proxy/utils';
import { htmlToMarkdown } from './utils';
import { isInternalAddress } from '../system/utils';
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

const createSanitizedSystemFetchError = (message: string, code?: string): Error => {
  const err = new Error(message);
  if (code && /^[A-Z0-9_]+$/.test(code)) {
    Object.assign(err, { code });
  }
  return err;
};

/**
 * 区分 HTTP 抓取阶段的「系统/代理/本机故障」与「外部目标源失败」（按优先级全集判定）：
 * 1. 任意 cause/errors 命中本机资源耗尽码（EMFILE/ENFILE/ENOSPC/ENOMEM/EAI_MEMORY）→ 脱敏系统错误；
 * 2. 错误链中含 ServerConfigError（含代理配置/建连/代理 TLS 握手/SOCKS 鉴权失败，含挂在 AxiosError.cause 上）→ 透传该脱敏 ServerConfigError；
 * 3. 错误链中含 safe axios 受控目标/跳转/SSRF 拒绝或 SOCKS5 目标拒绝 → 返回 undefined（按外部失败降级为空正文，不再重新解析被拒地址）；
 * 4. Axios 经共享 HTTP/HTTPS 代理 Agent 收到 407 → 脱敏 ServerConfigError；
 * 5. 其余 Axios HTTP 状态码（含直连或 NO_PROXY 目标返回 407、目标 404/5xx）→ 返回 undefined；
 * 6. 明确外部网络/DNS/TLS/协议错误码（含直连或隧道后的目标站点证书异常）→ 返回 undefined；
 * 7. 未识别异常（含无外部错误码的通用 `fetch failed` 或内部运行错误）→ 脱敏系统错误，不静默降级为 400。
 */
const classifyHttpFetchSystemError = (error: unknown): Error | undefined => {
  const chain = collectErrorChain(error);
  const codes = chain.map(readErrorCode).filter((code): code is string => code !== undefined);

  // 1. 本机资源耗尽优先保留系统错误，防止外层 Axios/代理错误掩盖底层 cause。
  const localSystemCode = codes.find((code) => LOCAL_SYSTEM_ERROR_CODES.has(code));
  if (localSystemCode) {
    return createSanitizedSystemFetchError(
      `Failed to fetch url due to local system error (${localSystemCode})`,
      localSystemCode
    );
  }

  // 2. 代理配置/建连/TLS 握手/SOCKS 鉴权等已由归属层构造脱敏 ServerConfigError。
  const serverConfigError = chain.find(isServerConfigError);
  if (serverConfigError) {
    return serverConfigError;
  }

  // 3. safe axios 目标/跳转/SSRF 受控拒绝或 SOCKS5 远端目标拒绝：按外部失败降级。
  if (
    chain.some(
      (item) => isSafeAxiosTargetRejectionError(item) || isOutboundProxyTargetRejectionError(item)
    )
  ) {
    return undefined;
  }

  // 4. 仅当请求经由共享 HTTP/HTTPS 代理 Agent 发出且响应 407 时，归类为实例代理鉴权故障。
  const status = isAxiosError(error)
    ? getSafeHttpErrorFields({ error, statusSource: 'responseOrDirect' }).status
    : undefined;
  const activeAgent: unknown =
    isAxiosError(error) && error.config
      ? (error.config.httpsAgent ?? error.config.httpAgent)
      : undefined;
  if (status === 407 && isHttpOutboundProxyAgent(activeAgent)) {
    return createOutboundProxyConfigError('Outbound proxy authentication required (407)', error);
  }

  // 5. 外部目标返回了 HTTP 状态码（含直连或 NO_PROXY 目标自行返回 407）：按外部源失败降级。
  if (status !== undefined) {
    return undefined;
  }

  // 6. 明确的外部网络/DNS/TLS/协议错误码（含直连或隧道后的目标证书异常）：按外部源失败降级。
  if (codes.length > 0 && codes.every(isExternalErrorCode)) {
    return undefined;
  }

  // 7. 未识别异常（含无外部错误码的通用 fetch failed 或本地运行错误）：保留脱敏系统错误。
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
          const systemError = classifyHttpFetchSystemError(error);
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
