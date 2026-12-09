import type { ChannelType } from '@fastgpt/global/core/ai/model/scope';
import type { AiproxyChannel, UpdateChannelData } from '../../../thirdProvider/aiproxy/type';
import {
  AdminAuditEventEnum,
  AuditEventEnum,
  SYSTEM_ADMIN_AUDIT_TEAM_ID,
  type AdminAuditEventParamsType,
  type AuditEventParamsType,
  type ModelChannelCreateAuditParams,
  type ModelChannelDeleteAuditParams,
  type ModelChannelStatusAuditParams,
  type ModelChannelUpdateAuditParams,
  type ModelCreateAuditParams,
  type ModelDeleteAuditParams,
  type ModelStatusAuditParams,
  type ModelUpdateAuditParams
} from '@fastgpt/global/support/user/audit/constants';
import {
  AuditResourceTypeEnum,
  buildEntityAuditResource,
  type AuditResourceType
} from '@fastgpt/global/support/user/audit/type';
import { addAuditLog, resolvePersistentAdminAuditTmbId } from '../../../support/user/audit/util';
import { getModelProvider } from './provider/controller';

/** 模型与渠道写操作的审计操作人上下文。 */
export type ModelAuditActor = {
  userId?: string;
  teamId: string;
  tmbId: string;
};

type ModelAuditResourceInput = {
  modelId?: string;
  name?: string;
  model?: string;
  provider?: string;
  deleted?: boolean;
};

type ModelChannelAuditResourceInput = {
  id: number | string;
  name?: string;
  deleted?: boolean;
};

const stableJsonValue = (value: unknown): unknown => {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(stableJsonValue);
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => [key, stableJsonValue(record[key])])
  );
};

const isJsonEqual = (a: unknown, b: unknown): boolean =>
  JSON.stringify(stableJsonValue(a)) === JSON.stringify(stableJsonValue(b));

const normalizeOptionalString = (value: unknown): string =>
  typeof value === 'string' ? value.trim() : '';

/** 构造模型审计资源快照；优先使用提供商图标，资源缺失标识时自动过滤。 */
export const buildModelAuditResource = ({
  modelId,
  name,
  model,
  provider,
  deleted
}: ModelAuditResourceInput): AuditResourceType | undefined =>
  buildEntityAuditResource({
    type: AuditResourceTypeEnum.model,
    id: modelId,
    name: name?.trim() || model?.trim(),
    avatar: provider ? getModelProvider(provider).avatar : undefined,
    deleted
  });

/** 构造模型渠道审计资源快照。 */
export const buildModelChannelAuditResource = ({
  id,
  name,
  deleted
}: ModelChannelAuditResourceInput): AuditResourceType | undefined =>
  buildEntityAuditResource({
    type: AuditResourceTypeEnum.modelChannel,
    id: String(id),
    name,
    deleted
  });

const compactResources = (items: Array<AuditResourceType | undefined>): AuditResourceType[] =>
  items.filter((item): item is AuditResourceType => item !== undefined);

const resolveScopedAuditTarget = async ({
  channelType,
  audit
}: {
  channelType: ChannelType;
  audit: ModelAuditActor;
}): Promise<{ teamId: string; tmbId: string }> => {
  if (channelType === 'team') {
    return { teamId: audit.teamId, tmbId: audit.tmbId };
  }
  const tmbId = audit.userId
    ? await resolvePersistentAdminAuditTmbId({
        userId: audit.userId,
        fallbackTmbId: audit.tmbId
      })
    : String(audit.tmbId);
  return { teamId: SYSTEM_ADMIN_AUDIT_TEAM_ID, tmbId };
};

