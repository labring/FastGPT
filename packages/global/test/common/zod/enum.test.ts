import { describe, expect, expectTypeOf, it } from 'vitest';
import z from 'zod';
import { createSchema } from 'zod-openapi';
import {
  fallbackEnum,
  fallbackNumericEnum,
  optionalFallbackEnum,
  requiredFallbackEnum,
  strictEnum,
  UNKNOWN_ENUM_VALUE
} from '@fastgpt/global/common/zod/enum';
import { openApiDocumentOptions } from '@fastgpt/global/openapi/generation';

enum SampleStrEnum {
  alpha = 'alpha',
  beta = 'beta'
}

enum SampleWithUnknownEnum {
  online = 'online',
  api = 'api',
  unknown = 'unknown'
}

enum SampleNumEnum {
  waiting = 0,
  running = 1,
  done = 2
}

describe('fallbackEnum', () => {
  it('supports TS string enum with default unknown fallback and preserves nominal enum narrowing', () => {
    const schema = fallbackEnum(SampleStrEnum);

    expect(schema.parse(SampleStrEnum.alpha)).toBe(SampleStrEnum.alpha);
    for (const invalid of ['legacy_v1', '', null, undefined, 123, {}]) {
      expect(schema.parse(invalid)).toBe(UNKNOWN_ENUM_VALUE);
    }

    type Output = z.infer<typeof schema>;
    expectTypeOf<Output>().toEqualTypeOf<SampleStrEnum | 'unknown'>();

    // 验证入口显式收窄后可直接传入消费纯净 TS enum 的核心业务函数。
    const consumePureEnum = (value: SampleStrEnum) => value;
    const parsed = schema.parse('alpha');
    if (parsed !== UNKNOWN_ENUM_VALUE) {
      expect(consumePureEnum(parsed)).toBe(SampleStrEnum.alpha);
    }
  });

  it('reuses existing unknown member without duplicating enum values', () => {
    const schema = fallbackEnum(SampleWithUnknownEnum);

    expect(schema.parse(SampleWithUnknownEnum.api)).toBe(SampleWithUnknownEnum.api);
    expect(schema.parse('deleted_channel')).toBe(SampleWithUnknownEnum.unknown);

    const { schema: oas } = createSchema(schema, { io: 'output' });
    expect(oas).toMatchObject({
      type: 'string',
      enum: ['online', 'api', 'unknown']
    });
  });

  it('supports tuple literal list and explicit safe fallback value', () => {
    const unknownSchema = fallbackEnum(['fastAgent', 'piAgent']);
    expect(unknownSchema.parse('piAgent')).toBe('piAgent');
    expect(unknownSchema.parse('oldAgent')).toBe('unknown');
    expectTypeOf<z.infer<typeof unknownSchema>>().toEqualTypeOf<
      'fastAgent' | 'piAgent' | 'unknown'
    >();

    const defaultSchema = fallbackEnum(['auto', 'responses', 'chat_completions'], 'auto');
    expect(defaultSchema.parse('responses')).toBe('responses');
    expect(defaultSchema.parse('legacy_protocol')).toBe('auto');
    expect(defaultSchema.parse(undefined)).toBe('auto');
    expectTypeOf<z.infer<typeof defaultSchema>>().toEqualTypeOf<
      'auto' | 'responses' | 'chat_completions'
    >();

    const enumDefaultSchema = fallbackEnum(SampleStrEnum, SampleStrEnum.alpha);
    expect(enumDefaultSchema.parse('bad')).toBe(SampleStrEnum.alpha);
    expectTypeOf<z.infer<typeof enumDefaultSchema>>().toEqualTypeOf<SampleStrEnum>();
  });

  it('preserves undefined without fabricating unknown when wrapped in .optional()', () => {
    const schema = z.object({
      kind: fallbackEnum(SampleStrEnum).optional()
    });

    expect(schema.parse({})).toEqual({});
    expect(schema.parse({ kind: undefined })).toEqual({ kind: undefined });
    expect(schema.parse({ kind: 'legacy' })).toEqual({ kind: 'unknown' });
    expect(schema.parse({ kind: null })).toEqual({ kind: 'unknown' });
    expect(schema.parse({ kind: SampleStrEnum.beta })).toEqual({ kind: SampleStrEnum.beta });
  });
});

describe('fallbackNumericEnum', () => {
  it('preserves valid numeric values including 0 and falls back invalid values to safe numeric member', () => {
    const schema = fallbackNumericEnum(SampleNumEnum, SampleNumEnum.waiting);

    expect(schema.parse(0)).toBe(SampleNumEnum.waiting);
    expect(schema.parse(SampleNumEnum.done)).toBe(SampleNumEnum.done);
    // 拒绝 TS 数字枚举的反向字符串键名，统一回退到指定数字成员。
    for (const invalid of ['waiting', '0', 99, -1, null, undefined, NaN]) {
      expect(schema.parse(invalid)).toBe(SampleNumEnum.waiting);
    }

    expectTypeOf<z.infer<typeof schema>>().toEqualTypeOf<SampleNumEnum>();
  });
});

