import {
  expressionBuilder,
  sql,
  type Expression,
  type ExpressionBuilder,
  type GeneratedAlways,
  type InsertObject,
  type Kysely,
  type RawBuilder,
  type SelectQueryBuilder,
  type SqlBool,
  type UpdateObject
} from 'kysely';
import type z from 'zod';
import { isValidEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { hashStr, replaceRegChars } from '@fastgpt/global/common/string/tools';
import { RepositoryBase } from '../base';
import {
  DbBoundedDeleteBudgetError,
  DbConfigurationError,
  DbError,
  DbTransactionConflictError,
  DbUniqueConflictError,
  isDbUniqueConflictError,
  withUniqueConflict as wrapUniqueConflict
} from '../errors';
import { PaginationPageSizeLimit } from '@fastgpt/global/openapi/api';
import {
  assertValidTtlMs,
  clampQueryLimit,
  clampQueryOffset,
  isQueryOffsetOutOfRange
} from '../parse';
import { getConfiguredDbRuntime, getDbRuntime, type DbRuntime } from '../runtime';
import {
  buildDbTimezoneChunks,
  type DbTimezoneOffsetSchedule,
  type DbTimezoneSpec
} from '../timezone';
import { runInTransaction, unwrapNativeDbSession } from '../transaction';
import type { DbDatasource, DbSession } from '../types';

export const DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE = 500;
export const MAX_OCEANBASE_INSERT_CHUNK_SIZE = 5_000;
export const DEFAULT_OCEANBASE_NON_TX_DELETE_BATCH_SIZE = 500;
export const MAX_OCEANBASE_DELETE_BATCH_LIMIT = 10_000;
export const DEFAULT_OCEANBASE_DELETE_BATCH_SIZE = 2_000;
export const DEFAULT_OCEANBASE_DELETE_ID_CHUNK_SIZE = 400;
const MAX_DELETE_PAGE_ZERO_ROW_RETRIES = 10;
export const OCEANBASE_INT64_MAX = 9223372036854775807n;
export const DEFAULT_OCEANBASE_CLAIM_WINDOW_SIZE = 32;
export const DEFAULT_OCEANBASE_MAX_CLAIM_WINDOWS = 32;
export const DEFAULT_OCEANBASE_MAX_BIND_PARAMS = 1_500;
export const MAX_OCEANBASE_BIND_PARAMS = 10_000;
export const OCEANBASE_LIKE_ESCAPE_CHAR = '!' as const;

const MAX_ERROR_CAUSE_DEPTH = 5;
const OCEANBASE_DUP_KEY_TRAILING_RE =
  /\bfor key\s+'(?:(?:[A-Za-z0-9_$]+\.)?([A-Za-z0-9_$]+)\.)?([A-Za-z0-9_$]+)'\s*$/i;

/**
 * 将 UTF-8 字符串按字节绑定（`mysql2` 文本协议输出十六进制字面量 `X'...'`）并显式转为 `utf8mb4_bin`，
 * 规避会话开启 `NO_BACKSLASH_ESCAPES` 时字符串参数反斜杠翻倍导致的漏匹配或写入改值，同时兼容前缀索引范围扫描。
 */
export const sqlOceanBaseUtf8Bin = (value: string): RawBuilder<string> =>
  sql<string>`CONVERT(${Buffer.from(value, 'utf8')} USING utf8mb4) COLLATE utf8mb4_bin`;

/**
 * 可空 UTF-8 字符串的无损字节绑定辅助：传入 `null` 或 `undefined` 时返回 SQL `NULL`，其余经 `sqlOceanBaseUtf8Bin` 绑定。
 * 注意：本函数仅用于写路径参数绑定（与列解码原语透传 `undefined -> undefined` 的规则不同），
 * 规避会话开启 `NO_BACKSLASH_ESCAPES` 时字符串参数反斜杠翻倍。
 */
export const sqlOceanBaseNullableUtf8Bin = (
  value: string | null | undefined
): RawBuilder<string> | null =>
  value === null || value === undefined ? null : sqlOceanBaseUtf8Bin(value);

/**
 * 将 UTF-8 字符串按字节绑定并转为 `BINARY`，用于逐字节精确比较（区分尾部空格且免疫 `NO_BACKSLASH_ESCAPES` 反斜杠翻倍）。
 */
export const sqlOceanBaseBinary = (value: string): RawBuilder<Buffer> =>
  sql<Buffer>`CAST(${Buffer.from(value, 'utf8')} AS BINARY)`;

/**
 * 将 JSON 文本按 UTF-8 字节绑定（`mysql2` 文本协议输出十六进制字面量 `X'...'`）并显式转为 `utf8mb4` 后 `CAST AS JSON`，
 * 规避会话开启 `NO_BACKSLASH_ESCAPES` 时引号转义反斜杠触发 `ERROR 3140 Invalid JSON text`。
 */
export const sqlOceanBaseJsonLiteral = (jsonText: string): RawBuilder<string> =>
  sql<string>`CAST(CONVERT(${Buffer.from(jsonText, 'utf8')} USING utf8mb4) AS JSON)`;

/**
 * 将 JSON 值按 UTF-8 字节绑定并显式转换为 `JSON`，规避 `NO_BACKSLASH_ESCAPES` 下反斜杠翻倍或 `ER_INVALID_JSON_TEXT`。
 * 遇到不可序列化的顶层值（如 `undefined`、函数、Symbol）时 fail-closed 抛 `TypeError`；
 * 注意：`sqlOceanBaseJson(null)` 生成的是 SQL JSON 字面量 `'null'` 而非 SQL `NULL`，可空列写 SQL `NULL` 须直接绑定 JS `null`。
 */
export const sqlOceanBaseJson = (value: unknown): RawBuilder<string> => {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new TypeError('sqlOceanBaseJson value must be JSON-serializable');
  }
  return sqlOceanBaseJsonLiteral(serialized);
};

/**
 * 构造 `VARBINARY` 列的精确等值谓词（UTF-8 字节绑定），用于各域共享 `encodeBinaryKey` 包装的收口。
 * 列侧走原生 `VARBINARY` 字节比较，保持与 MongoDB 一致的 NO-PAD 语义并免疫 `NO_BACKSLASH_ESCAPES`。
 */
export const sqlOceanBaseVarbinaryEq = (column: string, value: string): RawBuilder<SqlBool> => {
  const safeCol = sql.ref(assertOceanBaseIdentifier(column, 'VARBINARY equality column'));
  return sql<SqlBool>`${safeCol} = ${Buffer.from(value, 'utf8')}`;
};

/**
 * 构造 `VARBINARY` 列（或自定义 `RawBuilder` 表达式，如 `CAST(LOWER(col) AS BINARY)`）的精确 `IN` 谓词，
 * 兼容 SeekDB `IN (X'', ...)` 漏匹配空字节串 `X''` 的已知行为：
 * 将 `''` 拆为可命中索引的 `lhs = X''`（`Buffer.alloc(0)`），非空值按 UTF-8 `Buffer` 十六进制字面量走 `=` / `IN (...)`。
 */
export const sqlOceanBaseVarbinaryIn = (
  column: string | RawBuilder<unknown>,
  values: readonly string[]
): RawBuilder<SqlBool> => {
  const lhs = resolveOceanBaseColumnExpr(column, 'VARBINARY IN column');
  const nonEmptyBuffers: Buffer[] = [];
  let hasEmpty = false;
  for (const value of values) {
    if (value.length === 0) {
      hasEmpty = true;
    } else {
      nonEmptyBuffers.push(Buffer.from(value, 'utf8'));
    }
  }
  if (!hasEmpty && nonEmptyBuffers.length === 0) {
    return sql<SqlBool>`1 = 0`;
  }
  const branches: RawBuilder<SqlBool>[] = [];
  if (hasEmpty) {
    branches.push(sql<SqlBool>`${lhs} = ${Buffer.alloc(0)}`);
  }
  if (nonEmptyBuffers.length === 1) {
    branches.push(sql<SqlBool>`${lhs} = ${nonEmptyBuffers[0]!}`);
  } else if (nonEmptyBuffers.length > 1) {
    branches.push(sql<SqlBool>`${lhs} IN (${sql.join(nonEmptyBuffers)})`);
  }
  return branches.length === 1 ? branches[0]! : sql<SqlBool>`(${sql.join(branches, sql` OR `)})`;
};

/**
 * 将 OceanBase `VARBINARY` 列返回的 `Buffer` 按 UTF-8 解码为字符串；透传 `undefined`、`null` 与非二进制值。
 * 对 `Buffer | string` 与可空组合返回窄重载，避免调用方重复强转。
 */
export function parseOceanBaseUtf8Binary(raw: Buffer | string): string;
export function parseOceanBaseUtf8Binary(raw: null): null;
export function parseOceanBaseUtf8Binary(raw: undefined): undefined;
export function parseOceanBaseUtf8Binary(raw: Buffer | string | null): string | null;
export function parseOceanBaseUtf8Binary(raw: Buffer | string | undefined): string | undefined;
export function parseOceanBaseUtf8Binary(
  raw: Buffer | string | null | undefined
): string | null | undefined;
export function parseOceanBaseUtf8Binary(raw: unknown): unknown;
export function parseOceanBaseUtf8Binary(raw: unknown): unknown {
  if (raw === undefined || raw === null) {
    return raw;
  }
  return Buffer.isBuffer(raw) ? raw.toString('utf8') : raw;
}

/**
 * 按 `*_is_null` 哨兵列还原 OceanBase 可空字符串三态（`undefined` 缺失 / `null` 显式空值 / `string`），
 * 并透明解码 `VARBINARY` 返回的 `Buffer`。
 */
export const decodeOceanBaseThreeStateString = (
  rawValue: unknown,
  rawIsNull: unknown
): string | null | undefined => {
  if (rawValue !== null && rawValue !== undefined) {
    const decoded = parseOceanBaseUtf8Binary(rawValue);
    return typeof decoded === 'string' ? decoded : String(decoded);
  }
  return parseOceanBaseTinyIntBoolean(rawIsNull) === true ? null : undefined;
};

/**
 * 按 `JSON_TYPE(col)` 还原 OceanBase 可空 JSON 列的三态语义：
 * - SQL `NULL`（或未选出 `JSON_TYPE`）返回 `undefined`；
 * - 原生 JSON `null`（`JSON_TYPE = 'NULL'`）返回 `null`；
 * - 原生 JSON 字符串（`JSON_TYPE = 'STRING'`）且驱动已解码为 `string` 时原样返回，避免二次 `JSON.parse` 改变类型；
 * - 其余 JSON 值交由 `parseOceanBaseJsonColumn` 解码（`rawValue` 为 `null`/`undefined` 时仍返回 `undefined`）。
 */
export const decodeOceanBaseThreeStateJson = (rawValue: unknown, rawJsonType: unknown): unknown => {
  if (rawJsonType === null || rawJsonType === undefined) {
    return undefined;
  }
  const jsonType = parseOceanBaseUtf8Binary(rawJsonType);
  const normalizedType = typeof jsonType === 'string' ? jsonType.toUpperCase() : undefined;
  if (normalizedType === 'NULL') {
    return null;
  }
  if (rawValue === null || rawValue === undefined) {
    return undefined;
  }
  if (normalizedType === 'STRING' && typeof rawValue === 'string') {
    // mysql2 默认按 MYSQL_TYPE_JSON 解码字符串；再次 JSON.parse 会将 'null'/'false'/'123'/'{}' 等改型。
    return rawValue;
  }
  return parseOceanBaseJsonColumn(rawValue);
};

