import dayjs from 'dayjs';
import {
  CronDayOfMonth,
  CronDayOfWeek,
  CronExpression,
  CronExpressionParser,
  CronFieldCollection,
  CronHour,
  CronMinute,
  CronMonth,
  CronSecond,
  type CronExpressionOptions
} from 'cron-parser';
import utc from 'dayjs/plugin/utc.js';
import timezone from 'dayjs/plugin/timezone.js';
import { i18nT } from '../i18n/utils';

dayjs.extend(utc);
dayjs.extend(timezone);

export const formatTime2YMDHMW = (time?: Date | number) =>
  dayjs(time).format('YYYY-MM-DD HH:mm:ss dddd');
export const formatTime2YMDHMS = (time?: Date | number) =>
  time ? dayjs(time).format('YYYY-MM-DD HH:mm:ss') : '';
export const formatTime2YMDHM = (time?: Date | number) =>
  time ? dayjs(time).format('YYYY-MM-DD HH:mm') : '';
export const formatTime2YMD = (time?: Date | number) =>
  time ? dayjs(time).format('YYYY-MM-DD') : '';
export const formatTime2HM = (time: Date = new Date()) => dayjs(time).format('HH:mm');

/**
 * 格式化为带时区偏移的 ISO-8601 字符串
 */
export const formatToISOWithTimezone = (time?: Date | number) =>
  time ? dayjs(time).format('YYYY-MM-DDTHH:mm:ss.SSSZ') : '';

/**
 * 格式化时间成聊天格式
 */
export const formatTimeToChatTime = (time: Date) => {
  const now = dayjs();
  const target = dayjs(time);

  // 如果传入时间小于60秒，返回刚刚
  if (now.diff(target, 'second') < 60) {
    return i18nT('common:just_now');
  }

  // 如果时间是今天，展示几时:几分
  if (now.isSame(target, 'day')) {
    return target.format('HH:mm');
  }

  // 如果是昨天，展示昨天
  if (now.subtract(1, 'day').isSame(target, 'day')) {
    return i18nT('common:yesterday');
  }

  // 如果是今年，展示某月某日
  if (now.isSame(target, 'year')) {
    return target.format('MM-DD');
  }

  // 如果是更久之前，展示某年某月某日
  return target.format('YYYY-M-D');
};

export const formatTimeToChatItemTime = (time: Date) => {
  const now = dayjs();
  const target = dayjs(time);
  const detailTime = target.format('HH#mm');

  // 如果时间是今天，展示几时:几分
  if (now.isSame(target, 'day')) {
    return detailTime;
  }

  // 如果是昨天，展示昨天+几时:几分
  if (now.subtract(1, 'day').isSame(target, 'day')) {
    return i18nT('common:yesterday_detail_time');
  }

  // 如果是今年，展示某月某日+几时:几分
  if (now.isSame(target, 'year')) {
    return target.format('MM-DD') + ' ' + detailTime;
  }

  // 如果是更久之前，展示某年某月某日+几时:几分
  return target.format('YYYY-M-D') + ' ' + detailTime;
};

