import { describe, expect, it } from 'vitest';
import { parseModelJsonArray } from '@fastgpt/service/core/ai/functions/utils';

describe('parseModelJsonArray', () => {
  it.each([
    {
      name: 'keeps escaped quotes, backslashes, spaces, and newlines in valid JSON',
      answer: '["What does \\"top-k\\" mean?", "C:\\\\Users  path\\nnext"]',
      items: ['What does "top-k" mean?', 'C:\\Users  path\nnext']
    },
    {
      name: 'parses valid JSON5 directly without stripping double spaces',
      answer: "['Windows  path', 'top-k',]",
      items: ['Windows  path', 'top-k']
    },
    {
      name: 'extracts array wrapped in markdown code fences',
      answer: '```json\n["问题 1", "问题 2"]\n```',
      items: ['问题 1', '问题 2']
    },
    {
      name: 'falls back to legacy cleanup for whole-escaped quotes and literal newlines',
      answer: '[\\n\\"问题 1\\", \\"问题 2\\"\\n]',
      items: ['问题 1', '问题 2']
    }
  ])('$name', ({ answer, items }) => {
    expect(parseModelJsonArray(answer)).toEqual({
      ok: true,
      items
    });
  });

  it.each(['plain text without array', '[unclosed', 'unopened]', ']reversed['])(
    'returns missing_array when brackets are absent or reversed: %s',
    (answer) => {
      expect(parseModelJsonArray(answer)).toEqual({
        ok: false,
        stage: 'missing_array'
      });
    }
  );

  it('returns parse_json error when both primary and fallback parsing fail', () => {
    const res = parseModelJsonArray('["unterminated string]');

    expect(res).toEqual({
      ok: false,
      stage: 'parse_json',
      error: expect.any(Error)
    });
  });
});
