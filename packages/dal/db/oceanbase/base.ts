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

/**
 * 将 JSON 文本按 UTF-8 字节绑定（`mysql2` 文本协议输出十六进制字面量 `X'...'`）并显式转为 `utf8mb4` 后 `CAST AS JSON`，
 * 规避会话开启 `NO_BACKSLASH_ESCAPES` 时引号转义反斜杠触发 `ERROR 3140 Invalid JSON text`。
 */
export const sqlOceanBaseJsonLiteral = (jsonText: string): RawBuilder<string> =>
  sql<string>`CAST(CONVERT(${Buffer.from(jsonText, 'utf8')} USING utf8mb4) AS JSON)`;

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
const FIXED_OFFSET_TIMEZONE_RE = /^([+-])(\d{2})(?::?(\d{2}))?$/;
const UTC_ALIAS_TIMEZONES_LOWER = new Set(['z', 'utc', 'gmt', 'etc/utc', 'etc/gmt']);
const DAY_SECONDS = 24 * 60 * 60;
const DST_SCAN_STEP_SECONDS = 14 * DAY_SECONDS;
const MAX_DST_SCAN_YEARS = 25;
// OceanBase DATETIME(3) 合法范围：1000-01-01 00:00:00.000 至 9999-12-31 23:59:59.999。
const MIN_DATETIME_UTC_SEC = Date.UTC(1000, 0, 1) / 1000;
const MAX_DATETIME_UTC_SEC = Date.UTC(9999, 11, 31, 23, 59, 59) / 1000;

/** 解析后的 OceanBase 时区规格（固定偏移直接走算术偏移，IANA 时区按活跃年份有界探测切换点）。 */
export type OceanBaseTimezoneSpec =
  | { kind: 'fixed'; canonicalTimezone: string; offsetSeconds: number }
  | { kind: 'iana'; canonicalTimezone: string; formatter: Intl.DateTimeFormat };

/** IANA/固定偏移时区按局部自然年切分后的 OceanBase 查询分块。 */
export type OceanBaseTimezoneChunk = {
  lowerBound: Date;
  upperBound: Date | null;
  buildLocalDatetimeSql: (column: string | RawBuilder<unknown>) => RawBuilder<unknown>;
};

