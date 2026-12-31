import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';

export const TARGET_URL_CHANGED_ERROR = i18nT('app:secret_target_url_changed');

const normalizePathname = (pathname: string): string => {
  if (pathname.length > 1 && pathname.endsWith('/')) {
    return pathname.slice(0, -1);
  }
  return pathname || '/';
};

/** 归一化 HTTP 工具基础地址；空字符串返回空，未携带协议头时默认补全 https://。 */
const normalizeHttpBaseUrl = (baseUrl?: string): string => {
  const trimmed = baseUrl?.trim() ?? '';
  if (!trimmed) return '';
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
};

const parseHttpTargetUrl = (rawUrl?: string): URL | undefined => {
  const fullUrl = normalizeHttpBaseUrl(rawUrl);
  if (!fullUrl) return undefined;
  try {
    return new URL(fullUrl);
  } catch {
    return undefined;
  }
};

/** 匹配绝对 URL 或协议相对 URL（与 Axios `isAbsoluteURL` 一致）。 */
const ABSOLUTE_OR_SCHEME_RELATIVE_URL_RE = /^([a-z][a-z\d+\-.]*:)?\/\//i;

/**
 * HTTP 工具出站地址唯一解析入口，供运行期 SSRF 校验、发请求以及调试/保存的凭据目标绑定共用。
 * - `toolPath` 为绝对或协议相对 URL 时独立解析（忽略 `baseUrl`，避免 `//evil` 绕过）；
 * - `toolPath` 为相对路径且存在 `baseUrl` 时保留 `baseUrl` 路径前缀（与 Axios `combineURLs` 一致，如 `/v1` + `/items` → `/v1/items`），再经 `new URL` 归一化 `..` 等路径段；
 * - 当 `baseUrl` 为空时，`toolPath` 必须是完整的绝对 URL；非法 URL 直接抛出异常。
 */
export const resolveHttpToolRequestUrl = ({
  baseUrl,
  toolPath
}: {
  baseUrl?: string;
  toolPath: string;
}): { fullBaseUrl: string; normalizedToolPath: string; fullUrl: string; parsedUrl: URL } => {
  const fullBaseUrl = normalizeHttpBaseUrl(baseUrl);
  const normalizedToolPath = toolPath.trim();
  const parsedUrl = (() => {
    if (ABSOLUTE_OR_SCHEME_RELATIVE_URL_RE.test(normalizedToolPath)) {
      return fullBaseUrl ? new URL(normalizedToolPath, fullBaseUrl) : new URL(normalizedToolPath);
    }
    if (!fullBaseUrl) {
      return new URL(normalizedToolPath);
    }
    const combined = normalizedToolPath
      ? `${fullBaseUrl.replace(/\/+$/, '')}/${normalizedToolPath.replace(/^\/+/, '')}`
      : fullBaseUrl;
    return new URL(combined);
  })();

  return {
    fullBaseUrl,
    normalizedToolPath,
    fullUrl: parsedUrl.toString(),
    parsedUrl
  };
};

/** 安全解析 HTTP 工具出站 URL，用于凭据目标地址比对；非法 URL 返回 undefined。 */
export const tryResolveHttpToolOutboundUrl = ({
  baseUrl,
  toolPath
}: {
  baseUrl?: string;
  toolPath: string;
}): URL | undefined => {
  if (!toolPath.trim()) return undefined;
  try {
    return resolveHttpToolRequestUrl({ baseUrl, toolPath }).parsedUrl;
  } catch {
    return undefined;
  }
};

/** 校验目标出站地址与已保存端点是否一致（同源且归一化路径一致）。 */
export const isSameToolTargetEndpoint = ({
  savedUrl,
  targetUrl
}: {
  savedUrl?: URL;
  targetUrl?: URL;
}): boolean => {
  if (!savedUrl || !targetUrl) return false;
  return (
    savedUrl.origin === targetUrl.origin &&
    normalizePathname(savedUrl.pathname) === normalizePathname(targetUrl.pathname)
  );
};

/** 校验目标出站地址是否仍位于已保存的 baseUrl 同源路径前缀内。 */
const isTargetUrlWithinBaseUrl = ({
  savedBaseUrl,
  targetUrl
}: {
  savedBaseUrl?: string;
  targetUrl?: URL;
}): boolean => {
  const base = parseHttpTargetUrl(savedBaseUrl);
  if (!base || !targetUrl) return false;
  if (base.origin !== targetUrl.origin) return false;

  const basePath = normalizePathname(base.pathname);
  if (basePath === '/') return true;
  const targetPath = normalizePathname(targetUrl.pathname);
  return targetPath === basePath || targetPath.startsWith(`${basePath}/`);
};

