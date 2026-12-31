import { parseCronNextTimeFrom } from '../../../common/string/time';
import type { ScheduledRuleType } from './type';

const UNIT_MINUTES = { minute: 1, hour: 60, day: 1440 } as const;
const HOUR_MS = 60 * 60 * 1000;

/** 规则转 5 段 cron；interval 无法用 cron 表达时返回 null */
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

/** Cron 下一次执行时间；表达式非法（含 H 哈希）或时区非法时返回 null（与仓库统一解析口径一致）。 */
const nextByCron = (cron: string, timezone: string, from: Date): Date | null =>
  parseCronNextTimeFrom({ cronString: cron, timezone, from });

/**
 * 计算规则的下次执行时间；返回 null 表示不再执行（未启用/规则或时区非法）。
 * daily/weekly/cron 统一转 5 段 cron 求值（IANA 时区、夏令时正确）；
 * interval 用纯时间运算：首次对齐到给定时区内的下一个整点（0 分），之后每 intervalValue 个
 * intervalUnit 执行一次——传入上一次时间槽时以它为基准整周期推进，扫描延迟时跳过已错过的槽位，
 * 不再按当前小时重新锚定，避免执行时刻逐次漂移。
 */
export const nextRunAt = (
  rule: ScheduledRuleType,
  { from = new Date(), previousRunAt }: { from?: Date; previousRunAt?: Date | null } = {}
): Date | null => {
  const fromMs = from.getTime();

  if (rule.type === 'interval') {
    const intervalMs = rule.intervalValue * UNIT_MINUTES[rule.intervalUnit] * 60 * 1000;
    if (previousRunAt) {
      const baseMs = previousRunAt.getTime();
      if (!Number.isFinite(baseMs)) return null;
      const steps = Math.max(1, Math.floor((fromMs - baseMs) / intervalMs) + 1);
      return new Date(baseMs + steps * intervalMs);
    }
    // Figma annotation「下个小时0点执行」：首次按下一个整点（时区内的 0 分）对齐。
    const hourStartMs = startOfHourInTimezone(from, rule.timezone);
    return new Date(hourStartMs + HOUR_MS);
  }

  const cron = ruleToCron(rule);
  if (!cron) return null;
  return nextByCron(cron, rule.timezone, from);
};

/** 校验 5 段 Cron 是否可解析（表达式非法、H 哈希语法或时区非法都判为无效）。 */
export const isValidCronExpression = (cron: string, timezone = 'UTC'): boolean => {
  const trimmed = cron.trim();
  if (trimmed.split(/\s+/).length !== 5) return false;
  return nextByCron(trimmed, timezone, new Date()) !== null;
};

/** 校验是否为受支持的 IANA 时区（运行环境无法识别时返回 false）。 */
export const isValidTimezone = (timezone: string): boolean => {
  const trimmed = timezone.trim();
  if (!trimmed) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed }).format(new Date());
    return true;
  } catch {
    return false;
  }
};
