import { stripUrlTrailingSlash } from '@fastgpt/global/common/string/url';
import {
  decodeExpiresAtMinute,
  parseSignedS3DownloadAlias
} from '@fastgpt-sdk/storage/access-link';
import { serviceEnv } from '../../../env';
import { S3_ACCESS_LINK_ROUTES } from './constants';
import { S3SignedDownloadAliasValueSchema } from './type';

const normalizePathPrefix = (value?: string) => {
  const stripped = stripUrlTrailingSlash(value?.trim());
  if (!stripped) return '';
  return stripped.startsWith('/') ? stripped : `/${stripped}`;
};

const buildS3AccessLinkEndpointUrl = (domain?: string) => {
  const normalizedDomain = stripUrlTrailingSlash(domain?.trim());
  const nextBasePath = normalizePathPrefix(serviceEnv.NEXT_PUBLIC_BASE_URL);

  return `${normalizedDomain}${nextBasePath}`;
};

const getS3AccessLinkEndpointUrl = () => {
  const domain = serviceEnv.FILE_DOMAIN ?? serviceEnv.FE_DOMAIN ?? '';

  return buildS3AccessLinkEndpointUrl(domain);
};

const extractSignedAliasFromPrefixes = (pathname: string, prefixes: Iterable<string>) => {
  const extractSingleTrailingSegment = (prefixPath: string) => {
    const normalizedPrefix = prefixPath ? `${stripUrlTrailingSlash(prefixPath)}/` : '/';
    if (!pathname.startsWith(normalizedPrefix)) return '';

    const rest = pathname.slice(normalizedPrefix.length);
    if (!rest || rest.includes('/')) return '';

    return decodeURIComponent(rest);
  };

  for (const prefixPath of prefixes) {
    const candidate = extractSingleTrailingSegment(prefixPath);
    if (candidate && S3SignedDownloadAliasValueSchema.safeParse(candidate).success) {
      return candidate;
    }
  }

  return '';
};

const getConfiguredDownloadRouteRules = () => {
  const parseUrlPrefix = (rawUrl?: string) => {
    const normalized = stripUrlTrailingSlash(rawUrl?.trim());
    if (!normalized) return;

    try {
      const parsed = new URL(normalized);
      return {
        origin: parsed.origin,
        pathname: stripUrlTrailingSlash(parsed.pathname)
      };
    } catch {
      return;
    }
  };

  const nextBasePath = normalizePathPrefix(serviceEnv.NEXT_PUBLIC_BASE_URL);
  const defaultAppRoutePath = `${nextBasePath}${S3_ACCESS_LINK_ROUTES.download}`;
  const publicPrefix = parseUrlPrefix(serviceEnv.FILE_DOWNLOAD_PUBLIC_URL_PREFIX);
  const relativeRoutePrefixes = new Set<string>([defaultAppRoutePath]);
  const originRoutePrefixes = new Map<string, Set<string>>();

  for (const domain of [serviceEnv.FILE_DOMAIN, serviceEnv.FE_DOMAIN]) {
    if (!domain?.trim()) continue;
    // 与 buildS3AccessLinkDownloadUrl 共用同一完整端点规则，避免把同网关下其他服务的相邻路径误判为本实例。
    const issuedRoutePrefix = parseUrlPrefix(
      `${buildS3AccessLinkEndpointUrl(domain)}${S3_ACCESS_LINK_ROUTES.download}`
    );
    if (!issuedRoutePrefix) continue;

    const existing = originRoutePrefixes.get(issuedRoutePrefix.origin) ?? new Set<string>();
    existing.add(issuedRoutePrefix.pathname);
    originRoutePrefixes.set(issuedRoutePrefix.origin, existing);
    relativeRoutePrefixes.add(issuedRoutePrefix.pathname);
  }

  return {
    publicPrefix,
    relativeRoutePrefixes,
    originRoutePrefixes
  };
};

/**
 * 仅从当前实例的下载路由或已配置的 `FILE_DOWNLOAD_PUBLIC_URL_PREFIX` 提取 signed alias。
 *
 * 与 `buildS3AccessLinkDownloadUrl` 共享含路径的完整端点规则：相对路径匹配本实例下载路由；
 * 绝对 URL 必须精确命中已配置的公开端点。未配置任何公开域名或短路径前缀时，不对任意外部 origin 做归属猜测。
 */
export const resolveS3DownloadAliasFromUrl = (url: string) => {
  try {
    const isRelativeUrl = url.startsWith('/') && !url.startsWith('//');
    const parsedUrl = new URL(url, 'http://localhost:3000');
    const { publicPrefix, relativeRoutePrefixes, originRoutePrefixes } =
      getConfiguredDownloadRouteRules();

    // 1. 已配置公开短路径前缀：{FILE_DOWNLOAD_PUBLIC_URL_PREFIX}/{signedAlias}
    if (!isRelativeUrl && publicPrefix && parsedUrl.origin === publicPrefix.origin) {
      const prefixCandidate = extractSignedAliasFromPrefixes(parsedUrl.pathname, [
        publicPrefix.pathname
      ]);
      if (prefixCandidate) {
        return prefixCandidate;
      }
    }

    // 2. 当前实例完整下载路由：[domainPath][NEXT_PUBLIC_BASE_URL]/api/system/file/d/{signedAlias}
    if (isRelativeUrl) {
      return extractSignedAliasFromPrefixes(parsedUrl.pathname, relativeRoutePrefixes);
    }

    const allowedRoutes = originRoutePrefixes.get(parsedUrl.origin);
    if (!allowedRoutes) {
      return '';
    }

    return extractSignedAliasFromPrefixes(parsedUrl.pathname, allowedRoutes);
  } catch {
    return '';
  }
};

/**
 * 纯本地判断链接是否属于本实例签发且已过期的下载短链（不触发 DB/网络请求）。
 * 非本实例链接、外部域名链接或仍在有效期内的短链一律返回 false。
 */
export const isExpiredLocalSignedDownloadUrl = (url: string, nowMs = Date.now()): boolean => {
  const signedAlias = resolveS3DownloadAliasFromUrl(url);
  if (!signedAlias) return false;

  try {
    const parsed = parseSignedS3DownloadAlias(signedAlias);
    return decodeExpiresAtMinute(parsed.expMinute36).getTime() <= nowMs;
  } catch {
    return false;
  }
};

/**
 * 构造对外暴露的 S3 下载短链。
 *
 * 当配置 `FILE_DOWNLOAD_PUBLIC_URL_PREFIX` 时，下载链接直接使用该公开前缀，
 * 由 nginx 将 `{signedAlias}` rewrite 到 app 的下载 API；未配置时保持旧的 FastGPT API 路径。
 */
export const buildS3AccessLinkDownloadUrl = (signedAlias: string) => {
  if (serviceEnv.FILE_DOWNLOAD_PUBLIC_URL_PREFIX) {
    return `${stripUrlTrailingSlash(serviceEnv.FILE_DOWNLOAD_PUBLIC_URL_PREFIX)}/${signedAlias}`;
  }

  return `${getS3AccessLinkEndpointUrl()}${S3_ACCESS_LINK_ROUTES.download}/${signedAlias}`;
};

/**
 * 构造对外暴露的 S3 上传短链。
 *
 * 上传链路需要保留完整 API 路径，以承接请求体、大小限制、内容校验和 abort 语义。
 */
export const buildS3AccessLinkUploadUrl = (token: string) => {
  return `${getS3AccessLinkEndpointUrl()}${S3_ACCESS_LINK_ROUTES.upload}/${token}`;
};
