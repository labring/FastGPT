import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { AIModelDataType } from '@fastgpt/global/core/ai/model/schema';
import type { DatasetRepository } from '@fastgpt/dal/db/repos/dataset/repo.type';
import { getCachedSystemModelHandle } from '@fastgpt/service/core/ai/model/catalog/cache';
import { getModelTestMap, setModelTestMap } from '@test/modelCache';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getDatasetSearchVlmModel,
  findFirstDatasetSearchVlmModel as resolveModels
} from '../../../../core/dataset/search/vlm';

const { listVlmModelRefsByIdsMock, datasetRepoOverrides } = vi.hoisted(() => {
  const listVlmModelRefsByIdsMock = vi.fn();
  const datasetRepoOverrides: Partial<DatasetRepository> = {
    listVlmModelRefsByIds: listVlmModelRefsByIdsMock
  };
  return { listVlmModelRefsByIdsMock, datasetRepoOverrides };
});
vi.mock('@fastgpt/service/core/ai/model/catalog/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/ai/model/catalog/service')>()),
  getTeamModelHandle: async () => getCachedSystemModelHandle()!
}));
vi.mock('@fastgpt/dal/db/container', async () => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    vi.importActual<typeof import('@fastgpt/dal/db/container')>('@fastgpt/dal/db/container')
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'DatasetRepository',
    overrides: datasetRepoOverrides
  });
});

const findFirstDatasetSearchVlmModel = (input: Parameters<typeof resolveModels>[0]) =>
  resolveModels(input, getCachedSystemModelHandle()!);

describe('dataset search VLM selection', () => {
  let originalMap: ReturnType<typeof getModelTestMap>;
  const activeModel: AIModelDataType = {
    modelId: 'active-id',
    model: 'active-vision',
    name: 'Active vision',
    type: ModelTypeEnum.llm,
    provider: 'OpenAI',
    scope: ModelScopeEnum.system,
    isCustom: false,
    isActive: true,
    config: { vision: true, maxContext: 4096, maxResponse: 1000, quoteMaxToken: 1000 }
  };

  beforeEach(() => {
    originalMap = getModelTestMap();
    const models = [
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
    listVlmModelRefsByIdsMock.mockReset();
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

  it('queries only allowed team datasets and restores caller order independently of Mongo order', async () => {
    listVlmModelRefsByIdsMock.mockResolvedValue([
      { _id: 'second', vlmModelId: 'second-id' },
      { _id: 'first', vlmModelId: 'active-id' },
      { _id: 'deleted', vlmModel: 'deleted' }
    ]);
    const datasetIds = ['missing', 'deleted', 'first', 'second'];
    expect(await getDatasetSearchVlmModel({ teamId: 'team', datasetIds })).toEqual(activeModel);
    expect(listVlmModelRefsByIdsMock).toHaveBeenCalledExactlyOnceWith({
      teamId: 'team',
      datasetIds
    });
  });

  it('returns no VLM without querying an empty selection', async () => {
    expect(await getDatasetSearchVlmModel({ teamId: 'team', datasetIds: [] })).toBeUndefined();
    expect(listVlmModelRefsByIdsMock).not.toHaveBeenCalled();
  });

  it('does not turn an infrastructure failure into a model configuration fallback', async () => {
    listVlmModelRefsByIdsMock.mockRejectedValue(new Error('database unavailable'));
    await expect(
      getDatasetSearchVlmModel({ teamId: 'team', datasetIds: ['first'] })
    ).rejects.toThrow('database unavailable');
  });

  it('normalizes uppercase 24-hex teamId and datasetIds when matching VLM refs', async () => {
    const teamId = '6b23a389681a1ecb8ac18a01';
    const datasetId = '6b23a389681a1ecb8ac18a02';
    listVlmModelRefsByIdsMock.mockResolvedValue([{ _id: datasetId, vlmModelId: 'active-id' }]);

    expect(
      await getDatasetSearchVlmModel({
        teamId: teamId.toUpperCase(),
        datasetIds: [datasetId.toUpperCase()]
      })
    ).toEqual(activeModel);
    expect(listVlmModelRefsByIdsMock).toHaveBeenCalledExactlyOnceWith({
      teamId,
      datasetIds: [datasetId]
    });
  });
});
