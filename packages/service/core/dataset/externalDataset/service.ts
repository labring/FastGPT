import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { SystemInstanceConfigRepoToken } from '@fastgpt/dal/db/repos/systemInstanceConfig/repo';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { i18nT, parseI18nString } from '@fastgpt/global/common/i18n/utils';
import type { LangEnum } from '@fastgpt/global/common/i18n/type';
import { batchRun } from '@fastgpt/global/common/system/utils';
import { isValidHttpUrl } from '@fastgpt/global/common/string/url';
import { ExternalDatasetPluginsConfigSchema } from '@fastgpt/global/common/system/config/scopes';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type {
  ExternalDatasetConfigType,
  ExternalDatasetRuntimeMetaType
} from '@fastgpt/global/core/dataset/type';
import type {
  ExternalQuoteChunkItemType,
  GetExternalQuoteChunksResponseType,
  GetExternalQuoteSourceResponseType
} from '@fastgpt/global/openapi/core/chat/record/api';
import {
  type ExternalDatasetDetailType,
  type ExternalDatasetListDatasetsInputType,
  type ExternalDatasetListDatasetsResultType,
  type ExternalDatasetValidateResultType
} from '@fastgpt/global/sdk/fastgpt-plugin';
import { decryptSecret, encryptSecret } from '../../../common/secret/aes256gcm';
import {
  getExternalDatasetChunks,
  getExternalDatasetDocument,
  getExternalDatasetPluginDetail,
  listExternalDatasetPlugins,
  listExternalDatasetRemoteDatasets,
  validateExternalDatasetPlugin
} from '../../../thirdProvider/fastgptPlugin/externalDataset';
import {
  assertRequiredExternalDatasetSecrets,
  buildExternalDatasetTargetFingerprint,
  decryptExternalDatasetSecrets,
  encryptExternalDatasetSecrets,
  getExternalDatasetSecretKeys,
  mergeExternalDatasetSecretsForUpdate,
  sanitizeExternalDatasetConfigForClient
} from './config';

const DEFAULT_EXTERNAL_CONTROL_TIMEOUT_MS = 30_000;
const DEFAULT_EXTERNAL_CHUNK_TIMEOUT_MS = 15_000;
const MAX_EXTERNAL_CHUNK_CONCURRENCY = 4;

/**
 * 拉取激活态外部知识库插件详情，缺失或停用时统一转为可读的 `UserConfigError`。
 * 在数据库事务外调用以避免事务内发起远端网络请求。
 */
export const resolveActiveExternalDatasetPluginDetail = async ({
  pluginId,
  source = 'system',
  lang
}: {
  pluginId: string;
  source?: string;
  lang?: `${LangEnum}`;
}): Promise<ExternalDatasetDetailType> => {
  const normalizedPluginId = pluginId.trim();
  if (!normalizedPluginId) {
    throw new UserConfigError(
      'External dataset pluginId is required',
      i18nT('dataset:external_dataset_plugin_required')
    );
  }

  try {
    return await getExternalDatasetPluginDetail({
      pluginId: normalizedPluginId,
      source: source.trim() || 'system',
      lang,
      fallbackLatestVersion: true
    });
  } catch (err) {
    throw new UserConfigError(
      `External dataset plugin "${normalizedPluginId}" is unavailable: ${err instanceof Error ? err.message : String(err)}`,
      i18nT('dataset:external_dataset_plugin_unavailable')
    );
  }
};

/**
 * 纯内存合并、目标地址绑定校验、必填校验并加密外部知识库配置（可在事务锁住最新记录后直接调用，无网络 I/O）。
 */