describe('optionalFallbackEnum', () => {
  it('normalizes missing and invalid values to undefined for string and numeric enums', () => {
    const strSchema = optionalFallbackEnum(SampleStrEnum);
    expect(strSchema.parse(SampleStrEnum.alpha)).toBe(SampleStrEnum.alpha);
    for (const invalid of [undefined, null, '', 'legacy', 0, {}]) {
      expect(strSchema.parse(invalid)).toBeUndefined();
    }
    expectTypeOf<z.infer<typeof strSchema>>().toEqualTypeOf<SampleStrEnum | undefined>();

    const numSchema = optionalFallbackEnum(SampleNumEnum);
    expect(numSchema.parse(0)).toBe(SampleNumEnum.waiting);
    expect(numSchema.parse(2)).toBe(SampleNumEnum.done);
    for (const invalid of [undefined, null, 'waiting', '0', 99]) {
      expect(numSchema.parse(invalid)).toBeUndefined();
    }
    expectTypeOf<z.infer<typeof numSchema>>().toEqualTypeOf<SampleNumEnum | undefined>();

    const tupleSchema = optionalFallbackEnum(['day', 'month']);
    expect(tupleSchema.parse('day')).toBe('day');
    expect(tupleSchema.parse('quarter')).toBeUndefined();
    expectTypeOf<z.infer<typeof tupleSchema>>().toEqualTypeOf<'day' | 'month' | undefined>();
  });
});

describe('requiredFallbackEnum', () => {
  it('rejects missing, null, empty string and non-string while degrading unknown strings', () => {
    const schema = requiredFallbackEnum(SampleStrEnum);

    expect(schema.parse(SampleStrEnum.beta)).toBe(SampleStrEnum.beta);
    expect(schema.parse('legacy_status')).toBe(UNKNOWN_ENUM_VALUE);

    for (const rejected of [undefined, null, '', 123, false, {}]) {
      expect(schema.safeParse(rejected).success).toBe(false);
    }
    expectTypeOf<z.infer<typeof schema>>().toEqualTypeOf<SampleStrEnum | 'unknown'>();

    const withDefault = requiredFallbackEnum(['asc', 'desc'], 'desc');
    expect(withDefault.parse('legacy_order')).toBe('desc');
    expect(withDefault.safeParse(undefined).success).toBe(false);
    expectTypeOf<z.infer<typeof withDefault>>().toEqualTypeOf<'asc' | 'desc'>();
  });

  it('keeps OpenAPI required flag, exact enum values, and chained .meta() descriptions', () => {
    const bodySchema = z.object({
      status: requiredFallbackEnum(SampleStrEnum).meta({
        description: '业务状态',
        example: SampleStrEnum.alpha
      }),
      optionalMode: optionalFallbackEnum(['fast', 'slow']).meta({
        description: '可选模式'
      })
    });

    const { schema: inputDoc } = createSchema(bodySchema, {
      io: 'input',
      opts: openApiDocumentOptions
    });
    expect(inputDoc).toMatchObject({
      type: 'object',
      required: ['status'],
      properties: {
        status: {
          type: 'string',
          enum: ['alpha', 'beta'],
          description: '业务状态',
          example: 'alpha'
        },
        optionalMode: {
          type: 'string',
          enum: ['fast', 'slow'],
          description: '可选模式'
        }
      }
    });
    expect(inputDoc).not.toHaveProperty('properties.status.minLength');

    const { schema: outputDoc } = createSchema(bodySchema, {
      io: 'output',
      opts: openApiDocumentOptions
    });
    expect(outputDoc).toMatchObject({
      type: 'object',
      required: ['status'],
      properties: {
        status: {
          type: 'string',
          enum: ['alpha', 'beta', 'unknown'],
          description: '业务状态',
          example: 'alpha'
        }
      }
    });
    expect(outputDoc).not.toHaveProperty('properties.status.default');
  });
});

describe('strictEnum', () => {
  it('rejects unknown values and works natively as a discriminatedUnion discriminator', () => {
    const opSchema = strictEnum(['$eq', '$ne'], { reason: 'discriminatedUnion 判别键' });
    expect(opSchema.parse('$eq')).toBe('$eq');
    expect(opSchema.safeParse('$legacy').success).toBe(false);

    const conditionSchema = z.discriminatedUnion('op', [
      z.object({ op: opSchema, value: z.string() }),
      z.object({ op: z.literal('$empty') })
    ]);
    expect(conditionSchema.parse({ op: '$eq', value: 'ok' })).toEqual({ op: '$eq', value: 'ok' });
    expect(conditionSchema.safeParse({ op: '$legacy', value: 'x' }).success).toBe(false);

    const numStrict = strictEnum(SampleNumEnum, { reason: '写路径状态严格校验' });
    expect(numStrict.parse(1)).toBe(SampleNumEnum.running);
    expect(numStrict.safeParse('running').success).toBe(false);
    expectTypeOf<z.infer<typeof numStrict>>().toEqualTypeOf<SampleNumEnum>();
  });
});
