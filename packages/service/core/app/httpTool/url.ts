import { UserConfigError } from '@fastgpt/global/common/error/utils';

export const TARGET_URL_CHANGED_ERROR =
  'Target URL changed; please re-enter credentials instead of reusing saved secrets';

const normalizePathname = (pathname: string): string => {
  if (pathname.length > 1 && pathname.endsWith('/')) {
    return pathname.slice(0, -1);
  }
  return pathname || '/';
};

/** 归一化 HTTP 工具基础地址；空字符串返回空，未携带协议头时默认补全 https://。 */
export const normalizeHttpBaseUrl = (baseUrl?: string): string => {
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

/**
 * HTTP 工具出站地址唯一解析入口，供运行期 SSRF 校验、发请求以及调试/保存的凭据目标绑定共用。
 * 当 `baseUrl` 为空时，`toolPath` 必须是完整的绝对 URL；非法 URL 直接抛出异常。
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
  const parsedUrl = fullBaseUrl
    ? new URL(normalizedToolPath, fullBaseUrl)
    : new URL(normalizedToolPath);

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
export const isTargetUrlWithinBaseUrl = ({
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
