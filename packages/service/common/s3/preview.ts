import type { IncomingHttpHeaders } from 'node:http';
import path from 'node:path';
import { serviceEnv } from '../../env';
import { isRequestFromTrustedProxy } from '../security/clientIp';
import { getSystemInstanceConfig } from '../system/systemInstanceConfig/runtime';
import { normalizeMimeType } from './utils/mime';

export type FilePreviewOriginRequest = {
  headers?: IncomingHttpHeaders;
  socket?: {
    remoteAddress?: string | null;
  };
  connection?: {
    remoteAddress?: string | null;
  };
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

const getRawHeaderValue = (headers: IncomingHttpHeaders, name: string): string | undefined => {
  const value =
    headers[name] ??
    Object.entries(headers).find(([headerKey]) => headerKey.toLowerCase() === name)?.[1];
  if (Array.isArray(value)) {
    return value.length === 1 ? value[0] : value.join(',');
  }
  return typeof value === 'string' ? value : undefined;
};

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

/** 识别浏览器可作为文档打开的内容，兼容旧对象的后缀和 MIME。 */
export const isActiveFilePreview = ({
  contentType,
  filename
}: {
  contentType?: string;
  filename?: string;
}): boolean => {
  const mime = normalizeMimeType(contentType, '');
  const extension = path.extname(filename ?? '').toLowerCase();
  return (
    mime === 'text/html' ||
    mime === 'text/xml' ||
    mime === 'application/xml' ||
    mime.endsWith('+xml') ||
    ['.html', '.htm', '.xhtml', '.svg', '.svgz', '.xml', '.xsl', '.xslt'].includes(extension)
  );
};

/**
 * 校验当前请求是否真实命中已配置的独立文件域名（且与主站域名隔离）。
 *
 * 必须同时满足：
 * 1. 已配置独立的 `storage.fileDomain` 或 `FILE_DOWNLOAD_PUBLIC_URL_PREFIX`，且其 hostname 不与主站重叠；
 * 2. 当前请求实际 Host（及可信代理透传的 X-Forwarded-Host）精确命中该独立文件域，而非主站域名或未知 Host。
 *
 * 无法确认时一律按同源保守降级，防止同实例双域名部署下通过改写 URL Host 绕过同源强制下载。
 */
export const isIndependentFileDomainRequest = (req?: FilePreviewOriginRequest): boolean => {
  if (!req?.headers) return false;

  const secFetchSite = getRawHeaderValue(req.headers, 'sec-fetch-site')
    ?.split(',')[0]
    ?.trim()
    .toLowerCase();
  if (secFetchSite === 'same-origin') return false;

  const instanceConfig = getSystemInstanceConfig();
  const mainHostnames = new Set<string>();
  for (const rawMainUrl of [
    instanceConfig.site.publicUrl,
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

  const rawHost = getRawHeaderValue(req.headers, 'host');
  const parsedHost = parseHostHeader(rawHost);
  if (rawHost !== undefined && !parsedHost) return false;
  if (parsedHost && mainHostnames.has(parsedHost.hostname)) return false;

  const rawForwardedHost = getRawHeaderValue(req.headers, 'x-forwarded-host');
  const canTrustForwardedHost = !serviceEnv.TRUSTED_PROXY_ENABLE || isRequestFromTrustedProxy(req);
  let forwardedHostCandidate: ParsedHostHeader | undefined;

  if (canTrustForwardedHost && rawForwardedHost?.trim()) {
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
export const getFilePreviewSecurityHeaders = ({
  contentType,
  filename
}: {
  contentType?: string;
  filename?: string;
}): Record<string, string> => {
  if (!isActiveFilePreview({ contentType, filename })) return {};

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
 * 已验证的独立文件域名保留 `defaultDisposition` 并叠加纵深隔离头。
 */
export const resolveFilePreviewHeaders = ({
  req,
  contentType,
  filename,
  defaultDisposition = 'inline'
}: {
  req?: FilePreviewOriginRequest;
  contentType?: string;
  filename?: string;
  defaultDisposition?: 'inline' | 'attachment';
}): {
  isActive: boolean;
  disposition: 'inline' | 'attachment';
  securityHeaders: Record<string, string>;
} => {
  const isActive = isActiveFilePreview({ contentType, filename });
  const securityHeaders = isActive ? getFilePreviewSecurityHeaders({ contentType, filename }) : {};
  const disposition: 'inline' | 'attachment' =
    isActive && !isIndependentFileDomainRequest(req) ? 'attachment' : defaultDisposition;

  return {
    isActive,
    disposition,
    securityHeaders
  };
};
