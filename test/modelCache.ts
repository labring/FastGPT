import {
  asRedisLogicalKey,
  getConfiguredRedisRuntime,
  toPhysicalRedisKey
} from '@fastgpt/dal/redis/runtime';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { AIModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { SystemCacheKeyEnum } from '@fastgpt/service/common/cache/type';
import {
  getCachedSystemModelHandle,
  publishSystemModelHandle
} from '@fastgpt/service/core/ai/model/catalog/cache';
import { createModelHandle, type ModelHandle } from '@fastgpt/service/core/ai/model/catalog/handle';
import type { SystemDefaultModelType } from '@fastgpt/service/core/ai/type';

let hasExplicitModelHandleState = false;

/** 构造默认测试态内存模型目录快照（无 DB/Redis 副作用），供 `setupModels` 与零库 L0 单测共用。 */
export const createDefaultTestModelHandle = (): ModelHandle => {
  const llmModel = {
    modelId: '68ad85a7463006c963799a68',
    type: ModelTypeEnum.llm as const,
    model: 'gpt-5',
    name: 'gpt-5',
    avatar: 'gpt-5',
    isActive: true,
    isDefault: true,
    scope: ModelScopeEnum.system,
    requestUrl: undefined,
    requestAuth: undefined,
    provider: 'OpenAI',
    config: {
      defaultSystemChatPrompt: undefined,
      fieldMap: undefined,
      defaultConfig: undefined,
      functionCall: false,
      toolChoice: false,
      maxContext: 4096,
      maxResponse: 4096,
      quoteMaxToken: 2048
    }
  };
  const embeddingModel = {
    modelId: '68ad85a7463006c963799a69',
    type: ModelTypeEnum.embedding as const,
    model: 'text-embedding-ada-002',
    name: 'text-embedding-ada-002',
    avatar: 'text-embedding-ada-002',
    isActive: true,
    isDefault: true,
    scope: ModelScopeEnum.system,
    requestUrl: undefined,
    requestAuth: undefined,
    provider: 'OpenAI',
    config: {
      defaultConfig: undefined,
      defaultToken: 1,
      maxToken: 100,
      weight: 1
    }
  };

  return createModelHandle({
    models: [llmModel, embeddingModel],
    revision: 0,
    defaultModels: {
      llm: llmModel,
      embedding: embeddingModel
    },
    configuredDefaultModelIds: {},
    version: 'test-catalog'
  });
};

const SYSTEM_CATALOG_REDIS_KEY = toPhysicalRedisKey(
  asRedisLogicalKey(`VERSION_KEY:${SystemCacheKeyEnum.aiModelCatalog}`)
);

const writeModelCatalogVersion = (version: string) => {
  const runtime = getConfiguredRedisRuntime();
  if (!runtime) return undefined;
  return runtime.getCommandConnection().set(SYSTEM_CATALOG_REDIS_KEY, version);
};

/**
 * 发布测试目录快照并同步写入测试 Redis 替身的系统目录版本，让生产读路径复用同一新鲜度判断。
 * 未配置 Redis 运行时的纯单测安全忽略写入，仅发布内存快照；调用方已显式 await 同步 Redis 时可关闭重复写入。
 */
export const publishModelTestHandle = (
  handle: ModelHandle | undefined,
  options?: { syncRedis?: boolean }
) => {
  hasExplicitModelHandleState = true;
  if (!handle) {
    publishSystemModelHandle(undefined);
    return;
  }
  const version = handle.version;
  if (options?.syncRedis !== false) {
    try {
      const result = writeModelCatalogVersion(version);
      if (result && typeof (result as Promise<unknown>).catch === 'function') {
        void (result as Promise<unknown>).catch(() => {});
      }
    } catch {}
  }
  publishSystemModelHandle(handle, { version });
};

/**
 * 将测试模型快照版本同步写入当前活跃 Redis 并等待落盘。
 * 未配置 Redis 运行时安全跳过；已配置 Redis 但写入失败时直接抛出错误，避免内存与 Redis 版本脱节。
 */
export const syncModelTestHandleToRedis = async (
  handle: ModelHandle | undefined = getCachedSystemModelHandle()
): Promise<void> => {
  if (!handle) return;
  await writeModelCatalogVersion(handle.version);
};

/**
 * 统一获取当前测试目录快照；零库 L0 单测首次读取/局部更新时按需初始化默认内存快照。
 * 若测试已通过 `publishModelTestHandle(undefined)` / `setModelTestMap(undefined)` 显式清空目录，
 * 则保留 `undefined` 语义不再自动回填。
 */
const getOrInitModelTestHandle = (): ModelHandle | undefined => {
  let handle = getCachedSystemModelHandle();
  if (!handle && !hasExplicitModelHandleState) {
    handle = createDefaultTestModelHandle();
    publishModelTestHandle(handle, { syncRedis: false });
  }
  return handle;
};

/** 测试显式注入目录，不再依赖 Node 全局变量。默认值按当前真实 handle 的槽位读取；零库 L0 单测首次读取时按需初始化默认内存快照。 */
export const getModelTestDefaults = (): SystemDefaultModelType => {
  const handle = getOrInitModelTestHandle();
  const defaults: SystemDefaultModelType = {};
  if (!handle) return defaults;
  for (const slot of [
    'llm',
    'embedding',
    'rerank',
    'tts',
    'stt',
    'datasetTextLLM',
    'datasetImageLLM',
    'chatTitleLLM'
  ] as const) {
    try {
      Object.assign(defaults, { [slot]: handle.getDefaultModelData(slot) });
    } catch {}
  }
  return defaults;
};

/** 局部覆盖测试目录并发布新快照；未指定的数据保留，避免测试回写冻结的共享对象。 */
export const setModelTestSnapshot = (patch: Partial<Parameters<typeof createModelHandle>[0]>) => {
  const previous = getOrInitModelTestHandle();
  publishModelTestHandle(
    createModelHandle({
      defaultModels: getModelTestDefaults(),
      configuredDefaultModelIds: previous?.configuredDefaultModelIds ?? {},
      revision: previous?.revision ?? 0,
      version: previous?.version ?? 'test-catalog',
      ...patch,
      // 某些目录/权限测试只提供 ID；旧 active-list fixture 的省略状态在测试中仍表示启用。
      models: (patch.models ?? previous?.getAllModels() ?? []).map((model) => ({
        ...model,
        isActive: model.isActive ?? true
      }))
    })
  );
};

/** 旧测试的 ID/名称索引转换为唯一模型列表；仅作为 fixture 输入，不公开生产 Map。 */
export const setModelTestMap = (map?: Map<string, AIModelDataType>) => {
  if (!map) return publishModelTestHandle(undefined);
  setModelTestSnapshot({
    models: [...new Map([...map.values()].map((model) => [model.modelId, model])).values()]
  });
};

export const getModelTestMap = () =>
  new Map(
    (getOrInitModelTestHandle()?.getAllModels() ?? []).flatMap((model) => [
      [`id:${model.modelId}`, model] as const,
      [`model:${model.model}`, model] as const
    ])
  );

/** 新增/替换 fixture 模型，显式重新发布而不是修改 handle 内部 Map。 */
export const addModelTestModel = (model: AIModelDataType) =>
  setModelTestSnapshot({
    models: [
      ...(getOrInitModelTestHandle()?.getAllModels() ?? []).filter(
        (item) => item.modelId !== model.modelId
      ),
      model
    ]
  });
