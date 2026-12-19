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
import { replaceRegChars } from '@fastgpt/global/common/string/tools';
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

/**
 * SQL 字节级精确相等比较（规避 `utf8mb4_bin` 在 PAD SPACE 规则下忽略尾随空格）。
 * 业务侧仍需配合索引列或哈希列候选等值条件以确保命中索引。
 */
export const sqlOceanBaseBinaryEquals = (column: string, value: string): RawBuilder<SqlBool> => {
  const validColumn = assertOceanBaseIdentifier(column, 'binary comparison');
  return sql<SqlBool>`CAST(${sql.ref(validColumn)} AS BINARY) = CAST(${value} AS BINARY)`;
};

/**
 * SQL 字节级精确不等比较（规避 `utf8mb4_bin` 在 PAD SPACE 规则下忽略尾随空格）。
 */
export const sqlOceanBaseBinaryNotEquals = (column: string, value: string): RawBuilder<SqlBool> => {
  const validColumn = assertOceanBaseIdentifier(column, 'binary comparison');
  return sql<SqlBool>`CAST(${sql.ref(validColumn)} AS BINARY) != CAST(${value} AS BINARY)`;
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
 * Unicode 14.0.0 Simple Case Folding（`CaseFolding.txt` 仅 `C` + `S` 状态）静态等价类表。
 *
 * 与 MongoDB 8.x 内置 PCRE2 `/i` 的 Unicode 14.0.0 大小写折合语义精确对齐，
 * 避免依赖运行期 Node.js 的 ICU Unicode 版本（例如避免将 Unicode 16/17 新增折叠的
 * `ɤ`/`Ɤ`（U+0264/U+A7CB）、`Ᲊ`/`ᲊ`（U+1C89/U+1C8A）误折合）。
 * 全表共 1,424 个等价类 / 2,878 个码点，均不含正则字符类元字符（`]`、`\`、`-`、`^`、`[`）。
 */

/** 多成员等价类（3–4 个升序码点），共 27 组。 */
const MULTI_MEMBER_CLASSES: readonly (readonly number[])[] = [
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

/** 交替相邻成对区间 `[start, count]`：`(start + 2k, start + 2k + 1)`，共 37 段。 */
const ALTERNATING_PAIR_RANGES: readonly (readonly [number, number])[] = [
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

/** 平行偏移成对区间 `[start, count, delta]`：`(start + k, start + k + delta)`，共 62 段。 */
const PARALLEL_PAIR_RANGES: readonly (readonly [number, number, number])[] = [
  [0x0041, 10, 32],
  [0x004c, 7, 32],
  [0x0054, 7, 32],
  [0x00c0, 5, 32],
  [0x00c6, 17, 32],
  [0x00d8, 7, 32],
  [0x0189, 2, 205],
  [0x01b1, 2, 217],
  [0x023f, 2, 10815],
  [0x037b, 3, 130],
  [0x0388, 3, 37],
  [0x038e, 2, 63],
  [0x0393, 2, 32],
  [0x0396, 2, 32],
  [0x039d, 3, 32],
  [0x03a4, 2, 32],
  [0x03a7, 2, 32],
  [0x03aa, 2, 32],
  [0x0400, 16, 80],
  [0x0410, 2, 32],
  [0x0415, 9, 32],
  [0x041f, 2, 32],
  [0x0423, 7, 32],
  [0x042b, 5, 32],
  [0x0531, 38, 48],
  [0x10a0, 38, 7264],
  [0x10d0, 43, 3008],
  [0x10fd, 3, 3008],
  [0x13a0, 80, 38864],
  [0x13f0, 6, 8],
  [0x1f00, 8, 8],
  [0x1f10, 6, 8],
  [0x1f20, 8, 8],
  [0x1f30, 8, 8],
  [0x1f40, 6, 8],
  [0x1f60, 8, 8],
  [0x1f70, 2, 74],
  [0x1f72, 4, 86],
  [0x1f76, 2, 100],
  [0x1f78, 2, 128],
  [0x1f7a, 2, 112],
  [0x1f7c, 2, 126],
  [0x1f80, 8, 8],
  [0x1f90, 8, 8],
  [0x1fa0, 8, 8],
  [0x1fb0, 2, 8],
  [0x1fd0, 2, 8],
  [0x1fe0, 2, 8],
  [0x2160, 16, 16],
  [0x24b6, 26, 26],
  [0x2c00, 48, 48],
  [0xff21, 26, 32],
  [0x10400, 40, 40],
  [0x104b0, 36, 40],
  [0x10570, 11, 39],
  [0x1057c, 15, 39],
  [0x1058c, 7, 39],
  [0x10594, 2, 39],
  [0x10c80, 51, 64],
  [0x118a0, 32, 32],
  [0x16e40, 32, 32],
  [0x1e900, 34, 34]
];

/** 孤立二元等价对 `[a, b]`，共 92 对。 */
const SINGLE_PAIRS: readonly (readonly [number, number])[] = [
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

let foldClassMapCache: ReadonlyMap<number, string> | undefined;

/**
 * 惰性构建并缓存码点到升序正则等价字符类 `[...]` 的映射表。
 * 映射结果仅由上方 Unicode 14.0.0 静态表决定，与宿主 Node.js Unicode 版本无关。
 */
const getUnicode14SimpleCaseFoldClassMap = (): ReadonlyMap<number, string> => {
  if (foldClassMapCache !== undefined) {
    return foldClassMapCache;
  }

  const map = new Map<number, string>();
  const registerClass = (members: readonly number[]): void => {
    const charClass = `[${members.map((cp) => String.fromCodePoint(cp)).join('')}]`;
    for (const cp of members) {
      map.set(cp, charClass);
    }
  };

  for (const members of MULTI_MEMBER_CLASSES) {
    registerClass(members);
  }
  for (const [start, count] of ALTERNATING_PAIR_RANGES) {
    for (let k = 0; k < count; k += 1) {
      const a = start + k * 2;
      registerClass([a, a + 1]);
    }
  }
  for (const [start, count, delta] of PARALLEL_PAIR_RANGES) {
    for (let k = 0; k < count; k += 1) {
      const a = start + k;
      registerClass([a, a + delta]);
    }
  }
  for (const [a, b] of SINGLE_PAIRS) {
    registerClass([a, b]);
  }

  foldClassMapCache = map;
  return map;
};

/**
 * 构造显式带非反斜杠 `ESCAPE '!'` 的 OceanBase `LIKE` 条件表达式（支持列名字符串或自定义 Kysely `RawBuilder` 左侧表达式）。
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

/**
 * 构造兼容 OceanBase 4.3.3+ 与 SeekDB 的大小写不敏感子串匹配表达式（仅依赖通用排序规则 `utf8mb4_bin` 与 `REGEXP_LIKE(..., 'c')`）。
 *
 * - 不依赖 4.3.4 才引入的 `utf8mb4_0900_as_ci`，避免 4.3.3 报 `OB_ERR_UNKNOWN_COLLATION`；
 * - 使用静态 Unicode 14.0.0 Simple Case Folding（`CaseFolding.txt` 仅 `C` + `S`）字符类 + `'c'` 区分大小写二进制正则，
 *   复用 `@fastgpt/global/common/string/tools` 的 `replaceRegChars` 转义非折叠字符，免疫会话 `collation_connection`、
 *   `NO_BACKSLASH_ESCAPES` 及宿主 Node.js Unicode 版本差异，并与 MongoDB 8.x PCRE2 `$regex /i` 对齐；
 * - 拒绝真实 NUL 字节（`\u0000`）以对齐 MongoDB `$regex` 校验语义；字面量 `\0`（两字符）仍按 `\\0` 正常匹配；
 * - 空字面量退化为 `IS NOT NULL`，避免空正则报错并与 MongoDB `new RegExp('', 'i')` 对齐。
 */
export const sqlCaseInsensitiveContains = (
  column: string | RawBuilder<unknown>,
  literal: string
): RawBuilder<SqlBool> => {
  const lhs =
    typeof column === 'string'
      ? sql.ref(assertOceanBaseIdentifier(column, 'REGEXP_LIKE column'))
      : column;
  if (literal.includes('\0')) {
    throw new RangeError('OceanBase REGEXP_LIKE literal must not contain NUL byte (\\u0000)');
  }
  if (literal.length === 0) {
    return sql<SqlBool>`${lhs} IS NOT NULL`;
  }

  const foldMap = getUnicode14SimpleCaseFoldClassMap();
  let pattern = '';
  for (const ch of literal) {
    const foldedClass = foldMap.get(ch.codePointAt(0)!);
    pattern += foldedClass !== undefined ? foldedClass : replaceRegChars(ch);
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
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) {
      continue;
    }
    if (Array.isArray(entry)) {
      result[key] = minimizeArray(entry);
      continue;
    }
    if (isOceanBasePlainObject(entry)) {
      const nested = minimizeOceanBasePlainObjectForCreate(entry);
      if (nested !== undefined) {
        result[key] = nested;
      }
      continue;
    }
    result[key] = entry;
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
