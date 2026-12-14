import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { UserError } from '@fastgpt/global/common/error/utils';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import { getLogger, LogCategories } from '../../../../common/logger';
import { getModelProviderMetadata, preloadModelProviders } from '../provider/controller';
import { formatDbModelToRuntimeModel } from '../runtime';
import { desensitizeModel } from '../transform';
import {
  getCachedSystemModelHandle,
  getScopedTeamModelHandle,
  getSystemInFlightLoad,
  isSystemModelCacheFresh,
  publishSystemModelHandle,
  runVersionedCatalogRefresh,
  setSystemInFlightLoad,
  type InFlightCatalogLoad
} from './cache';
import { readModelCatalogSnapshot } from './entity';
import { createModelHandle, type ModelHandle } from './handle';
import { tryReadModelCatalogVersion } from './version';

const SYSTEM_CONTEXT = { scope: ModelScopeEnum.system } as const;

/**
 * 只读取数据库安装实例并原子发布运行时模型快照，不执行插件请求、历史迁移或自动预装。
 */
const publishInstalledModels = async (
  inFlight: InFlightCatalogLoad<void>,
  options?: {
    language?: string;
    prefetchedVersion?: { version: string | undefined };
  }
) => {
  const language = options?.language ?? 'en';
  try {
    const catalogVersion = options?.prefetchedVersion
      ? options.prefetchedVersion.version
      : await tryReadModelCatalogVersion(SYSTEM_CONTEXT);
    const {
      models: dbModels,
      defaultModelIds: configuredDefaultModelIds,
      revision
    } = await readModelCatalogSnapshot(SYSTEM_CONTEXT);
    const _systemModelList = dbModels.map((dbModel) =>
      formatDbModelToRuntimeModel(dbModel, { language, fallbackProvider: false })
    );
    const _systemActiveModelList = _systemModelList.filter((model) => model.isActive);

    // 完整目录与内容版本一起发布，不暴露多次赋值的半成品。
    const version = hashStr(
      JSON.stringify({
        schemaVersion: 1,
        // 模型顺序属于目录内容；安装实例变化后必须触发客户端缓存更新。
        // 管理列表 rank 不参与运行目录版本，避免纯展示排序触发客户端目录缓存失效。
        models: _systemActiveModelList.map(({ sortOrder: _sortOrder, ...model }) =>
          desensitizeModel(model)
        ),
        providers: getModelProviderMetadata().providers,
        defaultModelIds: configuredDefaultModelIds
      })
    );
    publishSystemModelHandle(
      createModelHandle({
        models: _systemModelList,
        configuredDefaultModelIds,
        revision,
        version
      }),
      {
        version: catalogVersion,
        stale: inFlight.stale
      }
    );

    const logger = getLogger(LogCategories.MODULE.AI.CONFIG);
    logger.debug('System models loaded', {
      total: _systemModelList.length,
      active: _systemActiveModelList.length
    });
  } catch (error) {
    const logger = getLogger(LogCategories.MODULE.AI.CONFIG);
    logger.error('System models load failed', { error });

    return Promise.reject(error);
  }
};

/** 同一进程只允许一个加载器发布目录，避免慢的旧加载覆盖较新的快照。 */
export const loadInstalledModels = (options?: {
  language?: string;
  prefetchedVersion?: { version: string | undefined };
}) => {
  const existing = getSystemInFlightLoad();
  if (existing) {
    return existing.promise;
  }
  const entry: InFlightCatalogLoad<void> = {
    stale: false,
    promise: Promise.resolve()
  };
  entry.promise = publishInstalledModels(entry, options).finally(() => {
    if (getSystemInFlightLoad() === entry) {
      setSystemInFlightLoad(undefined);
    }
  });
  setSystemInFlightLoad(entry);
  return entry.promise;
};

let modelRefresh: Promise<ModelHandle> | undefined;

/**
 * 尽力读取最新目录，Redis 版本检查与快照加载总共最多等待 5 秒。
 * 失败或超时沿用已成功发布的本地快照（包括空目录）；首次加载没有快照时仍报错。
 * race 不取消底层加载，迟到的完整快照仍可正常发布，不能伪造版本或清空旧缓存。
 */
export const refreshModelHandle = async () => {
  await runVersionedCatalogRefresh({
    context: SYSTEM_CONTEXT,
    timeoutMessage: 'Model catalog refresh timed out',
    getCached: getCachedSystemModelHandle,
    isFresh: isSystemModelCacheFresh,
    getInFlight: getSystemInFlightLoad,
    startLoad: async (requiredVersion) => {
      await loadInstalledModels({
        prefetchedVersion: { version: requiredVersion }
      });
      return getCachedSystemModelHandle()!;
    },
    onFallback: (error, handle) => {
      getLogger(LogCategories.MODULE.AI.CONFIG).warn(
        'Using local model catalog after refresh failure',
        {
          error,
          revision: handle.revision
        }
      );
    },
    getSharedRefresh: () => modelRefresh,
    setSharedRefresh: (promise) => {
      modelRefresh = promise;
    }
  });
};

/**
 * 启动依赖 Plugin Provider 元数据；模板 listModels 不参与已安装实例的加载和运行。
 * 历史模型迁移由启动阻塞任务负责，各节点在业务启动前重载；运行期仍由读取入口按 Redis 版本刷新。
 */
export const loadSystemModels = async (refresh = false, language = 'en') => {
  // 冷启动前的请求可能已加载安装目录；目录存在不代表 Provider 元数据也已初始化。
  if (
    !refresh &&
    getCachedSystemModelHandle() &&
    getModelProviderMetadata().providers !== undefined
  )
    return;

  try {
    await preloadModelProviders();
    await loadInstalledModels({
      language
    });
  } catch (error) {
    getLogger(LogCategories.MODULE.AI.CONFIG).error('System models orchestration failed', {
      error
    });
    return Promise.reject(error);
  }
};

/** 写入已提交后尽力刷新本节点，失败保留诊断；后续模型读屏障负责重试，不能误报写入失败。 */
export const updatedReloadSystemModel = async () => {
  await refreshModelHandle().catch((error) => {
    getLogger(LogCategories.MODULE.AI.CONFIG).warn(
      'Model write committed; catalog refresh pending',
      { error }
    );
  });
};

/** 读取经过 Redis 版本校验的系统目录，明确不包含任何团队模型。 */
export const getSystemModelHandle = async (): Promise<ModelHandle> => {
  await refreshModelHandle();
  const handle = getCachedSystemModelHandle();
  if (!handle) throw new UserError(ModelErrEnum.unExist);
  return handle;
};

/** 读取系统与指定团队的完整目录；teamId 必须来自鉴权身份。 */
export const getTeamModelHandle = async ({ teamId }: { teamId: string }): Promise<ModelHandle> =>
  getScopedTeamModelHandle({ teamId, systemHandle: await getSystemModelHandle() });