/** 对比更新前后的模型配置，仅提取改名与安全字段名列表，永不落库密钥、URL 或提示词原文。 */
export const diffModelUpdateAudit = ({
  existing,
  next
}: {
  existing: {
    model: string;
    name?: string;
    provider?: string;
    isActive?: boolean;
    isUpcomingDeprecation?: boolean;
    testMode?: boolean;
    pricing?: unknown;
    config?: unknown;
    requestUrl?: string;
    requestAuth?: string;
  };
  next: {
    model: string;
    name?: string;
    provider?: string;
    isActive?: boolean;
    isUpcomingDeprecation?: boolean;
    testMode?: boolean;
    pricing?: unknown;
    config?: unknown;
    requestUrl?: string;
    requestAuth?: string;
  };
}): ModelUpdateAuditParams | undefined => {
  const oldModel = existing.model;
  const newModel = next.model;
  const oldName = normalizeOptionalString(existing.name);
  const newName = next.name !== undefined ? normalizeOptionalString(next.name) : oldName;
  const changedFields: string[] = [];

  // 与 getModelConfigUpdate 语义对齐：非 optionalModelConfigFields 缺省时数据库保留原值，不计为变更；
  // optionalModelConfigFields（testMode/pricing/requestUrl/requestAuth）缺省或空白会被 $unset 清除。
  const nextProvider =
    next.provider !== undefined
      ? normalizeOptionalString(next.provider)
      : normalizeOptionalString(existing.provider);
  if (normalizeOptionalString(existing.provider) !== nextProvider) {
    changedFields.push('provider');
  }
  const nextIsActive =
    next.isActive !== undefined ? Boolean(next.isActive) : Boolean(existing.isActive);
  if (Boolean(existing.isActive) !== nextIsActive) {
    changedFields.push('isActive');
  }
  const nextIsUpcomingDeprecation =
    next.isUpcomingDeprecation !== undefined
      ? Boolean(next.isUpcomingDeprecation)
      : Boolean(existing.isUpcomingDeprecation);
  if (Boolean(existing.isUpcomingDeprecation) !== nextIsUpcomingDeprecation) {
    changedFields.push('isUpcomingDeprecation');
  }
  if (Boolean(existing.testMode) !== Boolean(next.testMode)) {
    changedFields.push('testMode');
  }
  if (!isJsonEqual(existing.pricing ?? null, next.pricing ?? null)) {
    changedFields.push('pricing');
  }
  if (next.config !== undefined && !isJsonEqual(existing.config ?? {}, next.config ?? {})) {
    changedFields.push('config');
  }
  if (normalizeOptionalString(existing.requestUrl) !== normalizeOptionalString(next.requestUrl)) {
    changedFields.push('requestUrl');
  }
  if (normalizeOptionalString(existing.requestAuth) !== normalizeOptionalString(next.requestAuth)) {
    changedFields.push('requestAuth');
  }

  const modelChanged = oldModel !== newModel;
  const nameChanged = Boolean(oldName && newName && oldName !== newName);
  if (!modelChanged && !nameChanged && changedFields.length === 0) {
    return undefined;
  }

  return {
    ...(modelChanged ? { oldModel, newModel } : {}),
    ...(nameChanged ? { oldName, newName } : {}),
    ...(changedFields.length > 0 ? { changedFields } : {})
  };
};

