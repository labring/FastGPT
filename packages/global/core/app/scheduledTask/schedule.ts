import { CronExpressionParser } from 'cron-parser';
import type { ScheduledRuleType } from './type';

const UNIT_MINUTES = { minute: 1, hour: 60, day: 1440 } as const;

/** 规则转 5 段 cron；interval/once 无法用 cron 表达时返回 null */
export const ruleToCron = (rule: ScheduledRuleType): string | null => {
  if (rule.type === 'cron') return rule.cronString.trim();
  if (rule.type === 'daily') {
    const [h, m] = rule.time.split(':').map(Number);
    return `${m} ${h} * * *`;
  }
  if (rule.type === 'weekly') {
    const [h, m] = rule.time.split(':').map(Number);
    return `${m} ${h} * * ${[...new Set(rule.weekdays)].sort((a, b) => a - b).join(',')}`;
  }
  return null;
};

/** 某时刻在给定时区里所在整点的起点（分钟、秒、毫秒归零）。 */
const startOfHourInTimezone = (date: Date, timezone: string): number => {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hour12: false,
      minute: 'numeric',
      second: 'numeric'
    }).formatToParts(date);
    const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
    const second = Number(parts.find((p) => p.type === 'second')?.value ?? 0);
    return date.getTime() - (minute * 60 + second) * 1000 - date.getMilliseconds();
  } catch {
    return Math.floor(date.getTime() / 3600000) * 3600000;
  }
};

const nextByCron = (cron: string, timezone: string, from: Date): Date | null => {
  try {
    const interval = CronExpressionParser.parse(cron, { currentDate: from, tz: timezone });
    const next = new Date(String(interval.next()));
    return Number.isNaN(next.getTime()) ? null : next;
  } catch {
    return null;
  }
};

/**
 * 计算规则的下次执行时间；返回 null 表示不再执行（未启用/已过期/一次性已跑完）。
 * daily/weekly/cron 统一转 5 段 cron 用 cron-parser 求值（IANA 时区、夏令时正确）；
 * interval/once 用纯时间运算。
 */
export const nextRunAt = (
  rule: ScheduledRuleType,
  { from = new Date() }: { from?: Date } = {}
): Date | null => {
  const fromMs = from.getTime();

  if (rule.type === 'once') {
    const runAtMs = Date.parse(rule.runAt);
    return runAtMs > fromMs ? new Date(runAtMs) : null;
  }

  if (rule.type === 'interval') {
    // Figma annotation「下个小时0点执行」：间隔规则按下一个整点（时区内的 0 分）对齐，
    // 之后每 intervalValue 个 intervalUnit 执行一次。
    const intervalMs = rule.intervalValue * UNIT_MINUTES[rule.intervalUnit] * 60 * 1000;
    const hourStartMs = startOfHourInTimezone(from, rule.timezone);
    const steps = Math.floor((fromMs - hourStartMs) / intervalMs) + 1;
    return new Date(hourStartMs + steps * intervalMs);
  }

  const cron = ruleToCron(rule);
  if (!cron) return null;
  return nextByCron(cron, rule.timezone, from);
};

/** 校验 5 段 Cron 是否可被 cron-parser 解析（供无 cron-parser 直接依赖的应用层接口/UI 使用）。 */
export const isValidCronExpression = (cron: string, timezone = 'UTC'): boolean => {
  const trimmed = cron.trim();
  if (trimmed.split(/\s+/).length !== 5) return false;
  return nextByCron(trimmed, timezone, new Date()) !== null;
};
