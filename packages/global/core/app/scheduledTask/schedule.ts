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
    const intervalMs = rule.intervalValue * UNIT_MINUTES[rule.intervalUnit] * 60 * 1000;
    const startMs = Date.parse(rule.startAt);
    const endMs = rule.endAt === undefined ? null : Date.parse(rule.endAt);
    if (Number.isNaN(startMs)) return null;
    if (endMs !== null && (Number.isNaN(endMs) || endMs <= fromMs)) return null;
    if (fromMs < startMs) {
      return endMs !== null && startMs > endMs ? null : new Date(startMs);
    }
    const steps = Math.floor((fromMs - startMs) / intervalMs) + 1;
    const next = startMs + steps * intervalMs;
    if (endMs !== null && next > endMs) return null;
    return new Date(next);
  }

  const cron = ruleToCron(rule);
  if (!cron) return null;
  return nextByCron(cron, rule.timezone, from);
};
