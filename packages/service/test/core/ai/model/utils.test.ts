import { describe, expect, it } from 'vitest';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { getModelConfigUpdate, sanitizeTeamModelData } from '../../../../core/ai/model/utils';
import { desensitizeModel, flatModelToDocumentData } from '../../../../core/ai/model/transform';

describe('flatModelToDocumentData', () => {
  it('moves type-specific fields into config and normalizes plugin maxTokens', () => {
    const result = flatModelToDocumentData({
      type: ModelTypeEnum.llm,
      provider: 'OpenAI',
      model: 'gpt-test',
      name: 'GPT test',
      maxContext: 128000,
      maxTokens: 8192,
      quoteMaxToken: 100000,
      vision: true,
      isActive: true
    });

    expect(result).toEqual({
      type: ModelTypeEnum.llm,
      provider: 'OpenAI',
      model: 'gpt-test',
      name: 'GPT test',
      scope: 'system',
      isActive: true,
      config: {
        maxContext: 128000,
        maxResponse: 8192,
        quoteMaxToken: 100000,
        vision: true
      }
    });
  });

  it('lets persisted config override flat plugin defaults without dropping false and zero', () => {
    const result = flatModelToDocumentData({
      type: ModelTypeEnum.embedding,
      provider: 'OpenAI',
      model: 'embedding-test',
      name: 'Embedding test',
      defaultToken: 500,
      maxToken: 8000,
      weight: 100,
      vision: true,
      config: { weight: 0, vision: false, batchSize: 0 }
    });

    expect(result.config).toMatchObject({
      defaultToken: 500,
      maxToken: 8000,
      weight: 0,
      vision: false,
      batchSize: 0
    });
  });

  it('preserves a null max temperature from the plugin as canonical data', () => {
    const result = flatModelToDocumentData({
      type: ModelTypeEnum.llm,
      provider: 'OpenAI',
      model: 'null-temperature-llm',
      name: 'Null temperature LLM',
      maxContext: 128000,
      maxTokens: 8192,
      quoteMaxToken: 100000,
      maxTemperature: null
    });

    expect(result.config).toMatchObject({ maxTemperature: null });
  });
});

describe('system model response filtering', () => {
  it('removes server-only fields from a model without mutating the source', () => {
    const model = {
      modelId: '68ad85a7463006c963799a68',
      type: ModelTypeEnum.llm,
      provider: 'OpenAI',
      model: 'gpt-test',
      name: 'GPT test',
      scope: ModelScopeEnum.system,
      requestUrl: 'https://provider.example/v1',
      requestAuth: 'model-secret',
      config: {
        maxContext: 4096,
        maxResponse: 1024,
        quoteMaxToken: 1024,
        defaultSystemChatPrompt: 'internal prompt',
        defaultConfig: { secret: 'internal config' },
        fieldMap: { messages: 'prompt' }
      }
    } satisfies LLMModelDataType;

    const result = desensitizeModel(model);

    expect(result).toMatchObject({
      ...model,
      config: {
        defaultSystemChatPrompt: undefined,
        defaultConfig: undefined,
        fieldMap: undefined
      },
      requestUrl: undefined,
      requestAuth: undefined
    });
    expect(model.requestAuth).toBe('model-secret');
    expect(JSON.stringify(result)).not.toContain('model-secret');
  });
});

describe('upcoming model deprecation flag scope', () => {
  it('sets the optional flag without clearing it when omitted from updates', () => {
    const update = getModelConfigUpdate({
      type: ModelTypeEnum.llm,
      provider: 'OpenAI',
      name: 'GPT',
      scope: ModelScopeEnum.system,
      config: { maxContext: 4096, maxResponse: 1024, quoteMaxToken: 1024 },
      isUpcomingDeprecation: true
    });

    expect(update.set).toHaveProperty('isUpcomingDeprecation', true);
    const omitted = getModelConfigUpdate({
      type: ModelTypeEnum.llm,
      provider: 'OpenAI',
      name: 'GPT',
      scope: ModelScopeEnum.system,
      config: { maxContext: 4096, maxResponse: 1024, quoteMaxToken: 1024 }
    });
    expect(omitted.set).not.toHaveProperty('isUpcomingDeprecation');
    expect(omitted.unset).not.toContain('isUpcomingDeprecation');
  });

  it('strips system deprecation fields from team model writes', () => {
    expect(
      sanitizeTeamModelData({
        model: 'team-model',
        isUpcomingDeprecation: true,
        plannedDeprecationAt: new Date(),
        teamId: 'team-1'
      })
    ).toEqual({ model: 'team-model' });
  });
});
