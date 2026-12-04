import {
  STTModelPricingSchema,
  TTSModelPricingSchema,
  LLMModelPricingSchema
} from '@fastgpt/global/core/ai/model/schema';
import { describe, expect, it } from 'vitest';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { AIModelDocumentDataType } from '@fastgpt/global/core/ai/model/schema';
import {
  calculateModelPrice,
  resolveSTTPricing,
  resolveTTSPricing,
  roundModelPrice,
  getRuntimeResolvedPriceTiers,
  MAX_MODEL_PRICE_TIERS,
  normalizeModelPricingForRead,
  normalizeModelPricingForSave,
  sanitizeModelPriceTiers
} from '@fastgpt/global/core/ai/model/pricing';
const model = {
  type: ModelTypeEnum.llm,
  scope: ModelScopeEnum.system,
  provider: 'test',
  model: 'test',
  name: 'Test',
  config: { maxContext: 100, maxResponse: 50, quoteMaxToken: 50 }
} satisfies AIModelDocumentDataType;

describe('roundModelPrice', () => {
  it.each([
    [undefined, 0],
    [0, 0],
    [2, 2],
    [0.125, 0.13],
    [1.234, 1.23],
    [9.999, 10],
    [1.005, 1.01],
    [2.675, 2.68],
    [Number.MAX_VALUE, Number.MAX_VALUE]
  ])('rounds %s to %s without changing per-call fees', (value, expected) =>
    expect(roundModelPrice(value)).toBe(expected)
  );
});

describe('sanitizeModelPriceTiers', () => {
  it('keeps increasing finite bounds, ends at an open or blank row and caps the tier count', () => {
    expect(sanitizeModelPriceTiers()).toEqual([]);
    expect(
      Reflect.apply(sanitizeModelPriceTiers, undefined, [
        [
          { maxInputTokensK: -1, inputPrice: NaN, outputPrice: Infinity },
          { maxInputTokensK: 4, inputPrice: 1, outputPrice: 2 },
          { maxInputTokensK: 4, inputPrice: 5, outputPrice: 5 },
          { inputPrice: undefined, outputPrice: undefined }
        ]
      ])
    ).toEqual([
      { maxInputTokensK: 0, inputPrice: 0, outputPrice: 0 },
      { maxInputTokensK: 4, inputPrice: 1, outputPrice: 2 }
    ]);
    expect(
      sanitizeModelPriceTiers([
        { inputPrice: 0, outputPrice: 2 },
        { maxInputTokensK: 4, inputPrice: 8, outputPrice: 8 }
      ])
    ).toEqual([{ inputPrice: 0, outputPrice: 2 }]);
    expect(
      sanitizeModelPriceTiers(
        Array.from({ length: 6 }, (_, i) => ({
          maxInputTokensK: i + 1,
          inputPrice: 1,
          outputPrice: 2
        }))
      )
    ).toHaveLength(MAX_MODEL_PRICE_TIERS);
    expect(
      Reflect.apply(sanitizeModelPriceTiers, undefined, [
        [{ maxInputTokensK: 1, inputPrice: undefined, outputPrice: 2 }]
      ])
    ).toEqual([{ maxInputTokensK: 1, inputPrice: 0, outputPrice: 2 }]);
  });
});

describe('getRuntimeResolvedPriceTiers', () => {
  it('reads only new pricing and supports missing configuration', () => {
    const tiers = [{ inputPrice: 1, outputPrice: 2 }];
    expect(getRuntimeResolvedPriceTiers({ pricing: { tiers } })).toEqual(tiers);
    expect(getRuntimeResolvedPriceTiers()).toEqual([]);
  });
});

