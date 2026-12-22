import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { AIModelDataType, LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { getCachedSystemModelHandle } from '@fastgpt/service/core/ai/model/catalog/cache';
import { getModelTestMap, setModelTestMap } from '@test/modelCache';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findFirstDatasetSearchVlmModel as resolveModels } from '../../../../core/dataset/search/vlm';

const findFirstDatasetSearchVlmModel = (input: Parameters<typeof resolveModels>[0]) =>
  resolveModels(input, getCachedSystemModelHandle()!);

describe('dataset search VLM selection', () => {
  let originalMap: ReturnType<typeof getModelTestMap>;
  const activeModel: LLMModelDataType = {
    modelId: 'active-id',
    model: 'active-vision',
    name: 'Active vision',
    type: ModelTypeEnum.llm,
    provider: 'OpenAI',
    scope: ModelScopeEnum.system,
    isActive: true,
    config: { vision: true, maxContext: 4096, maxResponse: 1000, quoteMaxToken: 1000 }
  };

  beforeEach(() => {
    originalMap = getModelTestMap();
    const models: AIModelDataType[] = [
      activeModel,
      { ...activeModel, modelId: 'second-id', model: 'second-vision' },
      { ...activeModel, modelId: 'disabled-id', model: 'disabled', isActive: false },
      {
        ...activeModel,
        modelId: 'text-id',
        model: 'text',
        config: { ...activeModel.config, vision: false }
      }
    ];
    setModelTestMap(
      new Map(
        models.flatMap((model) => [
          [`id:${model.modelId}`, model],
          [`model:${model.model}`, model]
        ])
      )
    );
  });

  afterEach(() => {
    setModelTestMap(originalMap);
  });

  it('skips empty, deleted, disabled and non-vision models, then stops at the first usable one', () => {
    expect(
      findFirstDatasetSearchVlmModel([
        {},
        { vlmModel: 'deleted' },
        { vlmModelId: 'disabled-id' },
        { vlmModelId: 'text-id' },
        { vlmModelId: 'active-id' },
        {
          get vlmModelId(): string {
            throw new Error('must not inspect later candidates');
          }
        }
      ])
    ).toEqual(activeModel);
  });

  it('does not fall back to a legacy name when an explicit ID is stale', () => {
    expect(
      findFirstDatasetSearchVlmModel([{ vlmModelId: 'deleted-id', vlmModel: 'active-vision' }])
    ).toBeUndefined();
    expect(findFirstDatasetSearchVlmModel([{ vlmModelId: '', vlmModel: 'active-vision' }])).toEqual(
      activeModel
    );
  });

  it('supports legacy names and returns no VLM when every candidate is unusable', () => {
    expect(findFirstDatasetSearchVlmModel([{ vlmModel: 'active-vision' }])).toEqual(activeModel);
    expect(findFirstDatasetSearchVlmModel([])).toBeUndefined();
    expect(
      findFirstDatasetSearchVlmModel([{}, { vlmModel: '' }, { vlmModelId: 'disabled-id' }])
    ).toBeUndefined();
  });
});