/** 对比更新前后的模型渠道快照，仅输出真正发生变化的名称与安全字段名，永不落库密钥或地址原文。 */
export const diffChannelUpdateAudit = ({
  existing,
  patch
}: {
  existing: Pick<
    AiproxyChannel,
    | 'name'
    | 'type'
    | 'key'
    | 'base_url'
    | 'models'
    | 'model_mapping'
    | 'priority'
    | 'status'
    | 'sets'
    | 'configs'
  >;
  patch: UpdateChannelData;
}): ModelChannelUpdateAuditParams | undefined => {
  const oldName = normalizeOptionalString(existing.name);
  const nextName = patch.name !== undefined ? normalizeOptionalString(patch.name) : oldName;
  const renamed = Boolean(patch.name !== undefined && nextName && nextName !== oldName);
  const changedFields: string[] = [];

  if (patch.type !== undefined && patch.type !== existing.type) {
    changedFields.push('type');
  }
  if (patch.key !== undefined && patch.key !== (existing.key ?? '')) {
    changedFields.push('key');
  }
  if (
    patch.base_url !== undefined &&
    normalizeOptionalString(patch.base_url) !== normalizeOptionalString(existing.base_url)
  ) {
    changedFields.push('base_url');
  }
  if (patch.models !== undefined && !isJsonEqual(existing.models ?? [], patch.models)) {
    changedFields.push('models');
  }
  if (
    patch.model_mapping !== undefined &&
    !isJsonEqual(existing.model_mapping ?? {}, patch.model_mapping ?? {})
  ) {
    changedFields.push('model_mapping');
  }
  if (patch.priority !== undefined && patch.priority !== existing.priority) {
    changedFields.push('priority');
  }
  if (patch.status !== undefined && patch.status !== existing.status) {
    changedFields.push('status');
  }
  if (patch.sets !== undefined && !isJsonEqual(existing.sets ?? [], patch.sets ?? [])) {
    changedFields.push('sets');
  }
  if (patch.configs !== undefined && !isJsonEqual(existing.configs ?? {}, patch.configs ?? {})) {
    changedFields.push('configs');
  }

  if (!renamed && changedFields.length === 0) {
    return undefined;
  }

  return {
    ...(renamed ? { oldName, newName: nextName } : {}),
    ...(changedFields.length > 0 ? { changedFields } : {})
  };
};

/** 按作用域记录新增模型审计（手动、模板或渠道导入）。 */
export const recordModelCreateAudit = async ({
  channelType,
  audit,
  models,
  params
}: {
  channelType: ChannelType;
  audit?: ModelAuditActor;
  models: ModelAuditResourceInput[];
  params: ModelCreateAuditParams;
}): Promise<void> => {
  if (!audit || models.length === 0) return;
  const target = await resolveScopedAuditTarget({ channelType, audit });
  const resources = compactResources(models.map(buildModelAuditResource));
  if (channelType === 'team') {
    await addAuditLog({
      ...target,
      event: AuditEventEnum.CREATE_MODEL,
      resources,
      params
    });
    return;
  }
  await addAuditLog({
    ...target,
    event: AdminAuditEventEnum.ADMIN_CREATE_MODEL,
    resources,
    params
  });
};

/** 按作用域记录编辑模型（含配置更新与渠道绑定调整）审计。 */
export const recordModelUpdateAudit = async ({
  channelType,
  audit,
  model,
  params
}: {
  channelType: ChannelType;
  audit?: ModelAuditActor;
  model: ModelAuditResourceInput;
  params: ModelUpdateAuditParams;
}): Promise<void> => {
  if (!audit) return;
  const target = await resolveScopedAuditTarget({ channelType, audit });
  const resources = compactResources([buildModelAuditResource(model)]);
  if (channelType === 'team') {
    await addAuditLog({
      ...target,
      event: AuditEventEnum.UPDATE_MODEL,
      resources,
      params
    });
    return;
  }
  await addAuditLog({
    ...target,
    event: AdminAuditEventEnum.ADMIN_UPDATE_MODEL,
    resources,
    params
  });
};

/** 按作用域记录模型启停审计。 */
export const recordModelStatusAudit = async ({
  channelType,
  audit,
  models,
  params
}: {
  channelType: ChannelType;
  audit?: ModelAuditActor;
  models: ModelAuditResourceInput[];
  params: ModelStatusAuditParams;
}): Promise<void> => {
  if (!audit || models.length === 0) return;
  const target = await resolveScopedAuditTarget({ channelType, audit });
  const resources = compactResources(models.map(buildModelAuditResource));
  if (channelType === 'team') {
    await addAuditLog({
      ...target,
      event: AuditEventEnum.UPDATE_MODEL_STATUS,
      resources,
      params
    });
    return;
  }
  await addAuditLog({
    ...target,
    event: AdminAuditEventEnum.ADMIN_UPDATE_MODEL_STATUS,
    resources,
    params
  });
};

