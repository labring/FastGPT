import { describe, expect, it } from 'vitest';
import {
  isStreamCompletionResponse,
  isValidToolArguments,
  normalizeCompletionFinishReason,
  normalizeLLMUsage,
  normalizeNativeToolCalls,
  reconcileFinalToolCalls
} from '@fastgpt/service/core/ai/llm/request/response/normalize';

describe('normalizeNativeToolCalls', () => {
  it('should normalize copies and keep only declared tools', () => {
    const toolCalls = [
      {
        id: 'a',
        type: 'function' as const,
        function: { name: 'functions.search', arguments: ' \t' }
      },
      { id: 'b', type: 'function' as const, function: { name: 'unknown', arguments: '{}' } }
    ];
    const result = normalizeNativeToolCalls({
      toolCalls,
      toolNames: new Set(['search'])
    });
    expect(result).toEqual([
      { id: 'a', type: 'function', function: { name: 'search', arguments: '{}' } }
    ]);
    expect(toolCalls[0].function).toEqual({ name: 'functions.search', arguments: ' \t' });
  });

  it('should tolerate non-string or missing name and arguments from raw provider responses', () => {
    const toolCalls = [
      { id: 'null_args', type: 'function', function: { name: 'search', arguments: null } },
      { id: 'missing_args', type: 'function', function: { name: 'search' } },
      { id: 'object_args', type: 'function', function: { name: 'search', arguments: { q: 1 } } },
      { id: 'number_args', type: 'function', function: { name: 'search', arguments: 1 } },
      { id: 'missing_function', type: 'function' },
      { id: 'null_name', type: 'function', function: { name: null, arguments: '{}' } }
    ] as any[];

    const result = normalizeNativeToolCalls({
      toolCalls,
      toolNames: new Set(['search'])
    });

    expect(result).toEqual([
      { id: 'null_args', type: 'function', function: { name: 'search', arguments: '{}' } },
      { id: 'missing_args', type: 'function', function: { name: 'search', arguments: '{}' } },
      { id: 'object_args', type: 'function', function: { name: 'search', arguments: '{"q":1}' } },
      { id: 'number_args', type: 'function', function: { name: 'search', arguments: '1' } }
    ]);
  });

  it('should filter malformed tools without modifying the raw calls', () => {
    const result = normalizeNativeToolCalls({
      toolCalls: [
        { id: 'broken', type: 'function', function: { name: null, arguments: null } }
      ] as any,
      toolNames: new Set(['search'])
    });

    expect(result).toEqual([]);
  });
});

describe('normalizeCompletionFinishReason', () => {
  it('should prefer error over raw finish reason', () => {
    expect(
      normalizeCompletionFinishReason({
        rawFinishReason: 'stop',
        isStreamResponse: true,
        hasResponse: true,
        error: new Error('failed')
      })
    ).toBe('error');
  });

  it('should keep raw finish reason when it exists', () => {
    expect(
      normalizeCompletionFinishReason({
        rawFinishReason: 'tool_calls',
        isStreamResponse: true,
        hasResponse: true
      })
    ).toBe('tool_calls');
  });

  it('should mark partial stream response without finish reason as abnormal close', () => {
    expect(
      normalizeCompletionFinishReason({
        rawFinishReason: null,
        isStreamResponse: true,
        hasResponse: true
      })
    ).toBe('abnormal_close');
  });

  it('should fill stop for non-stream or empty stream without finish reason', () => {
    expect(
      normalizeCompletionFinishReason({
        rawFinishReason: undefined,
        isStreamResponse: false,
        hasResponse: false
      })
    ).toBe('stop');
  });
});

describe('isStreamCompletionResponse', () => {
  it('should detect stream responses by iterator or controller fields', () => {
    expect(isStreamCompletionResponse({ iterator: () => undefined } as any)).toBe(true);
    expect(isStreamCompletionResponse({ controller: { abort: () => undefined } } as any)).toBe(
      true
    );
  });

  it('should reject non-object and normal completion responses', () => {
    expect(isStreamCompletionResponse(null as any)).toBe(false);
    expect(isStreamCompletionResponse({ choices: [] } as any)).toBe(false);
  });
});

describe('normalizeLLMUsage', () => {
  it.each([
    [{}, [undefined, undefined]],
    [{ prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } }, [0, 0]],
    [
      { prompt_cache_hit_tokens: 2.5, cache_creation_tokens: Number.MAX_SAFE_INTEGER + 1 },
      [undefined, undefined]
    ],
    [{ prompt_tokens_details: { cached_tokens: 600 } }, [600, undefined]],
    [{ cache_creation_tokens: 200, prompt_tokens_details: { cached_tokens: 600 } }, [600, 200]],
    [{ prompt_tokens_details: { cached_tokens: 600, cache_write_tokens: 200 } }, [600, 200]],
    [
      {
        prompt_tokens: 2006,
        prompt_tokens_details: {
          cached_tokens: 1920,
          cache_creation_tokens: 32,
          cache_write_tokens: 64
        }
      },
      [1920, 64]
    ],
    [
      {
        prompt_tokens_details: {
          cache_read_tokens: 500,
          cached_tokens: 600,
          cache_creation_tokens: 200
        }
      },
      [500, 200]
    ],
    [{ prompt_cache_hit_tokens: 600 }, [600, undefined]],
    [
      { cache_creation_tokens: 0, prompt_tokens_details: { cache_creation_tokens: 200 } },
      [undefined, 0]
    ],
    [{ cache_creation_tokens: 2000, prompt_tokens_details: { cached_tokens: 2000 } }, [0, 1000]],
    [
      { cache_creation_tokens: NaN, prompt_tokens_details: { cached_tokens: Infinity } },
      [undefined, undefined]
    ],
    [
      { cache_creation_tokens: -10, prompt_tokens_details: { cached_tokens: -5 } },
      [undefined, undefined]
    ],
    [{ prompt_tokens: NaN, prompt_cache_hit_tokens: 100 }, [undefined, undefined]],
    [{ prompt_tokens: NaN, prompt_cache_hit_tokens: 0 }, [0, undefined]]
  ])('normalizes provider cache fields: %j', (fields, expected) => {
    const { cacheReadTokens, cacheCreationTokens } = normalizeLLMUsage({
      prompt_tokens: 1000,
      completion_tokens: 20,
      total_tokens: 1020,
      ...fields
    });
    expect([cacheReadTokens, cacheCreationTokens]).toEqual(expected);
  });
});

