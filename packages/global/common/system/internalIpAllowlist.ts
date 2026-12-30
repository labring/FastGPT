import { getDomain } from 'tldts';
import { z } from 'zod';

/** Chromium 会将主机名里的星号编码为 %2A。先分离通配标签，再按普通 URL 规范化来源。 */
const parseOriginRule = (value: string) => {
  const parts = /^(https?:\/\/)(\*\.)?([\w.-]+|\[[\da-f:]+\])(:\d+)?\/?$/i.exec(value);
  if (!parts) return;
  const [, scheme, wildcard, host, port = ''] = parts;
  let url: URL;
  try {
    url = new URL(scheme + host + port);
  } catch {
    return;
  }
  if (!url.hostname || url.port === '0') return;
  const domain = url.hostname.replace(/\.$/, '');
  if (domain.startsWith('[')) {
    if (wildcard) return;
  } else {
    if (
      domain.length > 253 ||
      domain.split('.').some((label) => !/^[a-z\d_](?:[a-z\d_-]{0,61}[a-z\d_])?$/i.test(label))
    )
      return;
    // 不能向公共后缀、共享托管后缀或 IP 授予通配权限。
    if (wildcard && !getDomain(domain, { allowPrivateDomains: true })) return;
  }
  return { protocol: url.protocol, port: url.port, domain, wildcard: Boolean(wildcard) };
};

export const InternalIpAllowlistSchema = z.array(
  z
    .string()
    .max(2048)
    .refine((value) => Boolean(parseOriginRule(value)))
);

/** 规则只适用于当前请求来源。星号匹配一个完整标签，不覆盖父域或更深层子域。 */
export const matchesInternalIpAllowlist = (target: URL, rules: readonly string[]): boolean => {
  if (!Array.isArray(rules) || !rules.length || target.username || target.password) return false;
  const host = target.hostname.replace(/\.$/, '');
  const dot = host.indexOf('.');
  const parent = dot > 0 && !/^[\d.]+$/.test(host) ? host.slice(dot + 1) : undefined;
  let matched = false;
  for (const rule of rules) {
    const origin = typeof rule === 'string' && rule.length <= 2048 && parseOriginRule(rule);
    // 读侧允许保留损坏的旧值；整份无效名单不授予例外。
    if (!origin) return false;
    if (origin.protocol !== target.protocol || origin.port !== target.port) continue;
    if (origin.domain === (origin.wildcard ? parent : host)) matched = true;
  }
  return matched;
};
