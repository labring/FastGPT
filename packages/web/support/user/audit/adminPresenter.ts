import { DEFAULT_TEAM_AVATAR, DEFAULT_USER_AVATAR } from '@fastgpt/global/common/system/constants';
import { formatTime2YMDHMS } from '@fastgpt/global/common/string/time';
import { AdminAuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { ModelDeprecationInformChannelEnum } from '@fastgpt/global/support/user/inform/constants';
import {
  AuditResourceTypeEnum,
  normalizeAuditListResources,
  type AuditListResourceType
} from '@fastgpt/global/support/user/audit/type';
import { adminAuditLogMap } from './constants';
import { formatSharedModelAuditSummary } from './modelAuditPresenter';
import {
  resolveAuditResourceAvatar,
  type AuditTranslator,
  type PresentedAuditResource
} from './presenter';

/** 这些管理员事件的主目标资源已在本次操作中被删除，展示为已删除态。 */
const ADMIN_DELETE_TARGET_EVENTS = new Set<string>([
  AdminAuditEventEnum.ADMIN_DELETE_USER,
  AdminAuditEventEnum.ADMIN_DELETE_APP_TEMPLATE,
  AdminAuditEventEnum.ADMIN_DELETE_TEMPLATE_TYPE,
  AdminAuditEventEnum.ADMIN_DELETE_PLUGIN,
  AdminAuditEventEnum.ADMIN_DELETE_PLUGIN_GROUP,
  AdminAuditEventEnum.ADMIN_DELETE_MODEL,
  AdminAuditEventEnum.ADMIN_DELETE_MODEL_CHANNEL
]);

const USER_EVENTS = new Set<string>([
  AdminAuditEventEnum.ADMIN_ADD_USER,
  AdminAuditEventEnum.ADMIN_UPDATE_USER,
  AdminAuditEventEnum.ADMIN_DELETE_USER
]);

const APP_TEMPLATE_EVENTS = new Set<string>([
  AdminAuditEventEnum.ADMIN_CREATE_APP_TEMPLATE,
  AdminAuditEventEnum.ADMIN_UPDATE_APP_TEMPLATE,
  AdminAuditEventEnum.ADMIN_DELETE_APP_TEMPLATE
]);

const TEMPLATE_TYPE_EVENTS = new Set<string>([
  AdminAuditEventEnum.ADMIN_SAVE_TEMPLATE_TYPE,
  AdminAuditEventEnum.ADMIN_DELETE_TEMPLATE_TYPE
]);

const PLUGIN_EVENTS = new Set<string>([
  AdminAuditEventEnum.ADMIN_CREATE_PLUGIN,
  AdminAuditEventEnum.ADMIN_UPDATE_PLUGIN,
  AdminAuditEventEnum.ADMIN_DELETE_PLUGIN,
  AdminAuditEventEnum.ADMIN_ENABLE_MODERATION_PLUGIN,
  AdminAuditEventEnum.ADMIN_DISABLE_MODERATION_PLUGIN,
  AdminAuditEventEnum.ADMIN_INSTALL_MODERATION_PLUGIN,
  AdminAuditEventEnum.ADMIN_UNINSTALL_MODERATION_PLUGIN,
  AdminAuditEventEnum.ADMIN_UPDATE_MODERATION_PLUGIN_CONFIG
]);

const PLUGIN_GROUP_EVENTS = new Set<string>([
  AdminAuditEventEnum.ADMIN_CREATE_PLUGIN_GROUP,
  AdminAuditEventEnum.ADMIN_UPDATE_PLUGIN_GROUP,
  AdminAuditEventEnum.ADMIN_DELETE_PLUGIN_GROUP
]);

const asNonEmptyString = (value: unknown): string | undefined => {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
};

const formatOptionalDate = (
  value: unknown,
  formatTime: (time: Date) => string
): string | undefined => {
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? formatTime(value) : undefined;
  }
  const str = asNonEmptyString(value);
  if (!str) return undefined;
  const parsed = new Date(str);
  return Number.isFinite(parsed.getTime()) ? formatTime(parsed) : str;
};