describe('calculateModelPrice', () => {
  it.each([
    { cache: {}, expected: 28 },
    { cache: { cacheReadPrice: 0.2, cacheCreationPrice: 2.5 }, expected: 17.7 },
    { cache: { cacheReadPrice: 0 }, expected: 16 },
    { cache: { cacheCreationPrice: 0 }, expected: 26 },
    { cache: { cacheReadPrice: 0, cacheCreationPrice: 0 }, expected: 14 }
  ])('splits total input into ordinary and cached tokens: $cache', ({ cache, expected }) => {
    const config = {
      ...model,
      pricing: { tiers: [{ inputPrice: 2, outputPrice: 4, ...cache }] }
    };
    expect(
      calculateModelPrice({
        config,
        inputTokens: 10000000,
        outputTokens: 2000000,
        cacheReadTokens: 6000000,
        cacheCreationTokens: 1000000
      }).totalPoints
    ).toBeCloseTo(expected);
  });

  it.each([
    { read: 200, write: 200, expected: 0.00002 },
    { read: -5, write: -5, expected: 0.0002 },
    { read: NaN, write: Infinity, expected: 0.0002 },
    { read: 60, write: 100, expected: 0.000112 }
  ])('bounds cache counts by total input: $read / $write', ({ read, write, expected }) => {
    const config = {
      ...model,
      pricing: {
        tiers: [{ inputPrice: 2, outputPrice: 4, cacheReadPrice: 0.2, cacheCreationPrice: 2.5 }]
      }
    };
    expect(
      calculateModelPrice({
        config,
        inputTokens: 100,
        cacheReadTokens: read,
        cacheCreationTokens: write
      }).totalPoints
    ).toBeCloseTo(expected, 10);
  });

  it('selects a tier by total input, including caches, and keeps team models free', () => {
    const config = {
      ...model,
      pricing: {
        tiers: [
          { maxInputTokensK: 5, inputPrice: 1000, outputPrice: 1000, cacheReadPrice: 0 },
          { inputPrice: 2000, outputPrice: 4000, cacheReadPrice: 200, cacheCreationPrice: 2500 }
        ]
      }
    };
    const usage = {
      inputTokens: 10000,
      outputTokens: 2000,
      cacheReadTokens: 6000,
      cacheCreationTokens: 1000
    };
    expect(calculateModelPrice({ config, ...usage }).totalPoints).toBeCloseTo(17.7);
    expect(
      calculateModelPrice({ config: { ...config, scope: ModelScopeEnum.team }, ...usage })
        .totalPoints
    ).toBe(0);
    expect(calculateModelPrice({ config, inputTokens: NaN, outputTokens: -1 }).totalPoints).toBe(0);
  });
  it('uses right-closed input tiers, deriving lower bounds and falling back to the last finite tier', () => {
    const config = {
      ...model,
      pricing: {
        tiers: [
          { maxInputTokensK: 4, inputPrice: 1000, outputPrice: 2000 },
          { maxInputTokensK: 10, inputPrice: 3000, outputPrice: 4000 }
        ]
      }
    };
    for (const [inputTokens, totalPoints, tierIndex] of [
      [0, 0.002, 0],
      [3999, 4.001, 0],
      [4000, 4.002, 0],
      [4001, 12.007, 1],
      [10001, 30.007, 1]
    ]) {
      const result = calculateModelPrice({ config, inputTokens, outputTokens: 1 });
      expect(result.matchedTier).toEqual(config.pricing.tiers[tierIndex]);
      expect(result.totalPoints).toBe(totalPoints);
    }
    // 常见 K Tokens 边界（如 272K = 272000）精确匹配首档，同时单价按 M Tokens 结算。
    expect(
      calculateModelPrice({
        config: {
          ...model,
          pricing: {
            tiers: [
              { maxInputTokensK: 272, inputPrice: 1680, outputPrice: 8400 },
              { inputPrice: 3360, outputPrice: 12600 }
            ]
          }
        },
        inputTokens: 272000,
        outputTokens: 1000
      })
    ).toMatchObject({
      matchedTier: { maxInputTokensK: 272, inputPrice: 1680, outputPrice: 8400 },
      totalPoints: 465.36
    });
    expect(
      calculateModelPrice({
        config: {
          ...model,
          pricing: {
            tiers: [
              { maxInputTokensK: 0, inputPrice: 1, outputPrice: 1 },
              { inputPrice: 2, outputPrice: 3 }
            ]
          }
        },
        inputTokens: 1
      }).totalPoints
    ).toBe(0.000002);
  });
  it('uses the first tier for all inputs when it has no K limit', () => {
    const pricing = LLMModelPricingSchema.parse({
      tiers: [
        { inputPrice: 1000, outputPrice: 2000 },
        { inputPrice: 3000, outputPrice: 4000 }
      ]
    });
    const firstTier = { inputPrice: 1000, outputPrice: 2000 };
    expect(
      calculateModelPrice({
        config: { ...model, pricing },
        inputTokens: 200_000,
        outputTokens: 1000
      })
    ).toEqual({
      tiers: [firstTier],
      matchedTier: firstTier,
      totalPoints: 202
    });
  });
  it.each([ModelTypeEnum.embedding, ModelTypeEnum.rerank, ModelTypeEnum.tts, ModelTypeEnum.stt])(
    'fixes %s denominator by type and preserves per-call precision',
    (type) => {
      const inputTokens = type === ModelTypeEnum.stt ? 60 : 1000000;
      const pricing =
        type === ModelTypeEnum.stt
          ? { type: 'duration' as const, unitPrice: 2 }
          : type === ModelTypeEnum.tts
            ? { type: 'characters' as const, unitPrice: 2 }
            : { unitPrice: 2 };
      const config = { type, scope: ModelScopeEnum.system, pricing };
      expect(
        calculateModelPrice({
          config,
          inputTokens,
          sttUsage:
            type === ModelTypeEnum.stt ? { type: 'duration', seconds: inputTokens } : undefined,
          ttsUsage:
            type === ModelTypeEnum.tts
              ? { type: 'characters', charsLength: inputTokens }
              : undefined
        }).totalPoints
      ).toBe(2);
      expect(
        calculateModelPrice({
          config,
          inputTokens: 1,
          sttUsage: type === ModelTypeEnum.stt ? { type: 'duration', seconds: 1 } : undefined,
          ttsUsage: type === ModelTypeEnum.tts ? { type: 'characters', charsLength: 1 } : undefined
        }).totalPoints
      ).toBe(2 / inputTokens);
      expect(
        calculateModelPrice({ config: { ...config, scope: ModelScopeEnum.team }, inputTokens })
          .totalPoints
      ).toBe(0);
    }
  );
  it('ignores deprecated root prices and charges neither team nor unmigrated models', () => {
    const legacy = {
      ...model,
      inputPrice: 50,
      outputPrice: 100,
      charsPointsPrice: 100,
      priceTiers: [{ inputPrice: 10, outputPrice: 20 }]
    };
    expect(calculateModelPrice({ config: legacy, inputTokens: 1000000 }).totalPoints).toBe(0);
    expect(
      calculateModelPrice({
        config: {
          ...model,
          scope: ModelScopeEnum.team,
          pricing: { tiers: [{ inputPrice: 50, outputPrice: 100 }] }
        },
        inputTokens: 1000000
      }).totalPoints
    ).toBe(0);
    expect(calculateModelPrice({})).toMatchObject({ totalPoints: 0, tiers: [] });
    expect(calculateModelPrice({ config: {}, inputTokens: 1 }).totalPoints).toBe(0);
    expect(
      calculateModelPrice({
        config: { type: ModelTypeEnum.stt, scope: ModelScopeEnum.system },
        inputTokens: 60
      }).totalPoints
    ).toBe(0);
  });
});

