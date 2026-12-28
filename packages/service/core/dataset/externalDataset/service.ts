import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { SystemInstanceConfigRepoToken } from '@fastgpt/dal/db/repos/systemInstanceConfig/repo';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { i18nT, parseI18nString } from '@fastgpt/global/common/i18n/utils';
import type { LangEnum } from '@fastgpt/global/common/i18n/type';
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
  MAX_EXTERNAL_DATASET_DOWNLOAD_FILE_BYTES,
  type ExternalDatasetDetailType,
  type ExternalDatasetListDatasetsInputType,
  type ExternalDatasetListDatasetsResultType,
  type ExternalDatasetValidateResultType
} from '@fastgpt/global/sdk/fastgpt-plugin';
import { decryptSecret, encryptSecret } from '../../../common/secret/aes256gcm';
import {
  downloadExternalDatasetDocument,
  getExternalDatasetChunk,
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
const DEFAULT_EXTERNAL_DOWNLOAD_TIMEOUT_MS = 60_000;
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
export const countExternalDatasetsByPluginId = async (pluginId: string): Promise<number> => {
  if (!pluginId) return 0;
  const datasetRepo = injectRepo(DatasetRepoToken);
  if (!datasetRepo.countActiveByExternalPluginId) {
    throw new DbConfigurationError(
      'DatasetRepository.countActiveByExternalPluginId is not implemented for current dialect'
    );
  }
  return datasetRepo.countActiveByExternalPluginId({ pluginId });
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
  remoteChunkId,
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
  remoteChunkId?: string;
  chunkIndex?: number;
  page?: number;
  pageSize?: number;
  signal?: AbortSignal;
}): Promise<GetExternalQuoteSourceResponseType> => {
  const normalizedExpectedFingerprint = expectedTargetFingerprint?.trim();
  if (!normalizedExpectedFingerprint) {
    throw new UserConfigError(
      'External quote snapshot is missing target identity binding',
      i18nT('dataset:external_dataset_source_unsupported')
    );
  }

  const { config, pluginSource, pluginDetail, currentTargetFingerprint, decryptedSecrets } =
    await loadExternalDatasetRuntime({
      teamId,
      datasetId
    });

  if (currentTargetFingerprint !== normalizedExpectedFingerprint) {
    throw new UserConfigError(
      'External dataset target configuration has changed since this citation was recorded',
      i18nT('dataset:external_dataset_source_unsupported')
    );
  }

  if (!pluginDetail.supportedEvents.includes('getDocument')) {
    throw new UserConfigError(
      `External dataset plugin "${config.pluginId}" does not support getDocument`,
      i18nT('dataset:external_dataset_source_unsupported')
    );
  }

  const timeoutSignal = AbortSignal.timeout(DEFAULT_EXTERNAL_DOWNLOAD_TIMEOUT_MS);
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
        ...(remoteChunkId ? { chunkId: remoteChunkId } : {}),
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
    if (!isValidHttpUrl(result.url)) {
      throw new UserConfigError(
        'External dataset plugin returned an unsafe preview URL',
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
    result.sourceUrl && isValidHttpUrl(result.sourceUrl) ? result.sourceUrl.trim() : undefined;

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
  remoteChunkId?: string;
  expectedTargetFingerprint?: string;
  chunkIndex?: number;
  sourceName?: string;
};

/**
 * 服务端按需直接透传第三方知识库读取单个或多个命中分块正文（无任何服务端持久化或内存/Redis 缓存）：
 * - 同一请求内按 `datasetId` 复用一次活跃知识库与插件详情解析；
 * - 严格复核目标绑定指纹与 `getChunk` 能力声明，单条失败或不支持不拖垮整批响应；
 * - 有界并发（最多 4 路）+ 单分块 15s 超时保护。
 */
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
  if (items.length === 0) {
    return { items: [] };
  }

  const runtimeByDatasetId = new Map<string, VerifiedExternalDatasetRuntime | null>();
  const uniqueDatasetIds = Array.from(new Set(items.map((item) => item.datasetId).filter(Boolean)));

  await Promise.all(
    uniqueDatasetIds.map(async (datasetId) => {
      try {
        const runtime = await loadExternalDatasetRuntime({ teamId, datasetId });
        runtimeByDatasetId.set(datasetId, runtime);
      } catch {
        runtimeByDatasetId.set(datasetId, null);
      }
    })
  );

  const results: ExternalQuoteChunkItemType[] = new Array(items.length);
  const pendingIndices: number[] = [];

  items.forEach((item, index) => {
    const runtime = runtimeByDatasetId.get(item.datasetId);
    if (!runtime) {
      results[index] = {
        quoteId: item.quoteId,
        status: 'unavailable',
        ...(item.chunkIndex !== undefined ? { chunkIndex: item.chunkIndex } : {}),
        ...(item.sourceName !== undefined ? { sourceName: item.sourceName } : {})
      };
      return;
    }

    const expectedFingerprint = item.expectedTargetFingerprint?.trim();
    if (!expectedFingerprint || runtime.currentTargetFingerprint !== expectedFingerprint) {
      results[index] = {
        quoteId: item.quoteId,
        status: 'unavailable',
        ...(item.chunkIndex !== undefined ? { chunkIndex: item.chunkIndex } : {}),
        ...(item.sourceName !== undefined ? { sourceName: item.sourceName } : {})
      };
      return;
    }

    const documentId = item.documentId?.trim();
    const remoteChunkId = item.remoteChunkId?.trim();
    if (
      !runtime.pluginDetail.supportedEvents.includes('getChunk') ||
      !documentId ||
      !remoteChunkId
    ) {
      results[index] = {
        quoteId: item.quoteId,
        status: 'unsupported',
        ...(item.chunkIndex !== undefined ? { chunkIndex: item.chunkIndex } : {}),
        ...(item.sourceName !== undefined ? { sourceName: item.sourceName } : {})
      };
      return;
    }

    pendingIndices.push(index);
  });

  if (pendingIndices.length > 0) {
    let cursor = 0;
    const workerCount = Math.min(MAX_EXTERNAL_CHUNK_CONCURRENCY, pendingIndices.length);

    const runWorker = async () => {
      while (cursor < pendingIndices.length && !signal?.aborted) {
        const idx = pendingIndices[cursor++];
        const item = items[idx];
        const runtime = runtimeByDatasetId.get(item.datasetId);
        const documentId = item.documentId?.trim();
        const remoteChunkId = item.remoteChunkId?.trim();
        if (!runtime || !documentId || !remoteChunkId) continue;

        const timeoutSignal = AbortSignal.timeout(DEFAULT_EXTERNAL_CHUNK_TIMEOUT_MS);
        const effectiveSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

        try {
          const res = await getExternalDatasetChunk(
            {
              pluginId: runtime.config.pluginId,
              source: runtime.pluginSource,
              ...(runtime.config.remoteDatasetId
                ? { remoteDatasetId: runtime.config.remoteDatasetId }
                : {}),
              secrets: runtime.decryptedSecrets,
              input: {
                documentId,
                chunkId: remoteChunkId
              },
              systemVar: buildExternalDatasetSystemVar({ teamId, tmbId })
            },
            { signal: effectiveSignal }
          );

          if (
            (res.documentId?.trim() && res.documentId.trim() !== documentId) ||
            (res.chunkId?.trim() && res.chunkId.trim() !== remoteChunkId)
          ) {
            results[idx] = {
              quoteId: item.quoteId,
              status: 'error',
              ...(item.chunkIndex !== undefined ? { chunkIndex: item.chunkIndex } : {}),
              ...(item.sourceName !== undefined ? { sourceName: item.sourceName } : {})
            };
            continue;
          }

          if (!res.content.trim()) {
            results[idx] = {
              quoteId: item.quoteId,
              status: 'not_found',
              ...(item.chunkIndex !== undefined ? { chunkIndex: item.chunkIndex } : {}),
              ...(item.sourceName !== undefined ? { sourceName: item.sourceName } : {})
            };
            continue;
          }

          const resolvedChunkIndex =
            typeof res.chunkIndex === 'number' && Number.isInteger(res.chunkIndex)
              ? res.chunkIndex
              : item.chunkIndex;
          const resolvedSourceName = res.sourceName?.trim() || item.sourceName;

          results[idx] = {
            quoteId: item.quoteId,
            status: 'ok',
            q: res.content,
            ...(res.title !== undefined ? { title: res.title } : {}),
            ...(resolvedChunkIndex !== undefined ? { chunkIndex: resolvedChunkIndex } : {}),
            ...(resolvedSourceName !== undefined ? { sourceName: resolvedSourceName } : {})
          };
        } catch (err) {
          const errMessage = err instanceof Error ? err.message : String(err);
          const isNotFound = /\b404\b|not[\s_-]*found/i.test(errMessage);
          results[idx] = {
            quoteId: item.quoteId,
            status: isNotFound ? 'not_found' : 'error',
            ...(item.chunkIndex !== undefined ? { chunkIndex: item.chunkIndex } : {}),
            ...(item.sourceName !== undefined ? { sourceName: item.sourceName } : {})
          };
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  }

  return {
    items: results.map(
      (entry, index) =>
        entry ?? {
          quoteId: items[index].quoteId,
          status: 'error' as const
        }
    )
  };
};

/**
 * 服务端代理下载外部知识库原始文档文件（校验目标指纹、插件 `downloadDocument` 能力与 20 MiB 上限）。
 */
export const downloadExternalDatasetSourceDocument = async ({
  teamId,
  tmbId,
  datasetId,
  documentId,
  expectedTargetFingerprint,
  signal
}: {
  teamId: string;
  tmbId?: string;
  datasetId: string;
  documentId: string;
  expectedTargetFingerprint?: string;
  signal?: AbortSignal;
}): Promise<{
  documentId: string;
  filename?: string;
  mimeType: string;
  buffer: Buffer;
}> => {
  const normalizedExpectedFingerprint = expectedTargetFingerprint?.trim();
  if (!normalizedExpectedFingerprint) {
    throw new UserConfigError(
      'External quote snapshot is missing target identity binding',
      i18nT('dataset:external_dataset_download_unsupported')
    );
  }

  const { config, pluginSource, pluginDetail, currentTargetFingerprint, decryptedSecrets } =
    await loadExternalDatasetRuntime({
      teamId,
      datasetId
    });

  if (currentTargetFingerprint !== normalizedExpectedFingerprint) {
    throw new UserConfigError(
      'External dataset target configuration has changed since this citation was recorded',
      i18nT('dataset:external_dataset_download_unsupported')
    );
  }

  if (!pluginDetail.supportedEvents.includes('downloadDocument')) {
    throw new UserConfigError(
      `External dataset plugin "${config.pluginId}" does not support downloadDocument`,
      i18nT('dataset:external_dataset_download_unsupported')
    );
  }

  const timeoutSignal = AbortSignal.timeout(DEFAULT_EXTERNAL_DOWNLOAD_TIMEOUT_MS);
  const effectiveSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  const requestedDocumentId = documentId.trim();
  const result = await downloadExternalDatasetDocument(
    {
      pluginId: config.pluginId,
      source: pluginSource,
      ...(config.remoteDatasetId ? { remoteDatasetId: config.remoteDatasetId } : {}),
      secrets: decryptedSecrets,
      input: {
        documentId: requestedDocumentId
      },
      systemVar: buildExternalDatasetSystemVar({ teamId, tmbId })
    },
    { signal: effectiveSignal }
  );

  const returnedDocumentId = result.documentId?.trim() || '';
  if (!returnedDocumentId || returnedDocumentId !== requestedDocumentId) {
    throw new UserConfigError(
      'External dataset plugin returned a mismatched document identity',
      i18nT('dataset:external_dataset_download_unsupported')
    );
  }

  const buffer = Buffer.from(result.contentBase64, 'base64');
  if (buffer.byteLength === 0 || buffer.byteLength > MAX_EXTERNAL_DATASET_DOWNLOAD_FILE_BYTES) {
    throw new UserConfigError(
      'Downloaded external document file is empty or exceeds size limit',
      i18nT('dataset:external_dataset_download_failed')
    );
  }

  const resolvedFilename = result.filename?.trim() || undefined;

  return {
    documentId: returnedDocumentId,
    ...(resolvedFilename ? { filename: resolvedFilename } : {}),
    mimeType: result.mimeType?.trim() || 'application/octet-stream',
    buffer
  };
};
