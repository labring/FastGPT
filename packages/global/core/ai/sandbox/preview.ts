import {
  hostMatchesHttpUrlEndpoint,
  isValidServiceBaseUrl,
  parseHostHeaderToken,
  parseHttpUrlEndpoint,
  stripUrlTrailingSlash,
  type ParsedHostHeader
} from '../../../common/string/url';

export type SandboxPreviewMode = 'disabled' | 'download' | 'preview';

const siteHostSet = (origins?: readonly (string | undefined)[]): Set<string> =>
  new Set(
    (origins ?? []).flatMap((raw) => {
      const endpoint = parseHttpUrlEndpoint(raw);
      return endpoint ? [endpoint.hostname] : [];
    })
  );

/** 提取实例已配置主站域名（严格对齐 s3/preview.ts）：未配置合法 HTTP(S) `publicUrl` 时返回空数组。 */
export const resolveConfiguredSandboxSiteOrigins = (site?: {
  publicUrl?: string;
  customSharePageDomain?: string;
  customApiDomain?: string;
}): string[] => {
  if (!parseHttpUrlEndpoint(site?.publicUrl)) return [];
  return [site?.publicUrl, site?.customSharePageDomain, site?.customApiDomain].filter(
    (origin): origin is string => Boolean(parseHttpUrlEndpoint(origin))
  );
};

/** WebSocket 子服务基地址（ws:// 或 wss://），允许合法子路径，拒绝凭据、查询参数与片段。 */
export const isValidWsServiceBaseUrl = (url?: string): boolean => {
  const s = url?.trim();
  return Boolean(s && /^wss?:\/\//i.test(s) && isValidServiceBaseUrl(s.replace(/^ws/i, 'http')));
};

/** 规范化沙盒文件预览代理基地址：校验 HTTP(S)、拒绝凭据、清除 query/hash 并去尾斜杠。 */
export const normalizeSandboxPreviewBaseUrl = (url?: string): string | undefined => {
  const trimmed = typeof url === 'string' ? url.trim() : '';
  if (!parseHttpUrlEndpoint(trimmed)) return undefined;
  const parsed = new URL(trimmed);
  if (parsed.username || parsed.password) return undefined;
  parsed.search = '';
  parsed.hash = '';
  return stripUrlTrailingSlash(parsed.toString());
};

/**
 * 按归一化 hostname 严格不同判定 Agent Sandbox 预览代理运行态（对齐 s3/preview.ts）：
 * `siteOrigins` 为实例权威主站域名（全空时 fail-closed 降级为 `download`）；
 * `requestOrigins` 仅作只减不增的追加降级校验，不可替代未配置的 `siteOrigins` 放行 `preview`。
 */
export const resolveSandboxPreviewMode = (params: {
  previewUrl?: string;
  siteOrigins?: readonly (string | undefined)[];
  requestOrigins?: readonly (string | undefined)[];
}): SandboxPreviewMode => {
  const preview = parseHttpUrlEndpoint(normalizeSandboxPreviewBaseUrl(params.previewUrl));
  if (!preview) return 'disabled';
  const configuredSites = siteHostSet(params.siteOrigins);
  if (configuredSites.size === 0 || configuredSites.has(preview.hostname)) return 'download';
  return siteHostSet(params.requestOrigins).has(preview.hostname) ? 'download' : 'preview';
};

/** 严格校验代理透传入站 Host（逗号多跳）是否安全命中独立跨源 previewUrl（含端口，fail-closed）。 */
export const isVerifiedCrossOriginPreviewHost = (params: {
  inboundHost?: string;
  previewUrl?: string;
  siteOrigins?: readonly (string | undefined)[];
}): boolean => {
  const preview = parseHttpUrlEndpoint(normalizeSandboxPreviewBaseUrl(params.previewUrl));
  if (!preview || typeof params.inboundHost !== 'string' || !params.inboundHost.trim())
    return false;
  const sites = siteHostSet(params.siteOrigins);
  if (sites.size === 0 || sites.has(preview.hostname)) return false;
  let last: ParsedHostHeader | undefined;
  for (const raw of params.inboundHost.split(',')) {
    const token = parseHostHeaderToken(raw);
    if (!token || sites.has(token.hostname)) return false;
    last = token;
  }
  return Boolean(last && hostMatchesHttpUrlEndpoint(last, preview));
};
