import z from 'zod';
import { DbRecordCorruptedError } from './errors';
import { getDbLogger } from './runtime';
import type { DbLogger } from './types';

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

/** 统一分页偏移量钳制：非法值或负数归零并向下取整。 */
export const clampQueryOffset = (offset: number | undefined): number => {
  if (offset === undefined || !Number.isFinite(offset) || offset <= 0) {
    return 0;
  }
  return Math.trunc(offset);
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
 * 单条数据库记录出口校验与归一化（Fail-Fast 策略）。
 * 校验失败时记录错误日志并抛出 `DbRecordCorruptedError`，阻断脏数据进入核心业务。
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
  const activeLogger = logger ?? getDbLogger();
  activeLogger.error('Repository single row failed schema validation', {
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
 * 列表/批量数据库记录出口校验与脏数据隔离降级（Warn & Skip 策略）。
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

  let activeLogger: Pick<DbLogger, 'error'> | undefined;
  const validRows: z.output<TSchema>[] = [];

  for (const rawRow of rows) {
    const parsed = schema.safeParse(rawRow);
    if (parsed.success) {
      validRows.push(parsed.data);
      continue;
    }

    const recordId = extractRecordId(rawRow);
    activeLogger ??= logger ?? getDbLogger();
    activeLogger.error('Repository row failed schema validation, skipping corrupted record', {
      table,
      recordId,
      issues: parsed.error.issues
    });
  }

  return validRows;
};