const translateUserStatus = (status: string, t: AuditTranslator): string => {
  switch (status) {
    case 'active':
      return t('admin:user_status_active');
    case 'inactive':
      return t('admin:user_status_inactive');
    case 'forbidden':
      return t('admin:user_status_forbidden');
    default:
      return status;
  }
};

const translateInformLevel = (level: string, t: AuditTranslator): string => {
  switch (level) {
    case 'common':
    case 'account_team:inform_level_common':
      return t('account_team:inform_level_common');
    case 'important':
    case 'account_team:inform_level_important':
      return t('account_team:inform_level_important');
    case 'emergency':
    case 'account_team:inform_level_emergency':
      return t('account_team:inform_level_emergency');
    default:
      return level;
  }
};

const translatePlanType = (planType: string, t: AuditTranslator): string => {
  switch (planType) {
    case 'standard':
      return t('admin:plan_subscription');
    case 'extraDatasetSize':
      return t('admin:dataset_storage_expansion');
    case 'extraPoints':
      return t('admin:ai_points_package');
    default:
      return planType;
  }
};

const translatePlanLevel = (planLevel: string, t: AuditTranslator): string => {
  switch (planLevel) {
    case 'free':
      return t('admin:free_edition');
    case 'basic':
      return t('admin:basic_edition');
    case 'advanced':
      return t('admin:advanced_edition');
    case 'custom':
      return t('admin:custom');
    case 'experience':
      return t('admin:trial');
    case 'team':
      return t('admin:team_edition');
    case 'enterprise':
      return t('admin:enterprise_edition');
    default:
      return planLevel;
  }
};

const translateConfigDomain = (domain: string, t: AuditTranslator): string => {
  switch (domain) {
    case 'site':
      return t('admin:menu_setting_site');
    case 'auth':
      return t('admin:menu_setting_auth');
    case 'security':
      return t('admin:menu_setting_security');
    case 'feature':
      return t('admin:menu_setting_feature');
    case 'commercial':
      return t('admin:page_title_pay');
    case 'resource':
    case 'performance':
      return t('admin:menu_setting_limits');
    case 'vector':
      return t('admin:vector_index_parameters');
    case 'storage':
      return t('admin:menu_setting_storage');
    case 'providers':
      return t('admin:menu_setting_providers');
    case 'subservice':
      return t('admin:menu_subservices');
    case 'subPlans':
      return t('admin:subscription_plans');
    default:
      return domain;
  }
};

const translateDefaultModelSlot = (slot: string, t: AuditTranslator): string => {
  switch (slot) {
    case 'llm':
      return t('account_team:audit_default_model_slot_llm');
    case 'embedding':
      return t('account_team:audit_default_model_slot_embedding');
    case 'tts':
      return t('account_team:audit_default_model_slot_tts');
    case 'stt':
      return t('account_team:audit_default_model_slot_stt');
    case 'rerank':
      return t('account_team:audit_default_model_slot_rerank');
    case 'datasetTextLLM':
      return t('account_team:audit_default_model_slot_datasetTextLLM');
    case 'datasetImageLLM':
      return t('account_team:audit_default_model_slot_datasetImageLLM');
    case 'chatTitleLLM':
      return t('account_team:audit_default_model_slot_chatTitleLLM');
    default:
      return slot;
  }
};

const translateDeprecationChannel = (channel: string, t: AuditTranslator): string => {
  switch (channel) {
    case ModelDeprecationInformChannelEnum.inApp:
      return t('account_team:audit_deprecation_channel_in_app');
    case ModelDeprecationInformChannelEnum.sms:
      return t('account_team:audit_deprecation_channel_sms');
    case ModelDeprecationInformChannelEnum.email:
      return t('account_team:audit_deprecation_channel_email');
    default:
      return channel;
  }
};