/** 按作用域记录调整模型排序审计（不记录排序详情）。 */
export const recordModelOrderAudit = async ({
  channelType,
  audit
}: {
  channelType: ChannelType;
  audit?: ModelAuditActor;
}): Promise<void> => {
  if (!audit) return;
  const target = await resolveScopedAuditTarget({ channelType, audit });
  if (channelType === 'team') {
    await addAuditLog({
      ...target,
      event: AuditEventEnum.UPDATE_MODEL_ORDER,
      params: {}
    });
    return;
  }
  await addAuditLog({
    ...target,
    event: AdminAuditEventEnum.ADMIN_UPDATE_MODEL_ORDER,
    params: {}
  });
};

/** 按作用域记录删除模型审计。 */
export const recordModelDeleteAudit = async ({
  channelType,
  audit,
  models,
  params
}: {
  channelType: ChannelType;
  audit?: ModelAuditActor;
  models: ModelAuditResourceInput[];
  params: ModelDeleteAuditParams;
}): Promise<void> => {
  if (!audit || models.length === 0) return;
  const target = await resolveScopedAuditTarget({ channelType, audit });
  const resources = compactResources(
    models.map((item) => buildModelAuditResource({ ...item, deleted: true }))
  );
  if (channelType === 'team') {
    await addAuditLog({
      ...target,
      event: AuditEventEnum.DELETE_MODEL,
      resources,
      params
    });
    return;
  }
  await addAuditLog({
    ...target,
    event: AdminAuditEventEnum.ADMIN_DELETE_MODEL,
    resources,
    params
  });
};

/** 记录系统默认模型配置变更审计。 */
export const recordDefaultModelUpdateAudit = async ({
  audit,
  params
}: {
  audit?: ModelAuditActor;
  params: AdminAuditEventParamsType[AdminAuditEventEnum.ADMIN_UPDATE_DEFAULT_MODEL];
}): Promise<void> => {
  if (!audit || params.changes.length === 0) return;
  const target = await resolveScopedAuditTarget({ channelType: 'system', audit });
  await addAuditLog({
    ...target,
    event: AdminAuditEventEnum.ADMIN_UPDATE_DEFAULT_MODEL,
    params
  });
};

/** 记录系统模型 JSON 配置文件覆盖导入审计（不记录配置原文）。 */
export const recordImportModelsJsonAudit = async ({
  audit,
  params
}: {
  audit?: ModelAuditActor;
  params: AdminAuditEventParamsType[AdminAuditEventEnum.ADMIN_IMPORT_MODELS_JSON];
}): Promise<void> => {
  if (!audit) return;
  const target = await resolveScopedAuditTarget({ channelType: 'system', audit });
  await addAuditLog({
    ...target,
    event: AdminAuditEventEnum.ADMIN_IMPORT_MODELS_JSON,
    params
  });
};

/** 按作用域记录新增模型渠道审计。 */
export const recordChannelCreateAudit = async ({
  channelType,
  audit,
  channel,
  params
}: {
  channelType: ChannelType;
  audit?: ModelAuditActor;
  channel: ModelChannelAuditResourceInput;
  params: ModelChannelCreateAuditParams;
}): Promise<void> => {
  if (!audit) return;
  const target = await resolveScopedAuditTarget({ channelType, audit });
  const resources = compactResources([buildModelChannelAuditResource(channel)]);
  if (channelType === 'team') {
    await addAuditLog({
      ...target,
      event: AuditEventEnum.CREATE_MODEL_CHANNEL,
      resources,
      params
    });
    return;
  }
  await addAuditLog({
    ...target,
    event: AdminAuditEventEnum.ADMIN_CREATE_MODEL_CHANNEL,
    resources,
    params
  });
};

