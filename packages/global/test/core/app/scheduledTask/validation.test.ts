import { describe, expect, it } from 'vitest';
import { validateScheduledRule } from '@fastgpt/global/core/app/scheduledTask/validation';

const paths = (issues: { path: string }[]) => issues.map((issue) => issue.path);

describe('validateScheduledRule', () => {
  it('rejects an unknown timezone', () => {
    const issues = validateScheduledRule({ type: 'daily', timezone: 'No/SuchZone', time: '09:00' });
    expect(paths(issues)).toContain('rule.timezone');
  });

  it('rejects a hashed cron expression', () => {
    const issues = validateScheduledRule({
      type: 'cron',
      timezone: 'UTC',
      cronString: 'H 9 * * *'
    });
    expect(paths(issues)).toContain('rule.cronString');
  });

  it('rejects an invalid cron expression', () => {
    const issues = validateScheduledRule({
      type: 'cron',
      timezone: 'UTC',
      cronString: '0 25 * * *'
    });
    expect(paths(issues)).toContain('rule.cronString');
  });

  it('rejects out-of-range weekdays', () => {
    const issues = validateScheduledRule({
      type: 'weekly',
      timezone: 'UTC',
      time: '09:00',
      weekdays: [8]
    });
    expect(paths(issues)).toContain('rule.weekdays');
  });

  it('accepts a valid rule', () => {
    expect(
      validateScheduledRule({ type: 'daily', timezone: 'Asia/Shanghai', time: '09:00' })
    ).toEqual([]);
    expect(
      validateScheduledRule({ type: 'cron', timezone: 'UTC', cronString: '0 9 * * *' })
    ).toEqual([]);
  });
});
