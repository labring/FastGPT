import z from 'zod';
import {
  EntityIdSchema,
  isValidEntityId,
  normalizeEntityId,
  toUniqueEntityIds
} from '@fastgpt/global/common/string/entityId';
import { DbRecordCorruptedError } from './errors';
import type { DbLogger } from './types';

/**
 * 基于数据库服务端当前时钟的最大安全 TTL / 毫秒偏移（100 年 = `3_153_600_000_000` ms）。
 * 保证 `DATE_ADD` / `DATE_SUB(UTC_TIMESTAMP(3), ...)` 始终落在 OceanBase `DATETIME(3)` 合法范围
 * （`1000-01-01 00:00:00.000` .. `9999-12-31 23:59:59.999`），并让 MongoDB 与 OceanBase 接受同一 TTL 边界。
 */
export const MAX_UTC_TIMESTAMP_OFFSET_MS = 100 * 365 * 24 * 60 * 60 * 1000;

/**
 * 方言无关的 TTL / 毫秒偏移量范围校验（fail-closed 抛 `RangeError`）：
 * - 默认要求正有限数且 `<= MAX_UTC_TIMESTAMP_OFFSET_MS`；
 * - `integer: true` 时额外要求 `Number.isInteger(ttlMs)`。
 * 在 MongoDB 与 OceanBase 读写/清理前统一调用，防止双引擎接受范围或异常类型分叉。
 */
export const assertValidTtlMs = (
  ttlMs: number,
  {
    integer = false,
    label = 'ttlMs'
  }: {
    integer?: boolean;
    label?: string;
  } = {}
): number => {
  if (
    typeof ttlMs !== 'number' ||
    !Number.isFinite(ttlMs) ||
    ttlMs <= 0 ||
    ttlMs > MAX_UTC_TIMESTAMP_OFFSET_MS ||
    (integer && !Number.isInteger(ttlMs))
  ) {
    const kind = integer ? 'positive integer' : 'positive finite number';
    throw new RangeError(
      `${label} must be a ${kind} <= ${MAX_UTC_TIMESTAMP_OFFSET_MS}, got ${ttlMs}`
    );
  }
  return ttlMs;
};

/**
 * 数据库持久化日期严格校验 Schema：仅接受有效 JS `Date` 实例（MongoDB BSON Date / OceanBase DATETIME），
 * 显式拒绝字符串日期、`null`、`undefined`、`number`、`boolean` 与 `Invalid Date`（`NaN`），
 * 避免 `z.coerce.date()` 将 `null`/`0`/`false` 静默转为 1970-01-01 或掩盖破坏 Mongo TTL 索引的字符串脏行。
 */
export const PersistedDateSchema = z.date();

/**
 * 数据库无关的持久化二进制载荷校验与归一化 Schema。
 * 接受 `Buffer` 或 `Uint8Array`，输出按精确 `byteOffset`/`byteLength` 视图构造的标准 Node.js `Buffer`，
 * 避免底层驱动子类原型泄露或共享 ArrayBuffer Slab 越界读取。
 */
export const PersistedBinarySchema = z
  .custom<Uint8Array>((val) => Buffer.isBuffer(val) || val instanceof Uint8Array, {
    message: 'Expected Buffer or Uint8Array binary payload'
  })
  .transform((val): Buffer => {
    if (Buffer.isBuffer(val) && Object.getPrototypeOf(val) === Buffer.prototype) {
      return val;
    }
    return Buffer.from(val.buffer, val.byteOffset, val.byteLength);
  });

/** 宽容可选展示字符串读契约：非字符串与缺失归约为 `undefined`，避免脏展示值阻断读取。 */
export const OptionalDisplayStringSchema = z
  .unknown()
  .optional()
  .transform((value): string | undefined => (typeof value === 'string' ? value : undefined));

/** 保留 `string` 与显式 `null` 透传（如 `contact`/`notificationAccount`），非字符串与缺失归约为 `undefined`。 */
export const NullableDisplayStringSchema = z
  .unknown()
  .optional()
  .transform((value): string | null | undefined => {
    if (value === null) return null;
    return typeof value === 'string' ? value : undefined;
  });

