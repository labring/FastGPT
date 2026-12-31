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

/** 模型与渠道写操作的审计操作人上下文（均来自已鉴权会话）。 */
export type ModelAuditActor = {
  userId: string;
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

const buildModelChannelAuditResource = ({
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
  const tmbId = await resolvePersistentAdminAuditTmbId({
    userId: audit.userId,
    fallbackTmbId: audit.tmbId
  });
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
    isActive?: boolean | null;
    isUpcomingDeprecation?: boolean | null;
    plannedDeprecationAt?: Date | null;
    testMode?: boolean | null;
    pricing?: unknown;
    config?: unknown;
    requestUrl?: string | null;
    requestAuth?: string | null;
  };
  next: {
    model: string;
    name?: string;
    provider?: string;
    isActive?: boolean;
    isUpcomingDeprecation?: boolean;
    plannedDeprecationAt?: Date | null;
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
  if (
    next.provider !== undefined &&
    normalizeOptionalString(existing.provider) !== normalizeOptionalString(next.provider)
  ) {
    changedFields.push('provider');
  }
  if (next.isActive !== undefined && Boolean(existing.isActive) !== Boolean(next.isActive)) {
    changedFields.push('isActive');
  }
  if (
    next.plannedDeprecationAt !== undefined &&
    existing.plannedDeprecationAt?.getTime() !== next.plannedDeprecationAt?.getTime()
  ) {
    changedFields.push('plannedDeprecationAt');
  }
  if (
    next.isUpcomingDeprecation !== undefined &&
    Boolean(existing.isUpcomingDeprecation) !== Boolean(next.isUpcomingDeprecation)
  ) {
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

type ScopedModelAuditInput = {
  channelType: ChannelType;
  audit?: ModelAuditActor;
} & (
  | { action: 'createModel'; models: ModelAuditResourceInput[]; params: ModelCreateAuditParams }
  | { action: 'updateModel'; model: ModelAuditResourceInput; params: ModelUpdateAuditParams }
  | {
      action: 'updateModelStatus';
      models: ModelAuditResourceInput[];
      params: ModelStatusAuditParams;
    }
  | { action: 'updateModelOrder' }
  | { action: 'deleteModel'; models: ModelAuditResourceInput[]; params: ModelDeleteAuditParams }
  | {
      action: 'createChannel';
      channel: ModelChannelAuditResourceInput;
      params: ModelChannelCreateAuditParams;
    }
  | {
      action: 'updateChannel';
      channel: ModelChannelAuditResourceInput;
      params: ModelChannelUpdateAuditParams;
    }
  | {
      action: 'updateChannelStatus';
      channels: ModelChannelAuditResourceInput[];
      params: ModelChannelStatusAuditParams;
    }
  | {
      action: 'deleteChannel';
      channels: ModelChannelAuditResourceInput[];
      params: ModelChannelDeleteAuditParams;
    }
);

const dispatchScopedAudit = async <
  TTeamEvent extends AuditEventEnum,
  TAdminEvent extends AdminAuditEventEnum
>({
  channelType,
  audit,
  teamEvent,
  adminEvent,
  resources,
  params
}: {
  channelType: ChannelType;
  audit: ModelAuditActor;
  teamEvent: TTeamEvent;
  adminEvent: TAdminEvent;
  resources?: AuditResourceType[];
  params: AuditEventParamsType[TTeamEvent] & AdminAuditEventParamsType[TAdminEvent];
}) => {
  const target = await resolveScopedAuditTarget({ channelType, audit });
  if (channelType === 'team') {
    await addAuditLog({
      ...target,
      event: teamEvent,
      ...(resources ? { resources } : {}),
      params
    });
    return;
  }
  await addAuditLog({
    ...target,
    event: adminEvent,
    ...(resources ? { resources } : {}),
    params
  });
};

/** 统一按作用域（system -> 管理员审计，team -> 团队审计）写入模型与渠道双域审计日志。 */
export const writeScopedModelAudit = async (input: ScopedModelAuditInput): Promise<void> => {
  if (!input.audit) return;
  const { channelType, audit } = input;

  switch (input.action) {
    case 'createModel':
      if (input.models.length === 0) return;
      return dispatchScopedAudit({
        channelType,
        audit,
        teamEvent: AuditEventEnum.CREATE_MODEL,
        adminEvent: AdminAuditEventEnum.ADMIN_CREATE_MODEL,
        resources: compactResources(input.models.map(buildModelAuditResource)),
        params: input.params
      });
    case 'updateModel':
      return dispatchScopedAudit({
        channelType,
        audit,
        teamEvent: AuditEventEnum.UPDATE_MODEL,
        adminEvent: AdminAuditEventEnum.ADMIN_UPDATE_MODEL,
        resources: compactResources([buildModelAuditResource(input.model)]),
        params: input.params
      });
    case 'updateModelStatus':
      if (input.models.length === 0) return;
      return dispatchScopedAudit({
        channelType,
        audit,
        teamEvent: AuditEventEnum.UPDATE_MODEL_STATUS,
        adminEvent: AdminAuditEventEnum.ADMIN_UPDATE_MODEL_STATUS,
        resources: compactResources(input.models.map(buildModelAuditResource)),
        params: input.params
      });
    case 'updateModelOrder':
      return dispatchScopedAudit({
        channelType,
        audit,
        teamEvent: AuditEventEnum.UPDATE_MODEL_ORDER,
        adminEvent: AdminAuditEventEnum.ADMIN_UPDATE_MODEL_ORDER,
        params: {}
      });
    case 'deleteModel':
      if (input.models.length === 0) return;
      return dispatchScopedAudit({
        channelType,
        audit,
        teamEvent: AuditEventEnum.DELETE_MODEL,
        adminEvent: AdminAuditEventEnum.ADMIN_DELETE_MODEL,
        resources: compactResources(
          input.models.map((item) => buildModelAuditResource({ ...item, deleted: true }))
        ),
        params: input.params
      });
    case 'createChannel':
      return dispatchScopedAudit({
        channelType,
        audit,
        teamEvent: AuditEventEnum.CREATE_MODEL_CHANNEL,
        adminEvent: AdminAuditEventEnum.ADMIN_CREATE_MODEL_CHANNEL,
        resources: compactResources([buildModelChannelAuditResource(input.channel)]),
        params: input.params
      });
    case 'updateChannel':
      return dispatchScopedAudit({
        channelType,
        audit,
        teamEvent: AuditEventEnum.UPDATE_MODEL_CHANNEL,
        adminEvent: AdminAuditEventEnum.ADMIN_UPDATE_MODEL_CHANNEL,
        resources: compactResources([buildModelChannelAuditResource(input.channel)]),
        params: input.params
      });
    case 'updateChannelStatus':
      if (input.channels.length === 0) return;
      return dispatchScopedAudit({
        channelType,
        audit,
        teamEvent: AuditEventEnum.UPDATE_MODEL_CHANNEL_STATUS,
        adminEvent: AdminAuditEventEnum.ADMIN_UPDATE_MODEL_CHANNEL_STATUS,
        resources: compactResources(input.channels.map(buildModelChannelAuditResource)),
        params: input.params
      });
    case 'deleteChannel':
      if (input.channels.length === 0) return;
      return dispatchScopedAudit({
        channelType,
        audit,
        teamEvent: AuditEventEnum.DELETE_MODEL_CHANNEL,
        adminEvent: AdminAuditEventEnum.ADMIN_DELETE_MODEL_CHANNEL,
        resources: compactResources(
          input.channels.map((item) => buildModelChannelAuditResource({ ...item, deleted: true }))
        ),
        params: input.params
      });
  }
};

/** 写入系统级模型管理员审计（默认模型、JSON 覆盖导入、巡检配置、模型下线通知等共用）。 */
export const writeSystemModelAudit = async <TEvent extends AdminAuditEventEnum>({
  audit,
  event,
  resources,
  params
}: {
  audit?: ModelAuditActor;
  event: TEvent;
  resources?: AuditResourceType[];
  params: AdminAuditEventParamsType[TEvent];
}): Promise<void> => {
  if (!audit) return;
  const target = await resolveScopedAuditTarget({ channelType: 'system', audit });
  await addAuditLog({
    ...target,
    event,
    ...(resources?.length ? { resources } : {}),
    params
  });
};
