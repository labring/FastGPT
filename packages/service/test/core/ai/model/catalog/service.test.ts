import { systemVersionCache } from '@fastgpt/dal/redis/caches';
import { SystemCacheKeyEnum } from '@fastgpt/service/common/cache/type';
import type * as DalContainerModule from '@fastgpt/dal/db/container';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import type { AIModelCatalogRepository } from '@fastgpt/dal/db/repos/aiModelCatalog/repo.type';
import { ModelPricingSchema } from '@fastgpt/global/core/ai/model/schema';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import {
  getCachedSystemModelHandle,
  publishSystemModelHandle
} from '@fastgpt/service/core/ai/model/catalog/cache';
import * as modelEntity from '@fastgpt/service/core/ai/model/catalog/entity';
import * as modelVersion from '@fastgpt/service/core/ai/model/catalog/version';
import { runModelTransaction } from '@fastgpt/service/core/ai/model/catalog/transaction';
import { preloadModelProviders } from '@fastgpt/service/core/ai/model/provider/controller';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { getModelTestDefaults, setModelTestSnapshot } from '@test/modelCache';
import {
  clearAIModelCollections,
  createAIModel,
  getAIModelCollection,
  insertAIModelCatalogRawDoc,
  insertAIModelRawDoc
} from '@test/utils/aiModelFixture';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock(import('@fastgpt/service/common/mongo/sessionRun'));

const pluginMocks = vi.hoisted(() => ({ listModels: vi.fn() }));
const reloadMocks = vi.hoisted(() => ({
  delay: vi.fn()
}));
const catalogRepoOverrides = vi.hoisted((): Partial<AIModelCatalogRepository> => ({}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof DalContainerModule>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'AIModelCatalogRepository',
    overrides: catalogRepoOverrides
  });
});

vi.mock('@fastgpt/service/core/ai/model/provider/controller', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@fastgpt/service/core/ai/model/provider/controller')>();
  return {
    ...actual,
    preloadModelProviders: vi.fn().mockResolvedValue(undefined),
    getModelProvider: vi.fn((provider: string) => ({
      id: provider,
      name: provider,
      avatar: '/provider.svg',
      order: 0
    }))
  };
});
vi.mock('@fastgpt/service/thirdProvider/fastgptPlugin', () => ({
  pluginClient: { listModels: pluginMocks.listModels }
}));
vi.mock('@fastgpt/global/common/system/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/global/common/system/utils')>()),
  delay: reloadMocks.delay
}));

import {
  loadInstalledModels,
  loadSystemModels,
  refreshModelHandle,
  updatedReloadSystemModel
} from '@fastgpt/service/core/ai/model/catalog/service';

const pluginLlmDocument = {
  type: ModelTypeEnum.llm,
  provider: 'OpenAI',
  model: 'plugin-llm',
  name: 'Plugin LLM',
  scope: ModelScopeEnum.system,
  isActive: true,
  config: { maxContext: 128000, maxResponse: 32000, quoteMaxToken: 100000 }
};

afterEach(() => {
  resetDalRepoOverrides(catalogRepoOverrides);
});

