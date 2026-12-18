/**
 * 转义 SQL `LIKE ... ESCAPE '!'` 模式中的通配符与转义符本身。
 */
export const escapeSqlLikePattern = (value: string): string =>
  value.replaceAll('!', '!!').replaceAll('%', '!%').replaceAll('_', '!_');

/**
 * 安全解析 SQL `JSON` 列返回值（兼容驱动已反序列化对象与原始 JSON 字符串双态，避免双重 `JSON.parse` 或把非 JSON 脏字符串直接抛错）。
 */
export const parseJsonColumnValue = (raw: unknown): unknown => {
  if (raw === null || raw === undefined) {
    return undefined;
  }
  if (typeof raw !== 'string') {
    return raw;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
};
