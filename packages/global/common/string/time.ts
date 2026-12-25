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
const CRON_DEFAULT_FIELDS = ['0', '*', '*', '*', '*', '*'] as const;
const CRON_DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;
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

const parseCronFieldDedup = <T>(
  fieldIndex: number,
  rawField: string,
  selectValues: (fields: CronFieldCollection) => readonly T[]
): T[] => {
  const atoms = rawField.split(',');
  if (atoms.length > CRON_MAX_FIELD_VALUES || atoms.some((atom) => !atom)) {
    throw new Error('Invalid cron list format');
  }

  const seen = new Set<T>();
  let totalExpanded = 0;
  for (const atom of atoms) {
    const template = ['0', '0', '0', '*', '*', '*'];
    template[fieldIndex] = atom;
    const values = selectValues(CronExpressionParser.parse(template.join(' ')).fields);
    totalExpanded += values.length;
    if (totalExpanded > CRON_MAX_FIELD_VALUES) {
      throw new Error('Cron field expansion exceeds limit');
    }
    for (const value of values) {
      seen.add(value);
    }
  }

  return [...seen];
};

// 在 cron-parser v5 上统一保留 v4 的调度与校验语义：
// - 拒绝 v5 新增语法（H、LW、非日字段 ?、额外 @ 宏），保障滚动升级与回滚兼容；
// - 容忍逗号列表重复值（含 dayOfWeek 0,7 双周日）并沿用展开上限防 DoS；
// - dayOfMonth / dayOfWeek 按展开值全覆盖判定 wildcard，保留 */1、1-31、1-7 等存量表达式的调度日期。
const parseCompatCronExpression = (
  trimmedCron: string,
  options?: CronExpressionOptions
): CronExpression => {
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

  const hasComma = fieldsText.some((field) => field.includes(','));
  const parsed = (() => {
    if (!hasComma) {
      const baseFields = CronExpressionParser.parse(fieldsText.join(' ')).fields;
      return {
        second: baseFields.second.values,
        minute: baseFields.minute.values,
        hour: baseFields.hour.values,
        dayOfMonth: baseFields.dayOfMonth.values,
        month: baseFields.month.values,
        dayOfWeek: baseFields.dayOfWeek.values,
        nthDayOfWeek: baseFields.dayOfWeek.nthDay
      };
    }

    const dayOfWeekResult = (() => {
      if (rawDayOfWeek.includes('#')) {
        const dowField = CronExpressionParser.parse(`0 0 0 * * ${rawDayOfWeek}`).fields.dayOfWeek;
        return { values: dowField.values, nthDayOfWeek: dowField.nthDay };
      }
      return {
        values: parseCronFieldDedup(5, rawDayOfWeek, (f) => f.dayOfWeek.values),
        nthDayOfWeek: 0
      };
    })();

    return {
      second: parseCronFieldDedup(0, rawSecond, (f) => f.second.values),
      minute: parseCronFieldDedup(1, rawMinute, (f) => f.minute.values),
      hour: parseCronFieldDedup(2, rawHour, (f) => f.hour.values),
      dayOfMonth: parseCronFieldDedup(3, rawDayOfMonth, (f) => f.dayOfMonth.values),
      month: parseCronFieldDedup(4, rawMonth, (f) => f.month.values),
      dayOfWeek: dayOfWeekResult.values,
      nthDayOfWeek: dayOfWeekResult.nthDayOfWeek
    };
  })();

  const maxDays = parsed.month.length === 1 ? CRON_DAYS_IN_MONTH[parsed.month[0] - 1] : 31;
  const preliminaryDom = CronDayOfMonth.fromMonth(parsed.month, parsed.dayOfMonth, {
    rawValue: rawDayOfMonth
  });
  const numericDomCount = preliminaryDom.values.filter((v) => typeof v === 'number').length;
  const isDayOfMonthWildcard =
    rawDayOfMonth === '*' || rawDayOfMonth === '?' || numericDomCount >= maxDays;

  const numericDowCount = parsed.dayOfWeek.filter((v) => typeof v === 'number').length;
  const isDayOfWeekWildcard =
    parsed.nthDayOfWeek === 0 &&
    (rawDayOfWeek === '*' || rawDayOfWeek === '?' || numericDowCount === 8);

  const collection = new CronFieldCollection({
    second: new CronSecond(parsed.second, { rawValue: rawSecond }),
    minute: new CronMinute(parsed.minute, { rawValue: rawMinute }),
    hour: new CronHour(parsed.hour, { rawValue: rawHour }),
    dayOfMonth: CronDayOfMonth.fromMonth(parsed.month, parsed.dayOfMonth, {
      rawValue: rawDayOfMonth,
      wildcard: isDayOfMonthWildcard
    }),
    month: new CronMonth(parsed.month, { rawValue: rawMonth }),
    dayOfWeek: new CronDayOfWeek(parsed.dayOfWeek, {
      rawValue: rawDayOfWeek,
      wildcard: isDayOfWeekWildcard,
      nthDayOfWeek: parsed.nthDayOfWeek
    })
  });

  return CronExpression.fieldsToExpression(collection, {
    ...options,
    expression: normalized
  });
};

/** 解析 Cron 表达式字段；缺失、非字符串、空串或非法表达式返回 null。 */
export const cronParser2Fields = (cronString?: unknown) => {
  if (typeof cronString !== 'string') return null;
  const trimmedCron = cronString.trim();
  if (!trimmedCron) return null;

  try {
    const { second, minute, hour, dayOfMonth, month, dayOfWeek } =
      parseCompatCronExpression(trimmedCron).fields;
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
    const interval = parseCompatCronExpression(trimmedCron, options);
    const nextDate = interval.next().toDate();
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
