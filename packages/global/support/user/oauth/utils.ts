import { OAUTH_DEFAULT_SCOPE, OAUTH_USER_CODE_ALPHABET, OAUTH_USER_CODE_LENGTH } from './constants';

const USER_CODE_CHAR_SET = new Set(OAUTH_USER_CODE_ALPHABET.split(''));

/** 归一化用户输入的 8 位设备授权码：去除空白和连字符并转大写。 */
export const normalizeOAuthUserCode = (raw: string): string =>
  raw
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '');

/** 校验归一化后的设备授权码是否符合 8 位去歧义字符集。 */
export const isValidNormalizedOAuthUserCode = (normalized: string): boolean => {
  if (normalized.length !== OAUTH_USER_CODE_LENGTH) return false;
  for (const ch of normalized) {
    if (!USER_CODE_CHAR_SET.has(ch)) return false;
  }
  return true;
};

/** 格式化为 XXXX-XXXX 形式用于终端和浏览器核对展示。 */
export const formatOAuthUserCode = (raw: string): string => {
  const normalized = normalizeOAuthUserCode(raw).slice(0, OAUTH_USER_CODE_LENGTH);
  if (normalized.length <= 4) return normalized;
  return `${normalized.slice(0, 4)}-${normalized.slice(4)}`;
};

/** 解析 RFC 6749 空格分隔的 scope 字符串，空值回退为默认 scope。 */
export const parseOAuthScopeParam = (
  scopeParam?: string,
  defaultScopes: readonly string[] = [OAUTH_DEFAULT_SCOPE]
): string[] => {
  if (!scopeParam || !scopeParam.trim()) {
    return [...defaultScopes];
  }
  const unique = new Set<string>();
  for (const part of scopeParam.trim().split(/\s+/)) {
    if (part) unique.add(part);
  }
  return unique.size > 0 ? Array.from(unique) : [...defaultScopes];
};
