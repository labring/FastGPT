import { SubmitUsageSchema } from '@fastgpt/global/support/wallet/usage/task';
import * as submission from '@fastgpt/service/support/wallet/usage/submit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { normalizeModelPricingForSave } from '@fastgpt/global/core/ai/model/pricing';
import { UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { createAIModel } from '@test/utils/aiModelFixture';
import { formatDbModelToRuntimeModel } from '@fastgpt/service/core/ai/model/runtime';
import { pushAudioSpeechUsage } from '@/service/support/wallet/usage/push';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('pushAudioSpeechUsage character pricing', () => {
  it.each(['paid', 'free'] as const)(
    'records the correct fee for %s character prices',
    async (mode) => {
      const source = {
        type: ModelTypeEnum.tts as const,
        model: 'tts-unit',
        name: 'TTS unit',
        provider: 'openai',
        scope: ModelScopeEnum.system,
        config: { voices: [{ label: 'Default', value: 'default' }] },
        pricing: { type: 'characters' as const, unitPrice: mode === 'free' ? 0 : 125 }
      };
      const saved = await createAIModel(normalizeModelPricingForSave(source));
      const model = formatDbModelToRuntimeModel(saved, { fallbackProvider: true });
      if (model.type !== ModelTypeEnum.tts) throw new Error('Expected TTS model');
      const createUsage = vi.spyOn(submission, 'submitNewUsage').mockResolvedValue(undefined);

      pushAudioSpeechUsage({
        model,
        usage: { type: 'characters', charsLength: 1000000 },
        teamId: '507f1f77bcf86cd799439011',
        tmbId: '507f1f77bcf86cd799439012',
        source: UsageSourceEnum.fastgpt
      });
      const totalPoints = mode === 'free' ? 0 : 125;
      expect(createUsage).toHaveBeenCalledWith(
        expect.objectContaining({
          totalPoints,
          list: [
            expect.objectContaining({
              amount: totalPoints,
              modelId: model.modelId,
              charsLength: 1000000
            })
          ]
        })
      );
    }
  );

  it('records split input/output tokens and rejects mismatched usage types for token-priced TTS', async () => {
    const source = {
      type: ModelTypeEnum.tts as const,
      model: 'qwen-audio-3.1-tts-flash',
      name: 'Qwen TTS Flash',
      provider: 'alibaba',
      scope: ModelScopeEnum.system,
      config: { voices: [{ label: 'Default', value: 'default' }] },
      pricing: { type: 'tokens' as const, inputPrice: 1.5, outputPrice: 12 }
    };
    const saved = await createAIModel(normalizeModelPricingForSave(source));
    const model = formatDbModelToRuntimeModel(saved, { fallbackProvider: true });
    if (model.type !== ModelTypeEnum.tts) throw new Error('Expected TTS model');
    const createUsage = vi.spyOn(submission, 'submitNewUsage').mockResolvedValue(undefined);

    pushAudioSpeechUsage({
      model,
      usage: { type: 'tokens', inputTokens: 1000, outputTokens: 2000 },
      upstream: { input_tokens: 1000, output_tokens: 2000 },
      teamId: '507f1f77bcf86cd799439011',
      tmbId: '507f1f77bcf86cd799439012',
      source: UsageSourceEnum.fastgpt
    });
    expect(createUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        totalPoints: 0.0255,
        list: [
          expect.objectContaining({
            amount: 0.0255,
            modelId: model.modelId,
            inputTokens: 1000,
            outputTokens: 2000
          })
        ]
      })
    );

    for (const upstream of [
      undefined,
      { seconds: 77, input_tokens: undefined },
      { total_tokens: 0 }
    ]) {
      await pushAudioSpeechUsage({
        model,
        usage: { type: 'tokens', inputTokens: 0, outputTokens: 0 },
        upstream,
        teamId: '507f1f77bcf86cd799439011',
        tmbId: '507f1f77bcf86cd799439012',
        source: UsageSourceEnum.fastgpt
      });
    }
    for (const [index, [{ teamId, ...usage }]] of createUsage.mock.calls.entries()) {
      SubmitUsageSchema.parse({
        ...submission.newUsageEvent(),
        teamId,
        detailMode: 'create',
        usage
      });
      expect(usage.list?.[0]?.totalTokens).toBe(index === 3 ? 0 : undefined);
    }
    expect(() =>
      pushAudioSpeechUsage({
        model,
        usage: { type: 'characters', charsLength: 100 },
        teamId: '507f1f77bcf86cd799439011',
        tmbId: '507f1f77bcf86cd799439012',
        source: UsageSourceEnum.fastgpt
      })
    ).toThrow('TTS pricing and usage types do not match');
  });
});