/** 宽容可选 EntityId 读契约：合法 24-hex/ObjectId 归一化为小写字符串，其余非法/缺失归约为 `undefined`。 */
export const OptionalEntityIdSchema = z
  .unknown()
  .optional()
  .transform((value): string | undefined => {
    const parsed = EntityIdSchema.safeParse(value);
    return parsed.success ? parsed.data : undefined;
  });

/** 去除对象类型中值为 `undefined` 的可选属性形态（保留显式 `null` 与普通值）。 */
export type DefinedFields<T extends Record<string, unknown>> = {
  [K in keyof T]?: Exclude<T[K], undefined>;
};

/**
 * 剔除对象中值为 `undefined` 的键（保留 `null`、`0`、`false`、`''`），
 * 使读模型 DTO 属性形态与 MongoDB `.lean()`（缺省字段不出现键、显式 `null` 保留键）保持 1:1 一致。
 */
export const omitUndefinedFields = <T extends Record<string, unknown>>(
  obj: T
): DefinedFields<T> => {
  const result: DefinedFields<T> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      Reflect.set(result, key, value);
    }
  }
  return result;
};

/**
 * 数据库读契约空值归约工具：将 SQL `NULL` 或 Mongo 缺失字段（`undefined`）统一归约为默认值。
 *
 * 相比直接写 `.default(...)`（仅处理 `undefined` 并在遇到 `null` 时报校验错误），本工具天然兼容
 * MongoDB 缺字段与 OceanBase `NULL` 双引擎读路径；通过工厂函数返回默认值避免可变数组/对象共享引用。
 */
export const nullishToDefault = <TSchema extends z.ZodTypeAny>(
  schema: TSchema,
  defaultOrFactory: NoInfer<z.output<TSchema>> | (() => NoInfer<z.output<TSchema>>)
) =>
  schema.nullish().transform((value): z.output<TSchema> => {
    if (value !== null && value !== undefined) {
      return value;
    }
    return typeof defaultOrFactory === 'function'
      ? (defaultOrFactory as () => z.output<TSchema>)()
      : defaultOrFactory;
  });

/**
 * 统一查询/清理条数上限钳制：拦截 `NaN`、`Infinity` 与非正数，防止 MongoDB `limit(0)` 退化为全表无界扫描。
 */
export const clampQueryLimit = (
  limit: number | undefined,
  {
    defaultLimit,
    maxLimit,
    minLimit = 1
  }: {
    defaultLimit: number;
    maxLimit: number;
    minLimit?: number;
  }
): number => {
  if (limit === undefined || !Number.isFinite(limit)) {
    return defaultLimit;
  }
  const normalized = Math.trunc(limit);
  if (normalized < minLimit) {
    return minLimit;
  }
  return Math.min(normalized, maxLimit);
};

/** 统一分页偏移量钳制：非法值或负数归零，向下取整并限制不超过安全整数上界以防 SQL INT64 溢出。 */
export const clampQueryOffset = (offset: number | undefined): number => {
  if (offset === undefined || !Number.isFinite(offset) || offset <= 0) {
    return 0;
  }
  return Math.min(Math.trunc(offset), Number.MAX_SAFE_INTEGER);
};

/**
 * 判断非负分页偏移量与 `offset + limit` 是否超出安全整数范围（含计算乘积溢出为 `Infinity`）。
 * 命中时调用方应仅执行计数查询并短路返回空页，避免触发数据库 INT64 `OFFSET` 溢出报错。
 */
export const isQueryOffsetOutOfRange = (offset: number, limit: number): boolean =>
  !Number.isSafeInteger(offset) ||
  !Number.isSafeInteger(limit) ||
  offset < 0 ||
  limit < 0 ||
  offset > Number.MAX_SAFE_INTEGER - limit;

