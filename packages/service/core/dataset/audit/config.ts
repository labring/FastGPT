import { DatasetAuditEventEnum } from '@fastgpt/global/core/dataset/audit/constants/event';
import { addAuditLogs } from '../../../support/user/audit/util';
import { buildDatasetAuditResource } from '@fastgpt/global/support/user/audit/type';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import {
  DATASET_CONFIG_SENSITIVE_KEY_PATTERN,
  DatasetConfigAuditItemEnum,
  type DatasetConfigAuditValueSource
} from '@fastgpt/global/core/dataset/audit/constants/config';
import type { ModelReferenceType } from '@fastgpt/global/core/ai/model/schema';
import type {
  DatasetEntityType,
  ExternalDatasetConfigType
} from '@fastgpt/global/core/dataset/type';
import type { ModelHandle } from '../../ai/model/catalog/handle';
import { getDatasetModelReference } from '../model';
import { buildDatasetConfigAuditChanges } from './utils';

type DatasetAuditModelData = { modelId?: string; model?: string; name?: string };

/**
 * 解析模型审计用的稳定身份和展示名称；身份始终优先使用 modelId，名称只用于日志文案。
 * 槽位原本未配置（无 modelId 且无历史 model）时返回 undefined，交由外层渲染为 `-`（与清空对称）；
 * 仅在引用非空但目录无法解析时才回退为 `common:UnKnow` 并标记来源为 `fallback`，
 * 避免真实模型名恰好与兜底 key 同名时被误译。
 */
export const resolveDatasetAuditModel = ({
  reference,
  modelData
}: {
  reference: ModelReferenceType;
  modelData?: DatasetAuditModelData;
}): {
  modelId: string;
  modelName: string | undefined;
  valueSource: DatasetConfigAuditValueSource | undefined;
} => {
  const legacyModel =
    reference.model && reference.model !== reference.modelId ? reference.model : undefined;
  const modelId = modelData?.modelId || reference.modelId || legacyModel || '';
  const resolvedName = modelData?.name || modelData?.model || legacyModel;

  if (!modelId && !resolvedName) {
    return {
      modelId: '',
      modelName: undefined,
      valueSource: undefined
    };
  }

  return {
    modelId,
    modelName: resolvedName || i18nT('common:UnKnow'),
    valueSource: resolvedName ? 'literal' : 'fallback'
  };
};

const isEncryptedSecretObject = (value: unknown): value is { secret: string } =>
  Boolean(
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    typeof (value as { secret?: unknown }).secret === 'string' &&
    Object.keys(value as Record<string, unknown>).length === 1
  );

/**
 * 构造外部知识库配置的审计投影：
 * - 平台顶层目标字段（pluginId / source / remoteDatasetId / remoteDatasetName）保留在顶层；
 * - 插件自定义的非密文字段统一收拢至独立子对象 `pluginSettings`，避免与顶层平台字段同名相互遮蔽；
 * - 所有密钥字段归并至敏感叶子 `credentials`，经 `buildDatasetConfigAuditChanges` 识别为敏感项，
 *   仅记录「凭据已变更」且绝不落库任何明文或密文。
 */
const buildExternalDatasetAuditSnapshot = ({
  config,
  secretKeys
}: {
  config?: ExternalDatasetConfigType | null;
  secretKeys?: ReadonlySet<string>;
}): Record<string, unknown> | undefined => {
  if (!config) return undefined;

  const pluginSettings: Record<string, unknown> = {};
  const credentialValues: Record<string, unknown> = {};

  if (config.secrets && typeof config.secrets === 'object') {
    for (const [key, value] of Object.entries(config.secrets)) {
      if (
        secretKeys?.has(key) ||
        isEncryptedSecretObject(value) ||
        DATASET_CONFIG_SENSITIVE_KEY_PATTERN.test(key)
      ) {
        credentialValues[key] = value;
      } else {
        pluginSettings[key] = value;
      }
    }
  }

  return {
    pluginId: config.pluginId,
    source: config.source,
    ...(config.remoteDatasetId !== undefined ? { remoteDatasetId: config.remoteDatasetId } : {}),
    ...(config.remoteDatasetName !== undefined
      ? { remoteDatasetName: config.remoteDatasetName }
      : {}),
    ...(Object.keys(pluginSettings).length > 0 ? { pluginSettings } : {}),
    ...(Object.keys(credentialValues).length > 0 ? { credentials: credentialValues } : {})
  };
};

/**
 * 为知识库更新请求汇总待写入的配置审计条目；此函数只计算日志，不执行写入。
 * 未提交的字段会跳过，VLM 显式清空仍会保留旧名称作为旧值；模型按稳定 ID 判断变更，名称只用于展示。
 * 第三方来源配置必须传入与 Mongo dotted update 合并后的有效值，避免把未提交的子字段误记为删除。
 */
