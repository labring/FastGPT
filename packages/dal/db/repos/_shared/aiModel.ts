import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import type { ModelDefaultIds } from '@fastgpt/global/core/ai/model/default';

const isLiteralPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (!isPlainRecord(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/** 递归剔除普通对象中的 `undefined` 键（保留 `null`、`0`、`false`、`''`、`{}` 与数组），对齐 Mongo 落库形态。 */
export const omitUndefinedDeep = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map((item) => omitUndefinedDeep(item));
  }
  if (!isLiteralPlainObject(value)) {
    return value;
  }
  const cleaned: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) {
      cleaned[key] = omitUndefinedDeep(entry);
    }
  }
  return cleaned;
};

export const omitUndefinedRecord = (record: Record<string, unknown>): Record<string, unknown> => {
  const cleaned: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (entry !== undefined) {
      cleaned[key] = omitUndefinedDeep(entry);
    }
  }
  return cleaned;
};

/** 剔除默认槽位中值为 `undefined` 的键，避免 Mongo/JSON 存储将未配置槽位落库为 `null`。 */
export const sanitizeDefaultModelIds = (defaults: ModelDefaultIds): ModelDefaultIds =>
  Object.fromEntries(
    Object.entries(defaults).filter(([, value]) => value !== undefined)
  ) as ModelDefaultIds;
