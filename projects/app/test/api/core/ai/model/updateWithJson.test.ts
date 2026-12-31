import { z } from 'zod';
import { ModelPricingSchema } from '@fastgpt/global/core/ai/model/schema';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { UpdateSystemModelsWithJsonBodySchema } from '@fastgpt/global/openapi/core/ai/model/api';
import {
  clearAIModelCollections,
  countAIModelDocs,
  createAIModel,
  findAIModelDocById,
  findAIModelDocs,
  findOneAIModelDoc,
  getAIModelCollection,
  insertAIModelRawDoc
} from '@test/utils/aiModelFixture';
import { Call } from '@test/utils/request';
import { getRootUser } from '@test/datas/users';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const configMocks = vi.hoisted(() => ({
  updatedReloadSystemModel: vi.fn()
}));

vi.mock('@fastgpt/service/core/ai/model/catalog/service', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@fastgpt/service/core/ai/model/catalog/service')>();

  return {
    ...actual,
    updatedReloadSystemModel: configMocks.updatedReloadSystemModel
  };
});

vi.mock('@fastgpt/service/core/ai/model/channel/binding', () => ({
  syncModelNameInChannels: vi.fn().mockResolvedValue(undefined),
  removeModelsFromChannels: vi.fn().mockResolvedValue(undefined),
  appendModelsToChannels: vi.fn().mockResolvedValue({ addedModelsByChannel: [], failures: [] })
}));

import updateWithJsonApi from '@/pages/api/core/ai/model/updateWithJson';
import getConfigJsonApi from '@/pages/api/core/ai/model/getConfigJson';

const buildLlmConfig = ({ modelId, model = 'test-llm' }: { modelId: string; model?: string }) => ({
  modelId,
  model,
  type: ModelTypeEnum.llm,
  provider: 'OpenAI',
  name: 'Test LLM',
  scope: 'system' as const,
  config: {
    maxContext: 16000,
    maxResponse: 8000,
    quoteMaxToken: 12000,
    toolChoice: true
  },
  isActive: true
});

const buildEmbeddingConfig = ({
  modelId,
  model = 'test-embedding'
}: {
  modelId: string;
  model?: string;
}) => ({
  modelId,
  model,
  type: ModelTypeEnum.embedding,
  provider: 'OpenAI',
  name: 'Test Embedding',
  scope: 'system' as const,
  config: {
    defaultToken: 500,
    maxToken: 3000,
    weight: 0
  },
  isActive: true
});

const buildStoredLlm = (model: string) => ({
  model,
  type: ModelTypeEnum.llm,
  provider: 'OpenAI',
  name: model,
  scope: ModelScopeEnum.system,
  isActive: true,
  config: {
    maxContext: 8000,
    maxResponse: 4000,
    quoteMaxToken: 6000,
    toolChoice: true
  }
});

const callUpdateWithJson = async (config: string) => {
  const root = await getRootUser();
  return Call(updateWithJsonApi, { auth: root, body: { config } });
};

