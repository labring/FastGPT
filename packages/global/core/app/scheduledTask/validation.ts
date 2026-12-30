import type { ScheduledRuleType, ScheduledTaskInputType } from './type';

const UNIT_BOUNDS = { minute: 59, hour: 23, day: 30 } as const;

export type ValidationIssue = { path: string; message: string };

const TIME_OF_DAY = /^([01]\d|2[0-3]):([0-5]\d)$/;

/**
 * 完整语义校验：取值格式（时间、重复日期、Cron 段数等）+ 时间相关/跨字段校验。
 * 随版本保存的任务只做字段类型校验，未填完的任务允许保存；本函数在「启用」与「发布」时调用。
 */
export const validateScheduledRule = (
  rule: ScheduledRuleType,
  { now = new Date() }: { now?: Date } = {}
): ValidationIssue[] => {
  const issues: ValidationIssue[] = [];

  if (!rule.timezone.trim()) {
    issues.push({ path: 'rule.timezone', message: '请选择执行时区' });
  }
  if ((rule.type === 'daily' || rule.type === 'weekly') && !TIME_OF_DAY.test(rule.time)) {
    issues.push({ path: 'rule.time', message: '请选择执行时间' });
  }
  if (rule.type === 'interval') {
    const bound = UNIT_BOUNDS[rule.intervalUnit];
    if (
      !Number.isInteger(rule.intervalValue) ||
      rule.intervalValue < 1 ||
      rule.intervalValue > bound
    ) {
      issues.push({
        path: 'rule.intervalValue',
        message: `间隔必须为整数（分钟 1-59 / 小时 1-23 / 天 1-30）`
      });
    }
    const start = Date.parse(rule.startAt);
    if (Number.isNaN(start)) {
      issues.push({ path: 'rule.startAt', message: '请选择开始时间' });
    }
    if (rule.endAt !== undefined) {
      const end = Date.parse(rule.endAt);
      if (Number.isNaN(end) || end <= start) {
        issues.push({ path: 'rule.endAt', message: '结束时间必须晚于开始时间' });
      } else if (end <= now.getTime()) {
        issues.push({ path: 'rule.endAt', message: '结束时间已过' });
      }
    }
  }

  if (rule.type === 'once') {
    const runAt = Date.parse(rule.runAt);
    if (Number.isNaN(runAt)) {
      issues.push({ path: 'rule.runAt', message: '请选择执行时间' });
    } else if (runAt <= now.getTime()) {
      issues.push({ path: 'rule.runAt', message: '一次性执行时间不可早于当前时间' });
    }
  }

  if (rule.type === 'weekly') {
    if (rule.weekdays.length === 0) {
      issues.push({ path: 'rule.weekdays', message: '请选择重复日期' });
    }
    const seen = new Set(rule.weekdays);
    if (seen.size !== rule.weekdays.length) {
      issues.push({ path: 'rule.weekdays', message: '重复日期不能重复选择' });
    }
  }

  if (rule.type === 'cron' && rule.cronString.trim().split(/\s+/).length !== 5) {
    issues.push({
      path: 'rule.cronString',
      message: 'Cron 表达式格式错误（5 段：分 时 日 月 周）'
    });
  }

  return issues;
};

export const validateScheduledTask = (
  task: ScheduledTaskInputType,
  { now = new Date() }: { now?: Date } = {}
): ValidationIssue[] => {
  const issues = validateScheduledRule(task.rule, { now });

  if (!task.name.trim()) {
    issues.push({ path: 'name', message: '请填写任务名称' });
  }

  const seenKeys = new Set<string>();
  for (const [i, v] of task.globalVariables.entries()) {
    if (seenKeys.has(v.key)) {
      issues.push({ path: `globalVariables.${i}`, message: `全局变量 ${v.key} 重复` });
    }
    seenKeys.add(v.key);
  }

  return issues;
};