const pickAdminFallbackResourceName = (
  event: string,
  metadata?: Record<string, unknown>
): string | undefined => {
  if (!metadata) return undefined;
  if (event === AdminAuditEventEnum.ADMIN_UPDATE_USER) {
    return asNonEmptyString(metadata.newUserName) ?? asNonEmptyString(metadata.userName);
  }
  if (USER_EVENTS.has(event)) {
    return asNonEmptyString(metadata.userName);
  }
  if (event === AdminAuditEventEnum.ADMIN_UPDATE_TEAM) {
    return asNonEmptyString(metadata.newTeamName) ?? asNonEmptyString(metadata.teamName);
  }
  if (event === AdminAuditEventEnum.ADMIN_SWITCH_TEAM) {
    return asNonEmptyString(metadata.targetTeamName) ?? asNonEmptyString(metadata.targetTeamId);
  }
  if (
    event === AdminAuditEventEnum.ADMIN_ADD_PLAN ||
    event === AdminAuditEventEnum.ADMIN_UPDATE_PLAN
  ) {
    return asNonEmptyString(metadata.teamName) ?? asNonEmptyString(metadata.teamId);
  }
  if (event === AdminAuditEventEnum.ADMIN_FINISH_INVOICE) {
    return asNonEmptyString(metadata.teamName);
  }
  if (APP_TEMPLATE_EVENTS.has(event)) {
    return asNonEmptyString(metadata.templateName);
  }
  if (TEMPLATE_TYPE_EVENTS.has(event)) {
    return asNonEmptyString(metadata.typeName);
  }
  if (PLUGIN_EVENTS.has(event)) {
    return asNonEmptyString(metadata.pluginName);
  }
  if (PLUGIN_GROUP_EVENTS.has(event)) {
    return asNonEmptyString(metadata.groupName);
  }
  return undefined;
};

/** 历史管理员日志缺少 resources 字段时，从 metadata 降级提取只读资源项，兼容全部历史记录。 */
const buildLegacyAdminResources = ({
  event,
  metadata
}: {
  event: string;
  metadata?: Record<string, unknown>;
}): PresentedAuditResource[] => {
  if (!metadata) return [];

  const deleted = ADMIN_DELETE_TARGET_EVENTS.has(event);
  const createResource = ({
    keyPrefix,
    name,
    avatar,
    type
  }: {
    keyPrefix: string;
    name?: string;
    avatar?: string;
    type?: AuditResourceTypeEnum;
  }): PresentedAuditResource[] => {
    if (!name) return [];
    return [
      {
        key: `admin:${keyPrefix}:${name}`,
        ...(type ? { type } : {}),
        name,
        ...(avatar ? { avatar } : {}),
        ...(deleted ? { deleted: true } : {})
      }
    ];
  };

  if (USER_EVENTS.has(event)) {
    return createResource({
      keyPrefix: 'user',
      name: pickAdminFallbackResourceName(event, metadata),
      avatar: DEFAULT_USER_AVATAR
    });
  }

  if (
    event === AdminAuditEventEnum.ADMIN_UPDATE_TEAM ||
    event === AdminAuditEventEnum.ADMIN_SWITCH_TEAM ||
    event === AdminAuditEventEnum.ADMIN_ADD_PLAN ||
    event === AdminAuditEventEnum.ADMIN_UPDATE_PLAN ||
    event === AdminAuditEventEnum.ADMIN_FINISH_INVOICE
  ) {
    const teamAvatar =
      event === AdminAuditEventEnum.ADMIN_SWITCH_TEAM
        ? asNonEmptyString(metadata.targetTeamAvatar)
        : asNonEmptyString(metadata.teamAvatar);
    return createResource({
      keyPrefix: 'team',
      type: AuditResourceTypeEnum.team,
      name: pickAdminFallbackResourceName(event, metadata),
      avatar: teamAvatar || DEFAULT_TEAM_AVATAR
    });
  }

  if (APP_TEMPLATE_EVENTS.has(event)) {
    return createResource({
      keyPrefix: 'appTemplate',
      name: asNonEmptyString(metadata.templateName),
      avatar: 'core/app/type/simpleFill'
    });
  }

  if (TEMPLATE_TYPE_EVENTS.has(event)) {
    return createResource({
      keyPrefix: 'templateType',
      name: asNonEmptyString(metadata.typeName),
      avatar: 'common/folderFill'
    });
  }

  if (PLUGIN_EVENTS.has(event)) {
    return createResource({
      keyPrefix: 'plugin',
      name: asNonEmptyString(metadata.pluginName),
      avatar: 'core/app/type/pluginFill'
    });
  }

  if (PLUGIN_GROUP_EVENTS.has(event)) {
    return createResource({
      keyPrefix: 'pluginGroup',
      name: asNonEmptyString(metadata.groupName),
      avatar: 'common/folderFill'
    });
  }

  return [];
};

