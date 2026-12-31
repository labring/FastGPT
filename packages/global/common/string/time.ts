import dayjs from 'dayjs';
import { CronExpressionParser, type CronExpressionOptions } from 'cron-parser';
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
// FastGPT 调度器不传 hashSeed，拒绝 Jenkins H 语法避免同一表达式反复解析产生随机时间漂移。
const CRON_HASH_TOKEN_RE = /(?:^|[\s,])H(?=$|[\s,(/#])/;

const parseCronExpression = (trimmedCron: string, options?: CronExpressionOptions) => {
  if (CRON_HASH_TOKEN_RE.test(trimmedCron)) {
    throw new Error('Hashed cron expressions are not supported');
  }
  return CronExpressionParser.parse(trimmedCron, options);
};

/** 解析 Cron 表达式字段；缺失、非字符串、空串或非法表达式返回 null。 */
export const cronParser2Fields = (cronString?: unknown) => {
  if (typeof cronString !== 'string') return null;
  const trimmedCron = cronString.trim();
  if (!trimmedCron) return null;

  try {
    const { second, minute, hour, dayOfMonth, month, dayOfWeek } =
      parseCronExpression(trimmedCron).fields;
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
    const nextDate = parseCronExpression(trimmedCron, options).next().toDate();
    return Number.isNaN(nextDate.getTime()) ? null : nextDate;
  } catch {
    return null;
  }
};

/**
 * 按指定基准时间与时区计算 Cron 下一次触发时间。
 * 复用统一的 `parseCronExpression`（拒绝 H 哈希语法，避免同一表达式反复解析产生随机时间漂移）；
 * 表达式非法或时区非法时返回 null。
 */
export const parseCronNextTimeFrom = ({
  cronString,
  timezone,
  from
}: {
  cronString: string;
  timezone: string;
  from: Date;
}): Date | null => {
  const trimmedCron = cronString.trim();
  const trimmedTimezone = timezone.trim();
  if (!trimmedCron || !trimmedTimezone) return null;

  try {
    const nextDate = parseCronExpression(trimmedCron, {
      currentDate: from,
      tz: trimmedTimezone
    })
      .next()
      .toDate();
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
