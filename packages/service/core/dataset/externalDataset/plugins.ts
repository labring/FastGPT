import { injectRepo } from '@fastgpt/dal/db/container';
import { SystemInstanceConfigRepoToken } from '@fastgpt/dal/db/repos/systemInstanceConfig/repo';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { i18nT, parseI18nString } from '@fastgpt/global/common/i18n/utils';
import type { LangEnum } from '@fastgpt/global/common/i18n/type';
import { ExternalDatasetPluginsConfigSchema } from '@fastgpt/global/common/system/config/scopes';
import type {
  ExternalDatasetConfigType,
  ExternalDatasetRuntimeMetaType
} from '@fastgpt/global/core/dataset/type';
import {
  ExternalDatasetDetailSchema,
  type ExternalDatasetDetailType,
  type ExternalDatasetListDatasetsInputType,
  type ExternalDatasetListDatasetsResultType,
  type ExternalDatasetValidateResultType
} from '@fastgpt/global/sdk/fastgpt-plugin';
import { decryptSecret, encryptSecret } from '../../../common/secret/aes256gcm';
import {
  getExternalDatasetPluginDetail,
  listExternalDatasetPlugins,
  listExternalDatasetRemoteDatasets,
  validateExternalDatasetPlugin
} from '../../../thirdProvider/fastgptPlugin/externalDataset';
import {
  assertRequiredExternalDatasetSecrets,
  decryptExternalDatasetSecrets,
  encryptExternalDatasetSecrets,
  getExternalDatasetSecretKeys,
  mergeExternalDatasetSecretsForUpdate,
  sanitizeExternalDatasetConfigForClient
} from './config';
import {
  buildExternalDatasetSystemVar,
  DEFAULT_EXTERNAL_DATASET_TIMEOUT_MS,
  resolveActiveExternalDatasetPluginDetail
} from './runtime';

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
    { signal: AbortSignal.timeout(DEFAULT_EXTERNAL_DATASET_TIMEOUT_MS) }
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
    { signal: AbortSignal.timeout(DEFAULT_EXTERNAL_DATASET_TIMEOUT_MS) }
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

// 仅用 SDK 归一化历史语言和标签。事件与元数据采用 App 的宽容读契约，允许插件先升级。
const ExternalDatasetDisplaySchema = ExternalDatasetDetailSchema.pick({
  name: true,
  description: true,
  versionDescription: true,
  tags: true
});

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
        const detail = await getExternalDatasetPluginDetail({
          pluginId: item.pluginId,
          source: 'system',
          lang,
          fallbackLatestVersion: true
        });
        return { ...detail, ...ExternalDatasetDisplaySchema.parse(detail) };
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
