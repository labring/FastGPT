import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { describe, expect, it, vi } from 'vitest';

describe('modelCache lazy initialization order', () => {
  it('preserves default models when setModelTestSnapshot is called first in a zero-DB unit test', async () => {
    vi.resetModules();
    const { getModelTestDefaults, getModelTestMap, setModelTestSnapshot } =
      await import('@test/modelCache');

    setModelTestSnapshot({ revision: 42 });

    const llm = getModelTestDefaults().llm;
    const modelMap = getModelTestMap();

    expect(llm).toBeDefined();
    expect(modelMap.size).toBe(4);
    expect(modelMap.get(`id:${llm!.modelId}`)).toMatchObject({
      modelId: llm!.modelId,
      model: llm!.model
    });
  });

  it('initializes default models on first getModelTestMap or addModelTestModel call', async () => {
    vi.resetModules();
    const { addModelTestModel, getModelTestMap } = await import('@test/modelCache');

    expect(getModelTestMap().size).toBe(4);

    vi.resetModules();
    const fresh = await import('@test/modelCache');
    fresh.addModelTestModel({
      modelId: '68ad85a7463006c963799a70',
      type: ModelTypeEnum.llm,
      model: 'custom-llm',
      name: 'custom-llm',
      isActive: true,
      scope: ModelScopeEnum.system,
      provider: 'OpenAI',
      config: {
        maxContext: 4096,
        maxResponse: 4096,
        quoteMaxToken: 2048
      }
    });

    const mapAfterAdd = fresh.getModelTestMap();
    expect(mapAfterAdd.size).toBe(6);
    expect(mapAfterAdd.get('model:gpt-5')).toBeDefined();
    expect(mapAfterAdd.get('model:custom-llm')).toBeDefined();
  });

  it('preserves explicit clear semantics after publishModelTestHandle(undefined) or setModelTestMap(undefined)', async () => {
    vi.resetModules();
    const { getModelTestDefaults, getModelTestMap, publishModelTestHandle, setModelTestMap } =
      await import('@test/modelCache');

    publishModelTestHandle(undefined);
    expect(getModelTestDefaults()).toEqual({});
    expect(getModelTestMap().size).toBe(0);

    setModelTestMap(undefined);
    expect(getModelTestDefaults()).toEqual({});
    expect(getModelTestMap().size).toBe(0);
  });
});