/** 过滤空字符串并保序去重（供跨引擎字符串键 `IN` / `$in` 查询统一复用）。 */
export const dedupeNonEmptyStrings = (values: readonly string[]): string[] => {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (value.length > 0 && !seen.has(value)) {
      seen.add(value);
      result.push(value);
    }
  }
  return result;
};

/**
 * 方言无关的单 ID 与 ID 列表作用域归约（同时传入时求交集，避免互相覆盖）：
 * - 均未传入返回 `undefined`（调用方按需忽略该过滤维度或按空作用域早退）；
 * - 任一输入非法或交集为空返回 `null`（调用方短路返回空结果 / `0`）；
 * - 否则返回去重且小写规范化后的非空 ID 数组。
 */
export const resolveEntityIdScope = ({
  singleId,
  multiIds
}: {
  singleId?: string;
  multiIds?: readonly string[];
}): string[] | undefined | null => {
  let normalizedSingle: string | undefined;
  if (singleId !== undefined) {
    if (!isValidEntityId(singleId)) {
      return null;
    }
    normalizedSingle = normalizeEntityId(singleId);
  }

  let validMulti: string[] | undefined;
  if (multiIds !== undefined) {
    validMulti = toUniqueEntityIds(multiIds);
    if (validMulti.length === 0) {
      return null;
    }
  }

  if (normalizedSingle !== undefined && validMulti !== undefined) {
    return validMulti.includes(normalizedSingle) ? [normalizedSingle] : null;
  }
  if (normalizedSingle !== undefined) {
    return [normalizedSingle];
  }
  if (validMulti !== undefined) {
    return validMulti;
  }
  return undefined;
};

const extractRecordId = (rawRow: unknown): string => {
  if (rawRow !== null && rawRow !== undefined && typeof rawRow === 'object') {
    const record = rawRow as Record<string, unknown>;
    if (record._id !== null && record._id !== undefined) {
      return String(record._id);
    }
    if (record.id !== null && record.id !== undefined) {
      return String(record.id);
    }
  }
  return 'unknown';
};

/**
 * 单条数据库记录出口校验与归一化（Fail-Fast 策略，L0 零运行时单例依赖）。
 * 由 `RepositoryBase` 显式注入 `this.runtime.getLogger()`；直接调用且未传 `logger` 时仅抛出 `DbRecordCorruptedError`。
 */
export const parseRepoRow = <TSchema extends z.ZodTypeAny>({
  table,
  schema,
  row,
  logger
}: {
  table: string;
  schema: TSchema;
  row: unknown;
  logger?: Pick<DbLogger, 'error'>;
}): z.output<TSchema> => {
  const parsed = schema.safeParse(row);
  if (parsed.success) {
    return parsed.data;
  }

  const recordId = extractRecordId(row);
  logger?.error('Repository single row failed schema validation', {
    table,
    recordId,
    issues: parsed.error.issues
  });

  throw new DbRecordCorruptedError({
    table,
    recordId,
    issues: parsed.error.issues,
    cause: parsed.error
  });
};

/**
 * 列表/批量数据库记录出口校验与脏数据隔离降级（Warn & Skip 策略，L0 零运行时单例依赖）。
 * 单趟逐行校验并隔离历史脏数据，避免先跑整批数组校验失败后再二次全量解析。
 */
export const parseRepoRows = <TSchema extends z.ZodTypeAny>({
  table,
  schema,
  rows,
  logger
}: {
  table: string;
  schema: TSchema;
  rows: readonly unknown[];
  logger?: Pick<DbLogger, 'error'>;
}): z.output<TSchema>[] => {
  if (rows.length === 0) {
    return [];
  }

  const validRows: z.output<TSchema>[] = [];

  for (const rawRow of rows) {
    const parsed = schema.safeParse(rawRow);
    if (parsed.success) {
      validRows.push(parsed.data);
      continue;
    }

    const recordId = extractRecordId(rawRow);
    logger?.error('Repository row failed schema validation, skipping corrupted record', {
      table,
      recordId,
      issues: parsed.error.issues
    });
  }

  return validRows;
};