/* cron time parse */
const CRON_MAX_EXPRESSION_LENGTH = 1024;
const CRON_MAX_FIELD_VALUES = 256;
const CRON_LOOP_LIMIT = 10000;
const CRON_DEFAULT_FIELDS = ['0', '*', '*', '*', '*', '*'] as const;
// 保持与 cron-parser v4 一致的预设宏与字符白名单，避免写入 v5 专有语法（如 H/LW/@annually）导致回滚或旧实例停用任务。
const CRON_V4_PREDEFINED: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@hourly': '0 * * * *'
};
const CRON_MONTH_ALIAS_RE = /(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/gi;
const CRON_DOW_ALIAS_RE = /(?:sun|mon|tue|wed|thu|fri|sat)/gi;
const CRON_STD_CHARS_RE = /^[,*\d/-]+$/;
const CRON_DOM_CHARS_RE = /^[?,*\dL/-]+$/;
const CRON_DOW_CHARS_RE = /^[?,*\dL#/-]+$/;

// 在 cron-parser v5 上统一保留 v4 的有界展开、校验与组合日期语义：
// - 拒绝 v5 新增语法（H、LW、非日字段 ?、额外 @ 宏）与单月越界月日（如 2 月 31 日），保障滚动升级与回滚兼容；
// - 逗号列表按原子有界展开（上限 256 防 DoS），同时保留去重前长度用于还原 v4 通配判定；
// - 日期匹配按候选月实际天数与后置 # 约束判定，兼容 1-30,L、0-6,7、1-30（短月）及月日+MON#2 组合。
const parseCompatCron = (trimmedCron: string) => {
  if (trimmedCron.length > CRON_MAX_EXPRESSION_LENGTH) {
    throw new Error('Cron expression exceeds max length');
  }

  const normalized = (() => {
    if (!trimmedCron.startsWith('@')) return trimmedCron;
    if (!Object.hasOwn(CRON_V4_PREDEFINED, trimmedCron)) {
      throw new Error('Unsupported predefined cron expression');
    }
    return CRON_V4_PREDEFINED[trimmedCron];
  })();

  const atoms = normalized.split(/\s+/);
  if (atoms.length > CRON_DEFAULT_FIELDS.length) {
    throw new Error('Cron expression has too many fields');
  }
  const fieldsText = [
    ...CRON_DEFAULT_FIELDS.slice(0, CRON_DEFAULT_FIELDS.length - atoms.length),
    ...atoms
  ];
  const [rawSecond, rawMinute, rawHour, rawDayOfMonth, rawMonth, rawDayOfWeek] = fieldsText;

  if (
    !CRON_STD_CHARS_RE.test(rawSecond) ||
    !CRON_STD_CHARS_RE.test(rawMinute) ||
    !CRON_STD_CHARS_RE.test(rawHour) ||
    !CRON_DOM_CHARS_RE.test(rawDayOfMonth) ||
    !CRON_STD_CHARS_RE.test(rawMonth.replace(CRON_MONTH_ALIAS_RE, '1')) ||
    !CRON_DOW_CHARS_RE.test(rawDayOfWeek.replace(CRON_DOW_ALIAS_RE, '0'))
  ) {
    throw new Error('Cron expression contains unsupported characters');
  }

  const expandField = <T>(
    fieldIndex: number,
    selectValues: (fields: CronFieldCollection) => readonly T[]
  ) => {
    const parts = fieldsText[fieldIndex].split(',');
    if (parts.length > CRON_MAX_FIELD_VALUES || parts.some((part) => !part)) {
      throw new Error('Invalid cron list format');
    }

    const rawValues: T[] = [];
    for (const part of parts) {
      const template = ['0', '0', '0', '*', '*', '*'];
      template[fieldIndex] = part;
      const values = selectValues(CronExpressionParser.parse(template.join(' ')).fields);
      if (rawValues.length + values.length > CRON_MAX_FIELD_VALUES) {
        throw new Error('Cron field expansion exceeds limit');
      }
      rawValues.push(...values);
    }

    return { rawValues, values: [...new Set(rawValues)] };
  };

  const hasComma = fieldsText.some((field) => field.includes(','));
  const expanded = (() => {
    if (!hasComma) {
      const baseFields = CronExpressionParser.parse(fieldsText.join(' ')).fields;
      return {
        second: baseFields.second.values,
        minute: baseFields.minute.values,
        hour: baseFields.hour.values,
        domRaw: [...baseFields.dayOfMonth.values],
        month: baseFields.month.values,
        dowRaw: [...baseFields.dayOfWeek.values],
        dowValues: baseFields.dayOfWeek.values,
        nthDayOfWeek: baseFields.dayOfWeek.nthDay
      };
    }

    const dayOfWeekResult = (() => {
      if (rawDayOfWeek.includes('#')) {
        const dowField = CronExpressionParser.parse(`0 0 0 * * ${rawDayOfWeek}`).fields.dayOfWeek;
        return {
          rawValues: [...dowField.values],
          values: dowField.values,
          nthDayOfWeek: dowField.nthDay
        };
      }
      return {
        ...expandField(5, (f) => f.dayOfWeek.values),
        nthDayOfWeek: 0
      };
    })();

    return {
      second: expandField(0, (f) => f.second.values).values,
      minute: expandField(1, (f) => f.minute.values).values,
      hour: expandField(2, (f) => f.hour.values).values,
      domRaw: expandField(3, (f) => f.dayOfMonth.values).rawValues,
      month: expandField(4, (f) => f.month.values).values,
      dowRaw: dayOfWeekResult.rawValues,
      dowValues: dayOfWeekResult.values,
      nthDayOfWeek: dayOfWeekResult.nthDayOfWeek
    };
  })();

  let domRaw = expanded.domRaw;
  if (expanded.month.length === 1) {
    const daysInMonth = CronMonth.daysInMonth[expanded.month[0] - 1];
    const minNumericDay = domRaw.reduce(
      (min, value) => (typeof value === 'number' && value < min ? value : min),
      Infinity
    );
    if (minNumericDay !== Infinity && minNumericDay > daysInMonth) {
      throw new Error('Invalid explicit day of month definition');
    }
    domRaw = domRaw.filter(
      (value) => value === 'L' || (typeof value === 'number' && value <= daysInMonth)
    );
  }

  const domValues = [...new Set(domRaw)];
  const domRawLength = domRaw.length;
  const dowRawLength = expanded.dowRaw.length;
  const isDomAlwaysWildcard = expanded.month.every(
    (month) => domRawLength >= CronMonth.daysInMonth[month - 1]
  );
  const isDowWildcard = dowRawLength === 8;

  const collection = new CronFieldCollection({
    second: new CronSecond(expanded.second, { rawValue: rawSecond }),
    minute: new CronMinute(expanded.minute, { rawValue: rawMinute }),
    hour: new CronHour(expanded.hour, { rawValue: rawHour }),
    dayOfMonth: new CronDayOfMonth(domValues, {
      rawValue: rawDayOfMonth,
      wildcard: isDomAlwaysWildcard
    }),
    month: new CronMonth(expanded.month, { rawValue: rawMonth }),
    dayOfWeek: new CronDayOfWeek(expanded.dowValues, {
      rawValue: rawDayOfWeek,
      wildcard: isDowWildcard,
      nthDayOfWeek: expanded.nthDayOfWeek
    })
  });

  return {
    collection,
    normalized,
    domRawLength,
    dowRawLength,
    nthDayOfWeek: expanded.nthDayOfWeek
  };
};

const nextCompatCronDate = (trimmedCron: string, options?: CronExpressionOptions): Date => {
  const { collection, normalized, domRawLength, dowRawLength, nthDayOfWeek } =
    parseCompatCron(trimmedCron);
  const interval = CronExpression.fieldsToExpression(collection, {
    ...options,
    expression: normalized
  });

  const needsDynamicDayFilter =
    !collection.dayOfMonth.isWildcard &&
    (nthDayOfWeek > 0 ||
      collection.month.values.some((month) => domRawLength >= CronMonth.daysInMonth[month - 1]));
  if (!needsDynamicDayFilter) {
    return interval.next().toDate();
  }

  const domValues = collection.dayOfMonth.values;
  const domValueSet = new Set<number | string>(domValues);
  const domHasLast = collection.dayOfMonth.hasLastChar;
  const dowValues = collection.dayOfWeek.values;
  const dowValueSet = new Set<number | string>(dowValues);
  const dowHasLast = collection.dayOfWeek.hasLastChar;
  const isDowWildcard = dowRawLength === 8;

  for (let step = 0; step < CRON_LOOP_LIMIT; step++) {
    const candidate = interval.next();
    const dayOfMonth = candidate.getDate();
    const dayOfWeek = candidate.getDay();
    const domMatch = domValueSet.has(dayOfMonth) || (domHasLast && candidate.isLastDayOfMonth());
    const dowMatch =
      dowValueSet.has(dayOfWeek) ||
      (dowHasLast &&
        candidate.isLastWeekdayOfMonth() &&
        dowValues.some(
          (value) => typeof value === 'string' && dayOfWeek === parseInt(value, 10) % 7
        ));
    const isDomWildcard = domRawLength >= CronMonth.daysInMonth[candidate.getMonth()];

    const dayMatched = isDowWildcard ? domMatch : isDomWildcard ? dowMatch : domMatch || dowMatch;
    const nthMatched = nthDayOfWeek <= 0 || Math.ceil(dayOfMonth / 7) === nthDayOfWeek;
    if (dayMatched && nthMatched) {
      return candidate.toDate();
    }
    candidate.setEndOfDay();
    interval.reset(candidate);
  }

  throw new Error('Cron iteration loop limit exceeded');
};

/** 解析 Cron 表达式字段；缺失、非字符串、空串或非法表达式返回 null。 */
export const cronParser2Fields = (cronString?: unknown) => {
  if (typeof cronString !== 'string') return null;
  const trimmedCron = cronString.trim();
  if (!trimmedCron) return null;

  try {
    const { second, minute, hour, dayOfMonth, month, dayOfWeek } =
      parseCompatCron(trimmedCron).collection;
    return {
      second: second.values,
      minute: minute.values,
      hour: hour.values,
      dayOfMonth: dayOfMonth.values,
      month: month.values,
      dayOfWeek: dayOfWeek.values
    };
  } catch {
    return null;
  }
};

/** 严格按 Cron 表达式和时区计算下一次触发时间；字段缺失、非字符串、表达式或时区非法时返回 null。 */
export const parseCronNextTime = (config?: {
  cronString?: unknown;
  timezone?: unknown;
}): Date | null => {
  if (typeof config?.cronString !== 'string' || typeof config?.timezone !== 'string') {
    return null;
  }
  const trimmedCron = config.cronString.trim();
  const trimmedTimezone = config.timezone.trim();
  if (!trimmedCron || !trimmedTimezone) return null;

  try {
    const options = {
      currentDate: dayjs().tz(trimmedTimezone).format(),
      tz: trimmedTimezone
    };
    const nextDate = nextCompatCronDate(trimmedCron, options);
    return Number.isNaN(nextDate.getTime()) ? null : nextDate;
  } catch {
    return null;
  }
};

// 根据cron表达式和时区获取下一个时间
export const getNextTimeByCronStringAndTimezone = ({
  cronString,
  timezone
}: {
  cronString: string;
  timezone: string;
}) => {
  const nextTime = parseCronNextTime({ cronString, timezone });
  return nextTime ?? new Date();
};
