import { injectRepo } from '@fastgpt/dal/db/container';
import { AIModelCatalogRepoToken } from '@fastgpt/dal/db/repos/aiModelCatalog/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { SystemErrEnum } from '@fastgpt/global/common/error/code/system';
import { ModelPricingSchema } from '@fastgpt/global/core/ai/model/schema';
import { ModelTypeEnum, ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';
import { processError } from '@fastgpt/service/common/response';
import { serviceEnv } from '@fastgpt/service/env';
import {
  clearTeamModelCatalogCache,
  publishSystemModelHandle
} from '@fastgpt/service/core/ai/model/catalog/cache';
import {
  countAIModelDocs,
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
  refreshModelTemplates: vi.fn(),
  updatedReloadSystemModel: vi.fn()
}));
const providerMocks = vi.hoisted(() => ({ preloadModelProviders: vi.fn() }));
const channelMocks = vi.hoisted(() => ({
  syncModelNameInChannels: vi.fn(),
  appendModelsToChannels: vi.fn()
}));

vi.mock('@fastgpt/service/core/ai/model/channel/binding', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/ai/model/channel/binding')>()),
  syncModelNameInChannels: channelMocks.syncModelNameInChannels,
  appendModelsToChannels: channelMocks.appendModelsToChannels
}));

vi.mock('@fastgpt/service/core/ai/model/catalog/service', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@fastgpt/service/core/ai/model/catalog/service')>();

  return {
    ...actual,
    updatedReloadSystemModel: configMocks.updatedReloadSystemModel
  };
});
vi.mock('@fastgpt/service/core/ai/model/template', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/ai/model/template')>()),
  refreshModelTemplates: configMocks.refreshModelTemplates
}));
vi.mock('@fastgpt/service/core/ai/model/provider/controller', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/ai/model/provider/controller')>()),
  preloadModelProviders: providerMocks.preloadModelProviders
}));

import createModelApi from '@/pages/api/core/ai/model/create';
import createFromTemplatesApi from '@/pages/api/core/ai/model/createFromTemplates';
import { calculateModelPrice } from '@fastgpt/global/core/ai/model/pricing';
import { formatDbModelToRuntimeModel } from '@fastgpt/service/core/ai/model/runtime';
import getModelTemplatesApi from '@/pages/api/core/ai/model/templates';
import updateModelApi from '@/pages/api/core/ai/model/update';
import updateModelOrderApi from '@/pages/api/core/ai/model/updateOrder';
import updateWithJsonApi from '@/pages/api/core/ai/model/updateWithJson';