/**
 * 可空 JSON 值的无损字节绑定辅助：传入 `null` 或 `undefined` 时返回 SQL `NULL`，其余经 `sqlOceanBaseJson` 绑定。
 */
export const sqlOceanBaseNullableJson = (value: unknown): RawBuilder<string> | null =>
  value === null || value === undefined ? null : sqlOceanBaseJson(value);

/**
 * 构造基于 `CAST(col AS BINARY)` 的逐字节不等谓词（区分大小写、反斜杠与尾部空格，免疫 `NO_BACKSLASH_ESCAPES`），
 * 与主干 `sqlBinaryEq` 对称绑定 UTF-8 `Buffer`。
 */
export const sqlBinaryNotEquals = (column: string, value: string): RawBuilder<SqlBool> => {
  const colRef = sql.ref(assertOceanBaseIdentifier(column, 'BINARY inequality column'));
  return sql<SqlBool>`CAST(${colRef} AS BINARY) != ${Buffer.from(value, 'utf8')}`;
};

export const assertValidOceanBaseChunkSize = (chunkSize: number): void => {
  if (
    !Number.isInteger(chunkSize) ||
    chunkSize < 1 ||
    chunkSize > MAX_OCEANBASE_INSERT_CHUNK_SIZE
  ) {
    throw new RangeError(
      `chunkSize must be an integer between 1 and ${MAX_OCEANBASE_INSERT_CHUNK_SIZE}, got ${chunkSize}`
    );
  }
};

const extractDuplicateKeyTargetFromMessage = (
  rawMessage: string
): { table?: string; keyName: string } | undefined => {
  const trimmed = rawMessage.trimEnd();
  if (!trimmed.includes('Duplicate entry')) {
    return undefined;
  }
  const match = trimmed.match(OCEANBASE_DUP_KEY_TRAILING_RE);
  if (match === null || match[2] === undefined) {
    return undefined;
  }
  return {
    ...(match[1] !== undefined ? { table: match[1] } : {}),
    keyName: match[2]
  };
};

/** 仅判断当前错误节点自身是否直接携带 OceanBase / mysql2 唯一冲突错误码（不递归读取 cause）。 */
const hasOwnOceanBaseDuplicateErrorCode = (error: object): boolean => {
  if ('errno' in error && error.errno === 1062) {
    return true;
  }
  if ('code' in error && (error.code === 1062 || error.code === 'ER_DUP_ENTRY')) {
    return true;
  }
  return false;
};

/**
 * 仅从 OceanBase / mysql2 底层唯一键冲突异常（`1062` / `ER_DUP_ENTRY`）提取服务端冲突表名与索引/主键名（fail-closed）。
 * 跳过外层 `DbUniqueConflictError` 与未自带 `1062` / `ER_DUP_ENTRY` 错误码的外层普通 `Error` 包装，
 * 防止调用方逻辑提示或外层错误文案覆盖/伪造驱动证据。
 */
const extractOceanBaseDuplicateKeyTarget = (
  error: unknown
): { table?: string; keyName: string } | undefined => {
  const visited = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < MAX_ERROR_CAUSE_DEPTH; depth += 1) {
    if (
      current === null ||
      current === undefined ||
      typeof current !== 'object' ||
      visited.has(current)
    ) {
      break;
    }
    visited.add(current);

    if (!(current instanceof DbUniqueConflictError) && hasOwnOceanBaseDuplicateErrorCode(current)) {
      if ('sqlMessage' in current && typeof current.sqlMessage === 'string') {
        const fromSqlMessage = extractDuplicateKeyTargetFromMessage(current.sqlMessage);
        if (fromSqlMessage !== undefined) {
          return fromSqlMessage;
        }
      }
      if ('message' in current && typeof current.message === 'string') {
        const fromMessage = extractDuplicateKeyTargetFromMessage(current.message);
        if (fromMessage !== undefined) {
          return fromMessage;
        }
      }
    }

    current = 'cause' in current ? current.cause : undefined;
  }

  return undefined;
};

/**
 * 从 OceanBase / mysql2 唯一键冲突异常（`1062` / `ER_DUP_ENTRY`）提取服务端冲突索引/主键名（fail-closed）。
 * 仅解析服务端错误消息末尾的 `for key '[<table>.]<key>'`，绝不解析 `Duplicate entry '<user_value>'` 中的用户键值，也不信任调用方 hint。
 */
export const extractOceanBaseDuplicateKeyName = (error: unknown): string | undefined =>
  extractOceanBaseDuplicateKeyTarget(error)?.keyName;

/** 判断 OceanBase 唯一键冲突是否精确命中目标约束/索引名（可选校验冲突表名；缺失服务端结构证据时返回 `false`）。 */
export const isOceanBaseUniqueConflictOnKey = ({
  error,
  table,
  keyNames
}: {
  error: unknown;
  table?: string;
  keyNames: readonly string[];
}): boolean => {
  if (keyNames.length === 0) {
    return false;
  }
  const target = extractOceanBaseDuplicateKeyTarget(error);
  if (target === undefined || !keyNames.includes(target.keyName)) {
    return false;
  }
  if (table !== undefined) {
    const actualTable =
      target.table ?? (error instanceof DbUniqueConflictError ? error.table : undefined);
    return actualTable === table;
  }
  return true;
};

const OCEANBASE_IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?$/;

/** IANA/固定偏移时区按局部自然年切分后的 OceanBase 查询分块。 */
export type OceanBaseTimezoneChunk = {
  lowerBound: Date;
  upperBound: Date | null;
  buildLocalDatetimeSql: (column: string | RawBuilder<unknown>) => RawBuilder<unknown>;
};

const assertOceanBaseIdentifier = (column: string, contextLabel: string): string => {
  const trimmed = column.trim();
  if (!OCEANBASE_IDENTIFIER_PATTERN.test(trimmed)) {
    throw new RangeError(
      `OceanBase SQL ${contextLabel} must be a valid identifier ("col" or "table.col"), got "${column}"`
    );
  }
  return trimmed;
};

const resolveOceanBaseColumnExpr = (
  column: string | RawBuilder<unknown>,
  contextLabel: string
): RawBuilder<unknown> =>
  typeof column === 'string' ? sql.ref(assertOceanBaseIdentifier(column, contextLabel)) : column;

/** 构造固定秒偏移的 OceanBase 本地时间表达式（零偏移直返列引用，整分钟优先使用 `TIMESTAMPADD(MINUTE, ...)`）。 */
export const buildOceanBaseFixedOffsetDatetimeSql = (
  column: string | RawBuilder<unknown>,
  offsetSeconds: number
): RawBuilder<unknown> => {
  if (!Number.isSafeInteger(offsetSeconds)) {
    throw new RangeError(
      `OceanBase timezone offsetSeconds must be a safe integer, got ${offsetSeconds}`
    );
  }
  const colRef = resolveOceanBaseColumnExpr(column, 'timezone column');
  if (offsetSeconds === 0) {
    return colRef;
  }
  if (offsetSeconds % 60 === 0) {
    return sql`TIMESTAMPADD(MINUTE, ${offsetSeconds / 60 || 0}, ${colRef})`;
  }
  return sql`TIMESTAMPADD(SECOND, ${offsetSeconds}, ${colRef})`;
};

const buildOffsetScheduleDatetimeSql = (
  column: string | RawBuilder<unknown>,
  schedule: DbTimezoneOffsetSchedule
): RawBuilder<unknown> => {
  const colRef = resolveOceanBaseColumnExpr(column, 'timezone column');
  if (schedule.transitions.length === 0) {
    return buildOceanBaseFixedOffsetDatetimeSql(colRef, schedule.initialOffsetSeconds);
  }

  const allWholeMinutes =
    schedule.initialOffsetSeconds % 60 === 0 &&
    schedule.transitions.every((transition) => transition.offsetSeconds % 60 === 0);
  const unit = allWholeMinutes ? 'MINUTE' : 'SECOND';
  const divisor = allWholeMinutes ? 60 : 1;

  let currentOffset = schedule.initialOffsetSeconds;
  const whenClauses: RawBuilder<unknown>[] = [];
  for (const transition of schedule.transitions) {
    whenClauses.push(
      sql`WHEN ${colRef} < ${transition.boundary} THEN ${currentOffset / divisor || 0}`
    );
    currentOffset = transition.offsetSeconds;
  }
  const offsetExpr = sql`CASE ${sql.join(whenClauses, sql` `)} ELSE ${currentOffset / divisor || 0} END`;
  return sql`TIMESTAMPADD(${sql.raw(unit)}, ${offsetExpr}, ${colRef})`;
};

/**
 * 复用 `@fastgpt/dal/db/timezone` 的惰性分块生成器与 UTC 偏移调度表，按需将其映射为 OceanBase 本地时间 SQL 表达式
 * （零 `CONVERT_TZ` 依赖，兼容 SeekDB；固定偏移与无切换分块直出 `TIMESTAMPADD` 或原列引用）。
 */
export function* buildOceanBaseTimezoneChunks({
  timezoneSpec,
  startTime,
  activeYears,
  now = new Date()
}: {
  timezoneSpec: DbTimezoneSpec;
  startTime: Date;
  activeYears: readonly number[];
  now?: Date;
}): Generator<OceanBaseTimezoneChunk, void, undefined> {
  for (const chunk of buildDbTimezoneChunks({ timezoneSpec, startTime, activeYears, now })) {
    yield {
      lowerBound: chunk.lowerBound,
      upperBound: chunk.upperBound,
      buildLocalDatetimeSql: (column) => buildOffsetScheduleDatetimeSql(column, chunk.schedule)
    };
  }
}

export type OceanBaseGeneratedAlways<T> = GeneratedAlways<T>;

/**
 * 构造「`SHA2(..., 256)` 摘要列定位索引 + 原文列 `CAST(... AS BINARY)` 逐字节复验」精确等值条件，
 * 支持无界长度业务键并规避 `utf8mb4_bin` `PAD SPACE` 与 `NO_BACKSLASH_ESCAPES`。
 */
export const sqlOceanBaseExactSha256Match = ({
  hashColumn,
  valueColumn,
  value
}: {
  hashColumn: string;
  valueColumn: string;
  value: string;
}): RawBuilder<SqlBool> => {
  const validHashCol = assertOceanBaseIdentifier(hashColumn, 'SHA-256 hash column');
  const validValueCol = assertOceanBaseIdentifier(valueColumn, 'SHA-256 value column');
  return sql<SqlBool>`(${sql.ref(validHashCol)} = ${sqlOceanBaseUtf8Bin(hashStr(value))} AND CAST(${sql.ref(validValueCol)} AS BINARY) = ${sqlOceanBaseBinary(value)})`;
};

const assertBitmaskColumn = (column: string): string =>
  assertOceanBaseIdentifier(column, 'bitmask column');

const assertBitmaskValue = (mask: number): number => {
  if (!Number.isSafeInteger(mask) || mask < 0) {
    throw new RangeError(`OceanBase SQL bitmask must be a non-negative safe integer, got ${mask}`);
  }
  return mask;
};