const tieredModel = {
  ...model,
  pricing: { tiers: [{ maxInputTokensK: 4, inputPrice: 1.005, outputPrice: 2.675 }] }
};
const roundedTiers = [{ maxInputTokensK: 4, inputPrice: 1.01, outputPrice: 2.68 }];
const sttModel = {
  ...model,
  type: ModelTypeEnum.stt as const,
  config: {},
  pricing: { type: 'duration' as const, unitPrice: 0.125 }
};

describe('normalizeModelPricingForRead', () => {
  it('rounds editing values without changing missing pricing, source rates or precise bounds', () => {
    expect(normalizeModelPricingForRead(model)).toBe(model);
    expect(normalizeModelPricingForRead(tieredModel).pricing).toEqual({
      tiers: roundedTiers
    });
    expect(normalizeModelPricingForRead(sttModel).pricing).toEqual({
      type: 'duration',
      unitPrice: 0.13
    });
    expect(tieredModel.pricing.tiers[0].inputPrice).toBe(1.005);
    expect(sttModel.pricing.unitPrice).toBe(0.125);
    expect(
      calculateModelPrice({ config: sttModel, sttUsage: { type: 'duration', seconds: 60 } })
        .totalPoints
    ).toBe(0.125);
  });
});

describe('normalizeModelPricingForSave', () => {
  it('rounds optional cache rates without turning omissions into free prices', () => {
    const pricing = normalizeModelPricingForSave({
      ...model,
      pricing: {
        tiers: [{ inputPrice: 2, outputPrice: 4, cacheReadPrice: 0, cacheCreationPrice: 1.005 }]
      }
    }).pricing;
    expect(LLMModelPricingSchema.parse(pricing).tiers?.[0]).toEqual({
      inputPrice: 2,
      outputPrice: 4,
      cacheReadPrice: 0,
      cacheCreationPrice: 1.01
    });
    expect(
      LLMModelPricingSchema.parse(normalizeModelPricingForSave(tieredModel).pricing).tiers?.[0]
    ).not.toHaveProperty('cacheReadPrice');
    expect(
      sanitizeModelPriceTiers([
        { inputPrice: 2, outputPrice: 4, cacheReadPrice: NaN, cacheCreationPrice: -1 }
      ])
    ).toEqual([{ inputPrice: 2, outputPrice: 4 }]);
  });
  it('marks missing prices as configured and preserves empty or explicit free prices', () => {
    expect(normalizeModelPricingForSave(model).pricing).toEqual({});
    for (const pricing of [{}, { tiers: [] }, { tiers: [{ inputPrice: 0, outputPrice: 0 }] }]) {
      expect(normalizeModelPricingForSave({ ...model, pricing })).toEqual({ ...model, pricing });
    }
    expect(normalizeModelPricingForSave({ ...sttModel, pricing: undefined }).pricing).toEqual({
      type: 'duration'
    });
    expect(
      normalizeModelPricingForSave({
        ...sttModel,
        pricing: { type: 'duration', unitPrice: 0 }
      }).pricing
    ).toEqual({
      type: 'duration',
      unitPrice: 0
    });
    expect(normalizeModelPricingForSave(tieredModel).pricing).toEqual({
      tiers: roundedTiers
    });
    expect(normalizeModelPricingForSave(sttModel).pricing).toEqual({
      type: 'duration',
      unitPrice: 0.13
    });
  });
});

