import type { IncomingHttpHeaders } from 'node:http';
import { isValidHttpUrl, stripUrlTrailingSlash } from '@fastgpt/global/common/string/url';
import { getSystemInstanceConfig } from '@fastgpt/service/common/system/systemInstanceConfig/runtime';
import { serviceEnv } from '@fastgpt/service/env';

export const PREVIEW_ERROR_URL_HEADER = 'x-preview-error-url';

const DOCUMENT_FETCH_DESTS = new Set(['document', 'iframe', 'frame']);

/** 构造可安全写入 HTTP 响应头的统一错误页地址；跨服务回源时要求已配置合法 `site.publicUrl`。 */
export const getLinkErrorPageUrl = (requirePublicOrigin = false): string | undefined => {
  const rawBase = stripUrlTrailingSlash(serviceEnv.NEXT_PUBLIC_BASE_URL?.trim());
  const basePath = rawBase ? (rawBase.startsWith('/') ? rawBase : `/${rawBase}`) : '';
  const suffixPath = `${basePath}/error/link`;
  const publicUrl = getSystemInstanceConfig().site.publicUrl?.trim();

  if (publicUrl && isValidHttpUrl(publicUrl)) {
    const parsed = new URL(publicUrl);
    parsed.pathname = `${stripUrlTrailingSlash(parsed.pathname)}${suffixPath}`;
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  }
  return requirePublicOrigin ? undefined : new URL(suffixPath, 'http://localhost').pathname;
};

/** 仅匹配浏览器文档 GET 导航，避免把 302 误发给 API、HEAD 或图片/脚本子资源。 */
export const isBrowserDocumentNavigation = (req: {
  method?: string;
  headers?: IncomingHttpHeaders;
}): boolean => {
  if (req.method?.toUpperCase() !== 'GET') return false;
  const dest = String(req.headers?.['sec-fetch-dest'] ?? '')
    .trim()
    .toLowerCase();
  if (dest && !DOCUMENT_FETCH_DESTS.has(dest)) return false;
  return String(req.headers?.accept ?? '')
    .toLowerCase()
    .includes('text/html');
};