/** SQL 位运算过滤：目标列包含 `mask` 的全部置位（等价 MongoDB `$bitsAllSet`）。 */
export const sqlBitmaskHasAll = (column: string, mask: number): RawBuilder<SqlBool> => {
  const validColumn = assertBitmaskColumn(column);
  const validMask = assertBitmaskValue(mask);
  return sql<SqlBool>`(${sql.ref(validColumn)} & ${validMask}) = ${validMask}`;
};

/** SQL 位运算过滤：目标列包含 `mask` 的任意置位（等价 MongoDB `$bitsAnySet`）。 */
export const sqlBitmaskHasAny = (column: string, mask: number): RawBuilder<SqlBool> => {
  const validColumn = assertBitmaskColumn(column);
  const validMask = assertBitmaskValue(mask);
  return sql<SqlBool>`(${sql.ref(validColumn)} & ${validMask}) != 0`;
};

/** SQL 位运算过滤：目标列不包含 `mask` 的任何置位（等价 MongoDB `$bitsAllClear`；`NULL` 行评估为假）。 */
export const sqlBitmaskHasNone = (column: string, mask: number): RawBuilder<SqlBool> => {
  const validColumn = assertBitmaskColumn(column);
  const validMask = assertBitmaskValue(mask);
  return sql<SqlBool>`(${sql.ref(validColumn)} & ${validMask}) = 0`;
};

/** SQL 位运算赋值表达式：将目标列与 `mask` 按位或（`NULL` 按 0 归约）。 */
export const sqlBitmaskOr = (column: string, mask: number): RawBuilder<number> => {
  const validColumn = assertBitmaskColumn(column);
  const validMask = assertBitmaskValue(mask);
  return sql<number>`(COALESCE(${sql.ref(validColumn)}, 0) | ${validMask})`;
};

/** SQL 位运算赋值表达式：清除目标列中 `mask` 对应的比特位（64 位无符号掩码取反，兼容 32 位全量权限值）。 */
export const sqlBitmaskClear = (column: string, mask: number): RawBuilder<number> => {
  const validColumn = assertBitmaskColumn(column);
  const validMask = assertBitmaskValue(mask);
  return sql<number>`(COALESCE(${sql.ref(validColumn)}, 0) & ~CAST(${validMask} AS UNSIGNED))`;
};

const assertValidUpsertUpdateObject = (update: unknown): void => {
  if (typeof update !== 'object' || update === null || Array.isArray(update)) {
    throw new RangeError('upsertRow update payload must be a plain non-empty object');
  }
  if (Object.hasOwn(update, '_id')) {
    throw new RangeError('upsertRow update payload must not mutate _id');
  }
  const hasDefinedAssignment = Object.values(update).some((value) => value !== undefined);
  if (!hasDefinedAssignment) {
    throw new RangeError('upsertRow update payload must not be empty');
  }
};

const isSameClaimCursor = <TKey>(prev: TKey | undefined, next: TKey): boolean => {
  if (prev instanceof Date && next instanceof Date) {
    return prev.getTime() === next.getTime();
  }
  return Object.is(prev, next);
};

/**
 * 转义 OceanBase `LIKE` 模式中的通配符与非反斜杠转义符（`!`、`%`、`_`），配合 `ESCAPE '!'` 使用。
 * 不使用反斜杠作为转义符，避免 `NO_BACKSLASH_ESCAPES` 会话与 `mysql2` 文本协议组合触发 `errno 1210`。
 */
export const escapeOceanBaseLikePattern = (value: string): string => value.replace(/[!%_]/g, '!$&');

/**
 * 构造显式带非反斜杠 `ESCAPE '!'` 的 OceanBase 区分大小写 `LIKE` 条件表达式（支持列名字符串或自定义 Kysely `RawBuilder` 左侧表达式）。
 *
 * 复用 `sqlOceanBaseUtf8Bin` 通过 `Buffer` 十六进制字面量无损传输反斜杠；
 * 调用方需先使用 `escapeOceanBaseLikePattern` 转义字面量片段后再拼接通配符（如 `${escapeOceanBaseLikePattern(prefix)}%`）。
 */
export const sqlLikeWithEscape = (
  column: string | RawBuilder<unknown>,
  pattern: string
): RawBuilder<SqlBool> => {
  const lhs =
    typeof column === 'string' ? sql.ref(assertOceanBaseIdentifier(column, 'LIKE column')) : column;
  return sql<SqlBool>`${lhs} LIKE ${sqlOceanBaseUtf8Bin(pattern)} ESCAPE '!'`;
};

/**
 * 构造适用于 `VARBINARY` / `BINARY` / `MEDIUMBLOB` 列的显式非反斜杠 `ESCAPE '!'` 字节级 `LIKE` 条件表达式。
 *
 * 直接绑定 UTF-8 或原始 `Buffer`（`mysql2` 文本协议输出十六进制字面量 `X'...'`），避免 `CONVERT(... USING utf8mb4)`
 * 导致二进制列发生隐式字符集转换而退化为 `TABLE FULL SCAN`，同时免疫 `NO_BACKSLASH_ESCAPES` 反斜杠翻倍
 * 及反转字节序列经字符串往返被 U+FFFD 破坏。
 * 调用方需先转义 `!`/`%`/`_` 字面量片段后再拼接通配符（如 `${escapeOceanBaseLikePattern(prefix)}%`）。
 */
export const sqlBinaryLikeWithEscape = (
  column: string | RawBuilder<unknown>,
  pattern: string | Buffer
): RawBuilder<SqlBool> => {
  const lhs =
    typeof column === 'string' ? sql.ref(assertOceanBaseIdentifier(column, 'LIKE column')) : column;
  const patternBytes = Buffer.isBuffer(pattern) ? pattern : Buffer.from(pattern, 'utf8');
  return sql<SqlBool>`${lhs} LIKE ${patternBytes} ESCAPE '!'`;
};

/**
 * Unicode 14.0.0 `CaseFolding.txt`（仅 `C` 通用与 `S` 简单折叠状态，共 1,424 个等价类 / 2,878 个码点）静态映射表。
 *
 * - 与 MongoDB 8.x 随附的 PCRE2 UCD 14.0.0 `/i` 语义保持一致，不随 Node.js 运行时 ICU/Unicode 版本漂移；
 * - 全量 2,878 个码点均已验证不含正则字符类元字符（`]`、`\`、`-`、`^`、`[`）、NUL 或 UTF-16 代理项；
 * - 零运行时 `0x0041..0x1FFFF` 全量扫描、零 `RegExp(..., 'iu')`、零并查集，按紧凑静态表惰性展开并进程级缓存。
 *
 * 由官方 `CaseFolding-14.0.0.txt` 确定性生成：请勿手工增删单个字符。
 */
const UNICODE14_MULTI_MEMBER_CLASSES: readonly (readonly number[])[] = [
  [0x004b, 0x006b, 0x212a],
  [0x0053, 0x0073, 0x017f],
  [0x00b5, 0x039c, 0x03bc],
  [0x00c5, 0x00e5, 0x212b],
  [0x01c4, 0x01c5, 0x01c6],
  [0x01c7, 0x01c8, 0x01c9],
  [0x01ca, 0x01cb, 0x01cc],
  [0x01f1, 0x01f2, 0x01f3],
  [0x0345, 0x0399, 0x03b9, 0x1fbe],
  [0x0392, 0x03b2, 0x03d0],
  [0x0395, 0x03b5, 0x03f5],
  [0x0398, 0x03b8, 0x03d1, 0x03f4],
  [0x039a, 0x03ba, 0x03f0],
  [0x03a0, 0x03c0, 0x03d6],
  [0x03a1, 0x03c1, 0x03f1],
  [0x03a3, 0x03c2, 0x03c3],
  [0x03a6, 0x03c6, 0x03d5],
  [0x03a9, 0x03c9, 0x2126],
  [0x0412, 0x0432, 0x1c80],
  [0x0414, 0x0434, 0x1c81],
  [0x041e, 0x043e, 0x1c82],
  [0x0421, 0x0441, 0x1c83],
  [0x0422, 0x0442, 0x1c84, 0x1c85],
  [0x042a, 0x044a, 0x1c86],
  [0x0462, 0x0463, 0x1c87],
  [0x1c88, 0xa64a, 0xa64b],
  [0x1e60, 0x1e61, 0x1e9b]
];

/** 交替成对区间 `[start, count]`：表示 `(start + 2*i, start + 2*i + 1)`。 */
const UNICODE14_ALTERNATING_PAIR_RANGES: readonly (readonly [number, number])[] = [
  [0x0100, 24],
  [0x0132, 3],
  [0x0139, 8],
  [0x014a, 23],
  [0x0179, 3],
  [0x0182, 2],
  [0x01a0, 3],
  [0x01b3, 2],
  [0x01cd, 8],
  [0x01de, 9],
  [0x01f8, 20],
  [0x0222, 9],
  [0x0246, 5],
  [0x0370, 2],
  [0x03d8, 12],
  [0x0464, 15],
  [0x048a, 27],
  [0x04c1, 7],
  [0x04d0, 48],
  [0x1e00, 48],
  [0x1e62, 26],
  [0x1ea0, 48],
  [0x2c67, 3],
  [0x2c80, 50],
  [0x2ceb, 2],
  [0xa640, 5],
  [0xa64c, 17],
  [0xa680, 14],
  [0xa722, 7],
  [0xa732, 31],
  [0xa779, 2],
  [0xa77e, 5],
  [0xa790, 2],
  [0xa796, 10],
  [0xa7b4, 8],
  [0xa7c7, 2],
  [0xa7d6, 2]
];

/** 平行偏移区间 `[start, count, delta]`：表示 `(start + i, start + i + delta)`。 */
const UNICODE14_PARALLEL_PAIR_RANGES: readonly (readonly [number, number, number])[] = [
  [0x0041, 10, 0x0020],
  [0x004c, 7, 0x0020],
  [0x0054, 7, 0x0020],
  [0x00c0, 5, 0x0020],
  [0x00c6, 17, 0x0020],
  [0x00d8, 7, 0x0020],
  [0x0189, 2, 0x00cd],
  [0x01b1, 2, 0x00d9],
  [0x023f, 2, 0x2a3f],
  [0x037b, 3, 0x0082],
  [0x0388, 3, 0x0025],
  [0x038e, 2, 0x003f],
  [0x0393, 2, 0x0020],
  [0x0396, 2, 0x0020],
  [0x039d, 3, 0x0020],
  [0x03a4, 2, 0x0020],
  [0x03a7, 2, 0x0020],
  [0x03aa, 2, 0x0020],
  [0x0400, 16, 0x0050],
  [0x0410, 2, 0x0020],
  [0x0415, 9, 0x0020],
  [0x041f, 2, 0x0020],
  [0x0423, 7, 0x0020],
  [0x042b, 5, 0x0020],
  [0x0531, 38, 0x0030],
  [0x10a0, 38, 0x1c60],
  [0x10d0, 43, 0x0bc0],
  [0x10fd, 3, 0x0bc0],
  [0x13a0, 80, 0x97d0],
  [0x13f0, 6, 0x0008],
  [0x1f00, 8, 0x0008],
  [0x1f10, 6, 0x0008],
  [0x1f20, 8, 0x0008],
  [0x1f30, 8, 0x0008],
  [0x1f40, 6, 0x0008],
  [0x1f60, 8, 0x0008],
  [0x1f70, 2, 0x004a],
  [0x1f72, 4, 0x0056],
  [0x1f76, 2, 0x0064],
  [0x1f78, 2, 0x0080],
  [0x1f7a, 2, 0x0070],
  [0x1f7c, 2, 0x007e],
  [0x1f80, 8, 0x0008],
  [0x1f90, 8, 0x0008],
  [0x1fa0, 8, 0x0008],
  [0x1fb0, 2, 0x0008],
  [0x1fd0, 2, 0x0008],
  [0x1fe0, 2, 0x0008],
  [0x2160, 16, 0x0010],
  [0x24b6, 26, 0x001a],
  [0x2c00, 48, 0x0030],
  [0xff21, 26, 0x0020],
  [0x10400, 40, 0x0028],
  [0x104b0, 36, 0x0028],
  [0x10570, 11, 0x0027],
  [0x1057c, 15, 0x0027],
  [0x1058c, 7, 0x0027],
  [0x10594, 2, 0x0027],
  [0x10c80, 51, 0x0040],
  [0x118a0, 32, 0x0020],
  [0x16e40, 32, 0x0020],
  [0x1e900, 34, 0x0022]
];

