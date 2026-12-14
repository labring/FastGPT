import path from 'node:path';
import { serviceEnv } from '../../env';
import {
  getHeaderValue,
  isRequestFromTrustedProxy,
  type RequestWithClientIp
} from '../security/clientIp';
import { getSystemInstanceConfig } from '../system/systemInstanceConfig/runtime';
import { normalizeMimeType } from './utils/mime';

export type FilePreviewCandidate = {
  contentType?: string;
  contentTypes?: Array<string | undefined>;
  filename?: string;
  filenames?: Array<string | undefined>;
};

type ParsedUrlEndpoint = {
  protocol: 'http:' | 'https:';
  hostname: string;
  port: string;
};

type ParsedHostHeader = {
  hostname: string;
  port: string;
};

const SAFE_HOST_HEADER_REGEX = /^[^/\s\\?#@,]+$/;
const ACTIVE_FILE_EXTENSIONS = new Set([
  '.html',
  '.htm',
  '.xhtml',
  '.svg',
  '.svgz',
  '.xml',
  '.xsl',
  '.xslt'
]);

const parseUrlEndpoint = (rawUrl?: string): ParsedUrlEndpoint | undefined => {
  const normalized = rawUrl?.trim();
  if (!normalized) return undefined;

  try {
    const parsed = new URL(normalized);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;

    return {
      protocol: parsed.protocol,
      hostname: parsed.hostname.toLowerCase(),
      port: parsed.port
    };
  } catch {
    return undefined;
  }
};

const parseHostHeader = (rawHost?: string): ParsedHostHeader | undefined => {
  const trimmed = rawHost?.trim();
  if (!trimmed || !SAFE_HOST_HEADER_REGEX.test(trimmed) || trimmed.endsWith(':')) {
    return undefined;
  }

  try {
    const parsed = new URL(`http://${trimmed}`);
    if (
      parsed.username ||
      parsed.password ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash
    ) {
      return undefined;
    }

    const explicitPort = trimmed.match(/:(\d+)$/)?.[1] ?? '';
    return {
      hostname: parsed.hostname.toLowerCase(),
      port: explicitPort
    };
  } catch {
    return undefined;
  }
};

const hostMatchesEndpoint = (candidate: ParsedHostHeader, endpoint: ParsedUrlEndpoint): boolean => {
  if (candidate.hostname !== endpoint.hostname) return false;
  if (!candidate.port) return endpoint.port === '';

  const expectedPort = endpoint.port || (endpoint.protocol === 'https:' ? '443' : '80');
  return candidate.port === expectedPort;
};

/** 识别浏览器可作为文档打开的内容，兼容多文件名/多 MIME 候选与历史对象。 */
export const isActiveFilePreview = ({
  contentType,
  contentTypes,
  filename,
  filenames
}: FilePreviewCandidate): boolean => {
  for (const candidateType of [contentType, ...(contentTypes ?? [])]) {
    const mime = normalizeMimeType(candidateType, '');
    if (
      mime === 'text/html' ||
      mime === 'text/xml' ||
      mime === 'application/xml' ||
      mime.endsWith('+xml')
    ) {
      return true;
    }
  }

  for (const candidateName of [filename, ...(filenames ?? [])]) {
    if (!candidateName) continue;
    const extension = path.extname(candidateName).toLowerCase();
    if (ACTIVE_FILE_EXTENSIONS.has(extension)) {
      return true;
    }
  }

  return false;
};

/**
 * 校验当前请求是否真实命中已配置的独立文件域名（且与主站域名隔离）。
 *
 * 必须同时满足：
 * 1. 已显式配置合法主站 `site.publicUrl`，无法确认主站时不认定隔离；
 * 2. 已配置独立的 `storage.fileDomain` 或 `FILE_DOWNLOAD_PUBLIC_URL_PREFIX`，且其 hostname 不与主站重叠；
 * 3. 当前请求实际 Host（仅在受信代理链路下采信 X-Forwarded-Host）精确命中该独立文件域。
 *
 * 无法确认时一律按同源保守降级，防止同实例双域名或默认空配置下通过 Sec-Fetch-Site/转发头绕过强下载。
 */
export const isIndependentFileDomainRequest = (req?: RequestWithClientIp): boolean => {
  if (!req?.headers) return false;

  const secFetchSite = getHeaderValue(req.headers, 'sec-fetch-site')
    ?.split(',')[0]
    ?.trim()
    .toLowerCase();
  if (secFetchSite === 'same-origin') return false;

  const instanceConfig = getSystemInstanceConfig();
  const publicSiteEndpoint = parseUrlEndpoint(instanceConfig.site.publicUrl);
  if (!publicSiteEndpoint) return false;

  const mainHostnames = new Set<string>([publicSiteEndpoint.hostname]);
  for (const rawMainUrl of [
    instanceConfig.site.customSharePageDomain,
    instanceConfig.site.customApiDomain
  ]) {
    const endpoint = parseUrlEndpoint(rawMainUrl);
    if (endpoint) {
      mainHostnames.add(endpoint.hostname);
    }
  }

  const independentFileEndpoints: ParsedUrlEndpoint[] = [];
  for (const rawFileUrl of [
    instanceConfig.storage.fileDomain,
    serviceEnv.FILE_DOWNLOAD_PUBLIC_URL_PREFIX
  ]) {
    const endpoint = parseUrlEndpoint(rawFileUrl);
    if (endpoint && !mainHostnames.has(endpoint.hostname)) {
      independentFileEndpoints.push(endpoint);
    }
  }

  if (independentFileEndpoints.length === 0) return false;

  const rawHost = getHeaderValue(req.headers, 'host');
  const parsedHost = parseHostHeader(rawHost);
  if (rawHost !== undefined && !parsedHost) return false;
  if (parsedHost && mainHostnames.has(parsedHost.hostname)) return false;

  const rawForwardedHost = getHeaderValue(req.headers, 'x-forwarded-host');
  let forwardedHostCandidate: ParsedHostHeader | undefined;

  if (isRequestFromTrustedProxy(req) && rawForwardedHost?.trim()) {
    const hops = rawForwardedHost
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    const parsedHops = hops.map((hop) => parseHostHeader(hop));
    if (
      parsedHops.length === 0 ||
      parsedHops.some((hop) => !hop || mainHostnames.has(hop.hostname))
    ) {
      return false;
    }
    forwardedHostCandidate = parsedHops[0];
  }

  const candidateHost = forwardedHostCandidate ?? parsedHost;
  if (!candidateHost) return false;

  return independentFileEndpoints.some((endpoint) => hostMatchesEndpoint(candidateHost, endpoint));
};

/**
 * 为可执行的用户文件建立浏览器隔离边界，同时保留独立域名下 HTML 的脚本、外部资源与页面交互。
 * 不授予 allow-same-origin 或 allow-popups-to-escape-sandbox：文件及其弹窗不能继承主站权限。
 * 禁止被嵌入并隔离 opener，避免文件通过现有页面消息通道间接调用主站。
 * MIME 与文件名任一表明主动内容即启用，覆盖历史对象和 MIME/后缀不一致的情况。
 */
export const getFilePreviewSecurityHeaders = (
  file: FilePreviewCandidate
): Record<string, string> => {
  if (!isActiveFilePreview(file)) return {};

  return {
    'Content-Security-Policy':
      "sandbox allow-scripts allow-forms allow-modals allow-popups allow-downloads; frame-ancestors 'none'",
    'Cross-Origin-Opener-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'private, no-store'
  };
};

/**
 * 统一裁决文件下载响应的 Content-Disposition 与隔离安全头：
 * 同源（或无法验证命中独立文件域名）下主动文件强制 `attachment` 下载；
 * 已验证的独立文件域名下主动文件返回 `inline` 并叠加纵深隔离头；
 * 非主动普通文件保持调用方传入的 `defaultDisposition`。
 */
export const resolveFilePreviewHeaders = ({
  req,
  defaultDisposition = 'inline',
  ...file
}: {
  req?: RequestWithClientIp;
  defaultDisposition?: 'inline' | 'attachment';
} & FilePreviewCandidate): {
  isActive: boolean;
  disposition: 'inline' | 'attachment';
  securityHeaders: Record<string, string>;
} => {
  const isActive = isActiveFilePreview(file);
  const securityHeaders = isActive ? getFilePreviewSecurityHeaders(file) : {};
  const disposition: 'inline' | 'attachment' = isActive
    ? isIndependentFileDomainRequest(req)
      ? 'inline'
      : 'attachment'
    : defaultDisposition;

  return {
    isActive,
    disposition,
    securityHeaders
  };
};
