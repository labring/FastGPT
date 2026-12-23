import { describe, expect, it } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  NativeFullTextProviderSchema,
  SqlFullTextProviderSchema
} from '@fastgpt/global/core/dataset/fullText/schema';

describe('dataset fullText provider schemas', () => {
  it('accepts supported SQL providers and strictly rejects unsupported values', () => {
    for (const provider of ['pg', 'oceanbase', 'seekdb', 'opengauss'] as const) {
      expect(SqlFullTextProviderSchema.parse(provider)).toBe(provider);
      expect(NativeFullTextProviderSchema.parse(provider)).toBe(provider);
    }
    expect(NativeFullTextProviderSchema.parse('mongo')).toBe('mongo');

    for (const invalid of ['mongo', UNKNOWN_ENUM_VALUE, 'future_sql']) {
      const parsed = SqlFullTextProviderSchema.safeParse(invalid);
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.code).toBe('invalid_value');
      }
    }

    for (const invalid of [UNKNOWN_ENUM_VALUE, 'es']) {
      expect(NativeFullTextProviderSchema.safeParse(invalid).success).toBe(false);
    }
  });
});