const buildLlmDocument = () => ({
  type: ModelTypeEnum.llm,
  provider: 'OpenAI',
  model: 'test-llm',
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

const buildLlmUpdateData = () => {
  const { model: _model, ...modelData } = buildLlmDocument();
  return modelData;
};

/** 直接写库的模型必须同步递增目录修订号，否则配置鉴权读取的目录快照中不存在该模型。 */
const insertSystemModel = async (doc: Record<string, unknown>) => {
  const model = await insertAIModelRawDoc(doc);
  await runInTransaction(
    (tx) =>
      injectRepo(AIModelCatalogRepoToken).incrementRevision({
        scope: { scope: ModelScopeEnum.system },
        tx
      }),
    { repos: [AIModelCatalogRepoToken] }
  );
  return model;
};

const callApi = async ({
  handler,
  body,
  query
}: {
  handler: any;
  body?: unknown;
  query?: unknown;
}) => {
  const root = await getRootUser();
  const normalizedBody =
    body && typeof body === 'object' && !('channelType' in body)
      ? { channelType: 'system', ...(body as Record<string, unknown>) }
      : body;
  const normalizedQuery =
    handler === getModelTemplatesApi && !query ? { channelType: 'system' } : query;
  return Call(handler, { auth: root, body: normalizedBody, query: normalizedQuery });
};

describe('admin settings model create/update api', () => {
  beforeEach(async () => {
    const { mongoSessionRun: actualMongoSessionRun } = await vi.importActual<
      typeof import('@fastgpt/service/common/mongo/sessionRun')
    >('@fastgpt/service/common/mongo/sessionRun');
    // setup 已载入无事务 mock；保留同一个 mock 函数引用，只替换为真实事务实现。
    vi.mocked(mongoSessionRun).mockImplementation(actualMongoSessionRun);
    configMocks.updatedReloadSystemModel.mockReset().mockResolvedValue(undefined);
    configMocks.refreshModelTemplates.mockReset().mockResolvedValue([]);
    providerMocks.preloadModelProviders.mockReset().mockImplementation(async () => {
      global.ModelProviderRawCache = [];
    });
    channelMocks.syncModelNameInChannels.mockReset().mockResolvedValue(undefined);
    channelMocks.appendModelsToChannels
      .mockReset()
      .mockResolvedValue({ addedModelsByChannel: [], failures: [] });
    // 丢弃 fixture 目录，配置鉴权从数据库目录快照读取模型。
    publishSystemModelHandle(undefined);
    clearTeamModelCatalogCache();
  });

  it('blocks deprecation schedules on community create, edit and JSON import while allowing ordinary changes', async ({
    onTestFinished
  }) => {
    const originalProUrl = serviceEnv.PRO_URL;
    onTestFinished(() => {
      Object.assign(serviceEnv, { PRO_URL: originalProUrl });
    });
    Object.assign(serviceEnv, { PRO_URL: undefined });
    const modelData = buildLlmDocument();
    const scheduled = { ...modelData, plannedDeprecationAt: '2099-03-31T00:00:00+08:00' };
    const denied = { httpStatus: 403, statusText: SystemErrEnum.commercialFeature };

    const create = await callApi({ handler: createModelApi, body: { modelData: scheduled } });
    expect(processError({ error: create.error })).toMatchObject(denied);
    expect(await countAIModelDocs({ model: modelData.model })).toBe(0);

    const created = await callApi({ handler: createModelApi, body: { modelData } });
    expect(created.code).toBe(200);
    const { modelId } = created.data;
    const before = await findAIModelDocById(modelId);
    const update = await callApi({
      handler: updateModelApi,
      body: { modelId, modelData: { ...scheduled, name: 'Scheduled' } }
    });
    expect(processError({ error: update.error })).toMatchObject(denied);
    const imported = await callApi({
      handler: updateWithJsonApi,
      body: { config: JSON.stringify([{ ...scheduled, modelId, name: 'Imported' }]) }
    });
    expect(processError({ error: imported.error })).toMatchObject(denied);
    expect(await findAIModelDocById(modelId)).toEqual(before);

    const renamed = await callApi({
      handler: updateModelApi,
      body: { modelId, modelData: { ...modelData, name: 'Renamed' } }
    });
    expect(renamed.code).toBe(200);
    expect(await findAIModelDocById(modelId)).toMatchObject({ name: 'Renamed', isActive: true });
  });

  it.each([{}, { unitPrice: 0.2 }, null, { type: 'unknown', unitPrice: 0.2 }])(
    'rejects invalid STT prices on create and update despite permissive database reads: %j',
    async (pricing) => {
      const modelData = {
        ...buildLlmDocument(),
        type: ModelTypeEnum.stt,
        config: {},
        pricing: { type: 'duration', unitPrice: 0.2 }
      };
      const existing = await insertSystemModel(modelData);
      const create = await callApi({
        handler: createModelApi,
        body: { modelData: { ...modelData, model: 'invalid-stt', pricing } }
      });
      expect(create.error).toBeDefined();
      const update = await callApi({
        handler: updateModelApi,
        body: { modelId: String(existing._id), modelData: { ...modelData, pricing } }
      });
      expect(update.error).toBeDefined();
      expect(await countAIModelDocs({})).toBe(1);
      expect((await findAIModelDocById(existing._id))?.pricing).toMatchObject({
        type: 'duration',
        unitPrice: 0.2
      });
    }
  );

  it.each([
    {
      pricing: {
        pricing: {
          extra: 'ignored',
          tiers: [{ minInputTokens: 0, inputPrice: 1000, outputPrice: 2000, extra: 'ignored' }]
        }
      },
      expected: 1000
    },
    { pricing: { inputPrice: 1000, outputPrice: 2000, charsPointsPrice: 500 }, expected: 0 },
    { pricing: { pricing: { tiers: [] } }, expected: 0 },
    { pricing: { pricing: { tiers: [{ inputPrice: 0, outputPrice: 0 }] } }, expected: 0 }
  ])(
    'preserves configured million-unit fees through create, storage and runtime: %j',
    async ({ pricing, expected }) => {
      const result = await callApi({
        handler: createModelApi,
        body: { modelData: { ...buildLlmDocument(), ...pricing, sortOrder: 123 } }
      });
      expect(result.code).toBe(200);
      const stored = await findAIModelDocById(result.data.modelId);
      expect(stored?.sortOrder).toBe(0);
      expect(stored).not.toHaveProperty('inputPrice');
      expect(stored).not.toHaveProperty('pricing.unitPrice');
      expect(stored).not.toHaveProperty('pricing.extra');
      expect(stored).not.toHaveProperty('pricing.tiers.0.minInputTokens');
      expect(stored).not.toHaveProperty('pricing.tiers.0.extra');
      const model = formatDbModelToRuntimeModel(stored!, { fallbackProvider: true });
      expect(calculateModelPrice({ config: model, inputTokens: 1000000 }).totalPoints).toBe(
        expected
      );
    }
  );

  it('normalizes template prices before MongoDB adds its empty-tier default', async () => {
    const templates = [
      {
        ...buildLlmDocument(),
        model: 'template-io',
        pricing: { tiers: [{ inputPrice: 1000, outputPrice: 2000 }] }
      },
      {
        ...buildLlmDocument(),
        model: 'template-rounded',
        pricing: { tiers: [{ inputPrice: 0.125, outputPrice: 2.345 }] }
      },
      { ...buildLlmDocument(), model: 'template-free', pricing: { tiers: [] } }
    ];
    configMocks.refreshModelTemplates.mockResolvedValue(templates);
    const result = await callApi({
      handler: createFromTemplatesApi,
      body: { templates: templates.map(({ type, model }) => ({ type, model })) }
    });
    expect(result.code).toBe(200);
    for (const [name, expected] of [
      ['template-io', 1000],
      ['template-rounded', 0.13],
      ['template-free', 0]
    ] as const) {
      const stored = await findOneAIModelDoc({ model: name });
      const model = formatDbModelToRuntimeModel(stored!, { fallbackProvider: true });
      expect(calculateModelPrice({ config: model, inputTokens: 1000000 }).totalPoints).toBe(
        expected
      );
    }
  });

  it('rounds input and output unit rates at create and update boundaries without rounding tier limits', async () => {
    const result = await callApi({
      handler: createModelApi,
      body: {
        modelData: {
          ...buildLlmDocument(),
          pricing: {
            tiers: [
              {
                maxInputTokensK: 125,
                inputPrice: 0.125,
                outputPrice: 2.345,
                cacheReadPrice: 0,
                cacheCreationPrice: 0.125
              }
            ]
          }
        }
      }
    });
    expect(result.code).toBe(200);
    const modelId = result.data.modelId;
    expect(
      ModelPricingSchema.parse((await findAIModelDocById(modelId))?.pricing).tiers
    ).toMatchObject([
      {
        maxInputTokensK: 125,
        inputPrice: 0.13,
        outputPrice: 2.35,
        cacheReadPrice: 0,
        cacheCreationPrice: 0.13
      }
    ]);
    const updated = await callApi({
      handler: updateModelApi,
      body: {
        modelId,
        modelData: {
          ...buildLlmUpdateData(),
          pricing: {
            tiers: [
              {
                maxInputTokensK: 125,
                inputPrice: 0.335,
                outputPrice: 3.335,
                cacheReadPrice: 1.005
              }
            ]
          }
        }
      }
    });
    expect(updated.code).toBe(200);
    const stored = await findAIModelDocById(modelId);
    expect(ModelPricingSchema.parse(stored?.pricing).tiers).toMatchObject([
      {
        maxInputTokensK: 125,
        inputPrice: 0.34,
        outputPrice: 3.34,
        cacheReadPrice: 1.01
      }
    ]);
    expect(
      calculateModelPrice({
        config: formatDbModelToRuntimeModel(stored!, { fallbackProvider: true }),
        inputTokens: 1000000
      }).totalPoints
    ).toBe(0.34);
    expect(ModelPricingSchema.parse(stored?.pricing).tiers?.[0]).not.toHaveProperty(
      'cacheCreationPrice'
    );
    expect(
      calculateModelPrice({
        config: formatDbModelToRuntimeModel(stored!, { fallbackProvider: true }),
        inputTokens: 1000000,
        cacheReadTokens: 1000000
      }).totalPoints
    ).toBe(1.01);
  });

  it.each([ModelTypeEnum.tts, ModelTypeEnum.stt])(
    'rounds non-Token %s prices through create and update',
    async (type) => {
      const doc = {
        ...buildLlmDocument(),
        type,
        config: type === ModelTypeEnum.tts ? { voices: [] } : {},
        pricing:
          type === ModelTypeEnum.stt
            ? { type: 'duration' as const, unitPrice: 0.125 }
            : { type: 'characters' as const, unitPrice: 0.125 }
      };
      const created = await callApi({ handler: createModelApi, body: { modelData: doc } });
      expect(created.code).toBe(200);
      const modelId = created.data.modelId;
      expect(ModelPricingSchema.parse((await findAIModelDocById(modelId))?.pricing).unitPrice).toBe(
        0.13
      );
      const { model: _model, ...modelData } = doc;
      const updated = await callApi({
        handler: updateModelApi,
        body: {
          modelId,
          modelData: { ...modelData, pricing: { ...doc.pricing, unitPrice: 1.005 } }
        }
      });
      expect(updated.code).toBe(200);
      const stored = await findAIModelDocById(modelId);
      expect(ModelPricingSchema.parse(stored?.pricing).unitPrice).toBe(1.01);
      const multiple = type === ModelTypeEnum.stt ? 60 : 1000000;
      expect(
        calculateModelPrice({
          config: formatDbModelToRuntimeModel(stored!, { fallbackProvider: true }),
          sttUsage:
            type === ModelTypeEnum.stt ? { type: 'duration', seconds: multiple } : undefined,
          ttsUsage:
            type === ModelTypeEnum.tts ? { type: 'characters', charsLength: multiple } : undefined
        }).totalPoints
      ).toBe(1.01);
    }
  );

  it('applies a complete system model order and rejects IDs outside the scope', async () => {
    const first = await insertSystemModel({ ...buildLlmDocument(), model: 'first' });
    const second = await insertSystemModel({ ...buildLlmDocument(), model: 'second' });

    const res = await callApi({
      handler: updateModelOrderApi,
      body: {
        modelIds: [String(first._id), String(second._id)]
      }
    });

    expect(res.error).toBeUndefined();
    await expect(
      findAIModelDocs({ scope: ModelScopeEnum.system }, { sort: { sortOrder: 1 } })
    ).resolves.toMatchObject([
      { model: 'first', sortOrder: 1 },
      { model: 'second', sortOrder: 2 }
    ]);

    const invalidAnchor = await callApi({
      handler: updateModelOrderApi,
      body: {
        modelIds: [String(first._id), '68ad85a7463006c963799a07']
      }
    });
    expect(invalidAnchor.error).toBeDefined();
    await expect(findAIModelDocById(first._id)).resolves.toMatchObject({
      sortOrder: 1
    });
  });

  it('creates a custom model through the dedicated create endpoint', async () => {
    const res = await callApi({
      handler: createModelApi,
      body: { modelData: buildLlmDocument() }
    });

    expect(res.error).toBeUndefined();
    expect(res.data?.modelId).toBeTruthy();
    const created = await findAIModelDocById(res.data?.modelId);
    expect(created).toMatchObject({
      model: 'test-llm',
      scope: 'system',
      isActive: true,
      config: { maxContext: 16000 }
    });
    expect(created).not.toHaveProperty('requestUrl');
    expect(created).not.toHaveProperty('requestAuth');
  });

  it('defaults a newly created model to inactive', async () => {
    const modelData = buildLlmDocument();
    delete (modelData as { isActive?: boolean }).isActive;

    const res = await callApi({ handler: createModelApi, body: { modelData } });

    expect(res.error).toBeUndefined();
    await expect(findAIModelDocById(res.data?.modelId)).resolves.toMatchObject({
      isActive: false
    });
  });

  it('retains deprecated DB prices for old nodes while saving only new pricing', async () => {
    const model = await insertSystemModel(buildLlmDocument());
    // 旧文档通过原生集合写入，新版不再声明或写入这些字段。
    await getAIModelCollection().updateOne(
      { model: model.model, scope: ModelScopeEnum.system },
      {
        $set: {
          inputPrice: 1,
          outputPrice: 3,
          charsPointsPrice: 2,
          priceTiers: [{ inputPrice: 4, outputPrice: 5 }]
        }
      }
    );
    const response = await callApi({
      handler: updateModelApi,
      body: {
        modelId: String(model._id),
        modelData: { ...buildLlmUpdateData(), inputPrice: 999, pricing: { tiers: [] } }
      }
    });
    expect(response.code).toBe(200);
    const updated = await findAIModelDocById(model._id);
    expect(updated).toMatchObject({
      inputPrice: 1,
      outputPrice: 3,
      charsPointsPrice: 2,
      priceTiers: [{ inputPrice: 4, outputPrice: 5 }],
      pricing: { tiers: [] }
    });
    expect(
      calculateModelPrice({
        config: formatDbModelToRuntimeModel(updated!, { fallbackProvider: true }),
        inputTokens: 1000000
      }).totalPoints
    ).toBe(0);
  });

  it('preserves requestUrl and requestAuth across create and update', async () => {
    const created = await callApi({
      handler: createModelApi,
      body: {
        modelData: {
          ...buildLlmDocument(),
          requestUrl: 'https://first.example.com/v1/chat/completions',
          requestAuth: 'first-secret'
        }
      }
    });
    expect(created.error).toBeUndefined();
    await expect(findAIModelDocById(created.data?.modelId)).resolves.toMatchObject({
      requestUrl: 'https://first.example.com/v1/chat/completions',
      requestAuth: 'first-secret'
    });

    const updated = await callApi({
      handler: updateModelApi,
      body: {
        modelId: created.data?.modelId,
        modelData: {
          ...buildLlmUpdateData(),
          requestUrl: 'https://second.example.com/v1/chat/completions',
          requestAuth: 'second-secret'
        }
      }
    });

    expect(updated.error).toBeUndefined();
    await expect(findAIModelDocById(created.data?.modelId)).resolves.toMatchObject({
      requestUrl: 'https://second.example.com/v1/chat/completions',
      requestAuth: 'second-secret'
    });
  });

  it('validates edited config', async () => {
    const existing = await insertSystemModel(buildLlmDocument());
    const res = await callApi({
      handler: updateModelApi,
      body: {
        modelId: String(existing._id),
        modelData: { ...buildLlmUpdateData(), name: '   ' }
      }
    });
    expect(res.error).toBeDefined();
    expect((await findAIModelDocById(existing._id))?.name).toBe('Test LLM');
  });

  it('updates an existing model only by modelId', async () => {
    const existing = await insertSystemModel(buildLlmDocument());
    const res = await callApi({
      handler: updateModelApi,
      body: {
        modelId: String(existing._id),
        modelData: {
          ...buildLlmUpdateData(),
          name: 'Updated alias',
          config: { ...buildLlmDocument().config, maxTemperature: 1.2 }
        }
      }
    });

    expect(res.error).toBeUndefined();
    await expect(findAIModelDocById(existing._id)).resolves.toMatchObject({
      name: 'Updated alias',
      config: { maxContext: 16000, maxTemperature: 1.2 }
    });
  });

  it('clears omitted optional model fields instead of keeping stale values', async () => {
    const existing = await insertSystemModel({
      ...buildLlmDocument(),
      requestUrl: 'https://old.example.com/v1',
      requestAuth: 'old-secret',
      testMode: true,

      pricing: { tiers: [{ inputPrice: 1, outputPrice: 2 }] }
    });

    const res = await callApi({
      handler: updateModelApi,
      body: {
        modelId: String(existing._id),
        modelData: buildLlmUpdateData()
      }
    });

    expect(res.error).toBeUndefined();
    const updated = await findAIModelDocById(existing._id);
    expect(updated).not.toHaveProperty('requestUrl');
    expect(updated).not.toHaveProperty('requestAuth');
    expect(updated).not.toHaveProperty('testMode');
    expect(updated).not.toHaveProperty('pricing.unitPrice');
    expect(updated).not.toHaveProperty('inputPrice');
    expect(updated).not.toHaveProperty('outputPrice');
    expect(updated?.pricing).toEqual({});
  });

  it('accepts and persists a null max temperature', async () => {
    const existing = await insertSystemModel(buildLlmDocument());
    const res = await callApi({
      handler: updateModelApi,
      body: {
        modelId: String(existing._id),
        modelData: {
          ...buildLlmUpdateData(),
          config: { ...buildLlmDocument().config, maxTemperature: null }
        }
      }
    });

    expect(res.error).toBeUndefined();
    await expect(findAIModelDocById(existing._id)).resolves.toMatchObject({
      config: { maxTemperature: null }
    });
  });

  it('rejects non-canonical values instead of repairing them', async () => {
    const existing = await insertSystemModel(buildLlmDocument());
    const res = await callApi({
      handler: updateModelApi,
      body: {
        modelId: String(existing._id),
        modelData: {
          ...buildLlmUpdateData(),
          config: { ...buildLlmDocument().config, maxTemperature: '1.2' }
        }
      }
    });

    expect(res.error?.name).toBe('ApiRequestInputParseError');
    const unchanged = await findAIModelDocById(existing._id);
    expect(unchanged?.config).toMatchObject({ maxContext: 16000, maxResponse: 8000 });
    expect(unchanged?.config).not.toHaveProperty('maxTemperature');
  });

  it('rejects update requests without modelId', async () => {
    const res = await callApi({
      handler: updateModelApi,
      body: { modelData: buildLlmUpdateData() }
    });

    expect(res.error?.name).toBe('ApiRequestInputParseError');
    await expect(countAIModelDocs()).resolves.toBe(0);
  });

  it('rejects a non-ObjectId modelId at the API boundary', async () => {
    const res = await callApi({
      handler: updateModelApi,
      body: { modelId: 'not-an-object-id', modelData: buildLlmUpdateData() }
    });

    expect(res.error?.name).toBe('ApiRequestInputParseError');
    await expect(countAIModelDocs()).resolves.toBe(0);
  });

  it('ignores a client-provided modelId when creating a model', async () => {
    const clientModelId = '68ad85a7463006c963799a05';
    const res = await callApi({
      handler: createModelApi,
      body: { modelData: { ...buildLlmDocument(), modelId: clientModelId } }
    });

    expect(res.error).toBeUndefined();
    expect(res.data?.modelId).not.toBe(clientModelId);
    await expect(countAIModelDocs()).resolves.toBe(1);
    expect(configMocks.updatedReloadSystemModel).toHaveBeenCalledTimes(1);
  });

  it('pulls model templates again for every templates request', async () => {
    configMocks.refreshModelTemplates.mockResolvedValue([buildLlmDocument()]);

    const first = await callApi({ handler: getModelTemplatesApi, body: undefined });
    const second = await callApi({ handler: getModelTemplatesApi, body: undefined });

    expect(first.error).toBeUndefined();
    expect(second.error).toBeUndefined();
    expect(configMocks.refreshModelTemplates).toHaveBeenCalledTimes(2);
    expect(providerMocks.preloadModelProviders).toHaveBeenCalledTimes(2);
  });

  it('returns model templates sorted by provider order', async () => {
    const providers = [
      {
        provider: 'OpenAI',
        value: { en: 'OpenAI', 'zh-CN': 'OpenAI', 'zh-Hant': 'OpenAI' },
        avatar: 'model/openai'
      },
      {
        provider: 'Claude',
        value: { en: 'Claude', 'zh-CN': 'Claude', 'zh-Hant': 'Claude' },
        avatar: 'model/claude'
      },
      {
        provider: 'Gemini',
        value: { en: 'Gemini', 'zh-CN': 'Gemini', 'zh-Hant': 'Gemini' },
        avatar: 'model/gemini'
      }
    ];
    providerMocks.preloadModelProviders.mockImplementation(async () => {
      global.ModelProviderRawCache = providers;
    });

    configMocks.refreshModelTemplates.mockResolvedValue([
      { ...buildLlmDocument(), model: 'claude-3-5-sonnet', provider: 'Claude' },
      { ...buildLlmDocument(), model: 'gpt-4o', provider: 'OpenAI' },
      { ...buildLlmDocument(), model: 'gemini-1.5', provider: 'Gemini' },
      { ...buildLlmDocument(), model: 'gpt-4o-mini', provider: 'OpenAI' },
      { ...buildLlmDocument(), model: 'custom-model', provider: 'Unknown' }
    ]);

    const res = await callApi({ handler: getModelTemplatesApi, body: undefined });

    expect(res.error).toBeUndefined();
    expect(res.data.models.map((item: any) => item.model)).toEqual([
      'gpt-4o',
      'gpt-4o-mini',
      'claude-3-5-sonnet',
      'gemini-1.5',
      'custom-model'
    ]);
  });
});