describe('STT pricing', () => {
  const config = { type: ModelTypeEnum.stt, scope: ModelScopeEnum.system };
  it('requires an explicit type on configured prices; only an absent price defaults to free', () => {
    expect(() => resolveSTTPricing({ unitPrice: 0.2 })).toThrow();
    expect(() => resolveSTTPricing({})).toThrow();
    expect(resolveSTTPricing()).toEqual({ type: 'duration' });
  });
  it('rejects invalid pricing instead of silently using a different meter', () => {
    for (const pricing of [
      { type: 'unknown' },
      { type: 'duration', unitPrice: -1 },
      { type: 'tokens', inputPrice: -1 },
      { type: 'tokens', outputPrice: -1 }
    ]) {
      expect(STTModelPricingSchema.safeParse(pricing).success).toBe(false);
    }
    expect(
      STTModelPricingSchema.parse({ type: 'tokens', inputPrice: 10, outputPrice: 20 })
    ).toEqual({
      type: 'tokens',
      inputPrice: 10,
      outputPrice: 20
    });
  });
  it('calculates fractional seconds per 60 seconds without rounding up', () => {
    expect(
      calculateModelPrice({
        config: { ...config, pricing: { type: 'duration', unitPrice: 0.2 } },
        sttUsage: { type: 'duration', seconds: 0.3 }
      }).totalPoints
    ).toBeCloseTo(0.001, 12);
  });
  it.each([0, 15, 30, 120, Infinity])(
    'ignores removed custom secondsPerUnit=%s in stored or imported pricing',
    (secondsPerUnit) => {
      const pricing = { type: 'duration' as const, unitPrice: 0.2, secondsPerUnit };
      expect(resolveSTTPricing(pricing)).toEqual({ type: 'duration', unitPrice: 0.2 });
      expect(normalizeModelPricingForSave({ ...sttModel, pricing }).pricing).toEqual({
        type: 'duration',
        unitPrice: 0.2
      });
      expect(
        calculateModelPrice({
          config: { ...config, pricing },
          sttUsage: { type: 'duration', seconds: 30 }
        }).totalPoints
      ).toBeCloseTo(0.1, 12);
    }
  );
  it('prices input and output independently with the million-token denominator', () => {
    expect(
      calculateModelPrice({
        config: { ...config, pricing: { type: 'tokens', inputPrice: 10, outputPrice: 20 } },
        sttUsage: { type: 'tokens', inputTokens: 60, outputTokens: 17 }
      }).totalPoints
    ).toBeCloseTo(0.00094, 12);
  });
  it.each([
    { inputTokens: 125, outputTokens: 17, expected: 0.0001459 },
    { inputTokens: 125, outputTokens: 0, expected: 0.0001 },
    { inputTokens: 0, outputTokens: 17, expected: 0.0000459 },
    { inputTokens: NaN, outputTokens: 17, expected: 0.0000459 },
    { inputTokens: 125, outputTokens: -1, expected: 0.0001 }
  ])(
    'uses distinct STT prices for $inputTokens/$outputTokens',
    ({ inputTokens, outputTokens, expected }) => {
      expect(
        calculateModelPrice({
          config: { ...config, pricing: { type: 'tokens', inputPrice: 0.8, outputPrice: 2.7 } },
          sttUsage: { type: 'tokens', inputTokens, outputTokens }
        }).totalPoints
      ).toBeCloseTo(expected, 12);
    }
  );
  it('rounds each configured price while leaving call amounts precise', () => {
    expect(
      normalizeModelPricingForSave({
        ...sttModel,
        pricing: { type: 'tokens', inputPrice: 1.005, outputPrice: 2.675 }
      }).pricing
    ).toEqual({ type: 'tokens', inputPrice: 1.01, outputPrice: 2.68 });
    expect(
      calculateModelPrice({
        config: { ...config, pricing: { type: 'tokens', inputPrice: 0, outputPrice: 2 } },
        sttUsage: { type: 'tokens', inputTokens: 10, outputTokens: 3 }
      }).totalPoints
    ).toBe(0.000006);
  });
  it('does not use inputTokens or a mismatching meter to bill STT', () => {
    expect(
      calculateModelPrice({
        config: { ...config, pricing: { type: 'duration', unitPrice: 2 } },
        inputTokens: 77
      }).totalPoints
    ).toBe(0);
    expect(
      calculateModelPrice({
        config: { ...config, pricing: { type: 'tokens', inputPrice: 2, outputPrice: 3 } },
        sttUsage: { type: 'duration', seconds: 77 }
      }).totalPoints
    ).toBe(0);
    expect(
      calculateModelPrice({
        config: { ...config, pricing: { type: 'duration', unitPrice: 2 } },
        sttUsage: { type: 'duration', seconds: NaN }
      }).totalPoints
    ).toBe(0);
  });
  it('keeps team and unpriced models free even when upstream usage is present', () => {
    expect(
      calculateModelPrice({
        config: {
          ...config,
          scope: ModelScopeEnum.team,
          pricing: { type: 'tokens', inputPrice: 2, outputPrice: 3 }
        },
        sttUsage: { type: 'tokens', inputTokens: 60, outputTokens: 17 }
      }).totalPoints
    ).toBe(0);
    expect(
      calculateModelPrice({ config, sttUsage: { type: 'duration', seconds: 77 } }).totalPoints
    ).toBe(0);
  });
});