export const buildExternalDatasetConfigForSave = ({
  incoming,
  existing,
  pluginDetail
}: {
  incoming: ExternalDatasetConfigType;
  existing?: ExternalDatasetConfigType | null;
  pluginDetail: ExternalDatasetDetailType;
}): ExternalDatasetConfigType => {
  const pluginId = incoming.pluginId.trim();
  const source = incoming.source?.trim() || existing?.source || 'system';
  if (!pluginId) {
    throw new UserConfigError(
      'External dataset pluginId is required',
      i18nT('dataset:external_dataset_plugin_required')
    );
  }

  const secretKeys = getExternalDatasetSecretKeys(pluginDetail.secretSchema);
  const existingSecrets = existing?.pluginId === pluginId ? existing.secrets : undefined;
  const mergedSecrets = mergeExternalDatasetSecretsForUpdate({
    incoming: incoming.secrets,
    existing: existingSecrets,
    secretKeys,
    secretSchema: pluginDetail.secretSchema
  });

  assertRequiredExternalDatasetSecrets({
    secrets: mergedSecrets,
    secretSchema: pluginDetail.secretSchema
  });

  const remoteDatasetId = incoming.remoteDatasetId?.trim() || undefined;
  const remoteDatasetName = incoming.remoteDatasetName?.trim() || undefined;
  if (pluginDetail.supportedEvents.includes('listDatasets') && !remoteDatasetId) {
    throw new UserConfigError(
      'remoteDatasetId is required for external dataset plugins supporting listDatasets',
      i18nT('dataset:external_dataset_remote_required')
    );
  }

  const encryptedSecrets = encryptExternalDatasetSecrets({
    secrets: mergedSecrets,
    secretKeys,
    encrypt: encryptSecret
  });

  return {
    pluginId,
    source,
    ...(remoteDatasetId ? { remoteDatasetId } : {}),
    ...(remoteDatasetName ? { remoteDatasetName } : {}),
    ...(encryptedSecrets ? { secrets: encryptedSecrets } : {})
  };
};

/** 校验并加密外部知识库配置，返回可直接落库的配置对象与插件详情。 */
export const prepareExternalDatasetConfigForSave = async ({
  incoming,
  existing,
  lang
}: {
  incoming: ExternalDatasetConfigType;
  existing?: ExternalDatasetConfigType | null;
  lang?: `${LangEnum}`;
}): Promise<{
  config: ExternalDatasetConfigType;
  pluginDetail: ExternalDatasetDetailType;
}> => {
  const source = incoming.source?.trim() || existing?.source || 'system';
  const pluginDetail = await resolveActiveExternalDatasetPluginDetail({
    pluginId: incoming.pluginId,
    source,
    lang
  });
  const config = buildExternalDatasetConfigForSave({
    incoming,
    existing,
    pluginDetail
  });

  return {
    pluginDetail,
    config
  };
};

/** 探测第三方知识库关联插件的实时可用状态与能力声明（详情页读取失败时优雅降级为 available: false）。 */
export const resolveExternalDatasetRuntimeMeta = async ({
  config,
  lang
}: {
  config?: ExternalDatasetConfigType | null;
  lang?: `${LangEnum}`;
}): Promise<{
  sanitizedConfig?: ExternalDatasetConfigType;
  meta: ExternalDatasetRuntimeMetaType;
}> => {
  if (!config?.pluginId) {
    return {
      sanitizedConfig: undefined,
      meta: {
        available: false,
        reason: 'External dataset plugin configuration is missing'
      }
    };
  }

  try {
    const detail = await getExternalDatasetPluginDetail({
      pluginId: config.pluginId,
      source: config.source || 'system',
      lang,
      fallbackLatestVersion: true
    });

    return {
      sanitizedConfig: sanitizeExternalDatasetConfigForClient({
        config,
        secretSchema: detail.secretSchema
      }),
      meta: {
        available: true,
        pluginName: detail.name,
        pluginAvatar: detail.icon,
        secretSchema: detail.secretSchema as Record<string, unknown> | undefined,
        inputSchema: detail.inputSchema as Record<string, unknown> | undefined,
        supportedEvents: detail.supportedEvents
      }
    };
  } catch (err) {
    let fallbackPluginName: unknown;
    let fallbackPluginAvatar: string | undefined;
    try {
      const disabledDetail = await getExternalDatasetPluginDetail({
        pluginId: config.pluginId,
        source: config.source || 'system',
        lang,
        fallbackLatestVersion: true,
        includeDisabled: true
      });
      fallbackPluginName = disabledDetail.name;
      fallbackPluginAvatar = disabledDetail.icon;
    } catch {
      // 插件已彻底移除或不可达时回退为缺失元信息，不阻断详情页读取。
    }

    return {
      sanitizedConfig: sanitizeExternalDatasetConfigForClient({ config }),
      meta: {
        available: false,
        reason: err instanceof Error ? err.message : 'External dataset plugin is unavailable',
        ...(fallbackPluginName !== undefined ? { pluginName: fallbackPluginName } : {}),
        ...(fallbackPluginAvatar ? { pluginAvatar: fallbackPluginAvatar } : {})
      }
    };
  }
};

