import {
  sql,
  type ExpressionBuilder,
  type InsertObject,
  type Kysely,
  type RawBuilder,
  type SelectQueryBuilder,
  type SqlBool,
  type UpdateObject
} from 'kysely';
import type z from 'zod';
import { isValidEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { RepositoryBase } from '../base';
import {
  DbConfigurationError,
  DbError,
  DbUniqueConflictError,
  isDbUniqueConflictError,
  withUniqueConflict as wrapUniqueConflict
} from '../errors';
import { getConfiguredDbRuntime, getDbRuntime, type DbRuntime } from '../runtime';
import { runInTransaction, unwrapNativeDbSession } from '../transaction';
import type { DbDatasource, DbSession } from '../types';

export const DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE = 500;
export const MAX_OCEANBASE_INSERT_CHUNK_SIZE = 5_000;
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
 * 规避会话开启 `NO_BACKSLASH_ESCAPES` 时字符串参数反斜杠翻倍导致的漏匹配，同时兼容前缀索引范围扫描。
 */
export const sqlOceanBaseUtf8Bin = (value: string): RawBuilder<string> =>
  sql<string>`CONVERT(${Buffer.from(value, 'utf8')} USING utf8mb4) COLLATE utf8mb4_bin`;

/**
 * 将 UTF-8 字符串按字节绑定并转为 `BINARY`，用于逐字节精确比较（区分尾部空格且免疫 `NO_BACKSLASH_ESCAPES` 反斜杠翻倍）。
 */
export const sqlOceanBaseBinary = (value: string): RawBuilder<Buffer> =>
  sql<Buffer>`CAST(${Buffer.from(value, 'utf8')} AS BINARY)`;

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

const assertOceanBaseIdentifier = (column: string, contextLabel: string): string => {
  const trimmed = column.trim();
  if (!OCEANBASE_IDENTIFIER_PATTERN.test(trimmed)) {
    throw new RangeError(
      `OceanBase SQL ${contextLabel} must be a valid identifier ("col" or "table.col"), got "${column}"`
    );
  }
  return trimmed;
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
 * 将模式串按 UTF-8 字节以 `Buffer` 绑定并经 `CONVERT(? USING utf8mb4) COLLATE utf8mb4_bin` 还原：
 * - `mysql2` 文本协议将 `Buffer` 序列化为十六进制字面量 `X'...'`，零反斜杠字符，避免开启 `NO_BACKSLASH_ESCAPES` 时单反斜杠被翻倍为 `\\` 误匹配另一条记录；
 * - SeekDB 优化器可将常量 `CONVERT(X'...' USING utf8mb4) COLLATE utf8mb4_bin` 折叠为前缀索引 `TABLE RANGE SCAN`。
 * 调用方需先使用 `escapeOceanBaseLikePattern` 转义字面量片段后再拼接通配符（如 `${escapeOceanBaseLikePattern(prefix)}%`）。
 */
export const sqlLikeWithEscape = (
  column: string | RawBuilder<unknown>,
  pattern: string
): RawBuilder<SqlBool> => {
  const lhs =
    typeof column === 'string' ? sql.ref(assertOceanBaseIdentifier(column, 'LIKE column')) : column;
  const patternBytes = Buffer.from(pattern, 'utf8');
  return sql<SqlBool>`${lhs} LIKE CONVERT(${patternBytes} USING utf8mb4) COLLATE utf8mb4_bin ESCAPE '!'`;
};

const OCEANBASE_REGEX_META_RE = /[\\^$.*+?()[\]{}|]/g;
const escapeOceanBaseRegexMeta = (value: string): string =>
  value.replace(OCEANBASE_REGEX_META_RE, '\\$&');

let unicodeSimpleCaseFoldClassMapCache: Map<number, string> | undefined;

/**
 * 惰性构建 Unicode Planes 0–1 的 Simple Case Folding 等价类字符集映射（进程级单例）。
 *
 * - 扫描 `0x0041..0x1FFFF`（跳过 UTF-16 代理项 `0xD800..0xDFFF`），仅以单码点 `toLowerCase()`/`toUpperCase()` 结果建边，
 *   并用 `RegExp('^...$', 'iu')` 二次核验，排除土耳其语 `İ`/`ı` 这类非 Simple Case Folding 映射；
 * - 通过 Union-Find 合并多成员等价类（如 `A`/`a` → `[Aa]`、`Σ`/`σ`/`ς` → `[Σςσ]`、`ß`/`ẞ` → `[ßẞ]`、
 *   `S`/`s`/`ſ` → `[Ssſ]`、`K`/`k`/`K` → `[KkK]`、`µ`/`Μ`/`μ` → `[µΜμ]`、`Å`/`å`/`Å` → `[ÅåÅ]`、`Ａ`/`ａ` → `[Ａａ]`）；
 * - 宽度、假名与圈号字符（如 `1`/`１`/`①`、`カ`/`か`/`ｶ`）以及 `İ`/`ı` 保持单字符字面量，不扩大匹配范围。
 */
const getUnicodeSimpleCaseFoldClassMap = (): Map<number, string> => {
  if (unicodeSimpleCaseFoldClassMapCache !== undefined) {
    return unicodeSimpleCaseFoldClassMapCache;
  }

  const parent = new Map<number, number>();
  const find = (node: number): number => {
    let root = node;
    while (parent.get(root) !== root) {
      root = parent.get(root)!;
    }
    let current = node;
    while (parent.get(current) !== root) {
      const next = parent.get(current)!;
      parent.set(current, root);
      current = next;
    }
    return root;
  };
  const union = (left: number, right: number): void => {
    if (!parent.has(left)) {
      parent.set(left, left);
    }
    if (!parent.has(right)) {
      parent.set(right, right);
    }
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot !== rightRoot) {
      parent.set(leftRoot, rightRoot);
    }
  };

  for (let cp = 0x0041; cp <= 0x1ffff; cp += 1) {
    if (cp >= 0xd800 && cp <= 0xdfff) {
      continue;
    }
    const ch = String.fromCodePoint(cp);
    const lower = ch.toLowerCase();
    const upper = ch.toUpperCase();
    if (lower === ch && upper === ch) {
      continue;
    }
    const foldCheck = new RegExp(`^${escapeOceanBaseRegexMeta(ch)}$`, 'iu');
    for (const variant of [lower, upper]) {
      if (variant === ch) {
        continue;
      }
      const variantCp = variant.codePointAt(0);
      if (variantCp === undefined || String.fromCodePoint(variantCp) !== variant) {
        continue;
      }
      if (foldCheck.test(variant)) {
        union(cp, variantCp);
      }
    }
  }

  const groups = new Map<number, number[]>();
  for (const cp of parent.keys()) {
    const root = find(cp);
    const members = groups.get(root);
    if (members !== undefined) {
      members.push(cp);
    } else {
      groups.set(root, [cp]);
    }
  }

  const classMap = new Map<number, string>();
  for (const members of groups.values()) {
    if (members.length < 2) {
      continue;
    }
    members.sort((a, b) => a - b);
    const charClass = `[${members.map((codePoint) => String.fromCodePoint(codePoint)).join('')}]`;
    for (const codePoint of members) {
      classMap.set(codePoint, charClass);
    }
  }

  unicodeSimpleCaseFoldClassMapCache = classMap;
  return classMap;
};

/**
 * 构造兼容 OceanBase CE 4.3+ / SeekDB 的忽略大小写字面量子串匹配条件（等价 MongoDB 转义字面量 `new RegExp(escaped, 'i')`）。
 *
 * - 不依赖 OceanBase CE 4.3.3 未注册且在 SeekDB 中会折叠全半角/假名/圈号的 `utf8mb4_0900_as_ci`；
 * - 统一使用 `REGEXP_LIKE(lhs, CONVERT(X'...' USING utf8mb4) COLLATE utf8mb4_bin, 'c')`：
 *   显式 `utf8mb4_bin` + `'c'` 消除会话 `utf8mb4_general_ci` 引发的 `ERROR 1267` 与组合字符 `i\u0307` 对 `İ` 的误匹配，
 *   并通过 `Buffer` 十六进制绑定免疫 `NO_BACKSLASH_ESCAPES` 下的反斜杠翻倍；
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
  if (literal.length === 0) {
    return sql<SqlBool>`${lhs} IS NOT NULL`;
  }

  const foldMap = getUnicodeSimpleCaseFoldClassMap();
  let pattern = '';
  for (const ch of literal) {
    const cp = ch.codePointAt(0);
    if (cp === 0) {
      pattern += '\\x00';
    } else if (cp !== undefined && foldMap.has(cp)) {
      pattern += foldMap.get(cp)!;
    } else {
      pattern += escapeOceanBaseRegexMeta(ch);
    }
  }

  const patternBytes = Buffer.from(pattern, 'utf8');
  return sql<SqlBool>`REGEXP_LIKE(${lhs}, CONVERT(${patternBytes} USING utf8mb4) COLLATE utf8mb4_bin, 'c')`;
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
    const executor = this.readDb({ tx });
    const result = await sql<{
      now_utc: Date | string;
    }>`SELECT UTC_TIMESTAMP(3) AS now_utc`.execute(executor);
    const raw = result.rows[0]?.now_utc;
    if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
      return raw;
    }
    if (typeof raw === 'string') {
      // mysql2 在 timezone='Z' 下通常返回 Date；若驱动或测试桩返回无时区后缀的 UTC 时间串，显式按 Z 解析。
      const iso = raw.includes('T') ? raw : raw.replace(' ', 'T');
      const normalized = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(iso) ? iso : `${iso}Z`;
      const parsed = new Date(normalized);
      if (!Number.isNaN(parsed.getTime())) {
        return parsed;
      }
    }
    throw new DbError({
      code: 'DB_OPERATION_FAILED',
      message: `OceanBase UTC_TIMESTAMP(3) returned invalid server time on "${this.tableName}": ${String(raw)}`
    });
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
   * 顺序分片批量插入（支持同域 ER 子表 `table` 覆盖与 `INSERT IGNORE` 幂等跳过），
   * 空数组仍在首行校验 `tx` 与 `chunkSize` 防止跨库/跨方言调用逃逸。
   */
  protected insertChunked(params: {
    table?: undefined;
    rows: readonly InsertObject<TDatabase, TTableName>[];
    chunkSize?: number;
    ignore?: boolean;
    constraint?: string;
    tx?: DbSession;
  }): Promise<number>;
  protected insertChunked<TInsertTable extends keyof TDatabase & string>(params: {
    table: TInsertTable;
    rows: readonly InsertObject<TDatabase, TInsertTable>[];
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
    rows: readonly InsertObject<TDatabase, TInsertTable>[];
    chunkSize?: number;
    ignore?: boolean;
    constraint?: string;
    tx?: DbSession;
  }): Promise<number> {
    const executor = this.db(tx);
    assertValidOceanBaseChunkSize(chunkSize);
    if (rows.length === 0) {
      return 0;
    }

    const targetTable = (table ?? this.tableName) as TInsertTable;
    let totalInserted = 0;
    for (const chunk of this.chunkBatch(rows, chunkSize)) {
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
