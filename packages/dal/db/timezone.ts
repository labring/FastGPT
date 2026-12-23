import { DbConfigurationError } from './errors';

const FIXED_OFFSET_TIMEZONE_RE = /^([+-])(\d{2})(?::?(\d{2}))?$/;
const UTC_ALIAS_TIMEZONES_LOWER = new Set(['z', 'utc', 'gmt', 'etc/utc', 'etc/gmt']);
const DAY_SECONDS = 24 * 60 * 60;
// 在 25 个活跃年份的有界窗口内使用 5 天探测步长（严格小于 America/Boa_Vista 2000-10 的 6d23h 短周期夏令时窗口，留约 47h 余量；探测次数较 12h 步长减少 10 倍，命中偏移变化后仍经 1 秒二分定位精确边界）。
const DST_SCAN_STEP_SECONDS = 5 * DAY_SECONDS;
const MAX_DST_SCAN_YEARS = 25;
// 与 OceanBase DATETIME(3) 合法范围对齐：1000-01-01 00:00:00.000 至 9999-12-31 23:59:59.999。
const MIN_TIMEZONE_YEAR = 1000;
const MAX_TIMEZONE_YEAR = 9999;

/** 使用 setUTCFullYear 构造 UTC 年初秒时间戳，避免 Date.UTC 将 0..99 年份映射为 1900..1999。 */
const getYearStartUtcSec = (year: number): number => {
  const date = new Date(0);
  date.setUTCFullYear(year, 0, 1);
  date.setUTCHours(0, 0, 0, 0);
  return Math.floor(date.getTime() / 1000);
};

const assertValidTimezoneDate = (value: Date, label: string): void => {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new DbConfigurationError(`${label} must be a valid Date`);
  }
};

const MIN_DATETIME_UTC_SEC = getYearStartUtcSec(MIN_TIMEZONE_YEAR);
const MAX_DATETIME_UTC_SEC = Date.UTC(MAX_TIMEZONE_YEAR, 11, 31, 23, 59, 59) / 1000;

/** 数据库无关的已解析时区规格（固定偏移直接走算术偏移，IANA 时区按活跃年份有界探测切换点）。 */
export type DbTimezoneSpec =
  | { kind: 'fixed'; canonicalTimezone: string; offsetSeconds: number }
  | { kind: 'iana'; canonicalTimezone: string; formatter: Intl.DateTimeFormat };

/** UTC 秒边界处的时区偏移切换点（自 `boundary` 起生效 `offsetSeconds`）。 */
export type DbTimezoneOffsetTransition = {
  boundary: Date;
  offsetSeconds: number;
};

/** 单个分块内按时间递增排列的 UTC 偏移调度表。 */
export type DbTimezoneOffsetSchedule = {
  initialOffsetSeconds: number;
  transitions: DbTimezoneOffsetTransition[];
};