/** 构造外部知识库控制面与检索调用共享的 `systemVar`。 */
export const buildExternalDatasetSystemVar = ({
  teamId,
  tmbId,
  appName = 'dataset'
}: {
  teamId: string;
  tmbId?: string;
  appName?: string;
}) => ({
  app: { id: teamId, name: appName },
  chat: { chatId: tmbId || teamId, uid: tmbId || teamId },
  invokeToken: '',
  time: new Date().toISOString()
});

/** 合并提交的临时配置与已保存密文后解密，供 validate / listDatasets 测试调用。 */
const resolveRuntimeSecretsForControl = async ({
  pluginId,
  source,
  incomingSecrets,
  existingConfig,
  lang
}: {
  pluginId: string;
  source: string;
  incomingSecrets?: Record<string, unknown>;
  existingConfig?: ExternalDatasetConfigType | null;
  lang?: `${LangEnum}`;
}) => {
  const detail = await getExternalDatasetPluginDetail({
    pluginId,
    source,
    lang,
    fallbackLatestVersion: true
  });
  const secretKeys = getExternalDatasetSecretKeys(detail.secretSchema);
  const merged = mergeExternalDatasetSecretsForUpdate({
    incoming: incomingSecrets,
    existing: existingConfig?.pluginId === pluginId ? existingConfig.secrets : undefined,
    secretKeys,
    secretSchema: detail.secretSchema
  });
  const decrypted = decryptExternalDatasetSecrets({
    secrets: merged,
    secretKeys,
    decrypt: decryptSecret
  });

  return { detail, decrypted };
};

/** 测试第三方知识库连接与凭证。 */
export const validateExternalDatasetConfig = async ({
  pluginId,
  source = 'system',
  remoteDatasetId,
  secrets,
  existingConfig,
  teamId,
  tmbId,
  lang
}: {
  pluginId: string;
  source?: string;
  remoteDatasetId?: string;
  secrets?: Record<string, unknown>;
  existingConfig?: ExternalDatasetConfigType | null;
  teamId: string;
  tmbId: string;
  lang?: `${LangEnum}`;
}): Promise<ExternalDatasetValidateResultType> => {
  const { detail, decrypted } = await resolveRuntimeSecretsForControl({
    pluginId,
    source,
    incomingSecrets: secrets,
    existingConfig,
    lang
  });

  if (!detail.supportedEvents.includes('validate')) {
    return { ok: true, message: 'Plugin does not require connection validation' };
  }

  return validateExternalDatasetPlugin(
    {
      pluginId,
      source,
      ...(remoteDatasetId ? { remoteDatasetId } : {}),
      secrets: decrypted,
      systemVar: buildExternalDatasetSystemVar({ teamId, tmbId })
    },
    { signal: AbortSignal.timeout(DEFAULT_EXTERNAL_CONTROL_TIMEOUT_MS) }
  );
};

/** 拉取多库平台的远端知识库列表。 */
export const listRemoteExternalDatasetsForConfig = async ({
  pluginId,
  source = 'system',
  secrets,
  existingConfig,
  input,
  teamId,
  tmbId,
  lang
}: {
  pluginId: string;
  source?: string;
  secrets?: Record<string, unknown>;
  existingConfig?: ExternalDatasetConfigType | null;
  input?: ExternalDatasetListDatasetsInputType;
  teamId: string;
  tmbId: string;
  lang?: `${LangEnum}`;
}): Promise<ExternalDatasetListDatasetsResultType> => {
  const { detail, decrypted } = await resolveRuntimeSecretsForControl({
    pluginId,
    source,
    incomingSecrets: secrets,
    existingConfig,
    lang
  });

  if (!detail.supportedEvents.includes('listDatasets')) {
    throw new UserConfigError(
      'This external dataset plugin does not support listing remote datasets',
      i18nT('dataset:external_dataset_list_unsupported')
    );
  }

  return listExternalDatasetRemoteDatasets(
    {
      pluginId,
      source,
      secrets: decrypted,
      ...(input ? { input } : {}),
      systemVar: buildExternalDatasetSystemVar({ teamId, tmbId })
    },
    { signal: AbortSignal.timeout(DEFAULT_EXTERNAL_CONTROL_TIMEOUT_MS) }
  );
};