describe('loadSystemModels', () => {
  beforeEach(async () => {
    pluginMocks.listModels.mockReset().mockResolvedValue([]);
    vi.mocked(preloadModelProviders).mockReset().mockResolvedValue(undefined);
    reloadMocks.delay.mockReset().mockResolvedValue(undefined);
    await clearAIModelCollections();
    publishSystemModelHandle(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects startup when required Plugin Provider metadata cannot be loaded', async () => {
    const failure = new Error('Plugin Provider unavailable');
    await createAIModel(pluginLlmDocument);
    vi.mocked(preloadModelProviders).mockRejectedValueOnce(failure);

    await expect(loadSystemModels()).rejects.toBe(failure);

    expect(preloadModelProviders).toHaveBeenCalledOnce();
    expect(pluginMocks.listModels).not.toHaveBeenCalled();
    expect(getCachedSystemModelHandle()?.revision).toBeUndefined();
    expect(getCachedSystemModelHandle()?.getAllModels()).toBeUndefined();
  });

  it('loads provider metadata when an early request has already populated the installed catalog', async () => {
    const previousProviders = global.ModelProviderRawCache;
    try {
      global.ModelProviderRawCache = undefined;
      await loadInstalledModels();
      expect(getCachedSystemModelHandle()).toBeDefined();
      vi.mocked(preloadModelProviders).mockImplementationOnce(async () => {
        global.ModelProviderRawCache = [];
      });

      await loadSystemModels();

      expect(preloadModelProviders).toHaveBeenCalledOnce();
      expect(global.ModelProviderRawCache).toEqual([]);
      await loadSystemModels();
      expect(preloadModelProviders).toHaveBeenCalledOnce();
    } finally {
      global.ModelProviderRawCache = previousProviders;
    }
  });

  it('loads installed models without requesting plugin templates', async () => {
    const model = await createAIModel({
      type: ModelTypeEnum.llm,
      provider: 'OpenAI',
      model: 'installed-llm',
      name: 'Installed LLM',
      scope: ModelScopeEnum.system,
      isActive: true,
      config: { maxContext: 32000, maxResponse: 16000, quoteMaxToken: 24000 }
    });

    await loadInstalledModels();

    expect(pluginMocks.listModels).not.toHaveBeenCalled();
    expect(getCachedSystemModelHandle()?.getAllModels()).toMatchObject([
      { modelId: String(model._id), model: 'installed-llm' }
    ]);
    expect(getCachedSystemModelHandle()?.getAllModels()?.[0]).not.toHaveProperty('isCustom');
  });

  it('does not synthesize an empty price tier for legacy active models during startup', async () => {
    await insertAIModelRawDoc({
      type: ModelTypeEnum.llm,
      provider: 'OpenAI',
      model: 'legacy-zero-price-llm',
      name: 'Legacy zero price LLM',
      scope: 'system',
      isActive: true,
      inputPrice: 0,
      outputPrice: 0,
      config: { maxContext: 32000, maxResponse: 16000, quoteMaxToken: 24000 }
    });

    await loadInstalledModels();

    expect(getCachedSystemModelHandle()?.getAllModels()).toHaveLength(1);
    expect(getCachedSystemModelHandle()?.getAllModels()[0].pricing).toBeUndefined();
  });

  it('keeps explicit free tiers authoritative when displaying inactive models', async () => {
    await insertAIModelRawDoc({
      type: ModelTypeEnum.llm,
      provider: 'OpenAI',
      model: 'inactive-legacy-priced-llm',
      name: 'Inactive legacy priced LLM',
      scope: 'system',
      isActive: false,
      pricing: { tiers: [] },

      config: { maxContext: 32000, maxResponse: 16000, quoteMaxToken: 24000 }
    });

    await loadInstalledModels();

    expect(getCachedSystemModelHandle()?.getAllModels()).toHaveLength(1);
    expect(
      ModelPricingSchema.parse(getCachedSystemModelHandle()?.getAllModels()[0].pricing).tiers
    ).toEqual([]);
    expect(getCachedSystemModelHandle()?.getActiveModels()).toEqual([]);
  });

  it('keeps MongoDB _id order and active defaults independent from management ranks', async () => {
    const installedModels = [
      {
        type: ModelTypeEnum.llm,
        provider: 'OpenAI',
        model: 'plugin-first',
        sortOrder: 1,
        name: 'Plugin first',
        isActive: true,
        config: { maxContext: 128000, maxResponse: 32000, quoteMaxToken: 100000 }
      },
      {
        type: ModelTypeEnum.llm,
        provider: 'OpenAI',
        model: 'plugin-second',
        sortOrder: 0,
        name: 'Plugin second',
        isActive: false,
        config: { maxContext: 128000, maxResponse: 32000, quoteMaxToken: 100000 }
      },
      {
        type: ModelTypeEnum.llm,
        provider: 'OpenAI',
        model: 'plugin-third',
        sortOrder: 2,
        name: 'Plugin third',
        isActive: true,
        config: { maxContext: 128000, maxResponse: 32000, quoteMaxToken: 100000 }
      }
    ];
    await injectRepo(AIModelRepoToken).createMany({
      items: [
        { ...installedModels[0], scope: ModelScopeEnum.system },
        { ...installedModels[1], scope: ModelScopeEnum.system },
        { ...installedModels[2], scope: ModelScopeEnum.system },
        {
          ...installedModels[0],
          model: 'custom-model',
          sortOrder: 3,
          name: 'Custom model',
          scope: ModelScopeEnum.system
        }
      ]
    });

    await loadInstalledModels();

    expect(
      getCachedSystemModelHandle()
        ?.getAllModels()
        .map((model) => model.model)
    ).toEqual(['custom-model', 'plugin-third', 'plugin-second', 'plugin-first']);
    expect(
      getCachedSystemModelHandle()
        ?.getActiveModels()
        .map((model) => model.model)
    ).toEqual(['custom-model', 'plugin-third', 'plugin-first']);
    expect(getModelTestDefaults().llm?.model).toBe('custom-model');
  });

  it('loads configured system defaults from ai_default_models', async () => {
    const model = await createAIModel({
      type: ModelTypeEnum.llm,
      provider: 'OpenAI',
      model: 'configured-default-llm',
      name: 'Configured default LLM',
      scope: ModelScopeEnum.system,
      isActive: true,
      config: { maxContext: 32000, maxResponse: 16000, quoteMaxToken: 24000 }
    });
    await insertAIModelCatalogRawDoc({
      scope: 'system',
      defaultModelIds: { llm: String(model._id) }
    });

    await loadInstalledModels();

    expect(getCachedSystemModelHandle()?.configuredDefaultModelIds).toEqual({
      llm: String(model._id)
    });
    expect(getModelTestDefaults().llm?.modelId).toBe(String(model._id));
  });

  it('does not auto-select a vision model when the dataset image default is not configured', async () => {
    await createAIModel({
      type: ModelTypeEnum.llm,
      provider: 'OpenAI',
      model: 'configured-vision-llm',
      name: 'Configured vision LLM',
      scope: ModelScopeEnum.system,
      isActive: true,
      config: { maxContext: 32000, maxResponse: 16000, quoteMaxToken: 24000, vision: true }
    });
    await loadInstalledModels();

    expect(getCachedSystemModelHandle()?.configuredDefaultModelIds.datasetImageLLM).toBeUndefined();
    expect(getCachedSystemModelHandle()?.getDefaultModelData('datasetImageLLM')).toBeUndefined();
  });

  it('reloads the model catalog without changing the system init buffer', async () => {
    await updatedReloadSystemModel();

    expect(reloadMocks.delay).not.toHaveBeenCalled();
    expect(getCachedSystemModelHandle()?.revision).toBe(0);
  });
});

describe('refreshModelHandle', () => {
  beforeEach(async () => {
    await clearAIModelCollections();
    modelVersion.clearCatalogVersionState(ModelScopeEnum.system);
    publishSystemModelHandle(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('reloads when the Redis catalog version changes after a pinned test snapshot', async () => {
    await createAIModel(pluginLlmDocument);
    await insertAIModelCatalogRawDoc({ scope: 'system', catalogRevision: 2 });
    setModelTestSnapshot({ revision: 1 });

    await refreshModelHandle();
    expect(getCachedSystemModelHandle()?.revision).toBe(1);

    await systemVersionCache.refresh({ key: SystemCacheKeyEnum.aiModelCatalog });
    await refreshModelHandle();

    expect(getCachedSystemModelHandle()?.revision).toBe(2);
    expect(getCachedSystemModelHandle()?.getAllModels()).toMatchObject([{ model: 'plugin-llm' }]);
  });

  it('keeps the current snapshot without querying DB when Redis version is unchanged', async () => {
    await createAIModel(pluginLlmDocument);
    await insertAIModelCatalogRawDoc({ scope: 'system', catalogRevision: 2 });
    await loadInstalledModels();
    const snapshot = getCachedSystemModelHandle()?.getAllModels();
    const snapshotReader = vi.spyOn(modelEntity, 'readModelCatalogSnapshot');

    await refreshModelHandle();

    expect(snapshotReader).not.toHaveBeenCalled();
    expect(getCachedSystemModelHandle()?.getAllModels()).toBe(snapshot);
    expect(getCachedSystemModelHandle()?.revision).toBe(2);
  });

  it('reloads again when an in-flight snapshot predates the Redis version required by the read barrier', async () => {
    const createdModel = await createAIModel(pluginLlmDocument);
    await insertAIModelCatalogRawDoc({ scope: 'system', catalogRevision: 1 });
    const oldSnapshot = await modelEntity.readModelCatalogSnapshot({
      scope: ModelScopeEnum.system
    });
    let releaseOldSnapshot = () => {};
    const oldSnapshotGate = new Promise<void>((resolve) => {
      releaseOldSnapshot = resolve;
    });
    const snapshotReader = vi
      .spyOn(modelEntity, 'readModelCatalogSnapshot')
      .mockImplementationOnce(async () => {
        await oldSnapshotGate;
        return oldSnapshot;
      });
    const inFlightLoad = loadInstalledModels();

    await runModelTransaction({ scope: ModelScopeEnum.system }, async (tx) => {
      await injectRepo(AIModelRepoToken).updateConfigInScope({
        modelId: createdModel._id,
        scope: { scope: ModelScopeEnum.system },
        patch: { set: { name: 'Revision two model' } },
        tx
      });
    });

    const versionReader = vi.spyOn(modelVersion, 'tryReadModelCatalogVersion');
    let barrierFinished = false;
    const barrier = refreshModelHandle().then(() => {
      barrierFinished = true;
    });

    try {
      // 读屏障先于测试 await 注册 continuation；版本读取完成后它已加入旧的在途加载。
      const latestVersion = await versionReader.mock.results[0].value;
      expect(typeof latestVersion).toBe('string');
      expect(snapshotReader).toHaveBeenCalledOnce();
      expect(barrierFinished).toBe(false);
    } finally {
      releaseOldSnapshot();
      await Promise.all([inFlightLoad, barrier]);
    }

    expect(snapshotReader).toHaveBeenCalledTimes(2);
    expect(getCachedSystemModelHandle()?.revision).toBe(2);
    expect(getCachedSystemModelHandle()?.getAllModels()).toMatchObject([
      { model: 'plugin-llm', name: 'Revision two model' }
    ]);
  });

  it('uses the local snapshot after a reload failure without advancing the cached snapshot', async () => {
    await createAIModel(pluginLlmDocument);
    await insertAIModelCatalogRawDoc({ scope: 'system', catalogRevision: 1 });
    await loadInstalledModels();
    const snapshot = getCachedSystemModelHandle()?.getAllModels();
    await systemVersionCache.refresh({ key: SystemCacheKeyEnum.aiModelCatalog });
    // 持久化的不合法类型使真实目录解析失败，而不是伪造加载器的行为。
    await getAIModelCollection().updateOne({ model: 'plugin-llm' }, { $set: { type: 'invalid' } });

    await expect(refreshModelHandle()).resolves.toBeUndefined();

    expect(getCachedSystemModelHandle()?.revision).toBe(1);
    expect(getCachedSystemModelHandle()?.getAllModels()).toBe(snapshot);
  });

  it('fails to publish catalog when an active rerank model has null or missing config', async () => {
    await insertAIModelRawDoc({
      type: ModelTypeEnum.rerank,
      provider: 'OpenAI',
      model: 'broken-rerank-null',
      name: 'Broken Rerank Null',
      scope: ModelScopeEnum.system,
      isActive: true,
      config: null
    });

    await expect(loadInstalledModels()).rejects.toThrow();
    expect(getCachedSystemModelHandle()).toBeUndefined();

    await clearAIModelCollections();
    await getAIModelCollection().insertOne({
      type: ModelTypeEnum.rerank,
      provider: 'OpenAI',
      model: 'broken-rerank-missing',
      name: 'Broken Rerank Missing',
      scope: ModelScopeEnum.system,
      isActive: true
    } as any);

    await expect(loadInstalledModels()).rejects.toThrow();
    expect(getCachedSystemModelHandle()).toBeUndefined();
  });

  it('immediately falls back on Redis version read failure, including a valid empty catalog', async () => {
    await loadInstalledModels();
    const snapshot = getCachedSystemModelHandle()?.getAllModels();
    const snapshotReader = vi.spyOn(modelEntity, 'readModelCatalogSnapshot');
    vi.spyOn(systemVersionCache, 'getOrInitialize').mockRejectedValue(
      new Error('Redis unavailable')
    );

    await expect(refreshModelHandle()).resolves.toBeUndefined();
    expect(snapshotReader).not.toHaveBeenCalled();
    expect(getCachedSystemModelHandle()?.getAllModels()).toBe(snapshot);
    expect(snapshot).toEqual([]);
    expect(getCachedSystemModelHandle()?.revision).toBe(0);
  });

  it('still loads from DB on cold start when Redis is unavailable, and rejects if snapshot load fails', async () => {
    await createAIModel(pluginLlmDocument);
    vi.spyOn(systemVersionCache, 'getOrInitialize').mockRejectedValue(
      new Error('Redis unavailable')
    );

    await expect(refreshModelHandle()).resolves.toBeUndefined();
    expect(getCachedSystemModelHandle()?.getAllModels()).toMatchObject([{ model: 'plugin-llm' }]);

    publishSystemModelHandle(undefined);
    const dbError = new Error('DB unavailable');
    vi.spyOn(modelEntity, 'readModelCatalogSnapshot').mockRejectedValueOnce(dbError);
    await expect(refreshModelHandle()).rejects.toBe(dbError);
    expect(getCachedSystemModelHandle()?.revision).toBeUndefined();
  });

  it('bounds the combined Redis version read and shared reload wait to five seconds', async () => {
    await loadInstalledModels();
    const localSnapshot = getCachedSystemModelHandle()?.getAllModels();
    const nextSnapshot = { models: [], defaultModelIds: {}, revision: 1 };
    let completeReload = () => {};
    const gate = new Promise<typeof nextSnapshot>((resolve) => {
      completeReload = () => resolve(nextSnapshot);
    });
    await systemVersionCache.refresh({ key: SystemCacheKeyEnum.aiModelCatalog });
    const nextVersion = await systemVersionCache.getOrInitialize({
      key: SystemCacheKeyEnum.aiModelCatalog
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const getOrInitSpy = vi
      .spyOn(systemVersionCache, 'getOrInitialize')
      .mockImplementation(
        () => new Promise((resolve) => setTimeout(() => resolve(nextVersion), 3000))
      );
    const reader = vi.spyOn(modelEntity, 'readModelCatalogSnapshot').mockReturnValue(gate);
    let done = false;
    const requests = Promise.all([refreshModelHandle(), refreshModelHandle()]).then(() => {
      done = true;
    });
    try {
      await vi.advanceTimersByTimeAsync(4999);
      expect(done).toBe(false);
      expect(reader).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      await requests;
      expect(getCachedSystemModelHandle()?.getAllModels()).toBe(localSnapshot);
      expect(getCachedSystemModelHandle()?.revision).toBe(0);
    } finally {
      // race 不取消共享加载；先恢复真实计时器再释放异步加载，避免 Mongo 驱动定时器阻塞。
      vi.useRealTimers();
      getOrInitSpy.mockRestore();
      completeReload();
      await loadInstalledModels();
    }
    expect(getCachedSystemModelHandle()?.revision).toBe(1);
    expect(reader).toHaveBeenCalledOnce();
  });

  it('times out a hung Redis version read without manufacturing an initial snapshot', async () => {
    let releaseVersion = () => {};
    const gate = new Promise<string>((resolve) => {
      releaseVersion = () => resolve('delayed-version');
    });
    const getOrInitSpy = vi.spyOn(systemVersionCache, 'getOrInitialize').mockReturnValue(gate);
    const snapshotReader = vi.spyOn(modelEntity, 'readModelCatalogSnapshot').mockResolvedValue({
      models: [],
      defaultModelIds: {},
      revision: 0
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const request = expect(refreshModelHandle()).rejects.toThrow(
        'Model catalog refresh timed out'
      );
      await vi.advanceTimersByTimeAsync(5000);
      await request;
      expect(getCachedSystemModelHandle()?.revision).toBeUndefined();
      expect(snapshotReader).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      getOrInitSpy.mockRestore();
      releaseVersion();
      await Promise.resolve();
      await loadInstalledModels();
    }
  });

  it('does not fail an already committed write and retries at the next read barrier', async () => {
    await insertAIModelCatalogRawDoc({ scope: 'system', catalogRevision: 1 });
    await insertAIModelRawDoc({ ...pluginLlmDocument, type: 'invalid' });

    await expect(updatedReloadSystemModel()).resolves.toBeUndefined();
    expect(getCachedSystemModelHandle()?.revision).toBeUndefined();

    await getAIModelCollection().updateOne(
      { model: 'plugin-llm' },
      { $set: { type: ModelTypeEnum.llm } }
    );
    await refreshModelHandle();

    expect(getCachedSystemModelHandle()?.revision).toBe(1);
    expect(getCachedSystemModelHandle()?.getAllModels()).toMatchObject([{ model: 'plugin-llm' }]);
  });

  it('deduplicates concurrent pending Redis version recovery flushes without blocking cold reads', async () => {
    const refreshSpy = vi
      .spyOn(systemVersionCache, 'refresh')
      .mockRejectedValueOnce(new Error('Redis briefly unavailable'));

    await modelVersion.refreshModelCatalogVersion({ scope: ModelScopeEnum.system });
    expect(refreshSpy).toHaveBeenCalledTimes(1);

    let resolveRecovery = () => {};
    refreshSpy.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveRecovery = resolve;
        })
    );

    const [v1, v2] = await Promise.all([
      modelVersion.tryReadModelCatalogVersion({ scope: ModelScopeEnum.system }),
      modelVersion.tryReadModelCatalogVersion({ scope: ModelScopeEnum.system })
    ]);
    expect(v1).toBeUndefined();
    expect(v2).toBeUndefined();
    expect(refreshSpy).toHaveBeenCalledTimes(2);

    resolveRecovery();
    await Promise.resolve();
    await Promise.resolve();

    const recoveredVersion = await modelVersion.tryReadModelCatalogVersion({
      scope: ModelScopeEnum.system
    });
    expect(recoveredVersion).toBeTruthy();
    expect(refreshSpy).toHaveBeenCalledTimes(2);
  });
});