/** 按作用域记录编辑模型渠道审计（仅记录改名与安全字段名）。 */
export const recordChannelUpdateAudit = async ({
  channelType,
  audit,
  channel,
  params
}: {
  channelType: ChannelType;
  audit?: ModelAuditActor;
  channel: ModelChannelAuditResourceInput;
  params: ModelChannelUpdateAuditParams;
}): Promise<void> => {
  if (!audit) return;
  const target = await resolveScopedAuditTarget({ channelType, audit });
  const resources = compactResources([buildModelChannelAuditResource(channel)]);
  if (channelType === 'team') {
    await addAuditLog({
      ...target,
      event: AuditEventEnum.UPDATE_MODEL_CHANNEL,
      resources,
      params
    });
    return;
  }
  await addAuditLog({
    ...target,
    event: AdminAuditEventEnum.ADMIN_UPDATE_MODEL_CHANNEL,
    resources,
    params
  });
};

/** 按作用域记录启停模型渠道审计（支持单条与批量）。 */
export const recordChannelStatusAudit = async ({
  channelType,
  audit,
  channels,
  params
}: {
  channelType: ChannelType;
  audit?: ModelAuditActor;
  channels: ModelChannelAuditResourceInput[];
  params: ModelChannelStatusAuditParams;
}): Promise<void> => {
  if (!audit || channels.length === 0) return;
  const target = await resolveScopedAuditTarget({ channelType, audit });
  const resources = compactResources(channels.map(buildModelChannelAuditResource));
  if (channelType === 'team') {
    await addAuditLog({
      ...target,
      event: AuditEventEnum.UPDATE_MODEL_CHANNEL_STATUS,
      resources,
      params
    });
    return;
  }
  await addAuditLog({
    ...target,
    event: AdminAuditEventEnum.ADMIN_UPDATE_MODEL_CHANNEL_STATUS,
    resources,
    params
  });
};

/** 按作用域记录删除模型渠道审计（支持单条与批量）。 */
export const recordChannelDeleteAudit = async ({
  channelType,
  audit,
  channels,
  params
}: {
  channelType: ChannelType;
  audit?: ModelAuditActor;
  channels: ModelChannelAuditResourceInput[];
  params: ModelChannelDeleteAuditParams;
}): Promise<void> => {
  if (!audit || channels.length === 0) return;
  const target = await resolveScopedAuditTarget({ channelType, audit });
  const resources = compactResources(
    channels.map((item) => buildModelChannelAuditResource({ ...item, deleted: true }))
  );
  if (channelType === 'team') {
    await addAuditLog({
      ...target,
      event: AuditEventEnum.DELETE_MODEL_CHANNEL,
      resources,
      params
    });
    return;
  }
  await addAuditLog({
    ...target,
    event: AdminAuditEventEnum.ADMIN_DELETE_MODEL_CHANNEL,
    resources,
    params
  });
};

/** 记录系统模型探测配置变更审计（永不记录 Webhook 地址与 Token 原文）。 */
export const recordModelStatusConfigAudit = async ({
  audit,
  params
}: {
  audit?: ModelAuditActor;
  params: AdminAuditEventParamsType[AdminAuditEventEnum.ADMIN_UPDATE_MODEL_STATUS_CONFIG];
}): Promise<void> => {
  if (!audit) return;
  const target = await resolveScopedAuditTarget({ channelType: 'system', audit });
  await addAuditLog({
    ...target,
    event: AdminAuditEventEnum.ADMIN_UPDATE_MODEL_STATUS_CONFIG,
    params
  });
};

/** 记录团队模型协作者变更审计。 */
export const recordModelCollaboratorAudit = async ({
  teamId,
  tmbId,
  models,
  params
}: {
  teamId: string;
  tmbId: string;
  models: ModelAuditResourceInput[];
  params: AuditEventParamsType[AuditEventEnum.UPDATE_MODEL_COLLABORATOR];
}): Promise<void> => {
  if (models.length === 0) return;
  const resources = compactResources(models.map(buildModelAuditResource));
  await addAuditLog({
    teamId,
    tmbId,
    event: AuditEventEnum.UPDATE_MODEL_COLLABORATOR,
    resources,
    params
  });
};
