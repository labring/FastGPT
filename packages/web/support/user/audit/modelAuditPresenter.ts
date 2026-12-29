import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { ChannelStatusEnum } from '@fastgpt/global/core/ai/model/channel';
import { AdminAuditEventEnum, AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import type { AuditListResourceType } from '@fastgpt/global/support/user/audit/type';
import type { AuditTranslator } from './presenter';

const asNonEmptyString = (value: unknown): string | undefined => {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
};

const asPositiveInt = (value: unknown): number | undefined => {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
  }
  return undefined;
};

const asOptionalBoolean = (value: unknown): boolean | undefined => {
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return undefined;
};

const asNonEmptyStringArray = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => asNonEmptyString(item))
    .filter((item): item is string => Boolean(item));
};

const translateModelType = (modelType: string, t: AuditTranslator): string => {
  switch (modelType) {
    case ModelTypeEnum.llm:
      return t('common:model.type.chat');
    case ModelTypeEnum.embedding:
      return t('common:model.type.embedding');
    case ModelTypeEnum.tts:
      return t('common:model.type.tts');
    case ModelTypeEnum.stt:
      return t('common:model.type.stt');
    case ModelTypeEnum.rerank:
      return t('common:model.type.reRank');
    default:
      return modelType;
  }
};

const translateModelSource = (source: string, t: AuditTranslator): string => {
  switch (source) {
    case 'manual':
      return t('account_team:audit_model_source_manual');
    case 'template':
      return t('account_team:audit_model_source_template');
    case 'channel':
      return t('account_team:audit_model_source_channel');
    default:
      return source;
  }
};

const translateModelField = (field: string, t: AuditTranslator): string => {
  switch (field) {
    case 'provider':
      return t('account_team:audit_model_field_provider');
    case 'isActive':
      return t('account_team:audit_model_field_isActive');
    case 'isUpcomingDeprecation':
      return t('account_team:audit_model_field_isUpcomingDeprecation');
    case 'plannedDeprecationAt':
      return t('account_team:audit_model_field_plannedDeprecationAt');
    case 'testMode':
      return t('account_team:audit_model_field_testMode');
    case 'pricing':
      return t('account_team:audit_model_field_pricing');
    case 'config':
      return t('account_team:audit_model_field_config');
    case 'requestUrl':
      return t('account_team:audit_model_field_requestUrl');
    case 'requestAuth':
      return t('account_team:audit_model_field_requestAuth');
    default:
      return field;
  }
};

const translateChannelField = (field: string, t: AuditTranslator): string => {
  switch (field) {
    case 'type':
      return t('account_team:audit_channel_field_type');
    case 'key':
      return t('account_team:audit_channel_field_key');
    case 'base_url':
      return t('account_team:audit_channel_field_base_url');
    case 'models':
      return t('account_team:audit_channel_field_models');
    case 'model_mapping':
      return t('account_team:audit_channel_field_model_mapping');
    case 'priority':
      return t('account_team:audit_channel_field_priority');
    case 'status':
      return t('account_team:audit_channel_field_status');
    case 'sets':
      return t('account_team:audit_channel_field_sets');
    case 'configs':
      return t('account_team:audit_channel_field_configs');
    default:
      return field;
  }
};

const translateChannelStatus = (status: unknown, t: AuditTranslator): string | undefined => {
  if (status === ChannelStatusEnum.ChannelStatusEnabled || status === '1') {
    return t('account_team:audit_status_enabled');
  }
  if (status === ChannelStatusEnum.ChannelStatusDisabled || status === '2') {
    return t('account_team:audit_status_disabled');
  }
  return undefined;
};

const formatModelCreateSummary = (data: Record<string, unknown>, t: AuditTranslator): string => {
  const lines: string[] = [];
  const source = asNonEmptyString(data.source);
  if (source) {
    lines.push(
      t('account_team:audit_detail_model_source', { source: translateModelSource(source, t) })
    );
  }
  const channelName = asNonEmptyString(data.channelName);
  if (channelName) {
    lines.push(t('account_team:audit_detail_source_channel', { channelName }));
  }
  const model = asNonEmptyString(data.model);
  if (model) {
    lines.push(t('account_team:audit_detail_model_identifier', { model }));
  }
  const modelType = asNonEmptyString(data.modelType);
  if (modelType) {
    lines.push(
      t('account_team:audit_detail_model_type', { type: translateModelType(modelType, t) })
    );
  }
  const provider = asNonEmptyString(data.provider);
  if (provider) {
    lines.push(t('account_team:audit_detail_model_provider', { provider }));
  }
  const count = asPositiveInt(data.count);
  if (count && count > 1) {
    lines.push(t('account_team:audit_detail_model_count', { count }));
  }
  const channelCount = asPositiveInt(data.channelCount);
  if (channelCount) {
    lines.push(t('account_team:audit_detail_channel_count', { count: channelCount }));
  }
  return lines.length > 0 ? lines.join('\n') : '-';
};