/** 校验复用已保存 MCP 凭据时，目标 MCP 服务地址未发生变更。 */
export const assertMcpCredentialTargetUnchanged = ({
  savedUrl,
  targetUrl
}: {
  savedUrl?: string;
  targetUrl?: string;
}): void => {
  const saved = parseHttpTargetUrl(savedUrl);
  const target = parseHttpTargetUrl(targetUrl);
  if (!isSameToolTargetEndpoint({ savedUrl: saved, targetUrl: target })) {
    throw new UserConfigError(TARGET_URL_CHANGED_ERROR);
  }
};

/**
 * 校验工作流 HTTP 请求节点复用已保存 `headerSecret` 时，目标请求地址未发生变更：
 * - 任一侧缺失或为空时 fail-closed 拒绝；
 * - 任一侧包含模板变量 `{{` 时要求去除首尾空白后完全一致；
 * - 两侧均为静态 URL 时要求同源且归一化路径一致。
 */
export const assertHttpRequestCredentialTargetUnchanged = ({
  savedUrl,
  targetUrl
}: {
  savedUrl?: string;
  targetUrl?: string;
}): void => {
  const savedTrimmed = savedUrl?.trim() ?? '';
  const targetTrimmed = targetUrl?.trim() ?? '';
  if (!savedTrimmed || !targetTrimmed) {
    throw new UserConfigError(TARGET_URL_CHANGED_ERROR);
  }
  if (savedTrimmed.includes('{{') || targetTrimmed.includes('{{')) {
    if (savedTrimmed !== targetTrimmed) {
      throw new UserConfigError(TARGET_URL_CHANGED_ERROR);
    }
    return;
  }
  assertMcpCredentialTargetUnchanged({
    savedUrl: savedTrimmed,
    targetUrl: targetTrimmed
  });
};

/** 校验复用已保存 HTTP 工具集父级凭据时，基础地址仍保持同一同源路径前缀。 */
export const assertHttpBaseCredentialTargetUnchanged = ({
  savedBaseUrl,
  targetBaseUrl
}: {
  savedBaseUrl?: string;
  targetBaseUrl?: string;
}): void => {
  const target = parseHttpTargetUrl(targetBaseUrl);
  if (!isTargetUrlWithinBaseUrl({ savedBaseUrl, targetUrl: target })) {
    throw new UserConfigError(TARGET_URL_CHANGED_ERROR);
  }
};

/** 校验复用已保存 HTTP 子工具级凭据时，最终出站端点未发生变更。 */
export const assertHttpToolEndpointUnchanged = ({
  savedBaseUrl,
  savedToolPath,
  targetBaseUrl,
  targetToolPath
}: {
  savedBaseUrl?: string;
  savedToolPath: string;
  targetBaseUrl?: string;
  targetToolPath: string;
}): void => {
  const savedOutbound = tryResolveHttpToolOutboundUrl({
    baseUrl: savedBaseUrl,
    toolPath: savedToolPath
  });
  const targetOutbound = tryResolveHttpToolOutboundUrl({
    baseUrl: targetBaseUrl,
    toolPath: targetToolPath
  });
  if (!isSameToolTargetEndpoint({ savedUrl: savedOutbound, targetUrl: targetOutbound })) {
    throw new UserConfigError(TARGET_URL_CHANGED_ERROR);
  }
};

/** 校验复用已保存 HTTP 工具凭据（子工具级或工具集级）时，目标出站地址仍在已授权目标范围内。 */
export const assertHttpToolTargetAuthorized = ({
  usingChildSecret,
  savedBaseUrl,
  matchedSavedToolPath,
  targetBaseUrl,
  targetToolPath
}: {
  usingChildSecret: boolean;
  savedBaseUrl?: string;
  matchedSavedToolPath?: string;
  targetBaseUrl?: string;
  targetToolPath: string;
}): void => {
  const targetOutbound = tryResolveHttpToolOutboundUrl({
    baseUrl: targetBaseUrl,
    toolPath: targetToolPath
  });
  const matchedSavedOutbound = matchedSavedToolPath
    ? tryResolveHttpToolOutboundUrl({
        baseUrl: savedBaseUrl,
        toolPath: matchedSavedToolPath
      })
    : undefined;
  const targetAuthorized = usingChildSecret
    ? isSameToolTargetEndpoint({ savedUrl: matchedSavedOutbound, targetUrl: targetOutbound })
    : savedBaseUrl?.trim()
      ? isTargetUrlWithinBaseUrl({
          savedBaseUrl,
          targetUrl: targetOutbound
        })
      : isSameToolTargetEndpoint({ savedUrl: matchedSavedOutbound, targetUrl: targetOutbound });

  if (!targetAuthorized) {
    throw new UserConfigError(TARGET_URL_CHANGED_ERROR);
  }
};