describe('admin settings model updateWithJson api', () => {
  beforeEach(() => {
    configMocks.updatedReloadSystemModel.mockReset().mockResolvedValue(undefined);
  });

  it('round-trips an active overdue model while renaming another model', async () => {
    const schedule = {
      plannedDeprecationAt: new Date('2020-03-31T00:00:00+08:00'),
      isUpcomingDeprecation: true,
      isActive: true
    };
    const overdue = await insertAIModelRawDoc({ ...buildStoredLlm('overdue'), ...schedule });
    const other = await insertAIModelRawDoc(buildStoredLlm('other'));
    const root = await getRootUser();
    const response = await Call<string>(getConfigJsonApi, { auth: root });
    const { config } = UpdateSystemModelsWithJsonBodySchema.parse({ config: response.data });
    const renamed = config.map((record) =>
      record.modelId === other._id.toHexString() ? { ...record, name: 'Renamed' } : record
    );
    expect((await callUpdateWithJson(JSON.stringify(renamed))).code).toBe(200);
    expect(await findAIModelDocById(overdue._id)).toMatchObject(schedule);
    expect(await findAIModelDocById(other._id)).toMatchObject({ name: 'Renamed' });
  });

  it.each([{}, { plannedDeprecationAt: null }])(
    'preserves an undated legacy warning through a JSON rename and date clear (%j)',
    async (legacy) => {
      const { _id } = await insertAIModelRawDoc({
        ...buildStoredLlm('legacy-warning'),
        ...legacy,
        isUpcomingDeprecation: true
      });
      const root = await getRootUser();
      const response = await Call<string>(getConfigJsonApi, { auth: root });
      const { config } = UpdateSystemModelsWithJsonBodySchema.parse({ config: response.data });
      const renamed = config.map((record) =>
        record.modelId === _id.toHexString() ? { ...record, name: 'Renamed' } : record
      );
      expect((await callUpdateWithJson(JSON.stringify(renamed))).code).toBe(200);
      expect(await findAIModelDocById(_id)).toMatchObject({
        name: 'Renamed',
        isUpcomingDeprecation: true
      });

      const cleared = renamed.map((record) =>
        record.modelId === _id.toHexString() ? { ...record, plannedDeprecationAt: null } : record
      );
      expect((await callUpdateWithJson(JSON.stringify(cleared))).code).toBe(200);
      expect(await findAIModelDocById(_id)).toMatchObject({
        plannedDeprecationAt: null,
        isUpcomingDeprecation: true
      });
    }
  );

  it('keeps K-tier limits and million-unit rates across an export/import round trip', async () => {
    const { _id: modelId } = await insertAIModelRawDoc({
      ...buildStoredLlm('legacy-priced'),
      inputPrice: 0.001,
      outputPrice: 0.003,
      pricing: {
        tiers: [
          {
            maxInputTokensK: 128,
            inputPrice: 1,
            outputPrice: 3,
            cacheReadPrice: 0,
            cacheCreationPrice: 0.125
          },
          { inputPrice: 2, outputPrice: 4 }
        ]
      }
    });
    const root = await getRootUser();
    const exported = await Call<string>(getConfigJsonApi, { auth: root });
    const result = await callUpdateWithJson(exported.data);
    expect(result.code).toBe(200);
    const saved = await findAIModelDocById(modelId);
    expect(ModelPricingSchema.parse(saved?.pricing).tiers).toMatchObject([
      {
        maxInputTokensK: 128,
        inputPrice: 1,
        outputPrice: 3,
        cacheReadPrice: 0,
        cacheCreationPrice: 0.13
      },
      { inputPrice: 2, outputPrice: 4 }
    ]);
    expect(saved).toMatchObject({ inputPrice: 0.001, outputPrice: 0.003 });
  });

  it('imports new prices without rescaling and permits an explicitly free edit', async () => {
    const existingModel = await createAIModel(buildStoredLlm('import-priced'));
    const input = {
      ...buildLlmConfig({ modelId: String(existingModel._id) }),
      pricing: { tiers: [{ inputPrice: 2, outputPrice: 4 }] }
    };
    expect((await callUpdateWithJson(JSON.stringify([input]))).code).toBe(200);
    expect(
      ModelPricingSchema.parse((await findAIModelDocById(existingModel._id))?.pricing).tiers
    ).toMatchObject([{ inputPrice: 2, outputPrice: 4 }]);
    // 新阶梯为空表示免费，导入不恢复旧价格。
    expect(
      (await callUpdateWithJson(JSON.stringify([{ ...input, pricing: { tiers: [] } }]))).code
    ).toBe(200);
    const saved = await findAIModelDocById(existingModel._id);
    expect(ModelPricingSchema.parse(saved?.pricing).tiers).toEqual([]);
    expect(saved).not.toHaveProperty('inputPrice');
    expect(saved).not.toHaveProperty('outputPrice');
  });

  it.each([
    { pricingField: 'pricing.unknownField', pricing: { unknownField: 'K', tiers: [] } },
    {
      pricingField: 'pricing.tiers[0].unknownField',
      pricing: { tiers: [{ unknownField: 0.128, inputPrice: 10, outputPrice: 20 }] }
    }
  ])('rejects $pricingField before replacing any models', async ({ pricing }) => {
    const existingModel = await createAIModel(buildStoredLlm('keep-on-error'));
    const result = await callUpdateWithJson(
      JSON.stringify([{ ...buildLlmConfig({ modelId: 'external-id' }), pricing }])
    );

    expect(result.error?.name).toBe('ApiRequestInputParseError');
    await expect(countAIModelDocs({ _id: existingModel._id })).resolves.toBe(1);
    expect(configMocks.updatedReloadSystemModel).not.toHaveBeenCalled();
  });

  it('canonicalizes newly imported LLM prices and keeps embedding prices in M tokens', async () => {
    const result = await callUpdateWithJson(
      JSON.stringify([
        {
          ...buildLlmConfig({ modelId: 'external-llm', model: 'new-llm' }),
          pricing: { tiers: [{ inputPrice: 3, outputPrice: 3 }] }
        },
        {
          ...buildEmbeddingConfig({ modelId: 'external-embedding', model: 'new-embedding' }),
          pricing: { unitPrice: 4 }
        }
      ])
    );
    expect(result.code).toBe(200);
    const llm = await findOneAIModelDoc({ model: 'new-llm' });
    expect(ModelPricingSchema.parse(llm?.pricing).tiers).toMatchObject([
      { inputPrice: 3, outputPrice: 3 }
    ]);
    expect(llm).not.toHaveProperty('pricing.unitPrice');
    expect(await findOneAIModelDoc({ model: 'new-embedding' })).toMatchObject({
      pricing: { unitPrice: 4 }
    });
  });

  it('round-trips million-unit token and TTS prices while keeping STT duration prices unchanged', async () => {
    const entries = [
      { type: ModelTypeEnum.embedding, config: { defaultToken: 500, maxToken: 3000, weight: 0 } },
      { type: ModelTypeEnum.rerank, config: {} },
      { type: ModelTypeEnum.tts, config: { voices: [{ label: 'Default', value: 'default' }] } },
      { type: ModelTypeEnum.stt, config: {} }
    ].map(({ type, config }) => ({
      modelId: `external-${type}`,
      model: `unit-${type}`,
      name: type,
      provider: 'OpenAI',
      type,
      scope: 'system',
      isActive: true,
      config,
      pricing: { unitPrice: 0.125 }
    }));
    expect((await callUpdateWithJson(JSON.stringify(entries))).code).toBe(200);
    const first = await findAIModelDocs({});
    for (const entry of entries) {
      expect(first.find(({ model }) => model === entry.model)).toMatchObject({
        pricing: {
          ...(entry.type === ModelTypeEnum.stt ? { type: 'duration' } : {}),
          unitPrice: 0.13
        }
      });
    }
    const root = await getRootUser();
    const exported = await Call<string>(getConfigJsonApi, { auth: root });
    expect((await callUpdateWithJson(exported.data)).code).toBe(200);
    const second = await findAIModelDocs({});
    expect(second.map(({ model, pricing }) => ({ model, pricing }))).toEqual(
      first.map(({ model, pricing }) => ({ model, pricing }))
    );
  });

  it('rejects missing STT token price type before replacing a stored token price', async () => {
    const pricing = { type: 'tokens' as const, inputPrice: 2, outputPrice: 4 };
    const model = await createAIModel({
      ...buildStoredLlm('stt-token-pricing'),
      type: ModelTypeEnum.stt,
      config: {},
      pricing
    });
    const invalid = {
      ...buildLlmConfig({ modelId: String(model._id), model: model.model }),
      type: ModelTypeEnum.stt,
      config: {},
      pricing: { inputPrice: 2, outputPrice: 4 }
    };
    const result = await callUpdateWithJson(JSON.stringify([invalid]));

    expect(result.error?.name).toBe('ApiRequestInputParseError');
    expect((await findAIModelDocById(model._id))?.pricing).toEqual(pricing);
    expect(configMocks.updatedReloadSystemModel).not.toHaveBeenCalled();
  });

  it('updates matching IDs, creates external models by model and soft deletes omitted records', async () => {
    const oldModel = await createAIModel(buildStoredLlm('old-model'));
    const existingModel = await createAIModel(buildStoredLlm('test-llm'));

    const res = await callUpdateWithJson(
      JSON.stringify([
        buildLlmConfig({ modelId: String(existingModel._id) }),
        buildEmbeddingConfig({ modelId: 'external-system-model-id' })
      ])
    );

    expect(res.code).toBe(200);
    expect(await findAIModelDocById(oldModel._id)).toMatchObject({
      model: 'old-model',
      isActive: false,
      deleteTime: expect.any(Date)
    });
    const updatedModel = await findOneAIModelDoc({ model: 'test-llm' });
    expect(String(updatedModel?._id)).toBe(String(existingModel._id));
    expect(updatedModel).toMatchObject({
      scope: 'system',
      config: { maxContext: 16000, maxResponse: 8000, quoteMaxToken: 12000 }
    });
    const externalModel = await findOneAIModelDoc({ model: 'test-embedding' });
    expect(externalModel).toMatchObject({ scope: 'system', config: { weight: 0 } });
    expect(String(externalModel?._id)).not.toBe('external-system-model-id');
  });

  it('updates the stored model identifier when a local modelId imports a different model', async () => {
    const existingModel = await createAIModel(buildStoredLlm('stored-model'));

    const res = await callUpdateWithJson(
      JSON.stringify([
        {
          ...buildLlmConfig({
            modelId: String(existingModel._id),
            model: 'renamed-model'
          }),
          name: 'Updated display name'
        }
      ])
    );

    expect(res.code).toBe(200);
    await expect(findAIModelDocById(existingModel._id)).resolves.toMatchObject({
      model: 'renamed-model',
      name: 'Updated display name',
      isActive: true,
      config: { maxContext: 16000 }
    });
    await expect(findOneAIModelDoc({ model: 'stored-model' })).resolves.toBeNull();
  });

  it('clears omitted optional fields when replacing a local model config', async () => {
    const existingModel = await createAIModel({
      ...buildStoredLlm('stored-model'),
      requestUrl: 'https://old.example.com/v1',
      requestAuth: 'old-secret',
      testMode: true,

      pricing: { tiers: [{ inputPrice: 1, outputPrice: 2 }] }
    });

    const res = await callUpdateWithJson(
      JSON.stringify([buildLlmConfig({ modelId: String(existingModel._id) })])
    );

    expect(res.code).toBe(200);
    const updated = await findAIModelDocById(existingModel._id);
    expect(updated).not.toHaveProperty('requestUrl');
    expect(updated).not.toHaveProperty('requestAuth');
    expect(updated).not.toHaveProperty('testMode');
    expect(updated).not.toHaveProperty('pricing.unitPrice');
    expect(updated).not.toHaveProperty('inputPrice');
    expect(updated).not.toHaveProperty('outputPrice');
    expect(updated?.pricing).toEqual({});
  });

  it('requires model when modelId does not match a local model', async () => {
    const { model: _model, ...configWithoutModel } = buildLlmConfig({ modelId: 'external-id' });

    const res = await callUpdateWithJson(JSON.stringify([configWithoutModel]));
    expect(res.error?.name).toBe('ApiRequestInputParseError');
    await expect(countAIModelDocs()).resolves.toBe(0);
    expect(configMocks.updatedReloadSystemModel).not.toHaveBeenCalled();
  });

  it('reuses a target model ID when an external ID points to an existing provider model', async () => {
    const existing = await createAIModel({
      ...buildStoredLlm('test-llm'),
      requestAuth: 'stale-secret',
      pricing: { unitPrice: 5 }
    });
    const res = await callUpdateWithJson(
      JSON.stringify([buildLlmConfig({ modelId: 'another-system-id' })])
    );

    expect(res.code).toBe(200);
    const updated = await findOneAIModelDoc({ model: 'test-llm' });
    expect(String(updated?._id)).toBe(String(existing._id));
    expect(updated?.config).toMatchObject({ maxContext: 16000 });
    expect(updated).not.toHaveProperty('requestAuth');
    expect(updated).not.toHaveProperty('pricing.unitPrice');
  });

  it('rejects malformed JSON as an input parse error', async () => {
    const res = await callUpdateWithJson('{invalid-json');

    expect(res.error?.name).toBe('ApiRequestInputParseError');
    await expect(countAIModelDocs()).resolves.toBe(0);
  });

  it('rejects non-canonical latest records instead of repairing them', async () => {
    const config = buildLlmConfig({ modelId: 'external-id' });
    const invalidConfig = {
      ...config,
      config: { ...config.config, maxContext: '16000' }
    };

    const res = await callUpdateWithJson(JSON.stringify([invalidConfig]));

    expect(res.error?.name).toBe('ApiRequestInputParseError');
    await expect(countAIModelDocs()).resolves.toBe(0);
  });

  it('rejects same-name models even when their types differ', async () => {
    const llm = await createAIModel(buildStoredLlm('shared-model'));

    const res = await callUpdateWithJson(
      JSON.stringify([
        buildLlmConfig({ modelId: String(llm._id), model: 'shared-model' }),
        buildEmbeddingConfig({ modelId: 'external-model-id', model: 'shared-model' })
      ])
    );

    expect(res.error?.name).toBe('UserError');
    await expect(countAIModelDocs({ model: 'shared-model' })).resolves.toBe(1);
    expect(configMocks.updatedReloadSystemModel).not.toHaveBeenCalled();
  });

  it('preserves explicit null tmbId/teamId separately from omitted fields across import BSON and JSON export round-trip', async () => {
    const withNullOwners = {
      ...buildLlmConfig({ modelId: 'external-null-owners', model: 'sys-null-owners' }),
      tmbId: null,
      teamId: null
    };
    const withoutOwners = buildLlmConfig({
      modelId: 'external-omitted-owners',
      model: 'sys-omitted-owners'
    });

    const importRes = await callUpdateWithJson(JSON.stringify([withNullOwners, withoutOwners]));
    expect(importRes.code).toBe(200);

    const rawNullDoc = await getAIModelCollection().findOne({ model: 'sys-null-owners' });
    expect(rawNullDoc).not.toBeNull();
    expect(Object.hasOwn(rawNullDoc!, 'tmbId')).toBe(true);
    expect(Object.hasOwn(rawNullDoc!, 'teamId')).toBe(true);
    expect(rawNullDoc?.tmbId).toBeNull();
    expect(rawNullDoc?.teamId).toBeNull();

    const rawOmittedDoc = await getAIModelCollection().findOne({ model: 'sys-omitted-owners' });
    expect(rawOmittedDoc).not.toBeNull();
    expect(Object.hasOwn(rawOmittedDoc!, 'tmbId')).toBe(false);
    expect(Object.hasOwn(rawOmittedDoc!, 'teamId')).toBe(false);

    const root = await getRootUser();
    const exportedRes = await Call<string>(getConfigJsonApi, { auth: root });
    expect(exportedRes.code).toBe(200);
    const exported = z.array(z.record(z.string(), z.unknown())).parse(JSON.parse(exportedRes.data));
    const exportedNull = exported.find((item) => item.model === 'sys-null-owners');
    const exportedOmitted = exported.find((item) => item.model === 'sys-omitted-owners');

    expect(exportedNull).toBeDefined();
    expect(Object.hasOwn(exportedNull!, 'tmbId')).toBe(true);
    expect(Object.hasOwn(exportedNull!, 'teamId')).toBe(true);
    expect(exportedNull?.tmbId).toBeNull();
    expect(exportedNull?.teamId).toBeNull();

    expect(exportedOmitted).toBeDefined();
    expect(Object.hasOwn(exportedOmitted!, 'tmbId')).toBe(false);
    expect(Object.hasOwn(exportedOmitted!, 'teamId')).toBe(false);

    // 清空集合后用导出的 JSON 重导，验证二次落库 BSON 与导出往返完全一致。
    await clearAIModelCollections();
    const reimportRes = await callUpdateWithJson(exportedRes.data);
    expect(reimportRes.code).toBe(200);

    const reimportedNullDoc = await getAIModelCollection().findOne({ model: 'sys-null-owners' });
    expect(Object.hasOwn(reimportedNullDoc!, 'tmbId')).toBe(true);
    expect(Object.hasOwn(reimportedNullDoc!, 'teamId')).toBe(true);
    expect(reimportedNullDoc?.tmbId).toBeNull();
    expect(reimportedNullDoc?.teamId).toBeNull();

    const reimportedOmittedDoc = await getAIModelCollection().findOne({
      model: 'sys-omitted-owners'
    });
    expect(Object.hasOwn(reimportedOmittedDoc!, 'tmbId')).toBe(false);
    expect(Object.hasOwn(reimportedOmittedDoc!, 'teamId')).toBe(false);
  });

  it('rejects update if target model name already exists for another model during JSON import', async () => {
    const existing1 = await createAIModel(buildStoredLlm('model-1'));
    const existing2 = await createAIModel(buildStoredLlm('model-2'));

    const res = await callUpdateWithJson(
      JSON.stringify([
        buildLlmConfig({ modelId: String(existing1._id), model: 'model-2' }),
        buildLlmConfig({ modelId: String(existing2._id), model: 'model-2-renamed' })
      ])
    );

    expect(res.error?.name).toBe('UserError');
    expect(res.error?.message).toContain('already in use');
  });
});
