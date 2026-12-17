import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import type { LangEnum } from '@fastgpt/global/common/i18n/type';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type {
  ExternalDatasetConfigType,
  ExternalDatasetRuntimeMetaType
} from '@fastgpt/global/core/dataset/type';
import type {
  ExternalDatasetDetailType,
  ExternalDatasetListDatasetsInputType,
  ExternalDatasetListDatasetsResultType,
  ExternalDatasetValidateResultType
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

const DEFAULT_EXTERNAL_CONTROL_TIMEOUT_MS = 30_000;

/**
 * 事务外解析外部知识库插件元数据（避免在数据库事务内发起远端网络请求）。
 */
export const resolveExternalDatasetPluginDetailForSave = async ({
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
  const pluginDetail = await resolveExternalDatasetPluginDetailForSave({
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
    return {
      sanitizedConfig: sanitizeExternalDatasetConfigForClient({ config }),
      meta: {
        available: false,
        reason: err instanceof Error ? err.message : 'External dataset plugin is unavailable'
      }
    };
  }
};

const buildControlSystemVar = ({ teamId, tmbId }: { teamId: string; tmbId: string }) => ({
  app: { id: teamId, name: 'dataset' },
  chat: { chatId: tmbId, uid: tmbId },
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
      systemVar: buildControlSystemVar({ teamId, tmbId })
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
      systemVar: buildControlSystemVar({ teamId, tmbId })
    },
    { signal: AbortSignal.timeout(DEFAULT_EXTERNAL_CONTROL_TIMEOUT_MS) }
  );
};

/** 获取可供建库选择的已激活第三方知识库插件列表（附带详情 schema 与能力声明）。 */
export const listAvailableExternalDatasetPlugins = async ({
  lang
}: {
  lang?: `${LangEnum}`;
} = {}) => {
  const list = await listExternalDatasetPlugins({ lang });
  const details = await Promise.all(
    list.map(async (item) => {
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

/** 统计活跃且引用指定第三方知识库插件的知识库数量（停用/卸载前提醒，绝不级联删除）。 */
export const countExternalDatasetsByPluginId = async (pluginId: string): Promise<number> => {
  if (!pluginId) return 0;
  return injectRepo(DatasetRepoToken).countActiveByExternalPluginId({ pluginId });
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