const formatModelUpdateSummary = (data: Record<string, unknown>, t: AuditTranslator): string => {
  const lines: string[] = [];
  const oldModel = asNonEmptyString(data.oldModel);
  const newModel = asNonEmptyString(data.newModel);
  if (oldModel && newModel && oldModel !== newModel) {
    lines.push(t('account_team:audit_detail_model_identifier_change', { oldModel, newModel }));
  }
  const oldName = asNonEmptyString(data.oldName);
  const newName = asNonEmptyString(data.newName);
  if (oldName && newName && oldName !== newName) {
    lines.push(t('account_team:audit_detail_rename', { oldName, newName }));
  }
  const changedFields = asNonEmptyStringArray(data.changedFields);
  if (changedFields.length > 0) {
    const labels = Array.from(new Set(changedFields.map((field) => translateModelField(field, t))));
    lines.push(t('account_team:audit_detail_changed_fields', { fields: labels.join(', ') }));
  }
  const addedChannels = asNonEmptyStringArray(data.addedChannels);
  if (addedChannels.length > 0) {
    lines.push(
      t('account_team:audit_detail_model_added_channels', { channels: addedChannels.join(', ') })
    );
  }
  const removedChannels = asNonEmptyStringArray(data.removedChannels);
  if (removedChannels.length > 0) {
    lines.push(
      t('account_team:audit_detail_model_removed_channels', {
        channels: removedChannels.join(', ')
      })
    );
  }
  return lines.length > 0 ? lines.join('\n') : '-';
};

const formatModelStatusSummary = (data: Record<string, unknown>, t: AuditTranslator): string => {
  const lines: string[] = [];
  const isActive = asOptionalBoolean(data.isActive);
  if (isActive !== undefined) {
    lines.push(
      t('account_team:audit_detail_model_status', {
        status: isActive
          ? t('account_team:audit_status_enabled')
          : t('account_team:audit_status_disabled')
      })
    );
  }
  const count = asPositiveInt(data.count);
  if (count && count > 1) {
    lines.push(t('account_team:audit_detail_model_count', { count }));
  }
  return lines.length > 0 ? lines.join('\n') : '-';
};

const formatModelDeleteSummary = ({
  data,
  resources,
  t
}: {
  data: Record<string, unknown>;
  resources?: AuditListResourceType[];
  t: AuditTranslator;
}): string => {
  const fromMeta = asNonEmptyStringArray(data.modelIds);
  const fromResources = (resources ?? [])
    .map((item) => asNonEmptyString(item.id))
    .filter((id): id is string => Boolean(id));
  const ids = fromMeta.length > 0 ? fromMeta : fromResources;
  if (ids.length === 0) return '-';
  return ids.map((id) => t('account_team:audit_detail_model_id', { id })).join('\n');
};

const formatModelChannelCreateSummary = (
  data: Record<string, unknown>,
  t: AuditTranslator
): string => {
  const lines: string[] = [];
  const modelCount = asPositiveInt(data.modelCount);
  if (modelCount) {
    lines.push(t('account_team:audit_detail_model_count', { count: modelCount }));
  }
  const priority = asNonEmptyString(data.priority);
  if (priority) {
    lines.push(t('account_team:audit_detail_channel_priority', { priority }));
  }
  const statusLabel = translateChannelStatus(data.status, t);
  if (statusLabel) {
    lines.push(t('account_team:audit_detail_model_status', { status: statusLabel }));
  }
  return lines.length > 0 ? lines.join('\n') : '-';
};

