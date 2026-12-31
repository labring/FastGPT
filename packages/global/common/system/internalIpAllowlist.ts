import { getDomain } from 'tldts';
import { z } from 'zod';

export const MAX_INTERNAL_IP_ALLOWLIST_RULES = 100;
export const MAX_INTERNAL_IP_RULE_LENGTH = 1000;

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

// 先限制整份名单的规模，再解析来源。配置局部更新也必须保留整份名单的校验。
export const InternalIpAllowlistSchema = z
  .array(z.string().max(MAX_INTERNAL_IP_RULE_LENGTH))
  .max(MAX_INTERNAL_IP_ALLOWLIST_RULES)
  .pipe(z.array(z.string().refine((value) => Boolean(parseOriginRule(value)))));

const compileRules = (rules: readonly string[]) => {
  const groups = new Map<string, { exact: Set<string>; wildcard: Set<string> }>();
  for (const rule of rules) {
    // 读侧保留损坏的旧值。所有规则都有效才能发布索引。
    if (typeof rule !== 'string' || rule.length > MAX_INTERNAL_IP_RULE_LENGTH) return;
    const origin = parseOriginRule(rule);
    if (!origin) return;
    const key = origin.protocol + origin.port;
    let group = groups.get(key);
    if (!group) {
      group = { exact: new Set(), wildcard: new Set() };
      groups.set(key, group);
    }
    const index = origin.wildcard ? group.wildcard : group.exact;
    index.add(origin.domain);
  }
  return { rules: rules.slice(), groups };
};

/** 每个检查器只保留最近一份索引。比较内容，确保原地编辑或撤销规则也立即生效。 */
export const createInternalIpAllowlistMatcher = () => {
  let cache: ReturnType<typeof compileRules>;
  return (target: URL, rules: readonly string[]): boolean => {
    if (
      !Array.isArray(rules) ||
      !rules.length ||
      rules.length > MAX_INTERNAL_IP_ALLOWLIST_RULES ||
      target.username ||
      target.password
    )
      return false;
    if (
      !cache ||
      cache.rules.length !== rules.length ||
      cache.rules.some((rule, i) => rule !== rules[i])
    ) {
      cache = compileRules(rules);
    }
    const group = cache?.groups.get(target.protocol + target.port);
    if (!group) return false;
    const hostname = target.hostname;
    const host = hostname.endsWith('.') ? hostname.slice(0, -1) : hostname;
    if (group.exact.has(host)) return true;
    // 星号只匹配一个完整标签，不覆盖 IP、父域或更深层子域。
    const dot = host.indexOf('.');
    return (
      group.wildcard.size > 0 &&
      dot > 0 &&
      !/^[\d.]+$/.test(host) &&
      group.wildcard.has(host.slice(dot + 1))
    );
  };
};