describe('isValidToolArguments', () => {
  it('accepts only JSON object strings and rejects empty, truncated, and non-object JSON', () => {
    expect(isValidToolArguments('{}')).toBe(true);
    expect(isValidToolArguments('{"a":1}')).toBe(true);
    expect(isValidToolArguments(' { "spaced": true } ')).toBe(true);

    expect(isValidToolArguments('')).toBe(false);
    expect(isValidToolArguments('   ')).toBe(false);
    expect(isValidToolArguments('{"q":')).toBe(false);
    expect(isValidToolArguments('{')).toBe(false);
    expect(isValidToolArguments('[1,2]')).toBe(false);
    expect(isValidToolArguments('"plain-string"')).toBe(false);
    expect(isValidToolArguments('123')).toBe(false);
    expect(isValidToolArguments('true')).toBe(false);
    expect(isValidToolArguments('null')).toBe(false);
    expect(isValidToolArguments({})).toBe(false);
  });
});

describe('reconcileFinalToolCalls', () => {
  const mkCall = (id: string, args: string, name = 'search') => ({
    id,
    type: 'function' as const,
    function: { name, arguments: args }
  });

  it.each(['close', 'error', 'content_filter'] as const)(
    'drops all tool calls on %s even when arguments are valid JSON objects',
    (finishReason) => {
      const result = reconcileFinalToolCalls({
        toolCalls: [mkCall('valid', '{"q":"ok"}'), mkCall('broken', '{"q":')],
        finishReason
      });

      expect(result.toolCalls).toEqual([]);
      expect(result.blockedToolCalls).toEqual({});
    }
  );

  it('rewrites all tool call arguments to {} and marks length (preserving moderation) on length', () => {
    const result = reconcileFinalToolCalls({
      toolCalls: [
        mkCall('trunc', '{"q":"incomplete'),
        mkCall('valid_looking', '{"q":"ok"}'),
        mkCall('mod', '{}')
      ],
      finishReason: 'length',
      moderatedToolCallIds: new Set(['mod'])
    });

    expect(result.toolCalls).toEqual([
      mkCall('trunc', '{}'),
      mkCall('valid_looking', '{}'),
      mkCall('mod', '{}')
    ]);
    expect(result.blockedToolCalls).toEqual({
      trunc: 'length',
      valid_looking: 'length',
      mod: 'moderation'
    });
  });

  it('keeps valid or empty calls and drops truncated or non-object calls on abnormal_close', () => {
    const valid = mkCall('ok', '{"q": 1}');
    const result = reconcileFinalToolCalls({
      toolCalls: [
        valid,
        mkCall('empty', '   '),
        mkCall('trunc', '{"q":'),
        mkCall('arr', '[1,2]'),
        mkCall('str', '"plain"'),
        mkCall('mod', '{}')
      ],
      finishReason: 'abnormal_close',
      moderatedToolCallIds: new Set(['mod'])
    });

    expect(result.toolCalls).toEqual([valid, mkCall('empty', '{}'), mkCall('mod', '{}')]);
    expect(result.toolCalls?.[0]).toBe(valid);
    expect(result.blockedToolCalls).toEqual({ mod: 'moderation' });
  });

  it.each(['tool_calls', 'function_call', 'stop'] as const)(
    'keeps valid/empty calls and rewrites invalid/non-object calls to {} with invalid_args on %s',
    (finishReason) => {
      const valid = mkCall('ok', ' { "q": 1 } ');
      const result = reconcileFinalToolCalls({
        toolCalls: [
          valid,
          mkCall('empty', ''),
          mkCall('trunc', '{"q":'),
          mkCall('arr', '[1,2]'),
          mkCall('num', '123'),
          mkCall('null_val', 'null'),
          mkCall('mod', '{}')
        ],
        finishReason,
        moderatedToolCallIds: new Set(['mod'])
      });

      expect(result.toolCalls).toEqual([
        valid,
        mkCall('empty', '{}'),
        mkCall('trunc', '{}'),
        mkCall('arr', '{}'),
        mkCall('num', '{}'),
        mkCall('null_val', '{}'),
        mkCall('mod', '{}')
      ]);
      expect(result.toolCalls?.[0]).toBe(valid);
      expect(result.blockedToolCalls).toEqual({
        trunc: 'invalid_args',
        arr: 'invalid_args',
        num: 'invalid_args',
        null_val: 'invalid_args',
        mod: 'moderation'
      });
    }
  );
});
