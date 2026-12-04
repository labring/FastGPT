import { describe, expect, it } from 'vitest';
import { getSTTBillableUsage, getTTSBillableUsage } from '@fastgpt/service/core/ai/audio/utils';

describe('getSTTBillableUsage', () => {
  it.each([
    undefined,
    { type: 'duration' as const },
    { type: 'duration' as const, unitPrice: 0.2 }
  ])('uses only seconds for duration pricing %j', (pricing) => {
    expect(
      getSTTBillableUsage({
        pricing,
        usage: {
          type: 'tokens',
          seconds: 3,
          input_tokens: 125,
          output_tokens: 17,
          total_tokens: 142
        }
      })
    ).toEqual({ type: 'duration', seconds: 3 });
  });
  it.each([undefined, null, -1, NaN, Infinity, -Infinity, '77'])(
    'rejects invalid seconds %s',
    (seconds) => {
      expect(getSTTBillableUsage({ usage: { seconds, total_tokens: 77 } })).toEqual({
        type: 'duration',
        seconds: 0
      });
    }
  );
  it.each([0, 0.2, 2.5, 60])('preserves %s seconds without rounding', (seconds) => {
    expect(getSTTBillableUsage({ usage: { seconds } })).toEqual({ type: 'duration', seconds });
  });
  it('accepts genuine counters independently and ignores total/seconds', () => {
    expect(
      getSTTBillableUsage({
        pricing: { type: 'tokens' },
        usage: { input_tokens: 125, output_tokens: 17, seconds: 77, total_tokens: 999 }
      })
    ).toEqual({ type: 'tokens', inputTokens: 125, outputTokens: 17 });
    for (const usage of [
      undefined,
      { seconds: 77 },
      { total_tokens: 77 },
      { type: 'duration', input_tokens: 5, output_tokens: 2, total_tokens: 7 }
    ]) {
      expect(getSTTBillableUsage({ pricing: { type: 'tokens' }, usage })).toEqual({
        type: 'tokens',
        inputTokens: 0,
        outputTokens: 0
      });
    }
  });
  it.each([undefined, null, -1, 1.5, NaN, Infinity, '77', Number.MAX_SAFE_INTEGER + 1])(
    'zeroes only the invalid side %s',
    (value) => {
      expect(
        getSTTBillableUsage({
          pricing: { type: 'tokens' },
          usage: { input_tokens: value, output_tokens: 17, total_tokens: 142 }
        })
      ).toEqual({ type: 'tokens', inputTokens: 0, outputTokens: 17 });
      expect(
        getSTTBillableUsage({
          pricing: { type: 'tokens' },
          usage: { input_tokens: 125, output_tokens: value, total_tokens: 142 }
        })
      ).toEqual({ type: 'tokens', inputTokens: 125, outputTokens: 0 });
    }
  );
  it('preserves explicit zero counters', () => {
    expect(
      getSTTBillableUsage({
        pricing: { type: 'tokens' },
        usage: { input_tokens: 0, output_tokens: 0, total_tokens: 77 }
      })
    ).toEqual({ type: 'tokens', inputTokens: 0, outputTokens: 0 });
  });
});

describe('getTTSBillableUsage', () => {
  it.each([undefined, { unitPrice: 3500 }, { type: 'characters' as const, unitPrice: 3500 }])(
    'uses input charsLength for character pricing %j',
    (pricing) => {
      expect(
        getTTSBillableUsage({
          pricing,
          charsLength: 42,
          usage: { input_tokens: 14, output_tokens: 35, total_tokens: 49 }
        })
      ).toEqual({ type: 'characters', charsLength: 42 });
    }
  );

  it('zeroes invalid charsLength in character mode', () => {
    for (const charsLength of [undefined, -1, 1.5, NaN, Infinity]) {
      expect(getTTSBillableUsage({ charsLength })).toEqual({
        type: 'characters',
        charsLength: 0
      });
    }
  });

  it('extracts input and output tokens independently in token mode and ignores chars/total', () => {
    expect(
      getTTSBillableUsage({
        pricing: { type: 'tokens', inputPrice: 1.5, outputPrice: 12 },
        charsLength: 42,
        usage: { input_tokens: 14, output_tokens: 35, total_tokens: 999 }
      })
    ).toEqual({ type: 'tokens', inputTokens: 14, outputTokens: 35 });

    expect(
      getTTSBillableUsage({
        pricing: { type: 'tokens' },
        charsLength: 42,
        usage: { input_tokens: 14, output_tokens: 0, total_tokens: 14 }
      })
    ).toEqual({ type: 'tokens', inputTokens: 14, outputTokens: 0 });

    expect(
      getTTSBillableUsage({
        pricing: { type: 'tokens' },
        charsLength: 42,
        usage: { total_tokens: 99 }
      })
    ).toEqual({ type: 'tokens', inputTokens: 0, outputTokens: 0 });

    expect(
      getTTSBillableUsage({
        pricing: { type: 'tokens' },
        charsLength: 42,
        usage: { input_tokens: -1, output_tokens: 35 }
      })
    ).toEqual({ type: 'tokens', inputTokens: 0, outputTokens: 35 });

    // Supports prompt_tokens / completion_tokens aliases and prefers explicit standard fields (including 0).
    expect(
      getTTSBillableUsage({
        pricing: { type: 'tokens', inputPrice: 600, outputPrice: 12000 },
        charsLength: 42,
        usage: { prompt_tokens: 21, completion_tokens: 272 }
      })
    ).toEqual({ type: 'tokens', inputTokens: 21, outputTokens: 272 });

    expect(
      getTTSBillableUsage({
        pricing: { type: 'tokens' },
        usage: { input_tokens: 0, prompt_tokens: 21, output_tokens: 0, completion_tokens: 272 }
      })
    ).toEqual({ type: 'tokens', inputTokens: 0, outputTokens: 0 });

    expect(
      getTTSBillableUsage({
        pricing: { type: 'tokens' },
        usage: { input_tokens: 10, prompt_tokens: 21, completion_tokens: 272 }
      })
    ).toEqual({ type: 'tokens', inputTokens: 10, outputTokens: 272 });
  });
});