/**
 * 按管理端保存的插件顺序排列第三方知识库插件（纯函数，不修改入参数组）：
 * - 已记录顺序的插件按配置顺序排在前面；
 * - 新安装尚未记录顺序的插件按原始相对顺序排在后面；
 * - 已卸载或重复的 pluginId 自动忽略。
 */
export const sortExternalDatasetPlugins = <T extends { pluginId: string }>(
  plugins: readonly T[],
  pluginOrder: readonly string[]
): T[] => {
  if (plugins.length <= 1 || pluginOrder.length === 0) {
    return [...plugins];
  }

  const orderMap = new Map<string, number>();
  for (const rawId of pluginOrder) {
    const pluginId = rawId.trim();
    if (pluginId && !orderMap.has(pluginId)) {
      orderMap.set(pluginId, orderMap.size);
    }
  }
  if (orderMap.size === 0) {
    return [...plugins];
  }

  return plugins
    .map((item, originalIndex) => ({
      item,
      originalIndex,
      rank: orderMap.get(item.pluginId)
    }))
    .sort((a, b) => {
      if (a.rank !== undefined && b.rank !== undefined) return a.rank - b.rank;
      if (a.rank !== undefined) return -1;
      if (b.rank !== undefined) return 1;
      return a.originalIndex - b.originalIndex;
    })
    .map((entry) => entry.item);
};

/** 从实例配置主库读取外部知识库插件排序列表，缺失或损坏时安全回退为空数组。 */
export const getExternalDatasetPluginOrder = async (): Promise<string[]> => {
  const doc = await injectRepo(SystemInstanceConfigRepoToken).findOverridesByDomain({
    domain: 'externalDatasetPlugins'
  });
  const parsed = ExternalDatasetPluginsConfigSchema.safeParse(doc?.overrides ?? {});
  return parsed.success ? parsed.data.pluginOrder : [];
};

/** 持久化管理端拖拽后的外部知识库插件展示顺序（去重并保持首次出现次序）。 */
export const saveExternalDatasetPluginOrder = async ({
  pluginIds
}: {
  pluginIds: readonly string[];
}): Promise<string[]> => {
  const pluginOrder: string[] = [];
  const seen = new Set<string>();
  for (const rawId of pluginIds) {
    const id = rawId.trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      pluginOrder.push(id);
    }
  }

  await injectRepo(SystemInstanceConfigRepoToken).upsertDomainOverrides({
    data: {
      domain: 'externalDatasetPlugins',
      mode: 'replace',
      overrides: {
        pluginOrder
      }
    }
  });

  return pluginOrder;
};

/** 获取可供建库选择的已激活第三方知识库插件列表（附带详情 schema 与能力声明，按管理端顺序排序）。 */
export const listAvailableExternalDatasetPlugins = async ({
  lang
}: {
  lang?: `${LangEnum}`;
} = {}) => {
  const [list, pluginOrder] = await Promise.all([
    listExternalDatasetPlugins({ lang }),
    getExternalDatasetPluginOrder()
  ]);
  const orderedList = sortExternalDatasetPlugins(list, pluginOrder);
  const details = await Promise.all(
    orderedList.map(async (item) => {
      try {
        return await getExternalDatasetPluginDetail({
          pluginId: item.pluginId,
          source: 'system',
          lang,
          fallbackLatestVersion: true
        });
      } catch {
        return null;
      }
    })
  );

  return details.filter((item): item is ExternalDatasetDetailType => item !== null);
};