describe('TTS pricing', () => {
  const config = { type: ModelTypeEnum.tts, scope: ModelScopeEnum.system };
  const ttsModel = {
    type: ModelTypeEnum.tts as const,
    model: 'qwen-audio-3.1-tts-flash',
    name: 'Qwen TTS Flash',
    provider: 'alibaba',
    scope: ModelScopeEnum.system,
    config: { voices: [{ label: 'Default', value: 'default' }] }
  };

  it('defaults absent pricing to characters and rejects missing-type or invalid shapes', () => {
    expect(resolveTTSPricing()).toEqual({ type: 'characters' });
    expect(resolveTTSPricing({ type: 'characters', unitPrice: 3500 })).toEqual({
      type: 'characters',
      unitPrice: 3500
    });
    expect(() => resolveTTSPricing({ unitPrice: 3500 })).toThrow();
    expect(() => resolveTTSPricing({ inputPrice: 1.5, outputPrice: 12 })).toThrow();
    expect(() => resolveTTSPricing({ type: 'duration', unitPrice: 0.2 })).toThrow();
    for (const pricing of [
      { unitPrice: 1 },
      { type: 'unknown' },
      { type: 'duration', unitPrice: 1 },
      { type: 'characters', unitPrice: -1 },
      { type: 'tokens', inputPrice: -1 },
      { type: 'tokens', outputPrice: -1 }
    ]) {
      expect(TTSModelPricingSchema.safeParse(pricing).success).toBe(false);
    }
  });

  it('calculates characters and split input/output tokens prices independently', () => {
    expect(
      calculateModelPrice({
        config: { ...config, pricing: { type: 'characters', unitPrice: 3500 } },
        ttsUsage: { type: 'characters', charsLength: 1000 }
      }).totalPoints
    ).toBeCloseTo(3.5, 12);

    expect(
      calculateModelPrice({
        config: { ...config, pricing: { type: 'tokens', inputPrice: 1.5, outputPrice: 12 } },
        ttsUsage: { type: 'tokens', inputTokens: 1000, outputTokens: 2000 }
      }).totalPoints
    ).toBeCloseTo(0.0255, 12);

    expect(
      calculateModelPrice({
        config: { ...config, pricing: { type: 'tokens', inputPrice: 1.5, outputPrice: 12 } },
        ttsUsage: { type: 'characters', charsLength: 1000 }
      }).totalPoints
    ).toBe(0);

    expect(
      calculateModelPrice({
        config: {
          ...config,
          scope: ModelScopeEnum.team,
          pricing: { type: 'tokens', inputPrice: 1.5, outputPrice: 12 }
        },
        ttsUsage: { type: 'tokens', inputTokens: 1000, outputTokens: 2000 }
      }).totalPoints
    ).toBe(0);
  });

  it('normalizes and rounds TTS pricing on save', () => {
    expect(
      normalizeModelPricingForSave({
        ...ttsModel,
        pricing: { type: 'tokens', inputPrice: 1.505, outputPrice: 12.345 }
      }).pricing
    ).toEqual({ type: 'tokens', inputPrice: 1.51, outputPrice: 12.35 });
    expect(
      normalizeModelPricingForSave({
        ...ttsModel,
        pricing: { type: 'characters', unitPrice: 2.675 }
      }).pricing
    ).toEqual({ type: 'characters', unitPrice: 2.68 });
  });
});