export const buildDatasetUpdateAuditLogs = ({
  dataset,
  modelHandle,
  update
}: {
  dataset: DatasetEntityType;
  modelHandle: Pick<ModelHandle, 'findModelData'>;
  update: {
    name?: string;
    intro?: string;
    avatar?: string;
    agentModelId?: string | null;
    agentModel?: string | null;
    agentModelData?: DatasetAuditModelData;
    vlmModelId?: string | null;
    vlmModel?: string | null;
    vlmModelData?: DatasetAuditModelData;
    clearVlmModel: boolean;
    audioModelId?: string | null;
    audioModelData?: DatasetAuditModelData;
    clearAudioModel?: boolean;
    videoModelId?: string | null;
    videoModelData?: DatasetAuditModelData;
    clearVideoModel?: boolean;
    websiteConfig?: unknown;
    externalReadUrl?: string;
    apiDatasetServer: { enabled: boolean; value?: unknown };
    autoSync?: boolean;
    syncAll?: boolean;
    chunkSettings?: unknown;
    chunkSettingsEnabled: boolean;
    fileParseConfig?: unknown;
    externalDatasetConfig?: {
      enabled: boolean;
      oldValue?: ExternalDatasetConfigType | null;
      newValue?: ExternalDatasetConfigType | null;
      secretKeys?: ReadonlySet<string>;
    };
  };
}) => {
  const agentReference = getDatasetModelReference(dataset, 'agent');
  const oldAgentModel = resolveDatasetAuditModel({
    reference: agentReference,
    modelData: modelHandle.findModelData(agentReference, { type: 'llm', vision: false })
  });
  const newAgentModel = update.agentModelData
    ? resolveDatasetAuditModel({
        reference: {
          modelId: update.agentModelData.modelId,
          model: update.agentModelData.model
        },
        modelData: update.agentModelData
      })
    : undefined;

  const vlmReference = getDatasetModelReference(dataset, 'vlm');
  const oldVlmModel = resolveDatasetAuditModel({
    reference: vlmReference,
    modelData: modelHandle.findModelData(vlmReference, { type: 'llm', vision: true })
  });
  const newVlmModel = update.vlmModelData
    ? resolveDatasetAuditModel({
        reference: { modelId: update.vlmModelData.modelId, model: update.vlmModelData.model },
        modelData: update.vlmModelData
      })
    : undefined;

  const audioReference = getDatasetModelReference(dataset, 'audio');
  const oldAudioModel = resolveDatasetAuditModel({
    reference: audioReference,
    modelData: modelHandle.findModelData(audioReference, { type: 'llm', audio: true })
  });
  const newAudioModel = update.audioModelData
    ? resolveDatasetAuditModel({
        reference: { modelId: update.audioModelData.modelId, model: update.audioModelData.model },
        modelData: update.audioModelData
      })
    : undefined;

  const videoReference = getDatasetModelReference(dataset, 'video');
  const oldVideoModel = resolveDatasetAuditModel({
    reference: videoReference,
    modelData: modelHandle.findModelData(videoReference, { type: 'llm', video: true })
  });
  const newVideoModel = update.videoModelData
    ? resolveDatasetAuditModel({
        reference: { modelId: update.videoModelData.modelId, model: update.videoModelData.model },
        modelData: update.videoModelData
      })
    : undefined;

  return [
    ...buildDatasetConfigAuditChanges({
      item: DatasetConfigAuditItemEnum.NAME,
      oldValue: dataset.name,
      newValue: update.name,
      enabled: Boolean(update.name)
    }),
    ...buildDatasetConfigAuditChanges({
      item: DatasetConfigAuditItemEnum.INTRO,
      oldValue: dataset.intro,
      newValue: update.intro,
      enabled: update.intro !== undefined
    }),
    ...buildDatasetConfigAuditChanges({
      item: DatasetConfigAuditItemEnum.AVATAR,
      oldValue: dataset.avatar,
      newValue: update.avatar,
      enabled: Boolean(update.avatar)
    }),
    ...buildDatasetConfigAuditChanges({
      item: DatasetConfigAuditItemEnum.AGENT_MODEL,
      oldValue: oldAgentModel.modelName,
      newValue: newAgentModel?.modelName,
      compareValues: {
        oldValue: oldAgentModel.modelId,
        newValue: newAgentModel?.modelId ?? ''
      },
      valueSources: {
        oldValue: oldAgentModel.valueSource,
        newValue: newAgentModel?.valueSource
      },
      enabled:
        (update.agentModelId !== undefined || update.agentModel !== undefined) &&
        !!update.agentModelData
    }),
    ...buildDatasetConfigAuditChanges({
      item: DatasetConfigAuditItemEnum.VLM_MODEL,
      oldValue: oldVlmModel.modelName,
      newValue: update.clearVlmModel ? undefined : newVlmModel?.modelName,
      compareValues: {
        oldValue: oldVlmModel.modelId,
        newValue: update.clearVlmModel ? '' : (newVlmModel?.modelId ?? '')
      },
      valueSources: {
        oldValue: oldVlmModel.valueSource,
        newValue: update.clearVlmModel ? undefined : newVlmModel?.valueSource
      },
      enabled:
        (update.vlmModelId !== undefined || update.vlmModel !== undefined) &&
        (update.clearVlmModel || !!update.vlmModelData)
    }),
    ...buildDatasetConfigAuditChanges({
      item: DatasetConfigAuditItemEnum.AUDIO_MODEL,
      oldValue: oldAudioModel.modelName,
      newValue: update.clearAudioModel ? undefined : newAudioModel?.modelName,
      compareValues: {
        oldValue: oldAudioModel.modelId,
        newValue: update.clearAudioModel ? '' : (newAudioModel?.modelId ?? '')
      },
      valueSources: {
        oldValue: oldAudioModel.valueSource,
        newValue: update.clearAudioModel ? undefined : newAudioModel?.valueSource
      },
      enabled:
        update.audioModelId !== undefined &&
        (Boolean(update.clearAudioModel) || !!update.audioModelData)
    }),
    ...buildDatasetConfigAuditChanges({
      item: DatasetConfigAuditItemEnum.VIDEO_MODEL,
      oldValue: oldVideoModel.modelName,
      newValue: update.clearVideoModel ? undefined : newVideoModel?.modelName,
      compareValues: {
        oldValue: oldVideoModel.modelId,
        newValue: update.clearVideoModel ? '' : (newVideoModel?.modelId ?? '')
      },
      valueSources: {
        oldValue: oldVideoModel.valueSource,
        newValue: update.clearVideoModel ? undefined : newVideoModel?.valueSource
      },
      enabled:
        update.videoModelId !== undefined &&
        (Boolean(update.clearVideoModel) || !!update.videoModelData)
    }),
    ...buildDatasetConfigAuditChanges({
      item: DatasetConfigAuditItemEnum.WEBSITE_CONFIG,
      oldValue: dataset.websiteConfig,
      newValue: update.websiteConfig,
      enabled: update.websiteConfig !== undefined
    }),
    ...buildDatasetConfigAuditChanges({
      item: DatasetConfigAuditItemEnum.EXTERNAL_READ_URL,
      oldValue: dataset.externalReadUrl,
      newValue: update.externalReadUrl,
      enabled: update.externalReadUrl !== undefined
    }),
    ...buildDatasetConfigAuditChanges({
      item: DatasetConfigAuditItemEnum.API_DATASET_SERVER,
      oldValue: dataset.apiDatasetServer,
      newValue: update.apiDatasetServer.value,
      enabled: update.apiDatasetServer.enabled
    }),
    ...buildDatasetConfigAuditChanges({
      item: DatasetConfigAuditItemEnum.AUTO_SYNC,
      oldValue: dataset.autoSync,
      newValue: update.autoSync,
      enabled: typeof update.autoSync === 'boolean'
    }),
    ...buildDatasetConfigAuditChanges({
      item: DatasetConfigAuditItemEnum.SYNC_ALL,
      oldValue: Boolean(dataset.syncAll),
      newValue: update.syncAll,
      enabled: typeof update.syncAll === 'boolean'
    }),
    ...buildDatasetConfigAuditChanges({
      item: DatasetConfigAuditItemEnum.CHUNK_SETTINGS,
      oldValue: dataset.chunkSettings,
      newValue: update.chunkSettings,
      enabled: update.chunkSettingsEnabled
    }),
    ...buildDatasetConfigAuditChanges({
      item: DatasetConfigAuditItemEnum.FILE_PARSE_CONFIG,
      oldValue: dataset.sangforFileParseConfig,
      newValue: update.fileParseConfig,
      enabled: update.fileParseConfig !== undefined
    }),
    ...buildDatasetConfigAuditChanges({
      item: DatasetConfigAuditItemEnum.EXTERNAL_DATASET_CONFIG,
      oldValue: buildExternalDatasetAuditSnapshot({
        config: update.externalDatasetConfig?.oldValue ?? dataset.externalDatasetConfig,
        secretKeys: update.externalDatasetConfig?.secretKeys
      }),
      newValue: buildExternalDatasetAuditSnapshot({
        config: update.externalDatasetConfig?.newValue,
        secretKeys: update.externalDatasetConfig?.secretKeys
      }),
      enabled: Boolean(update.externalDatasetConfig?.enabled)
    })
  ];
};

/** 普通配置和后台发布共用相同的变更格式，调用方在事务提交成功后写日志。 */
export async function writeDatasetConfigAuditLogs({
  tmbId,
  dataset,
  changes
}: {
  tmbId: string;
  dataset: Pick<DatasetEntityType, '_id' | 'name' | 'teamId' | 'avatar' | 'type'>;
  changes: ReturnType<typeof buildDatasetConfigAuditChanges>;
}) {
  if (!changes.length) return;
  await addAuditLogs(
    changes.map((change) => ({
      tmbId,
      teamId: String(dataset.teamId),
      event: DatasetAuditEventEnum.DATASET_CONFIG_UPDATE,
      resources: [buildDatasetAuditResource(dataset)],
      params: { datasetName: dataset.name, ...change }
    }))
  );
}