/** 批量解析外部知识库插件的展示名称与图标（供知识库列表卡片右上角 Tag 展示，失败优雅降级不阻断主列表）。 */
export const resolveExternalDatasetPluginDisplayMap = async ({
  pluginIds,
  lang
}: {
  pluginIds: readonly string[];
  lang?: `${LangEnum}`;
}): Promise<Map<string, { name: string; avatar?: string }>> => {
  const uniqueIds = Array.from(new Set(pluginIds.map((id) => id.trim()).filter(Boolean)));
  const result = new Map<string, { name: string; avatar?: string }>();
  if (uniqueIds.length === 0) return result;

  try {
    const plugins = await listExternalDatasetPlugins({ lang, includeDisabled: true });
    const idSet = new Set(uniqueIds);
    for (const plugin of plugins) {
      if (!idSet.has(plugin.pluginId)) continue;
      const displayName = parseI18nString(plugin.name, lang || 'zh-CN') || plugin.pluginId;
      const avatar = 'icon' in plugin ? (plugin as { icon?: string }).icon : undefined;
      result.set(plugin.pluginId, {
        name: displayName,
        ...(avatar ? { avatar } : {})
      });
    }
  } catch {
    // 插件服务暂时不可达时静默降级，由调用方回退到 pluginId 或默认文案。
  }

  return result;
};

/** 统计活跃且引用指定第三方知识库插件的知识库数量（停用/卸载前提醒，绝不级联删除）。 */
export const countExternalDatasetsByPluginIds = async (pluginIds: readonly string[]) => {
  if (!pluginIds.length) return new Map<string, number>();
  const datasetRepo = injectRepo(DatasetRepoToken);
  if (!datasetRepo.countActiveByExternalPluginIds) {
    throw new DbConfigurationError(
      'DatasetRepository.countActiveByExternalPluginIds is not implemented for current dialect'
    );
  }
  return datasetRepo.countActiveByExternalPluginIds({ pluginIds });
};

/** 断言目标知识库非只读第三方知识库，防止写操作 API 绕过前端拦截。 */
export const assertWritableDataset = (dataset?: { type?: DatasetTypeEnum } | null) => {
  if (dataset?.type === DatasetTypeEnum.externalDataset) {
    throw new UserConfigError(
      'External datasets are read-only and do not support local collections or data mutations',
      i18nT('dataset:external_dataset_readonly')
    );
  }
};

type VerifiedExternalDatasetRuntime = {
  config: ExternalDatasetConfigType;
  pluginSource: string;
  pluginDetail: ExternalDatasetDetailType;
  currentTargetFingerprint: string;
  decryptedSecrets?: Record<string, unknown>;
};

const loadExternalDatasetRuntime = async ({
  teamId,
  datasetId
}: {
  teamId: string;
  datasetId: string;
}): Promise<VerifiedExternalDatasetRuntime> => {
  const dataset = await injectRepo(DatasetRepoToken).findActiveSearchTargetById({
    datasetId,
    teamId
  });
  if (!dataset || dataset.type !== DatasetTypeEnum.externalDataset) {
    throw new UserConfigError(
      'External dataset not found or no longer active',
      i18nT('dataset:external_dataset_missing_config')
    );
  }

  const config = dataset.externalDatasetConfig;
  if (!config?.pluginId) {
    throw new UserConfigError(
      'External dataset is missing plugin configuration',
      i18nT('dataset:external_dataset_plugin_unavailable')
    );
  }

  const pluginSource = config.source || 'system';
  const pluginDetail = await resolveActiveExternalDatasetPluginDetail({
    pluginId: config.pluginId,
    source: pluginSource
  });

  const currentTargetFingerprint = buildExternalDatasetTargetFingerprint({
    config,
    secretSchema: pluginDetail.secretSchema
  });
  const secretKeys = getExternalDatasetSecretKeys(pluginDetail.secretSchema);
  const decryptedSecrets = decryptExternalDatasetSecrets({
    secrets: config.secrets,
    secretKeys,
    decrypt: decryptSecret
  });

  return {
    config,
    pluginSource,
    pluginDetail,
    currentTargetFingerprint,
    decryptedSecrets
  };
};

const loadExternalDocumentRuntime = async ({
  teamId,
  datasetId,
  expectedTargetFingerprint
}: {
  teamId: string;
  datasetId: string;
  expectedTargetFingerprint?: string;
}) => {
  const unsupported = i18nT('dataset:external_dataset_source_unsupported');
  const fingerprint = expectedTargetFingerprint?.trim();
  if (!fingerprint) {
    throw new UserConfigError(
      'External quote snapshot is missing target identity binding',
      unsupported
    );
  }

  const runtime = await loadExternalDatasetRuntime({ teamId, datasetId });
  if (runtime.currentTargetFingerprint !== fingerprint) {
    throw new UserConfigError(
      'External dataset target configuration has changed since this citation was recorded',
      unsupported
    );
  }
  if (!runtime.pluginDetail.supportedEvents.includes('getDocument')) {
    throw new UserConfigError(
      `External dataset plugin "${runtime.config.pluginId}" does not support getDocument`,
      unsupported
    );
  }
  return runtime;
};