/** 统一解析管理员审计资源列展示模型，供页面表格与 XLSX 导出复用；管理端无单条资源详情深链，故不输出 href。 */
export const resolveAdminAuditResources = ({
  event,
  resources,
  metadata
}: {
  event: AdminAuditEventEnum | string;
  resources?: unknown;
  metadata?: Record<string, unknown>;
}): PresentedAuditResource[] => {
  const normalized = normalizeAuditListResources(resources);
  if (normalized && normalized.length > 0) {
    const fallbackName =
      normalized.length === 1 ? pickAdminFallbackResourceName(event, metadata) : undefined;
    const forceDeleted = ADMIN_DELETE_TARGET_EVENTS.has(event);

    return normalized.map((rawItem, index) => {
      const item: AuditListResourceType = {
        ...rawItem,
        ...(forceDeleted ? { deleted: true } : {})
      };
      const resolvedName = asNonEmptyString(item.name) ?? fallbackName;
      const nameMissing = !resolvedName;
      const name = resolvedName ?? (item.deleted ? '-' : item.id ? item.id.slice(-8) : '-');

      return {
        key: `${item.type}:${item.id ?? name}:${index}`,
        type: item.type,
        name,
        avatar: resolveAuditResourceAvatar({ ...item, name }),
        ...(item.deleted ? { deleted: true } : {}),
        ...(nameMissing ? { nameMissing: true } : {})
      };
    });
  }

  return buildLegacyAdminResources({ event, metadata });
};

/**
 * 渲染结构化管理员审计详情列：只展示实际变更内容或补充上下文，无额外信息时统一返回 `-`。
 * 页面表格与 XLSX 导出共用同一套规则。
 */