/** 零散双成员等价对 `[left, right]`（升序排列）。 */
const UNICODE14_SINGLE_PAIRS: readonly (readonly [number, number])[] = [
  [0x00df, 0x1e9e],
  [0x00ff, 0x0178],
  [0x0180, 0x0243],
  [0x0181, 0x0253],
  [0x0186, 0x0254],
  [0x0187, 0x0188],
  [0x018b, 0x018c],
  [0x018e, 0x01dd],
  [0x018f, 0x0259],
  [0x0190, 0x025b],
  [0x0191, 0x0192],
  [0x0193, 0x0260],
  [0x0194, 0x0263],
  [0x0195, 0x01f6],
  [0x0196, 0x0269],
  [0x0197, 0x0268],
  [0x0198, 0x0199],
  [0x019a, 0x023d],
  [0x019c, 0x026f],
  [0x019d, 0x0272],
  [0x019e, 0x0220],
  [0x019f, 0x0275],
  [0x01a6, 0x0280],
  [0x01a7, 0x01a8],
  [0x01a9, 0x0283],
  [0x01ac, 0x01ad],
  [0x01ae, 0x0288],
  [0x01af, 0x01b0],
  [0x01b7, 0x0292],
  [0x01b8, 0x01b9],
  [0x01bc, 0x01bd],
  [0x01bf, 0x01f7],
  [0x01f4, 0x01f5],
  [0x023a, 0x2c65],
  [0x023b, 0x023c],
  [0x023e, 0x2c66],
  [0x0241, 0x0242],
  [0x0244, 0x0289],
  [0x0245, 0x028c],
  [0x0250, 0x2c6f],
  [0x0251, 0x2c6d],
  [0x0252, 0x2c70],
  [0x025c, 0xa7ab],
  [0x0261, 0xa7ac],
  [0x0265, 0xa78d],
  [0x0266, 0xa7aa],
  [0x026a, 0xa7ae],
  [0x026b, 0x2c62],
  [0x026c, 0xa7ad],
  [0x0271, 0x2c6e],
  [0x027d, 0x2c64],
  [0x0282, 0xa7c5],
  [0x0287, 0xa7b1],
  [0x029d, 0xa7b2],
  [0x029e, 0xa7b0],
  [0x0376, 0x0377],
  [0x037f, 0x03f3],
  [0x0386, 0x03ac],
  [0x038c, 0x03cc],
  [0x0391, 0x03b1],
  [0x039b, 0x03bb],
  [0x03cf, 0x03d7],
  [0x03f2, 0x03f9],
  [0x03f7, 0x03f8],
  [0x03fa, 0x03fb],
  [0x0413, 0x0433],
  [0x0460, 0x0461],
  [0x04c0, 0x04cf],
  [0x10c7, 0x2d27],
  [0x10cd, 0x2d2d],
  [0x1d79, 0xa77d],
  [0x1d7d, 0x2c63],
  [0x1d8e, 0xa7c6],
  [0x1f51, 0x1f59],
  [0x1f53, 0x1f5b],
  [0x1f55, 0x1f5d],
  [0x1f57, 0x1f5f],
  [0x1fb3, 0x1fbc],
  [0x1fc3, 0x1fcc],
  [0x1fe5, 0x1fec],
  [0x1ff3, 0x1ffc],
  [0x2132, 0x214e],
  [0x2183, 0x2184],
  [0x2c60, 0x2c61],
  [0x2c72, 0x2c73],
  [0x2c75, 0x2c76],
  [0x2cf2, 0x2cf3],
  [0xa78b, 0xa78c],
  [0xa794, 0xa7c4],
  [0xa7b3, 0xab53],
  [0xa7d0, 0xa7d1],
  [0xa7f5, 0xa7f6]
];

let unicode14SimpleCaseFoldClassMapCache: ReadonlyMap<number, string> | undefined;

/** 惰性构建并缓存 Unicode 14.0.0 Simple Case Folding 等价类字符集映射（码点 → 升序 `[...]` 字符类）。 */
const getUnicode14SimpleCaseFoldClassMap = (): ReadonlyMap<number, string> => {
  if (unicode14SimpleCaseFoldClassMapCache !== undefined) {
    return unicode14SimpleCaseFoldClassMapCache;
  }

  const classMap = new Map<number, string>();
  const registerClass = (members: readonly number[]): void => {
    const charClass = `[${members.map((codePoint) => String.fromCodePoint(codePoint)).join('')}]`;
    for (const codePoint of members) {
      classMap.set(codePoint, charClass);
    }
  };

  for (const members of UNICODE14_MULTI_MEMBER_CLASSES) {
    registerClass(members);
  }
  for (const [start, count] of UNICODE14_ALTERNATING_PAIR_RANGES) {
    for (let i = 0; i < count; i += 1) {
      const base = start + i * 2;
      registerClass([base, base + 1]);
    }
  }
  for (const [start, count, delta] of UNICODE14_PARALLEL_PAIR_RANGES) {
    for (let i = 0; i < count; i += 1) {
      const base = start + i;
      registerClass([base, base + delta]);
    }
  }
  for (const [left, right] of UNICODE14_SINGLE_PAIRS) {
    registerClass([left, right]);
  }

  unicode14SimpleCaseFoldClassMapCache = classMap;
  return classMap;
};

/**
 * 构造兼容 OceanBase CE 4.3+ / SeekDB 的忽略大小写字面量子串匹配条件（等价 MongoDB 转义字面量 `new RegExp(escaped, 'i')`）。
 *
 * - 不依赖 OceanBase CE 4.3.3 未注册且在 SeekDB 中会折叠全半角/假名/圈号的 `utf8mb4_0900_as_ci`；
 * - 映射表固定为 Unicode 14.0.0 `CaseFolding.txt`（仅 `C` + `S` 状态），与 MongoDB 8.x PCRE2 UCD 14.0.0 `/i` 一致，
 *   不随 Node.js 运行时 ICU/Unicode 版本漂移（如 `ɤ`/`Ɤ`、`Ᲊ`/`ᲊ`、`İ`/`ı` 不互折）；
 * - 对实际 NUL 字节（`\u0000`）抛 `RangeError`，对齐 MongoDB PCRE2 拒绝含 NUL 正则的语义，同时保留字面量 `\\0`（反斜杠 + `0`）；
 * - 统一复用 `replaceRegChars` 仅转义非折叠字面量字符，再经 `sqlOceanBaseUtf8Bin` 按 `Buffer` 十六进制绑定并显式指定
 *   `utf8mb4_bin` + `'c'`，消除会话 `utf8mb4_general_ci` `ERROR 1267`、`NO_BACKSLASH_ESCAPES` 反斜杠翻倍及组合字符 `i\u0307` 误匹配；
 * - 空串直接编译为 `${lhs} IS NOT NULL`，避免空正则报错并对齐 MongoDB `new RegExp('', 'i')` 语义。
 */
export const sqlCaseInsensitiveContains = (
  column: string | RawBuilder<unknown>,
  literal: string
): RawBuilder<SqlBool> => {
  const lhs =
    typeof column === 'string'
      ? sql.ref(assertOceanBaseIdentifier(column, 'REGEXP_LIKE column'))
      : column;
  // MongoDB PCRE2 拒绝模式串中的真实 NUL 字节；普通字面量 '\\0'（反斜杠 + 字符 '0'）不受影响。
  if (literal.includes('\0')) {
    throw new RangeError('OceanBase REGEXP_LIKE literal must not contain NUL byte (\\u0000)');
  }
  if (literal.length === 0) {
    return sql<SqlBool>`${lhs} IS NOT NULL`;
  }

  const foldMap = getUnicode14SimpleCaseFoldClassMap();
  let pattern = '';
  for (const ch of literal) {
    const cp = ch.codePointAt(0);
    const foldClass = cp !== undefined ? foldMap.get(cp) : undefined;
    if (foldClass !== undefined) {
      pattern += foldClass;
    } else {
      pattern += replaceRegChars(ch);
    }
  }

  return sql<SqlBool>`REGEXP_LIKE(${lhs}, ${sqlOceanBaseUtf8Bin(pattern)}, 'c')`;
};

/**
 * 构造无尾空格补齐（NO-PAD）的精确字节序等值谓词，对齐 MongoDB 字符串等值语义。
 * OceanBase / MySQL `utf8mb4_bin` 为 `PAD SPACE` 语义（`'u1' = 'u1 '`、`' ' = ''`）；
 * 绑定值以 UTF-8 `Buffer` 传入（`mysql2` 输出十六进制字面量 `X'...'`，规避 `NO_BACKSLASH_ESCAPES` 反斜杠翻倍），
 * 左侧列经 `CAST(col AS BINARY)` 按原始字节精确比较。
 */
export const sqlBinaryEq = (column: string, value: string): RawBuilder<SqlBool> => {
  const colRef = sql.ref(assertOceanBaseIdentifier(column, 'BINARY equality column'));
  return sql<SqlBool>`CAST(${colRef} AS BINARY) = ${Buffer.from(value, 'utf8')}`;
};

/**
 * 构造可命中 B-Tree/前缀索引且无尾空格补齐（NO-PAD）的精确字节序等值谓词，对齐 MongoDB 字符串等值语义。
 * - 左侧 `col = CONVERT(X'...' USING utf8mb4) COLLATE utf8mb4_bin` 以 UTF-8 `Buffer` 绑定（`mysql2` 输出十六进制字面量，
 *   规避 `NO_BACKSLASH_ESCAPES` 反斜杠翻倍导致恒不匹配），且可被优化器常量折叠以命中索引/前缀索引；
 * - 右侧 `CAST(col AS BINARY) = X'...'` 按原始字节精确比较，排除 `utf8mb4_bin` `PAD SPACE` 尾随空格误命中。
 */
export const sqlIndexedBinaryEq = (column: string, value: string): RawBuilder<SqlBool> => {
  const colRef = sql.ref(assertOceanBaseIdentifier(column, 'indexed BINARY equality column'));
  return sql<SqlBool>`(${colRef} = ${sqlOceanBaseUtf8Bin(value)} AND CAST(${colRef} AS BINARY) = ${Buffer.from(value, 'utf8')})`;
};

