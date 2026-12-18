import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import type { StoreSecretValueType } from '@fastgpt/global/common/secret/type';

const hasTemplateBraces = (value: string) => value.includes('{') || value.includes('}');

/**
 * 归一化 HTTP 工具基础地址：保留显式协议前缀（含非 HTTP 协议以便后续拦截），缺省协议补全 `https://`。
 */
const normalizeHttpToolBaseUrl = (baseUrl?: string): string => {
  const trimmed = typeof baseUrl === 'string' ? baseUrl.trim() : '';
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
};

/**
 * 按运行时请求语义拼接 HTTP 工具完整请求 URL，供执行层与 SSRF 校验共用。
 */
export const resolveHttpToolRequestUrl = ({
  baseUrl,
  toolPath
}: {
  baseUrl?: string;
  toolPath: string;
}): { fullBaseUrl: string; fullUrl: string } => {
  const fullBaseUrl = normalizeHttpToolBaseUrl(baseUrl);
  const fullUrl = fullBaseUrl
    ? new URL(toolPath, fullBaseUrl).toString()
    : new URL(toolPath).toString();
  return { fullBaseUrl, fullUrl };
};

const hasAuthorityUserinfo = (rawUrl: string): boolean => {
  const withoutScheme = rawUrl.replace(/^(?:[a-zA-Z][a-zA-Z\d+\-.]*:)?\/\//, '');
  const authority = withoutScheme.split(/[/?#\\]/, 1)[0] ?? '';
  return authority.includes('@');
};

const parseHttpOrHttpsUrl = (rawUrl: string): URL | undefined => {
  if (hasAuthorityUserinfo(rawUrl)) {
    return undefined;
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return undefined;
    }
    if (!parsed.hostname || parsed.username || parsed.password || hasTemplateBraces(parsed.host)) {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
};

/**
 * 提取静态 HTTP(S) URL 的 `origin`（scheme + host + port）。
 * 对协议相对地址、非 HTTP(S) 协议或包含模板变量的 host 返回 `undefined`，防止将密文绑定到可变目标。
 */
export const extractStaticUrlOrigin = (rawUrl?: string): string | undefined => {
  if (typeof rawUrl !== 'string') return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed || /^(\/\/|\\\\|\{)/.test(trimmed)) {
    return undefined;
  }

  const parsed = parseHttpOrHttpsUrl(normalizeHttpToolBaseUrl(trimmed));
  return parsed ? parsed.origin.toLowerCase() : undefined;
};

/**
 * 按与 `runHTTPTool` 一致的 URL 解析语义计算 HTTP 工具最终请求 `origin`。
 * 拒绝首字符为 `{` 的动态路径与 `//host`、`\\host`、跨源绝对 URL 跳转。
 */
export const resolveHttpToolTargetOrigin = ({
  baseUrl,
  toolPath
}: {
  baseUrl?: string;
  toolPath?: string;
}): string | undefined => {
  const trimmedBase = typeof baseUrl === 'string' ? baseUrl.trim() : '';
  const trimmedPath = typeof toolPath === 'string' ? toolPath.trim() : '';

  if (/^\{/.test(trimmedPath)) {
    return undefined;
  }

  if (!trimmedPath) {
    return extractStaticUrlOrigin(trimmedBase);
  }

  if (trimmedBase) {
    if (!extractStaticUrlOrigin(trimmedBase)) return undefined;
    if (
      /^(?:[a-zA-Z][a-zA-Z\d+\-.]*:)?\/\//.test(trimmedPath) &&
      hasAuthorityUserinfo(trimmedPath)
    ) {
      return undefined;
    }
    const normalizedBase = normalizeHttpToolBaseUrl(trimmedBase);
    try {
      const resolved = parseHttpOrHttpsUrl(new URL(trimmedPath, normalizedBase).toString());
      return resolved ? resolved.origin.toLowerCase() : undefined;
    } catch {
      return undefined;
    }
  }

  return extractStaticUrlOrigin(trimmedPath);
};

/** 与运行时 `tool.headerSecret || headerSecret` 保持完全一致的公共凭据继承判定。 */
export const isHttpToolInheritingCommonSecret = (toolHeaderSecret?: unknown): boolean =>
  !toolHeaderSecret;

/** 计算 HTTP 子工具最终生效的请求头密钥（子工具显式配置优先，否则继承工具集公共配置）。 */
const resolveHttpToolEffectiveHeaderSecret = ({
  toolHeaderSecret,
  toolSetHeaderSecret
}: {
  toolHeaderSecret?: StoreSecretValueType | null;
  toolSetHeaderSecret?: StoreSecretValueType | null;
}): StoreSecretValueType | undefined => (toolHeaderSecret || toolSetHeaderSecret) ?? undefined;

/**
 * 校验并解析运行期继承公共凭据的 HTTP 子工具最终 `headerSecret`：
 * 若子工具继承非空公共 `headerSecret` 且存在 `baseUrl`，子工具路径解析后的最终 `origin` 必须与 `baseUrl` 一致。
 */
export const resolveHttpToolExecutionHeaderSecret = ({
  toolHeaderSecret,
  toolSetHeaderSecret,
  baseUrl,
  toolPath
}: {
  toolHeaderSecret?: StoreSecretValueType | null;
  toolSetHeaderSecret?: StoreSecretValueType | null;
  baseUrl?: string;
  toolPath?: string;
}): StoreSecretValueType | undefined => {
  const effectiveHeaderSecret = resolveHttpToolEffectiveHeaderSecret({
    toolHeaderSecret,
    toolSetHeaderSecret
  });

  if (
    isHttpToolInheritingCommonSecret(toolHeaderSecret) &&
    toolSetHeaderSecret &&
    Object.keys(toolSetHeaderSecret).length > 0 &&
    baseUrl?.trim()
  ) {
    const baseOrigin = extractStaticUrlOrigin(baseUrl);
    const targetOrigin = resolveHttpToolTargetOrigin({ baseUrl, toolPath });
    if (!baseOrigin || !targetOrigin || targetOrigin !== baseOrigin) {
      throw new UserConfigError(
        'HTTP tool target origin mismatch for common credentials',
        i18nT('app:secret_binding_error_reconfigure_required')
      );
    }
  }

  return effectiveHeaderSecret;
};