/**
 * 服务端按需代理拉取外部知识库原文（仅用于已鉴权且命中当前消息引用白名单的文档）：
 * 1. 加载团队内活跃外部知识库并实时复核插件可用性与 `getDocument` 能力声明；
 * 2. 校验历史引用快照的目标身份指纹与当前知识库目标完全一致，防止管理员改绑后用新凭据跨目标错读旧 `documentId`；
 * 3. 在服务端解密密钥凭据并带 30s 超时调用插件 `getDocument`；
 * 4. 校验返回文档身份并对返回载荷做严格预览字段白名单映射（剥离任意 `chunks[].metadata` 及非法协议 URL）。
 */
export const getExternalDatasetSourceDocument = async ({
  teamId,
  tmbId,
  datasetId,
  documentId,
  expectedTargetFingerprint,
  canDownloadSource,
  chunkId,
  chunkIndex,
  page = 1,
  pageSize = 20,
  signal
}: {
  teamId: string;
  tmbId?: string;
  datasetId: string;
  documentId: string;
  expectedTargetFingerprint?: string;
  canDownloadSource?: boolean;
  chunkId?: string;
  chunkIndex?: number;
  page?: number;
  pageSize?: number;
  signal?: AbortSignal;
}): Promise<GetExternalQuoteSourceResponseType> => {
  const { config, pluginSource, decryptedSecrets } = await loadExternalDocumentRuntime({
    teamId,
    datasetId,
    expectedTargetFingerprint
  });

  const timeoutSignal = AbortSignal.timeout(DEFAULT_EXTERNAL_CONTROL_TIMEOUT_MS);
  const effectiveSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  const requestedDocumentId = documentId.trim();
  const result = await getExternalDatasetDocument(
    {
      pluginId: config.pluginId,
      source: pluginSource,
      ...(config.remoteDatasetId ? { remoteDatasetId: config.remoteDatasetId } : {}),
      secrets: decryptedSecrets,
      input: {
        documentId: requestedDocumentId,
        ...(chunkId ? { chunkId } : {}),
        ...(typeof chunkIndex === 'number' && Number.isInteger(chunkIndex) && chunkIndex >= 0
          ? { chunkIndex }
          : {}),
        page,
        pageSize
      },
      systemVar: buildExternalDatasetSystemVar({ teamId, tmbId })
    },
    { signal: effectiveSignal }
  );

  const returnedDocumentId = result.documentId?.trim() || '';
  if (!returnedDocumentId || returnedDocumentId !== requestedDocumentId) {
    throw new UserConfigError(
      'External dataset plugin returned a mismatched document identity',
      i18nT('dataset:external_dataset_source_unsupported')
    );
  }

  if (result.kind === 'url') {
    if (!canDownloadSource || !isValidHttpUrl(result.url)) {
      throw new UserConfigError(
        'External dataset source URL unavailable',
        i18nT('dataset:external_dataset_source_unsupported')
      );
    }
    return {
      kind: 'url',
      documentId: returnedDocumentId,
      ...(result.title !== undefined ? { title: result.title } : {}),
      url: result.url.trim()
    };
  }

  const safeSourceUrl =
    canDownloadSource && result.sourceUrl && isValidHttpUrl(result.sourceUrl)
      ? result.sourceUrl.trim()
      : undefined;

  if (result.kind === 'text') {
    return {
      kind: 'text',
      documentId: returnedDocumentId,
      ...(result.title !== undefined ? { title: result.title } : {}),
      ...(safeSourceUrl ? { sourceUrl: safeSourceUrl } : {}),
      content: result.content,
      ...(result.mimeType !== undefined ? { mimeType: result.mimeType } : {})
    };
  }

  return {
    kind: 'chunks',
    documentId: returnedDocumentId,
    ...(result.title !== undefined ? { title: result.title } : {}),
    ...(safeSourceUrl ? { sourceUrl: safeSourceUrl } : {}),
    chunks: result.chunks.map((chunk) => ({
      ...(chunk.id !== undefined ? { id: chunk.id } : {}),
      content: chunk.content,
      ...(chunk.chunkIndex !== undefined ? { chunkIndex: chunk.chunkIndex } : {}),
      ...(chunk.title !== undefined ? { title: chunk.title } : {})
    })),
    ...(result.total !== undefined ? { total: result.total } : {}),
    ...(result.page !== undefined ? { page: result.page } : {}),
    ...(result.pageSize !== undefined ? { pageSize: result.pageSize } : {}),
    ...(result.hasMore !== undefined ? { hasMore: result.hasMore } : {})
  };
};