/**
 * 构造无尾空格补齐（NO-PAD）的精确字节序 `IN` 谓词，对齐 MongoDB `$in` 语义。
 * 绑定值以 UTF-8 `Buffer` 传入（单值仅占 1 个参数，规避 `NO_BACKSLASH_ESCAPES` 反斜杠翻倍），
 * 避免跨分片 `IN` 在 `PAD SPACE` 下重复命中 `'u1'` 与 `'u1 '`；调用方须保证 `values` 非空。
 */
export const sqlBinaryIn = (column: string, values: readonly string[]): RawBuilder<SqlBool> => {
  const colRef = sql.ref(assertOceanBaseIdentifier(column, 'BINARY IN column'));
  if (values.length === 0) {
    throw new RangeError('sqlBinaryIn values must be non-empty');
  }
  const valueParams = sql.join(values.map((value) => sql`${Buffer.from(value, 'utf8')}`));
  return sql<SqlBool>`CAST(${colRef} AS BINARY) IN (${valueParams})`;
};

/**
 * 按无尾空格补齐（NO-PAD）的原始 UTF-8 字节序比较两个字符串（避免 JS UTF-16 `<`/`>` 在非 BMP 字符如 `U+1F600` 与 `\uFFFF` 上反序）。
 *
 * 适用范围边界：
 * - 与 MongoDB 二进制 UTF-8 顺序及 OceanBase `ORDER BY CAST(col AS BINARY)` 一致；
 * - 对**无尾随 ASCII 空格**的排序键（如 24-hex `EntityId`、trim 后标识符、规范化路径）与 OceanBase `utf8mb4_bin` 一致；
 * - 注意 OceanBase / MySQL `utf8mb4_bin` 具备 `PAD SPACE` 语义（`'a'` 与 `'a '` 判等并落入副键 `_id` 决胜），而本函数判定 `'a' < 'a '`；
 *   若跨分片归并的列可能含尾随空格，SQL 侧需以 `ORDER BY CAST(col AS BINARY), _id` 对齐，或仅对规范化无尾空格键使用本函数。
 */
export const compareOceanBaseUtf8 = (left: string, right: string): number => {
  if (left === right) {
    return 0;
  }
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
};

/**
 * 按单条 SQL 累计绑定参数预算切分批次，防止多分支 `OR × IN` 或 `CAST(... AS BINARY)` 乘积突破
 * SeekDB 租户内存上限（`errno 4013`）或协议 65,535 占位符上限。
 *
 * - 若单个条目自身参数成本大于 `maxParams`，该条目独立成批（由上层按需再拆内部维度）；
 * - `maxParams` 或 `estimateParams` 返回非法值时 fail-closed 抛 `RangeError`。
 */
export const chunkOceanBaseByParamBudget = <T>({
  items,
  estimateParams,
  maxParams = DEFAULT_OCEANBASE_MAX_BIND_PARAMS
}: {
  items: readonly T[];
  estimateParams: (item: T) => number;
  maxParams?: number;
}): T[][] => {
  if (!Number.isInteger(maxParams) || maxParams < 1 || maxParams > MAX_OCEANBASE_BIND_PARAMS) {
    throw new RangeError(
      `maxParams must be an integer between 1 and ${MAX_OCEANBASE_BIND_PARAMS}, got ${maxParams}`
    );
  }
  if (items.length === 0) {
    return [];
  }

  const batches: T[][] = [];
  let currentBatch: T[] = [];
  let currentParams = 0;

  for (const item of items) {
    const cost = estimateParams(item);
    if (!Number.isInteger(cost) || cost < 1) {
      throw new RangeError(`estimateParams must return a positive integer, got ${cost}`);
    }
    if (currentBatch.length > 0 && currentParams + cost > maxParams) {
      batches.push(currentBatch);
      currentBatch = [item];
      currentParams = cost;
    } else {
      currentBatch.push(item);
      currentParams += cost;
    }
  }
  if (currentBatch.length > 0) {
    batches.push(currentBatch);
  }
  return batches;
};

/**
 * 维护容量为 `limit` 的有界最大堆（堆顶为当前 top-K 中最差项），保证跨分片归并内存严格有界。
 * `compare(a, b) < 0` 表示 `a` 优于 `b`；`limit` 须为非负整数，否则 fail-closed 抛 `RangeError`。
 */
export const pushBoundedTopK = <T>({
  heap,
  item,
  limit,
  compare
}: {
  heap: T[];
  item: T;
  limit: number;
  compare: (a: T, b: T) => number;
}): void => {
  if (!Number.isInteger(limit) || limit < 0) {
    throw new RangeError(`pushBoundedTopK limit must be a non-negative integer, got ${limit}`);
  }
  if (limit === 0) return;
  if (heap.length < limit) {
    heap.push(item);
    let idx = heap.length - 1;
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (compare(heap[idx]!, heap[parent]!) <= 0) break;
      const tmp = heap[idx]!;
      heap[idx] = heap[parent]!;
      heap[parent] = tmp;
      idx = parent;
    }
    return;
  }
  if (compare(item, heap[0]!) >= 0) return;
  heap[0] = item;
  let idx = 0;
  while (true) {
    const left = idx * 2 + 1;
    const right = left + 1;
    let worst = idx;
    if (left < heap.length && compare(heap[left]!, heap[worst]!) > 0) {
      worst = left;
    }
    if (right < heap.length && compare(heap[right]!, heap[worst]!) > 0) {
      worst = right;
    }
    if (worst === idx) break;
    const tmp = heap[idx]!;
    heap[idx] = heap[worst]!;
    heap[worst] = tmp;
    idx = worst;
  }
};

const OCEANBASE_UTC_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|([+-])(\d{2}):?(\d{2}))?$/;

/**
 * 归一化 OceanBase 驱动返回的毫秒级 UTC 时间值（兼容 `Date` 与 `dateStrings=true` 下的 UTC/ISO 字符串）。
 * 严格校验日历年月日与时分秒及偏移量合法性，拒绝滚动日期（如 `2026-02-30`）、`Invalid Date`、数字与空值（fail-closed 返回 `null`）。
 */