/** IANA/固定偏移时区按局部自然年切分后的跨引擎通用查询分块。 */
export type DbTimezoneChunk = {
  lowerBound: Date;
  upperBound: Date | null;
  schedule: DbTimezoneOffsetSchedule;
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
    throw new DbConfigurationError(`Invalid or out-of-range timezone offset "${timezone}"`);
  }
  const offsetSeconds = sign * (hours * 3600 + minutes * 60) || 0;
  const canonicalTimezone =
    offsetSeconds === 0
      ? '+00:00'
      : `${sign < 0 ? '-' : '+'}${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
  return { canonicalTimezone, offsetSeconds };
};

/**
 * 校验并解析数据库无关的时区字符串（MongoDB 与 OceanBase 共用单一事实源，不依赖服务端时区表）：
 * - 空白串、非法 IANA 名称与越界固定偏移（如 `+25:00`、`+08:60`）统一 fail-closed 抛 `DbConfigurationError`；
 * - UTC 别名（`Z`/`UTC`/`GMT`/`Etc/UTC`/`Etc/GMT`，忽略大小写）归一化为 `{ kind: 'fixed', canonicalTimezone: 'UTC', offsetSeconds: 0 }`；
 * - 固定偏移（`±HH` / `±HHMM` / `±HH:MM`）归一化为 `{ kind: 'fixed', ... }`（`+00:00`/`-00:00` 归零）；
 * - 其余合法 IANA 时区经 `Intl.DateTimeFormat` 归一化标准拼写并缓存 `formatter`。
 */
export const parseDbTimezoneSpec = (timezone: string): DbTimezoneSpec => {
  const trimmed = timezone.trim();
  if (trimmed.length === 0) {
    throw new DbConfigurationError('Timezone must be a non-empty string');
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
    throw new DbConfigurationError(`Invalid or unsupported timezone "${timezone}"`, {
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
  const yearStartUtcSec = getYearStartUtcSec(targetYear);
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
  clampDatetimeUtcSec(getYearStartUtcSec(year) - DAY_SECONDS),
  clampDatetimeUtcSec(getYearStartUtcSec(year + 1) + DAY_SECONDS)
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
}): DbTimezoneOffsetSchedule => {
  const firstStart = intervals[0]![0];
  const initialOffsetSeconds = getUtcOffsetSecondsAt(formatter, firstStart);
  const transitions: DbTimezoneOffsetTransition[] = [];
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
    while (prevSec < intervalEnd) {
      const probeSec = Math.min(prevSec + DST_SCAN_STEP_SECONDS, intervalEnd);
      const probeOffset = getUtcOffsetSecondsAt(formatter, probeSec);
      if (probeOffset !== currentOffset) {
        const boundarySec = findExactTransitionUtcSec({
          formatter,
          loSec: prevSec,
          hiSec: probeSec,
          loOffsetSeconds: currentOffset
        });
        // 读取切换秒实际生效偏移并从 boundarySec 继续探测，避免同一步长内出现多次切换时漏检后续边界。
        const boundaryOffset = getUtcOffsetSecondsAt(formatter, boundarySec);
        transitions.push({
          boundary: new Date(boundarySec * 1000),
          offsetSeconds: boundaryOffset
        });
        currentOffset = boundaryOffset;
        prevSec = boundarySec;
      } else {
        prevSec = probeSec;
      }
    }
  }

  return { initialOffsetSeconds, transitions };
};

/**
 * 为 MongoDB 与 OceanBase 统一惰性生成有界时区分块与 UTC 偏移调度表（零服务端 tzdata 依赖）：
 * - 在固定偏移与 IANA 分支前统一校验 `startTime` 与 `now` 为合法有限 `Date`，非法输入 fail-closed 抛 `DbConfigurationError`；
 * - 固定偏移直返单一分块，`transitions` 为空；
 * - IANA 时区与 OceanBase `DATETIME(3)` 对齐，按 `[1000, 9999]` 去重排序 `activeYears` 后每 25 年切分，在当地 1 月 1 日 00:00:00 UTC 边界切块以保证
 *   `day`/`month`/`quarter` 桶零重叠、`distinct` 统计精确；
 * - 采用生成器按需推进：仅在调用方拉取下一块时才执行当前分块的 `computeIanaOffsetSchedule`（5 天步长 + 1 秒二分探测
 *   DST/历史偏移切换），并将 `now ± 1d` 与当前分块 `[lowerBound, upperBound]` 取交集后合并，
 *   确保跨块并发新写入仍命中准确偏移，同时避免 `1970..2500` 跨世纪稀疏样本扫描空世纪。
 */
export function* buildDbTimezoneChunks({
  timezoneSpec,
  startTime,
  activeYears,
  now = new Date()
}: {
  timezoneSpec: DbTimezoneSpec;
  startTime: Date;
  activeYears: readonly number[];
  now?: Date;
}): Generator<DbTimezoneChunk, void, undefined> {
  assertValidTimezoneDate(startTime, 'startTime');
  assertValidTimezoneDate(now, 'now');

  if (timezoneSpec.kind === 'fixed') {
    yield {
      lowerBound: startTime,
      upperBound: null,
      schedule: {
        initialOffsetSeconds: timezoneSpec.offsetSeconds,
        transitions: []
      }
    };
    return;
  }

  const normalizedYears = Array.from(
    new Set(
      activeYears.filter(
        (year) => Number.isInteger(year) && year >= MIN_TIMEZONE_YEAR && year <= MAX_TIMEZONE_YEAR
      )
    )
  ).sort((a, b) => a - b);
  if (normalizedYears.length === 0) {
    return;
  }

  const { formatter } = timezoneSpec;
  const startTimeMs = startTime.getTime();
  const nowUtcSec = Math.floor(now.getTime() / 1000);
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
          getYearStartUtcSec(currentSplitYear) + DAY_SECONDS
        );
        if (boundaryPadEndSec >= prevSplitSec) {
          intervals.unshift([clampDatetimeUtcSec(prevSplitSec), boundaryPadEndSec]);
        }
      }
      // 将 now ± 1d 与每个分块自身边界取交集后再合并，避免并发新写入落入非最终分块时沿用过期偏移。
      const chunkLowerSec = Math.floor(lowerBoundMs / 1000);
      const chunkUpperSec =
        upperBoundMs !== null ? Math.ceil(upperBoundMs / 1000) : MAX_DATETIME_UTC_SEC;
      const rawNowStartSec = Math.max(chunkLowerSec, nowUtcSec - DAY_SECONDS);
      const rawNowEndSec = Math.min(chunkUpperSec, nowUtcSec + DAY_SECONDS);
      if (
        rawNowStartSec <= rawNowEndSec &&
        rawNowEndSec >= MIN_DATETIME_UTC_SEC &&
        rawNowStartSec <= MAX_DATETIME_UTC_SEC
      ) {
        intervals.push([clampDatetimeUtcSec(rawNowStartSec), clampDatetimeUtcSec(rawNowEndSec)]);
      }

      const schedule = computeIanaOffsetSchedule({
        formatter,
        intervals: mergeUtcIntervals(intervals)
      });

      yield {
        lowerBound: new Date(lowerBoundMs),
        upperBound: upperBoundMs !== null ? new Date(upperBoundMs) : null,
        schedule
      };
    }

    prevSplitMs = upperBoundMs;
    prevChunkMaxYear = chunkMaxYear;
  }
}