const formatModelChannelUpdateSummary = (
  data: Record<string, unknown>,
  t: AuditTranslator
): string => {
  const lines: string[] = [];
  const oldName = asNonEmptyString(data.oldName);
  const newName = asNonEmptyString(data.newName);
  if (oldName && newName && oldName !== newName) {
    lines.push(t('account_team:audit_detail_channel_name_change', { oldName, newName }));
  }
  const changedFields = asNonEmptyStringArray(data.changedFields);
  if (changedFields.length > 0) {
    const labels = Array.from(
      new Set(changedFields.map((field) => translateChannelField(field, t)))
    );
    lines.push(t('account_team:audit_detail_changed_fields', { fields: labels.join(', ') }));
  }
  return lines.length > 0 ? lines.join('\n') : '-';
};

const formatModelChannelStatusSummary = (
  data: Record<string, unknown>,
  t: AuditTranslator
): string => {
  const lines: string[] = [];
  const statusLabel = translateChannelStatus(data.status, t);
  if (statusLabel) {
    lines.push(t('account_team:audit_detail_model_status', { status: statusLabel }));
  }
  const count = asPositiveInt(data.count);
  if (count && count > 1) {
    lines.push(t('account_team:audit_detail_channel_count', { count }));
  }
  return lines.length > 0 ? lines.join('\n') : '-';
};

const formatModelChannelDeleteSummary = ({
  data,
  resources,
  t
}: {
  data: Record<string, unknown>;
  resources?: AuditListResourceType[];
  t: AuditTranslator;
}): string => {
  const lines: string[] = [];
  const fromMeta = asNonEmptyStringArray(data.channelIds);
  const fromResources = (resources ?? [])
    .map((item) => asNonEmptyString(item.id))
    .filter((id): id is string => Boolean(id));
  const ids = fromMeta.length > 0 ? fromMeta : fromResources;
  ids.forEach((id) => {
    lines.push(t('account_team:audit_detail_channel_id', { id }));
  });
  const affectedModelCount = asPositiveInt(data.affectedModelCount);
  if (affectedModelCount) {
    lines.push(
      t('account_team:audit_detail_channel_affected_models', { count: affectedModelCount })
    );
  }
  return lines.length > 0 ? lines.join('\n') : '-';
};

/** 统一格式化系统与团队共用的模型/渠道双域审计详情；非双域模型事件返回 undefined。 */
export const formatSharedModelAuditSummary = ({
  event,
  data,
  resources,
  t
}: {
  event: string;
  data: Record<string, unknown>;
  resources?: AuditListResourceType[];
  t: AuditTranslator;
}): string | undefined => {
  switch (event) {
    case AuditEventEnum.CREATE_MODEL:
    case AdminAuditEventEnum.ADMIN_CREATE_MODEL:
      return formatModelCreateSummary(data, t);
    case AuditEventEnum.UPDATE_MODEL:
    case AdminAuditEventEnum.ADMIN_UPDATE_MODEL:
      return formatModelUpdateSummary(data, t);
    case AuditEventEnum.UPDATE_MODEL_STATUS:
    case AdminAuditEventEnum.ADMIN_UPDATE_MODEL_STATUS:
      return formatModelStatusSummary(data, t);
    case AuditEventEnum.UPDATE_MODEL_ORDER:
    case AdminAuditEventEnum.ADMIN_UPDATE_MODEL_ORDER:
      return '-';
    case AuditEventEnum.DELETE_MODEL:
    case AdminAuditEventEnum.ADMIN_DELETE_MODEL:
      return formatModelDeleteSummary({ data, resources, t });
    case AuditEventEnum.CREATE_MODEL_CHANNEL:
    case AdminAuditEventEnum.ADMIN_CREATE_MODEL_CHANNEL:
      return formatModelChannelCreateSummary(data, t);
    case AuditEventEnum.UPDATE_MODEL_CHANNEL:
    case AdminAuditEventEnum.ADMIN_UPDATE_MODEL_CHANNEL:
      return formatModelChannelUpdateSummary(data, t);
    case AuditEventEnum.UPDATE_MODEL_CHANNEL_STATUS:
    case AdminAuditEventEnum.ADMIN_UPDATE_MODEL_CHANNEL_STATUS:
      return formatModelChannelStatusSummary(data, t);
    case AuditEventEnum.DELETE_MODEL_CHANNEL:
    case AdminAuditEventEnum.ADMIN_DELETE_MODEL_CHANNEL:
      return formatModelChannelDeleteSummary({ data, resources, t });
    default:
      return undefined;
  }
};