export const parseOceanBaseUtcDate = (raw: unknown): Date | null => {
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? null : raw;
  }
  if (typeof raw !== 'string') {
    return null;
  }
  const match = OCEANBASE_UTC_DATETIME_RE.exec(raw);
  if (match === null) {
    return null;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const tzSuffix = match[8];
  const tzSign = match[9];
  const tzHoursStr = match[10];
  const tzMinutesStr = match[11];

  if (
    year < 1 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }

  // 使用 setUTCFullYear 避免 JS 对 0001..0099 年份的 1900 偏移映射，校验输入日历字段未发生进位滚动。
  const wallUtc = new Date(0);
  wallUtc.setUTCFullYear(year, month - 1, day);
  wallUtc.setUTCHours(hour, minute, second, 0);
  if (
    wallUtc.getUTCFullYear() !== year ||
    wallUtc.getUTCMonth() !== month - 1 ||
    wallUtc.getUTCDate() !== day ||
    wallUtc.getUTCHours() !== hour ||
    wallUtc.getUTCMinutes() !== minute ||
    wallUtc.getUTCSeconds() !== second
  ) {
    return null;
  }

  const hasExplicitOffset = tzSuffix !== undefined && tzSuffix !== 'Z';
  if (hasExplicitOffset && (Number(tzHoursStr) > 23 || Number(tzMinutesStr) > 59)) {
    return null;
  }
  const normalizedTz = hasExplicitOffset ? `${tzSign}${tzHoursStr}:${tzMinutesStr}` : 'Z';

  const fractional = match[7] !== undefined ? `.${match[7]}` : '';
  const normalized = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}${fractional}${normalizedTz}`;
  const parsed = new Date(normalized);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

/**
 * 读取当前 OceanBase 执行器对应的服务端毫秒精度 UTC 时钟（`UTC_TIMESTAMP(3)`），用于跨节点租约与 TTL 过期判定。
 */
export const queryOceanBaseServerTime = async (
  executor: Kysely<any>,
  contextLabel?: string
): Promise<Date> => {
  const result = await sql<{ now_utc: unknown }>`SELECT UTC_TIMESTAMP(3) AS now_utc`.execute(
    executor
  );
  const raw = result.rows[0]?.now_utc;
  const parsed = parseOceanBaseUtcDate(raw);
  if (parsed !== null) {
    return parsed;
  }
  throw new DbError({
    code: 'DB_OPERATION_FAILED',
    message: `OceanBase UTC_TIMESTAMP(3) returned invalid server time${contextLabel ? ` ${contextLabel}` : ''}: ${String(raw)}`
  });
};

/** 严格判断普通对象（仅匹配 `Object.prototype` 或 `null` 原型，排除数组及 `Date`/`RegExp`/`Buffer` 等内建对象）。 */
export const isOceanBasePlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/**
 * 对齐 Mongoose `minimize: true` 创建语义：递归省略对象属性中的 `undefined` 与空纯对象，
 * 并递归遍历数组（保留数组顺序、长度、空数组 `[]` 与直接作为数组元素的空纯对象 `{}`，
 * 仅裁剪元素对象内部属性），同时完整保留 `Date`/`RegExp`/`Buffer` 等非纯对象叶子值。
 */
export const minimizeOceanBasePlainObjectForCreate = (
  value: unknown
): Record<string, unknown> | undefined => {
  if (!isOceanBasePlainObject(value)) {
    return undefined;
  }
  const minimizeArray = (items: unknown[]): unknown[] =>
    items.map((item) => {
      if (Array.isArray(item)) {
        return minimizeArray(item);
      }
      if (isOceanBasePlainObject(item)) {
        // Mongoose minimize 保留直接位于数组内的空纯对象元素（如 `[{}]`），仅递归省略其内部的空对象属性。
        return minimizeOceanBasePlainObjectForCreate(item) ?? {};
      }
      return item;
    });
  const result: Record<string, unknown> = {};
  // 使用 defineProperty 写入自有可枚举属性，防止 '__proto__' 键篡改结果对象原型并完整保留该键。
  const setOwnProperty = (key: string, entry: unknown): void => {
    Object.defineProperty(result, key, {
      value: entry,
      enumerable: true,
      writable: true,
      configurable: true
    });
  };
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) {
      continue;
    }
    if (Array.isArray(entry)) {
      setOwnProperty(key, minimizeArray(entry));
      continue;
    }
    if (isOceanBasePlainObject(entry)) {
      const nested = minimizeOceanBasePlainObjectForCreate(entry);
      if (nested !== undefined) {
        setOwnProperty(key, nested);
      }
      continue;
    }
    setOwnProperty(key, entry);
  }
  return Object.keys(result).length > 0 ? result : undefined;
};

/** 解析 OceanBase `JSON` 列返回值（兼容 mysql2 返回字符串或已解析对象的双态）。 */
export const parseOceanBaseJsonColumn = (raw: unknown): unknown => {
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return raw;
    }
  }
  return raw;
};

/** 解析 OceanBase 整数列返回值（兼容 mysql2 返回十进制字符串形式的 `INT` / `BIGINT`；超安全整数或含空白脏串原样透传交由 ReadSchema 校验）。 */
export const parseOceanBaseIntegerColumn = (raw: unknown): unknown => {
  if (raw === null || raw === undefined) {
    return raw;
  }
  if (typeof raw === 'number') {
    return Object.is(raw, -0) ? 0 : raw;
  }
  if (typeof raw === 'string' && /^-?\d+$/.test(raw)) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed)) {
      return Object.is(parsed, -0) ? 0 : parsed;
    }
  }
  return raw;
};

/** 解析 OceanBase `TINYINT(1)` 布尔列返回值（仅将 `0`/`1` 归一为布尔值，`null`/`undefined` 与其余值原样透传交由 ReadSchema 校验）。 */
export const parseOceanBaseTinyIntBoolean = (raw: unknown): unknown => {
  if (raw === null || raw === undefined) {
    return raw;
  }
  if (raw === 0) {
    return false;
  }
  if (raw === 1) {
    return true;
  }
  return raw;
};

/**
 * 构造基于数据库服务端 `UTC_TIMESTAMP(3)` 的毫秒精度增/减偏移 SQL 表达式（匹配连接池 `timezone: 'Z'`）。
 * 拆分为 `DAY` / `SECOND` / `MICROSECOND`（并处理微秒→秒→天进位），避免 SeekDB 1.0.1.0 对
 * `INTERVAL > 2_147_483_647 SECOND` 触发 1690 `ER_DATA_OUT_OF_RANGE`，同时保留毫秒/微秒精度。
 */
export const utcTimestampOffsetExpr = (
  offsetMs: number,
  direction: 'add' | 'sub' = 'add'
): RawBuilder<Date> => {
  assertValidTtlMs(offsetMs, { label: 'utcTimestampOffsetExpr offsetMs' });
  const MS_PER_SECOND = 1_000;
  const MS_PER_DAY = 86_400_000;
  let days = Math.floor(offsetMs / MS_PER_DAY);
  const remAfterDays = offsetMs - days * MS_PER_DAY;
  let seconds = Math.floor(remAfterDays / MS_PER_SECOND);
  let microseconds = Math.round((remAfterDays - seconds * MS_PER_SECOND) * 1_000);
  if (microseconds === 1_000_000) {
    microseconds = 0;
    seconds += 1;
  }
  if (seconds === 86_400) {
    seconds = 0;
    days += 1;
  }

  const parts: Array<readonly ['DAY' | 'SECOND' | 'MICROSECOND', number]> = [];
  if (days > 0) parts.push(['DAY', days]);
  if (seconds > 0) parts.push(['SECOND', seconds]);
  if (microseconds > 0) parts.push(['MICROSECOND', microseconds]);

  const fn = direction === 'sub' ? 'DATE_SUB' : 'DATE_ADD';
  let expr = sql<Date>`UTC_TIMESTAMP(3)`;
  for (const [unit, value] of parts) {
    expr = sql<Date>`${sql.raw(fn)}(${expr}, INTERVAL ${value} ${sql.raw(unit)})`;
  }
  return expr;
};

/**
 * 跨多个严格互斥的有序分片流执行受界 K 路归并分页：
 * - 调用方必须保证各 `partitions` 产出的数据集两两互斥（无重复项）且单分片内部按与 `compare` 一致的顺序单调产出；
 * - 每轮按全局比较器选出队首最小项（`compare(a, b) < 0` 排在前面），仅在当前流缓冲耗尽时串行拉取下一批（兼容活跃 `DbSession` 事务）；
 * - 不在内存中记录已跳过前缀（无全程去重集合），内存占用严格有界于 $O(\text{partitions} \times \text{batchSize} + \text{limit})$，不受 `offset` 大小影响。
 */
export const mergeSortedPartitionWindow = async <TPartition, TItem>({
  partitions,
  offset,
  limit,
  batchSize,
  compare,
  fetchBatch
}: {
  partitions: readonly TPartition[];
  offset: number;
  limit: number;
  batchSize: number;
  compare: (a: TItem, b: TItem) => number;
  fetchBatch: (params: {
    partition: TPartition;
    lastItem: TItem | undefined;
    fetchedCount: number;
    limit: number;
  }) => Promise<readonly TItem[]>;
}): Promise<TItem[]> => {
  const safeOffset = Number.isFinite(offset) && offset > 0 ? Math.trunc(offset) : 0;
  const safeLimit = Number.isFinite(limit) ? Math.trunc(limit) : 0;
  if (!Number.isSafeInteger(batchSize) || batchSize <= 0) {
    throw new RangeError(
      `mergeSortedPartitionWindow batchSize must be a positive safe integer, got ${batchSize}`
    );
  }
  if (partitions.length === 0 || safeLimit <= 0) {
    return [];
  }

  const safeBatchSize = batchSize;

  type StreamState = {
    partition: TPartition;
    buffer: readonly TItem[];
    cursor: number;
    lastItem: TItem | undefined;
    fetchedCount: number;
    exhausted: boolean;
  };

  const streams: StreamState[] = partitions.map((partition) => ({
    partition,
    buffer: [],
    cursor: 0,
    lastItem: undefined,
    fetchedCount: 0,
    exhausted: false
  }));

  const refillIfNeeded = async (stream: StreamState): Promise<void> => {
    if (stream.exhausted || stream.cursor < stream.buffer.length) {
      return;
    }
    const nextRows = await fetchBatch({
      partition: stream.partition,
      lastItem: stream.lastItem,
      fetchedCount: stream.fetchedCount,
      limit: safeBatchSize
    });
    stream.buffer = nextRows;
    stream.cursor = 0;
    stream.fetchedCount += nextRows.length;
    if (nextRows.length > 0) {
      stream.lastItem = nextRows[nextRows.length - 1];
    }
    if (nextRows.length < safeBatchSize) {
      stream.exhausted = true;
    }
  };

  const targetCount = safeOffset + safeLimit;
  const collected: TItem[] = [];
  let emittedCount = 0;

  while (emittedCount < targetCount) {
    let bestStream: StreamState | undefined;
    let bestItem: TItem | undefined;

    for (const stream of streams) {
      await refillIfNeeded(stream);
      if (stream.cursor >= stream.buffer.length) {
        continue;
      }
      const candidate = stream.buffer[stream.cursor]!;
      if (bestItem === undefined || compare(candidate, bestItem) < 0) {
        bestItem = candidate;
        bestStream = stream;
      }
    }

    if (bestStream === undefined || bestItem === undefined) {
      break;
    }

    bestStream.cursor += 1;

    if (emittedCount >= safeOffset) {
      collected.push(bestItem);
    }
    emittedCount += 1;
  }

  return collected;
};

/** 解析当前上下文对应的 OceanBase Kysely 执行器（携带 `tx` 时优先走事务连接并忽略只读副本）。 */
export const getOceanBaseExecutor = <TDatabase = Record<string, any>>({
  datasource = 'main',
  tx,
  useReadReplica = false,
  runtime: explicitRuntime
}: {
  datasource?: DbDatasource;
  tx?: DbSession;
  useReadReplica?: boolean;
  runtime?: DbRuntime;
} = {}): Kysely<TDatabase> => {
  const runtime = explicitRuntime ?? getDbRuntime();
  if (runtime.dialect !== 'oceanbase') {
    throw new DbConfigurationError(
      `Cannot resolve OceanBase executor when DbRuntime is configured for dialect "${runtime.dialect}"`
    );
  }
  const nativeTx = unwrapNativeDbSession(tx, { dialect: 'oceanbase', datasource });
  const effectiveDatasource = runtime.resolveEffectiveDatasource(datasource);
  const resolver = runtime.getOceanBaseExecutorResolver();
  return resolver({
    datasource: effectiveDatasource,
    nativeTx,
    // 活跃事务内强制走写库连接，保证读己之写语义，与 MongoRepositoryBase.readOpts 对齐。
    useReadReplica: nativeTx !== undefined ? false : useReadReplica
  }) as Kysely<TDatabase>;
};

/**
 * OceanBase（4.3+ / SeekDB，MySQL 兼容模式）领域仓储抽象基类。
 * 与 `MongoRepositoryBase` 对称继承 `RepositoryBase`：在 `constructor` 中绑定 `DbRuntime` 并校验方言，
 * 统一封装执行器路由、ID 规范化与出口 Zod 校验（单行 Fail-Fast、列表 Warn & Skip）。
 */
export abstract class OceanBaseRepositoryBase<
  TDatabase extends Record<string, any>,
  TTableName extends keyof TDatabase & string,
  TReadSchema extends z.ZodTypeAny
> extends RepositoryBase<TReadSchema, TTableName> {
  constructor({
    tableName,
    readSchema,
    datasource = 'main',
    runtime
  }: {
    tableName: TTableName;
    readSchema: TReadSchema;
    datasource?: DbDatasource;
    runtime?: DbRuntime;
  }) {
    const activeRuntime = runtime ?? getDbRuntime();
    activeRuntime.assertOpen(`initialize OceanBase repository "${tableName}"`);
    if (activeRuntime.dialect !== 'oceanbase') {
      throw new DbConfigurationError(
        `Cannot initialize OceanBase repository "${tableName}" when DbRuntime is configured for dialect "${activeRuntime.dialect}"`
      );
    }
    super({
      runtime: activeRuntime,
      tableName,
      readSchema,
      datasource
    });
  }

  /** 判断传入会话是否指向当前方言与数据源的活跃 OceanBase 事务；非法、已销毁、跨方言或错数据源句柄会抛 `DbConfigurationError`。 */
  protected isInActiveTransaction(tx?: DbSession): boolean {
    return (
      tx !== undefined &&
      unwrapNativeDbSession(tx, { dialect: 'oceanbase', datasource: this.datasource }) !== undefined
    );
  }

  protected db(tx?: DbSession): Kysely<TDatabase> {
    return getOceanBaseExecutor<TDatabase>({
      datasource: this.datasource,
      tx,
      runtime: this.runtime
    });
  }

  /** 获取只读查询执行器：活跃事务内强制走主写事务连接，非事务且开启 `useReadReplica` 时可路由只读副本。 */
  protected readDb({
    tx,
    useReadReplica = false
  }: {
    tx?: DbSession;
    useReadReplica?: boolean;
  } = {}): Kysely<TDatabase> {
    return getOceanBaseExecutor<TDatabase>({
      datasource: this.datasource,
      tx,
      useReadReplica,
      runtime: this.runtime
    });
  }

  /**
   * 读取当前 OceanBase 服务端毫秒精度 UTC 时钟（`UTC_TIMESTAMP(3)`），用于跨节点租约与 TTL 过期判定。
   */
  protected async getServerTime(tx?: DbSession): Promise<Date> {
    return queryOceanBaseServerTime(this.readDb({ tx }), `on "${this.tableName}"`);
  }

  /**
   * 唯一的 OceanBase 写事务入口（先绑定执行器、再按需开启事务）：
   * - 首行调用即通过 `this.db(tx)` 校验运行时未关闭、方言/数据源一致及执行器解析器就绪；
   * - 外传 `tx !== undefined` 时，`executor` 与 `run(...)` 复用本次已绑定的同一事务执行器（全程仅解析一次，杜绝父子写入分裂到不同连接）；
   * - 未传 `tx` 时，早退分支或仅用 `executor` 的单表快路径不开事务，仅在调用 `run(...)` 时校验活跃 Runtime 并开启隐式事务。
   */
  protected prepareWriteTx(tx?: DbSession): {
    executor: Kysely<TDatabase>;
    run: <T>(
      fn: (activeExecutor: Kysely<TDatabase>, activeTx: DbSession) => Promise<T>
    ) => Promise<T>;
  } {
    const boundExecutor = this.db(tx);
    return {
      executor: boundExecutor,
      run: <T>(fn: (activeExecutor: Kysely<TDatabase>, activeTx: DbSession) => Promise<T>) => {
        this.assertRuntimeOpen(`execute OceanBase transaction on "${this.tableName}"`);
        if (tx !== undefined) {
          return fn(boundExecutor, tx);
        }
        if (getConfiguredDbRuntime('oceanbase') !== this.runtime) {
          throw new DbConfigurationError(
            `Cannot open implicit OceanBase transaction for "${this.tableName}" when repository is bound to a non-active DbRuntime`
          );
        }
        return runInTransaction((activeTx) => fn(this.db(activeTx), activeTx), {
          dialect: 'oceanbase',
          datasource: this.datasource
        });
      }
    };
  }

  protected normalizeId(id: string): string {
    return normalizeEntityId(id);
  }

  protected normalizeIds(ids: readonly string[]): string[] {
    return ids.map((id) => normalizeEntityId(id));
  }

  /** 安全规范化合法 24-hex 实体 ID，非法输入返回 `null`。 */
  protected tryNormalizeId(id: string): string | null {
    return isValidEntityId(id) ? normalizeEntityId(id) : null;
  }

  /**
   * 解析可选 24-hex 实体 ID：`undefined` 视为未传（`{ valid: true }`），
   * 其余非合法值（含空串）返回 `{ valid: false }` 供调用方短路空结果。
   */
  protected parseOptionalEntityId(value?: string): { valid: true; id?: string } | { valid: false } {
    if (value === undefined) {
      return { valid: true };
    }
    const normalized = this.tryNormalizeId(value);
    if (normalized === null) {
      return { valid: false };
    }
    return { valid: true, id: normalized };
  }

  /**
   * 先执行 `COUNT(*)` 并在空集、越界或 `OFFSET+LIMIT` 超出安全整数上界时短路，
   * 规避 SeekDB INT64 溢出及多余联表扫描；调用方须先在首行调用 `this.readDb({ tx, useReadReplica })`。
   */
  protected async runPagedCountAndSelect<TRow>({
    countQuery,
    buildPageQuery,
    offset,
    limit,
    defaultLimit = 20,
    maxLimit = PaginationPageSizeLimit
  }: {
    countQuery: () => Promise<{ count: string | number | bigint } | undefined>;
    buildPageQuery: (params: { offset: number; limit: number }) => Promise<TRow[]>;
    offset: number;
    limit: number;
    defaultLimit?: number;
    maxLimit?: number;
  }): Promise<{ rows: TRow[]; total: number }> {
    if (
      !Number.isInteger(defaultLimit) ||
      defaultLimit < 1 ||
      !Number.isInteger(maxLimit) ||
      maxLimit < 1 ||
      defaultLimit > maxLimit
    ) {
      throw new RangeError(
        `runPagedCountAndSelect requires positive integers with defaultLimit <= maxLimit, got defaultLimit=${defaultLimit}, maxLimit=${maxLimit}`
      );
    }

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, { defaultLimit, maxLimit });
    const countRow = await countQuery();
    const rawCount = countRow?.count ?? 0;
    const parsedCount =
      typeof rawCount === 'bigint' ? Number(rawCount) : parseOceanBaseIntegerColumn(rawCount);
    if (typeof parsedCount !== 'number' || !Number.isSafeInteger(parsedCount) || parsedCount < 0) {
      throw new RangeError(
        `runPagedCountAndSelect expected non-negative safe integer count, got ${String(rawCount)}`
      );
    }
    const total = parsedCount;
    if (total === 0 || safeOffset >= total || isQueryOffsetOutOfRange(safeOffset, safeLimit)) {
      return { rows: [], total };
    }

    const rows = await buildPageQuery({ offset: safeOffset, limit: safeLimit });
    return { rows, total };
  }

  /**
   * 捕获 OceanBase `1062` / `ER_DUP_ENTRY` 并复用共享 `withUniqueConflict` 映射为 `DbUniqueConflictError`：
   * 实际表与约束名优先取服务端驱动证据（`driverTarget`），仅驱动未提供时才回退调用方写入目标表与逻辑提示，避免覆盖服务端证据。
   */
  protected override async withUniqueConflict<T>(
    run: () => Promise<T>,
    options?: { table?: string; constraint?: string; message?: string }
  ): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (!isDbUniqueConflictError(error)) {
        throw error;
      }
      const driverTarget = extractOceanBaseDuplicateKeyTarget(error);
      const existingTable = error instanceof DbUniqueConflictError ? error.table : undefined;
      const table = driverTarget?.table ?? options?.table ?? existingTable ?? this.tableName;
      const constraint = driverTarget?.keyName ?? options?.constraint;
      return wrapUniqueConflict({
        table,
        constraint,
        message: options?.message,
        run: () => Promise.reject(error)
      });
    }
  }

  protected isUniqueConflictOnKey({
    error,
    table,
    keyNames
  }: {
    error: unknown;
    table?: keyof TDatabase & string;
    keyNames: readonly string[];
  }): boolean {
    return isOceanBaseUniqueConflictOnKey({ error, table, keyNames });
  }

  protected chunkBatch<T>(
    items: readonly T[],
    chunkSize = DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE
  ): T[][] {
    assertValidOceanBaseChunkSize(chunkSize);
    if (items.length === 0) {
      return [];
    }
    const chunks: T[][] = [];
    for (let index = 0; index < items.length; index += chunkSize) {
      chunks.push(items.slice(index, index + chunkSize));
    }
    return chunks;
  }

  /**
   * 顺序分片批量插入（支持同域 ER 子表 `table` 覆盖与 `INSERT IGNORE` 幂等跳过）：
   * - 首行先调用 `this.db(tx)` 校验运行时与会话方言并绑定唯一执行器；
   * - `rows` 支持惰性工厂函数，确保外方言 `tx` 或非法 `chunkSize` 在行级 Zod 校验与构行前即 fail-closed，
   *   且全程仅解析执行器一次（杜绝首行校验后丢弃执行器）。
   */
  protected insertChunked(params: {
    table?: undefined;
    rows:
      | readonly InsertObject<TDatabase, TTableName>[]
      | (() => readonly InsertObject<TDatabase, TTableName>[]);
    chunkSize?: number;
    ignore?: boolean;
    constraint?: string;
    tx?: DbSession;
  }): Promise<number>;
  protected insertChunked<TInsertTable extends keyof TDatabase & string>(params: {
    table: TInsertTable;
    rows:
      | readonly InsertObject<TDatabase, TInsertTable>[]
      | (() => readonly InsertObject<TDatabase, TInsertTable>[]);
    chunkSize?: number;
    ignore?: boolean;
    constraint?: string;
    tx?: DbSession;
  }): Promise<number>;
  protected async insertChunked<TInsertTable extends keyof TDatabase & string = TTableName>({
    table,
    rows,
    chunkSize = DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
    ignore = false,
    constraint,
    tx
  }: {
    table?: TInsertTable;
    rows:
      | readonly InsertObject<TDatabase, TInsertTable>[]
      | (() => readonly InsertObject<TDatabase, TInsertTable>[]);
    chunkSize?: number;
    ignore?: boolean;
    constraint?: string;
    tx?: DbSession;
  }): Promise<number> {
    const executor = this.db(tx);
    assertValidOceanBaseChunkSize(chunkSize);
    const resolvedRows = typeof rows === 'function' ? rows() : rows;
    if (resolvedRows.length === 0) {
      return 0;
    }

    const targetTable = (table ?? this.tableName) as TInsertTable;
    let totalInserted = 0;
    for (const chunk of this.chunkBatch(resolvedRows, chunkSize)) {
      const result = await this.withUniqueConflict(
        () =>
          (ignore
            ? executor.insertInto(targetTable).ignore().values(chunk)
            : executor.insertInto(targetTable).values(chunk)
          ).executeTakeFirst(),
        {
          table: targetTable,
          ...(constraint !== undefined ? { constraint } : {})
        }
      );
      totalInserted += Number(result?.numInsertedOrUpdatedRows ?? 0n);
    }

    return totalInserted;
  }

  /**
   * 封装 `INSERT ... ON DUPLICATE KEY UPDATE` 原子 upsert（支持主表与同域 ER 子表），
   * 禁止空 `update` 载荷或修改 `_id`。
   */
  protected upsertRow(params: {
    table?: undefined;
    values: InsertObject<TDatabase, TTableName>;
    update:
      | UpdateObject<TDatabase, TTableName, TTableName>
      | ((
          eb: ExpressionBuilder<TDatabase, TTableName>
        ) => UpdateObject<TDatabase, TTableName, TTableName>);
    constraint?: string;
    tx?: DbSession;
  }): Promise<number>;
  protected upsertRow<TUpsertTable extends keyof TDatabase & string>(params: {
    table: TUpsertTable;
    values: InsertObject<TDatabase, TUpsertTable>;
    update:
      | UpdateObject<TDatabase, TUpsertTable, TUpsertTable>
      | ((
          eb: ExpressionBuilder<TDatabase, TUpsertTable>
        ) => UpdateObject<TDatabase, TUpsertTable, TUpsertTable>);
    constraint?: string;
    tx?: DbSession;
  }): Promise<number>;
  protected async upsertRow({
    table,
    values,
    update,
    constraint,
    tx
  }: {
    table?: keyof TDatabase & string;
    values: object;
    update: object | ((eb: any) => object);
    constraint?: string;
    tx?: DbSession;
  }): Promise<number> {
    const executor = this.db(tx);
    const resolvedUpdate =
      typeof update === 'function'
        ? (eb: ExpressionBuilder<TDatabase, keyof TDatabase & string>) => {
            const built = update(eb);
            assertValidUpsertUpdateObject(built);
            return built as UpdateObject<
              TDatabase,
              keyof TDatabase & string,
              keyof TDatabase & string
            >;
          }
        : (assertValidUpsertUpdateObject(update),
          update as UpdateObject<TDatabase, keyof TDatabase & string, keyof TDatabase & string>);

    const targetTable = table ?? this.tableName;
    const result = await this.withUniqueConflict(
      () =>
        executor
          .insertInto(targetTable)
          .values(values as InsertObject<TDatabase, keyof TDatabase & string>)
          .onDuplicateKeyUpdate(resolvedUpdate)
          .executeTakeFirst(),
      {
        table: targetTable,
        ...(constraint !== undefined ? { constraint } : {})
      }
    );

    return Number(result?.numInsertedOrUpdatedRows ?? 0n);
  }

  /**
   * 按 `LIMIT batchSize` 循环执行批量删除，直至单批实际删除行数 `< limit`：
   * - 无外部事务时每批自动提交，避免单笔超长删除事务，失败重试可从剩余行继续；
   * - 外部事务内全部批次复用调用方事务连接，绝不擅自提交、完整保留回滚原子性，同时借助 `LIMIT` 防止 SeekDB 优化器在中低选择性删除上退化为全表扫描；
   * - 传入正安全整数 `maxRows` 时限制累计删除行数（末批收窄至 `remaining + 1` 做精确越界探测）；一旦累计删除行数超过 `maxRows` 即抛出 `DbBoundedDeleteBudgetError`（`code: 'DB_OPERATION_FAILED'`），交由外层事务整体回滚（零部分提交）并由调用方改走事务外分批清理后重试。
   */
  protected async deleteInBoundedBatches({
    batchSize = DEFAULT_OCEANBASE_NON_TX_DELETE_BATCH_SIZE,
    maxRows,
    executeBatch
  }: {
    batchSize?: number;
    maxRows?: number;
    executeBatch: (limit: number) => Promise<{ numDeletedRows?: bigint }>;
  }): Promise<number> {
    if (
      !Number.isInteger(batchSize) ||
      batchSize < 1 ||
      batchSize > MAX_OCEANBASE_DELETE_BATCH_LIMIT
    ) {
      throw new RangeError(
        `deleteInBoundedBatches batchSize must be an integer between 1 and ${MAX_OCEANBASE_DELETE_BATCH_LIMIT}, got ${batchSize}`
      );
    }
    if (maxRows !== undefined && (!Number.isSafeInteger(maxRows) || maxRows < 1)) {
      throw new RangeError(
        `deleteInBoundedBatches maxRows must be a positive safe integer, got ${maxRows}`
      );
    }
    let totalDeleted = 0;
    for (;;) {
      const limit = (() => {
        if (maxRows === undefined) {
          return batchSize;
        }
        const remaining = maxRows - totalDeleted;
        return remaining >= batchSize ? batchSize : remaining + 1;
      })();
      const result = await executeBatch(limit);
      const affected = Number(result.numDeletedRows ?? 0n);
      totalDeleted += affected;
      if (maxRows !== undefined && totalDeleted > maxRows) {
        throw new DbBoundedDeleteBudgetError({
          table: this.tableName,
          maxRows
        });
      }
      if (affected < limit) {
        return totalDeleted;
      }
    }
  }

  /**
   * 按指定排序列（默认 `['_id']`，末尾必须以 `'_id'` 作为唯一决胜副键）分批选页删除，
   * 并在 `DELETE` 语句上强制复用同一作用域谓词 `applyScope`
   * （对齐 `MongoRepositoryBase.deleteManyPage`，防止选页与删除之间并发改绑导致按旧 `_id` 误删）。
   * 单批 `_id IN (...)` 默认按 `400` 切分，为外层 `applyScope` 预留绑定参数预算（<= 1,500）。
   */
  protected async deleteManyPage({
    limit,
    applyScope,
    orderByColumns,
    idChunkSize = DEFAULT_OCEANBASE_DELETE_ID_CHUNK_SIZE,
    tx
  }: {
    limit: number;
    applyScope: (eb: ExpressionBuilder<TDatabase, TTableName>) => Expression<SqlBool>;
    orderByColumns?: readonly (keyof TDatabase[TTableName] & string)[];
    idChunkSize?: number;
    tx?: DbSession;
  }): Promise<number> {
    const executor = this.db(tx);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_OCEANBASE_DELETE_BATCH_LIMIT) {
      throw new RangeError('Invalid deletion page size');
    }
    assertValidOceanBaseChunkSize(idChunkSize);

    const resolvedOrderBy = orderByColumns ?? ['_id'];
    if (resolvedOrderBy.length === 0) {
      throw new RangeError('deleteManyPage orderByColumns must not be empty');
    }
    const validatedOrderByCols = resolvedOrderBy.map((col) => {
      const valid = assertOceanBaseIdentifier(col, 'deleteManyPage orderBy column');
      if (valid.includes('.')) {
        throw new RangeError(
          `deleteManyPage orderBy column must be an unqualified column name, got "${col}"`
        );
      }
      return valid;
    });
    if (validatedOrderByCols.at(-1) !== '_id') {
      throw new RangeError(
        'deleteManyPage orderByColumns must end with "_id" as the unique tie-breaker'
      );
    }

    const tableRef = sql.table(this.tableName);
    const scopeExpr = applyScope(expressionBuilder<TDatabase, TTableName>());
    const orderBySql = sql.join(validatedOrderByCols.map((col) => sql`${sql.ref(col)} ASC`));

    for (let attempt = 0; attempt < MAX_DELETE_PAGE_ZERO_ROW_RETRIES; attempt += 1) {
      const selectRes = await sql<{ _id: string }>`
        SELECT ${sql.ref('_id')} AS _id
        FROM ${tableRef}
        WHERE ${scopeExpr}
        ORDER BY ${orderBySql}
        LIMIT ${limit}
      `.execute(executor);
      if (selectRes.rows.length === 0) {
        return 0;
      }

      let deleted = 0;
      for (const idChunk of this.chunkBatch(
        selectRes.rows.map((row) => row._id),
        idChunkSize
      )) {
        const deleteRes = await sql`
          DELETE FROM ${tableRef}
          WHERE ${scopeExpr}
            AND ${sql.ref('_id')} IN (${sql.join(idChunk)})
        `.execute(executor);
        deleted += Number(deleteRes.numAffectedRows ?? 0n);
      }
      if (deleted > 0) {
        return deleted;
      }
    }
    throw new DbTransactionConflictError(
      undefined,
      `deleteManyPage exhausted ${MAX_DELETE_PAGE_ZERO_ROW_RETRIES} zero-row retries on table "${this.tableName}"`
    );
  }

  /**
   * 仅用于无外层事务（`tx === undefined`）的全范围删除：循环复用 `deleteManyPage` 按有界批次物理删除，
   * 避免单条无 `LIMIT` 的 `DELETE` 锁住大范围记录或放大单笔隐式事务日志。
   */
  protected async deleteAllPages({
    applyScope,
    orderByColumns,
    batchSize = DEFAULT_OCEANBASE_DELETE_BATCH_SIZE,
    idChunkSize = DEFAULT_OCEANBASE_DELETE_ID_CHUNK_SIZE
  }: {
    applyScope: (eb: ExpressionBuilder<TDatabase, TTableName>) => Expression<SqlBool>;
    orderByColumns?: readonly (keyof TDatabase[TTableName] & string)[];
    batchSize?: number;
    idChunkSize?: number;
  }): Promise<number> {
    let deletedTotal = 0;
    while (true) {
      // deleteManyPage 首行执行 this.db(undefined) 并校验 batchSize / idChunkSize / orderByColumns，确保先于任何参数错误拒绝已关闭运行时。
      const deleted = await this.deleteManyPage({
        limit: batchSize,
        applyScope,
        orderByColumns,
        idChunkSize
      });
      if (deleted === 0) {
        return deletedTotal;
      }
      deletedTotal += deleted;
    }
  }

  /**
   * 在活跃事务内执行 `SELECT ... FOR UPDATE [SKIP LOCKED]` 悲观行锁查询。
   * 注意：OceanBase（CE 5.0+）会将 `LIMIT` 下推到扫描算子，导致多行扫描带 `LIMIT 1` 时
   * 遇首行被锁即返回空集；多行队列抢占请使用 `claimOneWithSkipLocked`（候选窗 + 单行主键锁）。
   */
  protected async selectForUpdate<TRow>({
    tx,
    limit,
    skipLocked = true,
    buildQuery
  }: {
    tx: DbSession;
    limit?: number;
    skipLocked?: boolean;
    buildQuery: (
      db: Kysely<TDatabase>
    ) => SelectQueryBuilder<TDatabase, keyof TDatabase & string, TRow>;
  }): Promise<TRow[]> {
    if (tx === undefined) {
      throw new DbConfigurationError(
        `selectForUpdate on "${this.tableName}" requires an active DbSession transaction`
      );
    }
    const executor = this.db(tx);
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      throw new RangeError(`selectForUpdate limit must be a positive integer, got ${limit}`);
    }
    if (limit !== undefined) {
      return (
        skipLocked
          ? buildQuery(executor).forUpdate().skipLocked().limit(limit)
          : buildQuery(executor).forUpdate().limit(limit)
      ).execute();
    }
    return (
      skipLocked ? buildQuery(executor).forUpdate().skipLocked() : buildQuery(executor).forUpdate()
    ).execute();
  }

  /**
   * 原子抢占单行任务/租约（OceanBase 安全的「候选窗 + 主键 `FOR UPDATE SKIP LOCKED`」）：
   * - 先在事务执行器中读取有界候选主键窗，避免 `OceanBase` 将 `LIMIT 1` 下推到扫描算子引起误返回空集；
   * - 再逐候选按主键执行单行 `FOR UPDATE SKIP LOCKED` 复验并加锁，跳过并发已锁/已抢占行后在锁内执行 `onClaimed`；
   * - 携带 `tx` 时复用现有事务；未传 `tx` 时自动开启 OceanBase 事务。
   */
  protected async claimOneWithSkipLocked<TKey, TRow, TResult>({
    tx,
    windowSize = DEFAULT_OCEANBASE_CLAIM_WINDOW_SIZE,
    maxWindows = DEFAULT_OCEANBASE_MAX_CLAIM_WINDOWS,
    listCandidates,
    lockCandidate,
    onClaimed
  }: {
    tx?: DbSession;
    windowSize?: number;
    maxWindows?: number;
    listCandidates: (params: {
      db: Kysely<TDatabase>;
      limit: number;
      cursor?: TKey;
    }) => Promise<readonly TKey[]>;
    lockCandidate: (
      db: Kysely<TDatabase>,
      candidateKey: TKey
    ) => SelectQueryBuilder<TDatabase, keyof TDatabase & string, TRow>;
    onClaimed: (row: TRow, activeTx: DbSession) => Promise<TResult>;
  }): Promise<TResult | null> {
    let initialExecutor: Kysely<TDatabase> | undefined;
    if (tx !== undefined) {
      initialExecutor = this.db(tx);
    } else {
      this.assertRuntimeOpen(`claimOneWithSkipLocked on "${this.tableName}"`);
      if (getConfiguredDbRuntime('oceanbase') !== this.runtime) {
        throw new DbConfigurationError(
          `Cannot open implicit OceanBase transaction for "${this.tableName}" when repository is bound to a non-active DbRuntime`
        );
      }
    }

    if (!Number.isInteger(windowSize) || windowSize < 1) {
      throw new RangeError(
        `claimOneWithSkipLocked windowSize must be a positive integer, got ${windowSize}`
      );
    }
    if (!Number.isInteger(maxWindows) || maxWindows < 1) {
      throw new RangeError(
        `claimOneWithSkipLocked maxWindows must be a positive integer, got ${maxWindows}`
      );
    }

    const executeClaim = async (
      activeTx: DbSession,
      boundExecutor?: Kysely<TDatabase>
    ): Promise<TResult | null> => {
      const executor = boundExecutor ?? this.db(activeTx);
      let cursor: TKey | undefined;

      for (let windowIndex = 0; windowIndex < maxWindows; windowIndex += 1) {
        const candidates = await listCandidates({
          db: executor,
          limit: windowSize,
          ...(cursor !== undefined ? { cursor } : {})
        });
        if (candidates.length === 0) {
          return null;
        }

        for (const candidateKey of candidates) {
          const lockedRows = await this.selectForUpdate({
            tx: activeTx,
            skipLocked: true,
            buildQuery: (db) => lockCandidate(db, candidateKey)
          });
          const candidate = lockedRows[0];
          if (candidate !== undefined) {
            return onClaimed(candidate, activeTx);
          }
        }

        if (candidates.length < windowSize) {
          return null;
        }
        const nextCursor = candidates[candidates.length - 1];
        if (nextCursor === undefined || isSameClaimCursor(cursor, nextCursor)) {
          return null;
        }
        cursor = nextCursor;
      }

      return null;
    };

    if (tx !== undefined) {
      return executeClaim(tx, initialExecutor);
    }

    return runInTransaction((activeTx) => executeClaim(activeTx), {
      dialect: 'oceanbase',
      datasource: this.datasource
    });
  }
}