export const formatAdminAuditSummary = ({
  event,
  resources,
  metadata,
  t,
  formatTime = formatTime2YMDHMS
}: {
  event: AdminAuditEventEnum | string;
  resources?: unknown;
  metadata?: Record<string, unknown>;
  t: AuditTranslator;
  formatTime?: (time: Date) => string;
}): string => {
  const config = Object.hasOwn(adminAuditLogMap, event)
    ? adminAuditLogMap[event as AdminAuditEventEnum]
    : undefined;
  if (!config) {
    return metadata && Object.keys(metadata).length > 0 ? JSON.stringify(metadata) : '-';
  }

  const normalizedResources = normalizeAuditListResources(resources);
  if ((!metadata || Object.keys(metadata).length === 0) && !normalizedResources?.length) {
    return '-';
  }
  const data = metadata ?? {};

  switch (event) {
    case AdminAuditEventEnum.ADMIN_LOGIN: {
      const lines: string[] = [];
      const ip = asNonEmptyString(data.ip);
      const region = asNonEmptyString(data.region);
      if (ip) lines.push(t('account_team:audit_detail_login_ip', { ip }));
      if (region) lines.push(t('account_team:audit_detail_login_region', { region }));
      return lines.length > 0 ? lines.join('\n') : '-';
    }

    case AdminAuditEventEnum.ADMIN_EXPORT_AUDIT_LOGS: {
      const dateStart = formatOptionalDate(data.dateStart, formatTime) ?? '-';
      const dateEnd = formatOptionalDate(data.dateEnd, formatTime) ?? '-';
      const tmbIds =
        data.tmbIds === 'all' ? t('common:All') : (asNonEmptyString(data.tmbIds) ?? '-');
      const events =
        data.events === 'all' ? t('common:All') : (asNonEmptyString(data.events) ?? '-');
      const total = asNonEmptyString(data.total) ?? '-';
      return t('account_team:audit_detail_export_audit_logs', {
        dateStart,
        dateEnd,
        tmbIds,
        events,
        total
      });
    }

    case AdminAuditEventEnum.ADMIN_ADD_USER: {
      const memberName = asNonEmptyString(data.memberName);
      return memberName ? t('account_team:audit_detail_member_name', { memberName }) : '-';
    }

    case AdminAuditEventEnum.ADMIN_UPDATE_USER: {
      const lines: string[] = [];
      const oldUserName = asNonEmptyString(data.oldUserName);
      const newUserName = asNonEmptyString(data.newUserName);
      if (oldUserName && newUserName && oldUserName !== newUserName) {
        lines.push(
          t('account_team:audit_detail_username_change', {
            oldUserName,
            newUserName
          })
        );
      }
      const oldStatus = asNonEmptyString(data.oldStatus);
      const newStatus = asNonEmptyString(data.newStatus);
      if (oldStatus && newStatus && oldStatus !== newStatus) {
        lines.push(
          t('account_team:audit_detail_status_change', {
            oldStatus: translateUserStatus(oldStatus, t),
            newStatus: translateUserStatus(newStatus, t)
          })
        );
      }
      if (data.passwordReset === 'true' || data.passwordReset === true) {
        lines.push(t('account_team:audit_detail_password_reset'));
      }
      return lines.length > 0 ? lines.join('\n') : '-';
    }

    case AdminAuditEventEnum.ADMIN_DELETE_USER: {
      const lines: string[] = [];
      const userId = asNonEmptyString(data.userId);
      if (userId) {
        lines.push(t('account_team:audit_detail_user_id', { id: userId }));
      }
      const scheduledCancelAt = formatOptionalDate(data.scheduledCancelAt, formatTime);
      if (scheduledCancelAt) {
        lines.push(t('account_team:audit_detail_scheduled_cancel_at', { time: scheduledCancelAt }));
      }
      return lines.length > 0 ? lines.join('\n') : '-';
    }

    case AdminAuditEventEnum.ADMIN_UPDATE_TEAM: {
      const lines: string[] = [];
      const teamName = asNonEmptyString(data.teamName);
      const newTeamName = asNonEmptyString(data.newTeamName);
      if (teamName && newTeamName && teamName !== newTeamName) {
        lines.push(
          t('account_team:audit_detail_team_name_change', {
            oldName: teamName,
            newName: newTeamName
          })
        );
      }
      const newBalance = asNonEmptyString(data.newBalance);
      if (newBalance) {
        lines.push(t('account_team:audit_detail_team_balance', { balance: newBalance }));
      }
      return lines.length > 0 ? lines.join('\n') : '-';
    }

    case AdminAuditEventEnum.ADMIN_SWITCH_TEAM: {
      const lines: string[] = [];
      const sourceTeam =
        asNonEmptyString(data.sourceTeamName) ?? asNonEmptyString(data.sourceTeamId);
      if (sourceTeam) {
        lines.push(t('account_team:audit_detail_source_team', { team: sourceTeam }));
      }
      const ip = asNonEmptyString(data.ip);
      if (ip) {
        lines.push(t('account_team:audit_detail_login_ip', { ip }));
      }
      const region = asNonEmptyString(data.region);
      if (region) {
        lines.push(t('account_team:audit_detail_login_region', { region }));
      }
      return lines.length > 0 ? lines.join('\n') : '-';
    }

    case AdminAuditEventEnum.ADMIN_ADD_PLAN:
    case AdminAuditEventEnum.ADMIN_UPDATE_PLAN: {
      const lines: string[] = [];
      const planType = asNonEmptyString(data.planType);
      if (planType) {
        lines.push(
          t('account_team:audit_detail_plan_type', { type: translatePlanType(planType, t) })
        );
      }
      const planLevel = asNonEmptyString(data.planLevel);
      if (planLevel) {
        lines.push(
          t('account_team:audit_detail_plan_level', { level: translatePlanLevel(planLevel, t) })
        );
      }
      const startTime = formatOptionalDate(data.startTime, formatTime);
      const expiredTime = formatOptionalDate(data.expiredTime, formatTime);
      if (startTime && expiredTime) {
        lines.push(t('account_team:audit_detail_plan_validity', { startTime, expiredTime }));
      }
      if (lines.length > 0) return lines.join('\n');

      // 历史套餐日志只有 teamId：当资源列已解析出团队名时，详情展示团队 ID 供排查；未查到名称时资源列已退回 teamId，避免重复。
      const teamId = asNonEmptyString(data.teamId);
      const hasResolvedTeamName = Boolean(
        asNonEmptyString(data.teamName) ?? asNonEmptyString(normalizedResources?.[0]?.name)
      );
      return teamId && hasResolvedTeamName
        ? t('account_team:audit_detail_team_id', { id: teamId })
        : '-';
    }

    case AdminAuditEventEnum.ADMIN_FINISH_INVOICE: {
      const lines: string[] = [];
      const companyName = asNonEmptyString(data.companyName);
      if (companyName) {
        lines.push(t('account_team:audit_detail_invoice_company', { companyName }));
      }
      const amount = asNonEmptyString(data.amount);
      if (amount) {
        lines.push(t('account_team:audit_detail_invoice_amount', { amount }));
      }
      return lines.length > 0 ? lines.join('\n') : '-';
    }

    case AdminAuditEventEnum.ADMIN_START_SYSTEM_MIGRATION:
    case AdminAuditEventEnum.ADMIN_RETRY_SYSTEM_MIGRATION:
      return asNonEmptyString(data.migrationId) ?? '-';
    case AdminAuditEventEnum.ADMIN_UPDATE_SYSTEM_CONFIG: {
      const rawDomains = Array.isArray(data.domains)
        ? data.domains
            .map((item) => asNonEmptyString(item))
            .filter((item): item is string => Boolean(item))
        : [];
      if (rawDomains.length === 0) return '-';
      const labels = Array.from(
        new Set(rawDomains.map((domain) => translateConfigDomain(domain, t)))
      );
      return t('account_team:audit_detail_config_domains', { domains: labels.join(', ') });
    }

    case AdminAuditEventEnum.ADMIN_UPDATE_EXTERNAL_DATASET_ORDER: {
      const pluginIds = Array.isArray(data.pluginIds)
        ? data.pluginIds
            .map((item) => asNonEmptyString(item))
            .filter((item): item is string => Boolean(item))
        : [];
      return pluginIds.length > 0
        ? t('account_team:audit_detail_external_dataset_order', {
            plugins: pluginIds.join(', ')
          })
        : '-';
    }

    case AdminAuditEventEnum.ADMIN_DELETE_APP_TEMPLATE: {
      const templateId = asNonEmptyString(data.templateId);
      return templateId ? t('account_team:audit_detail_template_id', { id: templateId }) : '-';
    }

    case AdminAuditEventEnum.ADMIN_DELETE_TEMPLATE_TYPE: {
      const typeId = asNonEmptyString(data.typeId);
      return typeId ? t('account_team:audit_detail_template_type_id', { id: typeId }) : '-';
    }

    case AdminAuditEventEnum.ADMIN_SEND_SYSTEM_INFORM: {
      const lines: string[] = [];
      const informTitle = asNonEmptyString(data.informTitle);
      if (informTitle) {
        lines.push(t('account_team:audit_detail_inform_title', { title: informTitle }));
      }
      const level = asNonEmptyString(data.level);
      if (level) {
        lines.push(
          t('account_team:audit_detail_inform_level', { level: translateInformLevel(level, t) })
        );
      }
      return lines.length > 0 ? lines.join('\n') : '-';
    }

    case AdminAuditEventEnum.ADMIN_UPDATE_SYSTEM_MODAL:
    case AdminAuditEventEnum.ADMIN_UPDATE_ACTIVITY_AD:
    case AdminAuditEventEnum.ADMIN_UPDATE_OPERATIONAL_AD: {
      const lines: string[] = [];
      if (data.action === 'clear') {
        lines.push(t('account_team:audit_detail_action_cleared'));
      }
      const link = asNonEmptyString(data.link);
      if (link) {
        lines.push(t('account_team:audit_detail_redirect_link', { link }));
      }
      return lines.length > 0 ? lines.join('\n') : '-';
    }

    case AdminAuditEventEnum.ADMIN_UPDATE_DEFAULT_MODEL: {
      const changes = Array.isArray(data.changes) ? data.changes : [];
      const lines = changes.flatMap((entry) => {
        if (!entry || typeof entry !== 'object') return [];
        const record = entry as Record<string, unknown>;
        const slot = asNonEmptyString(record.slot);
        if (!slot) return [];
        const oldModel =
          asNonEmptyString(record.oldName) ?? t('account_team:audit_default_model_unset');
        const newModel =
          asNonEmptyString(record.newName) ?? t('account_team:audit_default_model_unset');
        return [
          t('account_team:audit_detail_default_model_change', {
            slot: translateDefaultModelSlot(slot, t),
            oldModel,
            newModel
          })
        ];
      });
      return lines.length > 0 ? lines.join('\n') : '-';
    }

    case AdminAuditEventEnum.ADMIN_IMPORT_MODELS_JSON: {
      const lines: string[] = [];
      const total = typeof data.totalCount === 'number' ? data.totalCount : undefined;
      const created = typeof data.createdCount === 'number' ? data.createdCount : undefined;
      const updated = typeof data.updatedCount === 'number' ? data.updatedCount : undefined;
      const removed = typeof data.removedCount === 'number' ? data.removedCount : undefined;
      if (
        total !== undefined &&
        created !== undefined &&
        updated !== undefined &&
        removed !== undefined
      ) {
        lines.push(
          t('account_team:audit_detail_model_import_summary', {
            total,
            created,
            updated,
            removed
          })
        );
      }
      if (typeof data.renamedCount === 'number' && data.renamedCount > 0) {
        lines.push(
          t('account_team:audit_detail_model_import_renamed', { count: data.renamedCount })
        );
      }
      return lines.length > 0 ? lines.join('\n') : '-';
    }

    case AdminAuditEventEnum.ADMIN_UPDATE_MODEL_STATUS_CONFIG: {
      const lines: string[] = [];
      if (typeof data.enabled === 'boolean') {
        lines.push(
          t('account_team:audit_detail_probe_enabled', {
            status: data.enabled
              ? t('account_team:audit_status_enabled')
              : t('account_team:audit_status_disabled')
          })
        );
      }
      if (typeof data.intervalMinutes === 'number' && Number.isFinite(data.intervalMinutes)) {
        lines.push(
          t('account_team:audit_detail_probe_interval', { interval: data.intervalMinutes })
        );
      }
      if (data.webhookUrlAction === 'updated' || data.webhookUrlAction === 'cleared') {
        lines.push(
          t('account_team:audit_detail_probe_webhook_url', {
            action:
              data.webhookUrlAction === 'cleared'
                ? t('account_team:audit_action_cleared')
                : t('account_team:audit_action_updated')
          })
        );
      }
      if (data.webhookTokenAction === 'updated' || data.webhookTokenAction === 'cleared') {
        lines.push(
          t('account_team:audit_detail_probe_webhook_token', {
            action:
              data.webhookTokenAction === 'cleared'
                ? t('account_team:audit_action_cleared')
                : t('account_team:audit_action_updated')
          })
        );
      }
      return lines.length > 0 ? lines.join('\n') : '-';
    }

    case AdminAuditEventEnum.ADMIN_CREATE_MODEL_DEPRECATION_INFORM:
    case AdminAuditEventEnum.ADMIN_TERMINATE_MODEL_DEPRECATION_INFORM:
    case AdminAuditEventEnum.ADMIN_RETRY_MODEL_DEPRECATION_INFORM:
    case AdminAuditEventEnum.ADMIN_RECOVER_MODEL_DEPRECATION_INFORM: {
      const lines: string[] = [];
      const campaignId = asNonEmptyString(data.campaignId);
      if (campaignId) {
        lines.push(t('account_team:audit_detail_deprecation_plan_id', { id: campaignId }));
      }
      if (event === AdminAuditEventEnum.ADMIN_CREATE_MODEL_DEPRECATION_INFORM) {
        const plannedAt = formatOptionalDate(data.plannedDeprecationAt, formatTime);
        if (plannedAt) {
          lines.push(t('account_team:audit_detail_deprecation_planned_at', { time: plannedAt }));
        }
        if (Array.isArray(data.channels)) {
          const channelLabels = data.channels
            .map((item) => asNonEmptyString(item))
            .filter((item): item is string => Boolean(item))
            .map((channel) => translateDeprecationChannel(channel, t));
          if (channelLabels.length > 0) {
            lines.push(
              t('account_team:audit_detail_deprecation_channels', {
                channels: channelLabels.join(', ')
              })
            );
          }
        }
      } else if (
        event === AdminAuditEventEnum.ADMIN_TERMINATE_MODEL_DEPRECATION_INFORM &&
        typeof data.terminatedCount === 'number' &&
        typeof data.skippedCount === 'number'
      ) {
        lines.push(
          t('account_team:audit_detail_deprecation_terminate_result', {
            terminatedCount: data.terminatedCount,
            skippedCount: data.skippedCount
          })
        );
      } else if (
        event === AdminAuditEventEnum.ADMIN_RETRY_MODEL_DEPRECATION_INFORM &&
        typeof data.sourceRunIndex === 'number' &&
        typeof data.runIndex === 'number'
      ) {
        lines.push(
          t('account_team:audit_detail_deprecation_retry_round', {
            sourceRound: data.sourceRunIndex + 1,
            round: data.runIndex + 1
          })
        );
      } else if (
        event === AdminAuditEventEnum.ADMIN_RECOVER_MODEL_DEPRECATION_INFORM &&
        typeof data.runIndex === 'number'
      ) {
        lines.push(
          t('account_team:audit_detail_deprecation_run_index', { round: data.runIndex + 1 })
        );
      }
      return lines.length > 0 ? lines.join('\n') : '-';
    }

    case AdminAuditEventEnum.ADMIN_UPDATE_MODEL_PRESETS: {
      const lines: string[] = [];
      if (data.source === 'marketplace' || data.source === 'upload') {
        lines.push(
          t('account_team:audit_detail_model_preset_source', {
            source:
              data.source === 'marketplace'
                ? t('account_team:audit_model_preset_source_marketplace')
                : t('account_team:audit_model_preset_source_upload')
          })
        );
      }
      if (Array.isArray(data.updatedProviders)) {
        const providers = data.updatedProviders
          .map((item) => asNonEmptyString(item))
          .filter((item): item is string => Boolean(item));
        if (providers.length > 0) {
          const preview =
            providers.length > 5
              ? `${providers.slice(0, 5).join(', ')} (+${providers.length - 5})`
              : providers.join(', ');
          lines.push(
            t('account_team:audit_detail_model_preset_providers', {
              count: providers.length,
              providers: preview
            })
          );
        }
      }
      if (
        typeof data.providerCount === 'number' &&
        Number.isFinite(data.providerCount) &&
        typeof data.modelCount === 'number' &&
        Number.isFinite(data.modelCount)
      ) {
        lines.push(
          t('account_team:audit_detail_model_preset_totals', {
            providerCount: data.providerCount,
            modelCount: data.modelCount
          })
        );
      }
      return lines.length > 0 ? lines.join('\n') : '-';
    }

    default:
      return (
        formatSharedModelAuditSummary({
          event,
          data,
          resources: normalizedResources,
          t
        }) ?? '-'
      );
  }
};