const parseFixedOffsetTimezone = (
  timezone: string
): { canonicalTimezone: string; offsetSeconds: number } | null => {
  const match = timezone.match(FIXED_OFFSET_TIMEZONE_RE);
  if (match === null) {
    return null;
  }
  const sign = match[1] === '-' ? -1 : 1;
  const hours = Number(match[2]);
  const minutes = match[3] !== undefined ? Number(match[3]) : 0;
  if (hours > 23 || minutes > 59) {
    throw new DbConfigurationError(
      `Invalid or out-of-range timezone offset "${timezone}" for OceanBase`
    );
  }
  const offsetSeconds = sign * (hours * 3600 + minutes * 60) || 0;
  const canonicalTimezone =
    offsetSeconds === 0
      ? '+00:00'
      : `${sign < 0 ? '-' : '+'}${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
  return { canonicalTimezone, offsetSeconds };
};

/**
 * 校验并解析 OceanBase 时区字符串（不依赖服务端 `mysql.time_zone_name` 表）：
 * - 空白串、非法 IANA 名称与越界固定偏移（如 `+25:00`、`+08:60`）统一 fail-closed 抛 `DbConfigurationError`；
 * - UTC 别名（`Z`/`UTC`/`GMT`/`Etc/UTC`/`Etc/GMT`，忽略大小写）归一化为 `{ kind: 'fixed', canonicalTimezone: 'UTC', offsetSeconds: 0 }`；
 * - 固定偏移（`±HH` / `±HHMM` / `±HH:MM`）归一化为 `{ kind: 'fixed', ... }`（`+00:00`/`-00:00` 归零）；
 * - 其余合法 IANA 时区经 `Intl.DateTimeFormat` 归一化标准拼写并缓存 `formatter`。
 */
export const parseOceanBaseTimezoneSpec = (timezone: string): OceanBaseTimezoneSpec => {
  const trimmed = timezone.trim();
  if (trimmed.length === 0) {
    throw new DbConfigurationError('Timezone must be a non-empty string for OceanBase');
  }
  if (UTC_ALIAS_TIMEZONES_LOWER.has(trimmed.toLowerCase())) {
    return { kind: 'fixed', canonicalTimezone: 'UTC', offsetSeconds: 0 };
  }
  const fixed = parseFixedOffsetTimezone(trimmed);
  if (fixed !== null) {
    return { kind: 'fixed', ...fixed };
  }

  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: trimmed,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23'
    });
  } catch (error) {
    throw new DbConfigurationError(`Invalid or unsupported timezone "${timezone}" for OceanBase`, {
      cause: error
    });
  }

  const canonical = formatter.resolvedOptions().timeZone;
  if (UTC_ALIAS_TIMEZONES_LOWER.has(canonical.toLowerCase())) {
    return { kind: 'fixed', canonicalTimezone: 'UTC', offsetSeconds: 0 };
  }
  const canonicalFixed = parseFixedOffsetTimezone(canonical);
  if (canonicalFixed !== null) {
    return { kind: 'fixed', ...canonicalFixed };
  }
  return { kind: 'iana', canonicalTimezone: canonical, formatter };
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

type TimezoneOffsetTransition = {
  boundary: Date;
  offsetSeconds: number;
};

const getLocalYearAt = (formatter: Intl.DateTimeFormat, utcSeconds: number): number => {
  const parts = formatter.formatToParts(new Date(utcSeconds * 1000));
  for (const part of parts) {
    if (part.type === 'year') {
      return Number(part.value);
    }
  }
  return new Date(utcSeconds * 1000).getUTCFullYear();
};

const getUtcOffsetSecondsAt = (formatter: Intl.DateTimeFormat, utcSeconds: number): number => {
  const parts = formatter.formatToParts(new Date(utcSeconds * 1000));
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;

  for (const part of parts) {
    if (part.type === 'year') {
      year = Number(part.value);
    } else if (part.type === 'month') {
      month = Number(part.value);
    } else if (part.type === 'day') {
      day = Number(part.value);
    } else if (part.type === 'hour') {
      hour = Number(part.value);
    } else if (part.type === 'minute') {
      minute = Number(part.value);
    } else if (part.type === 'second') {
      second = Number(part.value);
    }
  }

  const localAsUtc = new Date(0);
  localAsUtc.setUTCFullYear(year, month - 1, day);
  localAsUtc.setUTCHours(hour, minute, second, 0);
  return Math.trunc(localAsUtc.getTime() / 1000) - utcSeconds;
};

const findExactTransitionUtcSec = ({
  formatter,
  loSec,
  hiSec,
  loOffsetSeconds
}: {
  formatter: Intl.DateTimeFormat;
  loSec: number;
  hiSec: number;
  loOffsetSeconds: number;
}): number => {
  let lo = loSec;
  let hi = hiSec;
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (getUtcOffsetSecondsAt(formatter, mid) === loOffsetSeconds) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return hi;
};

const findLocalYearStartUtcSec = (formatter: Intl.DateTimeFormat, targetYear: number): number => {
  const yearStartUtcSec = Date.UTC(targetYear, 0, 1) / 1000;
  let lo = Math.max(MIN_DATETIME_UTC_SEC, yearStartUtcSec - DAY_SECONDS);
  let hi = Math.min(MAX_DATETIME_UTC_SEC, yearStartUtcSec + DAY_SECONDS);
  if (getLocalYearAt(formatter, lo) >= targetYear) {
    return lo;
  }
  if (getLocalYearAt(formatter, hi) < targetYear) {
    return hi;
  }
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (getLocalYearAt(formatter, mid) >= targetYear) {
      hi = mid;
    } else {
      lo = mid;
    }
  }
  return hi;
};

const clampDatetimeUtcSec = (sec: number): number =>
  Math.min(MAX_DATETIME_UTC_SEC, Math.max(MIN_DATETIME_UTC_SEC, sec));

const buildSafeYearInterval = (year: number): [number, number] => [
  clampDatetimeUtcSec(Date.UTC(year, 0, 1) / 1000 - DAY_SECONDS),
  clampDatetimeUtcSec(Date.UTC(year + 1, 0, 1) / 1000 + DAY_SECONDS)
];

const mergeUtcIntervals = (intervals: ReadonlyArray<[number, number]>): Array<[number, number]> => {
  if (intervals.length === 0) {
    return [];
  }
  const sorted = [...intervals].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [[sorted[0]![0], sorted[0]![1]]];
  for (let i = 1; i < sorted.length; i += 1) {
    const [start, end] = sorted[i]!;
    const last = merged[merged.length - 1]!;
    if (start <= last[1]) {
      if (end > last[1]) {
        last[1] = end;
      }
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
};

const computeIanaOffsetSchedule = ({
  formatter,
  intervals
}: {
  formatter: Intl.DateTimeFormat;
  intervals: ReadonlyArray<[number, number]>;
}): { initialOffsetSeconds: number; transitions: TimezoneOffsetTransition[] } => {
  const firstStart = intervals[0]![0];
  const initialOffsetSeconds = getUtcOffsetSecondsAt(formatter, firstStart);
  const transitions: TimezoneOffsetTransition[] = [];
  let currentOffset = initialOffsetSeconds;

  for (let i = 0; i < intervals.length; i += 1) {
    const [intervalStart, intervalEnd] = intervals[i]!;
    // 跳过无数据的跨世纪空白后，在下一个区间起点补一条合成切换点，避免前段夏/冬令时偏移外推污染后续区间。
    if (i > 0) {
      const intervalStartOffset = getUtcOffsetSecondsAt(formatter, intervalStart);
      if (intervalStartOffset !== currentOffset) {
        transitions.push({
          boundary: new Date(intervalStart * 1000),
          offsetSeconds: intervalStartOffset
        });
        currentOffset = intervalStartOffset;
      }
    }

    if (intervalEnd <= intervalStart) {
      continue;
    }

    let prevSec = intervalStart;
    for (let curSec = intervalStart + DST_SCAN_STEP_SECONDS; ; curSec += DST_SCAN_STEP_SECONDS) {
      const probeSec = Math.min(curSec, intervalEnd);
      const probeOffset = getUtcOffsetSecondsAt(formatter, probeSec);
      if (probeOffset !== currentOffset) {
        const boundarySec = findExactTransitionUtcSec({
          formatter,
          loSec: prevSec,
          hiSec: probeSec,
          loOffsetSeconds: currentOffset
        });
        transitions.push({
          boundary: new Date(boundarySec * 1000),
          offsetSeconds: probeOffset
        });
        currentOffset = probeOffset;
      }
      if (probeSec >= intervalEnd) {
        break;
      }
      prevSec = probeSec;
    }
  }

  return { initialOffsetSeconds, transitions };
};

/**
 * 为 OceanBase 时区聚合构造有界分块及本地时间 SQL 表达式（零 `CONVERT_TZ` 依赖，兼容 SeekDB）：
 * - 固定偏移直返单一分块，使用 `TIMESTAMPADD`（零偏移直返列引用）；
 * - IANA 时区按 `[1, 9999]` 去重排序 `activeYears` 后每 25 年切分，在当地 1 月 1 日 00:00:00 UTC 边界切块以保证
 *   `day`/`month`/`quarter` 桶零重叠、`COUNT(DISTINCT)` 精确；
 * - 每个分块按 14 天粗步长 + 1 秒二分探测 DST/历史偏移切换；最终分块追加 `now ± 1d`（钳制在 `DATETIME(3)` 合法范围且不跨越空世纪）
 *   以覆盖并发新写入，同时避免 `1970..2500` 跨世纪稀疏样本生成上千条 `CASE WHEN`。
 */
export const buildOceanBaseTimezoneChunks = ({
  timezoneSpec,
  startTime,
  activeYears,
  now = new Date()
}: {
  timezoneSpec: OceanBaseTimezoneSpec;
  startTime: Date;
  activeYears: readonly number[];
  now?: Date;
}): OceanBaseTimezoneChunk[] => {
  if (timezoneSpec.kind === 'fixed') {
    return [
      {
        lowerBound: startTime,
        upperBound: null,
        buildLocalDatetimeSql: (column) =>
          buildOceanBaseFixedOffsetDatetimeSql(column, timezoneSpec.offsetSeconds)
      }
    ];
  }

  const normalizedYears = Array.from(
    new Set(activeYears.filter((year) => Number.isInteger(year) && year >= 1 && year <= 9999))
  ).sort((a, b) => a - b);
  if (normalizedYears.length === 0) {
    return [];
  }

  const { formatter } = timezoneSpec;
  const startTimeMs = startTime.getTime();
  const nowUtcSec = Math.floor(now.getTime() / 1000);
  const chunks: OceanBaseTimezoneChunk[] = [];
  let prevSplitMs: number | null = null;
  let prevChunkMaxYear: number | null = null;

  for (let offset = 0; offset < normalizedYears.length; offset += MAX_DST_SCAN_YEARS) {
    const chunkYears = normalizedYears.slice(offset, offset + MAX_DST_SCAN_YEARS);
    const isFinalChunk = offset + MAX_DST_SCAN_YEARS >= normalizedYears.length;
    const chunkMinYear = chunkYears[0]!;
    const chunkMaxYear = chunkYears[chunkYears.length - 1]!;

    const splitYear = isFinalChunk ? null : chunkMaxYear + 1;
    const splitBoundarySec =
      splitYear !== null ? findLocalYearStartUtcSec(formatter, splitYear) : null;
    const upperBoundMs = splitBoundarySec !== null ? splitBoundarySec * 1000 : null;
    const lowerBoundMs = prevSplitMs !== null ? Math.max(startTimeMs, prevSplitMs) : startTimeMs;

    const prevSplitSec = prevSplitMs !== null ? Math.floor(prevSplitMs / 1000) : null;
    const currentSplitYear = prevChunkMaxYear !== null ? prevChunkMaxYear + 1 : null;

    if (upperBoundMs === null || upperBoundMs > lowerBoundMs) {
      const intervals = chunkYears.map(buildSafeYearInterval);
      // 若相邻分块间存在空白年份，前一块末尾 UTC 年在 ±1d 内的越界行会按当地年份落入当前块，需补齐短区间覆盖。
      if (currentSplitYear !== null && prevSplitSec !== null && chunkMinYear > currentSplitYear) {
        const boundaryPadEndSec = clampDatetimeUtcSec(
          Date.UTC(currentSplitYear, 0, 1) / 1000 + DAY_SECONDS
        );
        if (boundaryPadEndSec >= prevSplitSec) {
          intervals.unshift([clampDatetimeUtcSec(prevSplitSec), boundaryPadEndSec]);
        }
      }
      if (isFinalChunk) {
        // 最终分块为开上界，补充 now ± 1d 窗口以覆盖探针与聚合之间的并发新写入，同时不扫描与 now 无关的空世纪。
        const lowerBoundSec = Math.floor(lowerBoundMs / 1000);
        const nowWindowStartSec = clampDatetimeUtcSec(
          Math.max(lowerBoundSec, nowUtcSec - DAY_SECONDS)
        );
        const nowWindowEndSec = clampDatetimeUtcSec(nowUtcSec + DAY_SECONDS);
        if (nowWindowEndSec >= lowerBoundSec && nowWindowEndSec >= nowWindowStartSec) {
          intervals.push([nowWindowStartSec, nowWindowEndSec]);
        }
      }

      const schedule = computeIanaOffsetSchedule({
        formatter,
        intervals: mergeUtcIntervals(intervals)
      });

      chunks.push({
        lowerBound: new Date(lowerBoundMs),
        upperBound: upperBoundMs !== null ? new Date(upperBoundMs) : null,
        buildLocalDatetimeSql: (column) => {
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
        }
      });
    }

    prevSplitMs = upperBoundMs;
    prevChunkMaxYear = chunkMaxYear;
  }

  return chunks;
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
   * 先校验 `tx` 与 `chunkSize` 再求值惰性 `rows` 工厂或处理空数组，防止非法输入掩盖跨库/跨方言调用错误。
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