export type ExternalQuoteChunkLookupInput = {
  quoteId: string;
  datasetId: string;
  documentId?: string;
  chunkId?: string;
  expectedTargetFingerprint?: string;
  chunkIndex?: number;
  sourceName?: string;
};

/** 同一知识库只调一次插件。按远端文档和分块 ID 配对，结果不依赖插件返回顺序。 */
export const getExternalDatasetSourceChunks = async ({
  teamId,
  tmbId,
  items,
  signal
}: {
  teamId: string;
  tmbId?: string;
  items: readonly ExternalQuoteChunkLookupInput[];
  signal?: AbortSignal;
}): Promise<GetExternalQuoteChunksResponseType> => {
  const results = items.map(
    ({ quoteId, sourceName, chunkIndex }): ExternalQuoteChunkItemType => ({
      quoteId,
      status: 'unavailable',
      ...(sourceName !== undefined ? { sourceName } : {}),
      ...(chunkIndex !== undefined ? { chunkIndex } : {})
    })
  );
  const groups = Map.groupBy(items.keys(), (i) => items[i].datasetId);
  await batchRun({
    arr: Array.from(groups),
    batchSize: MAX_EXTERNAL_CHUNK_CONCURRENCY,
    fn: async ([datasetId, indices]) => {
      if (signal?.aborted) return;
      const runtime = await loadExternalDatasetRuntime({ teamId, datasetId }).catch(
        () => undefined
      );
      if (!runtime) return;
      const { config, pluginSource, decryptedSecrets, currentTargetFingerprint, pluginDetail } =
        runtime;
      const refs = new Map<string, { documentId?: string; chunkId: string }>();
      const requested = new Map<number, string>();
      for (const index of indices) {
        const item = items[index];
        if (
          !item.expectedTargetFingerprint ||
          item.expectedTargetFingerprint !== currentTargetFingerprint
        )
          continue;
        const documentId = item.documentId?.trim() || undefined;
        const chunkId = item.chunkId?.trim();
        if (!pluginDetail.supportedEvents.includes('getChunks') || !chunkId) {
          results[index].status = 'unsupported';
          continue;
        }
        const key = JSON.stringify([documentId, chunkId]);
        refs.set(key, { ...(documentId ? { documentId } : {}), chunkId });
        requested.set(index, key);
        results[index].status = 'error';
      }
      if (!refs.size || signal?.aborted) return;

      const timeout = AbortSignal.timeout(DEFAULT_EXTERNAL_CHUNK_TIMEOUT_MS);
      const response = await getExternalDatasetChunks(
        {
          pluginId: config.pluginId,
          source: pluginSource,
          ...(config.remoteDatasetId ? { remoteDatasetId: config.remoteDatasetId } : {}),
          secrets: decryptedSecrets,
          input: { items: Array.from(refs.values()) },
          systemVar: buildExternalDatasetSystemVar({ teamId, tmbId })
        },
        { signal: signal ? AbortSignal.any([signal, timeout]) : timeout }
      ).catch(() => undefined);
      if (!response) return;

      // 缺项、身份不匹配或同一引用有多条冲突结果，均不向调用方返回正文。
      const byRef = Map.groupBy(response.items, ({ documentId, chunkId }) =>
        JSON.stringify([documentId, chunkId])
      );
      for (const [index, key] of requested) {
        const matched = byRef.get(key);
        if (matched?.length !== 1) continue;
        const [item] = matched;
        if (item.status === 'ok' && item.content.trim()) {
          results[index].status = 'ok';
          results[index].q = item.content;
        } else if (item.status !== 'error') {
          results[index].status = 'not_found';
        }
      }
    }
  });
  return { items: results };
};
