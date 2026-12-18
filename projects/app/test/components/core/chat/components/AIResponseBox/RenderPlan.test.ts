import { describe, expect, it } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { getPlanStepStatusStyle } from '@/components/core/chat/components/AIResponseBox/constants';

describe('getPlanStepStatusStyle', () => {
  it('returns the expected visual styles for recognized step statuses', () => {
    expect(getPlanStepStatusStyle('pending')).toEqual({ dot: 'myGray.300' });
    expect(getPlanStepStatusStyle('in_progress')).toEqual({ dot: 'blue.500', line: 'blue.200' });
    expect(getPlanStepStatusStyle('done')).toEqual({ dot: 'green.500' });
    expect(getPlanStepStatusStyle('blocked')).toEqual({ dot: 'red.500' });
    expect(getPlanStepStatusStyle('skipped')).toEqual({ dot: 'orange.400' });
  });

  it('falls back to neutral gray style for unknown step statuses without throwing', () => {
    expect(getPlanStepStatusStyle(UNKNOWN_ENUM_VALUE)).toEqual({ dot: 'myGray.300' });
  });
});
