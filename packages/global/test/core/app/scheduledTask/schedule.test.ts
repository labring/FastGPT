import { describe, expect, it } from 'vitest';
import {
  isValidCronExpression,
  isValidTimezone,
  nextRunAt
} from '@fastgpt/global/core/app/scheduledTask/schedule';
import type { ScheduledRuleType } from '@fastgpt/global/core/app/scheduledTask/type';

const iso = (date: Date | null) => (date ? date.toISOString() : null);

const intervalRule: ScheduledRuleType = {
  type: 'interval',
  timezone: 'UTC',
  intervalValue: 40,
  intervalUnit: 'minute'
};

describe('nextRunAt interval anchoring', () => {
  it('aligns the first run to the next hour boundary of the rule timezone', () => {
    const from = new Date('2026-01-01T10:07:00.000Z');
    expect(iso(nextRunAt(intervalRule, { from }))).toBe('2026-01-01T11:00:00.000Z');
  });

  it('aligns to the next hour boundary in a non-UTC timezone', () => {
    const rule: ScheduledRuleType = { ...intervalRule, timezone: 'Asia/Shanghai' };
    const from = new Date('2026-01-01T02:07:00.000Z');
    expect(iso(nextRunAt(rule, { from }))).toBe('2026-01-01T03:00:00.000Z');
  });

  it('advances by whole periods from the claimed slot', () => {
    const first = new Date('2026-01-01T11:00:00.000Z');
    expect(iso(nextRunAt(intervalRule, { from: first, previousRunAt: first }))).toBe(
      '2026-01-01T11:40:00.000Z'
    );
    const second = new Date('2026-01-01T11:40:00.000Z');
    expect(iso(nextRunAt(intervalRule, { from: second, previousRunAt: second }))).toBe(
      '2026-01-01T12:20:00.000Z'
    );
  });

  it('skips slots already missed when the scan is delayed', () => {
    const claimed = new Date('2026-01-01T11:00:00.000Z');
    const now = new Date('2026-01-01T11:50:00.000Z');
    expect(iso(nextRunAt(intervalRule, { from: now, previousRunAt: claimed }))).toBe(
      '2026-01-01T12:20:00.000Z'
    );
  });

  it('never drifts when advanced repeatedly from the claimed slot', () => {
    let slot = new Date('2026-01-01T11:00:00.000Z');
    const slots: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const next = nextRunAt(intervalRule, { from: slot, previousRunAt: slot });
      expect(next).not.toBeNull();
      slots.push(iso(next)!);
      slot = next!;
    }
    expect(slots).toEqual([
      '2026-01-01T11:40:00.000Z',
      '2026-01-01T12:20:00.000Z',
      '2026-01-01T13:00:00.000Z',
      '2026-01-01T13:40:00.000Z'
    ]);
  });
});

describe('cron and timezone safety', () => {
  it('rejects hashed cron expressions that drift between parses', () => {
    expect(isValidCronExpression('H 9 * * *', 'UTC')).toBe(false);
    expect(nextRunAt({ type: 'cron', timezone: 'UTC', cronString: 'H 9 * * *' })).toBeNull();
  });

  it('rejects rules in an unknown timezone', () => {
    expect(isValidCronExpression('0 9 * * *', 'No/SuchZone')).toBe(false);
    expect(nextRunAt({ type: 'daily', timezone: 'No/SuchZone', time: '09:00' })).toBeNull();
  });

  it('rejects out-of-range weekdays', () => {
    expect(nextRunAt({ type: 'weekly', timezone: 'UTC', time: '09:00', weekdays: [8] })).toBeNull();
  });

  it('accepts a normal cron expression', () => {
    expect(isValidCronExpression('0 9 * * *', 'UTC')).toBe(true);
    expect(nextRunAt({ type: 'cron', timezone: 'UTC', cronString: '0 9 * * *' })).not.toBeNull();
  });
});

describe('isValidTimezone', () => {
  it('accepts IANA zones and rejects unknown ones', () => {
    expect(isValidTimezone('Asia/Shanghai')).toBe(true);
    expect(isValidTimezone('UTC')).toBe(true);
    expect(isValidTimezone('No/SuchZone')).toBe(false);
    expect(isValidTimezone('  ')).toBe(false);
  });
});
