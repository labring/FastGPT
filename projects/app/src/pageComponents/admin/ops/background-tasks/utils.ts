import dayjs from 'dayjs';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import type {
  OpsEventLevel,
  OpsEventLevelRead,
  OpsEventTimeRange
} from '@fastgpt/global/common/opsEvent/type';
import {
  OpsQueueDomainValues,
  OpsQueueErrorCategoryValues,
  type OpsQueueDeliverySemantics,
  type OpsQueueDomain,
  type OpsQueueErrorCategory,
  type OpsQueueEventOperation,
  type OpsQueueJobState,
  type OpsQueueName,
  type OpsQueueRefType
} from '@fastgpt/global/common/opsQueue/constants';
import type {
  OpsQueueDeliverySemanticsRead,
  OpsQueueDomainRead,
  OpsQueueErrorCategoryRead,
  OpsQueueEventOperationRead,
  OpsQueueJobStateRead,
  OpsQueueNameRead,
  OpsQueueRefTypeRead
} from '@fastgpt/global/common/opsQueue/type';
import { formatTime2YMDHMS } from '@fastgpt/global/common/string/time';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { shadowLight } from '@fastgpt/web/styles/theme';
import type {
  AdminOpsQueueEventCategoryCount,
  AdminOpsQueueSummaryItem
} from '@fastgpt/global/openapi/admin/ops/queue';

export const TABULAR_NUMS_SX = { fontVariantNumeric: 'tabular-nums' } as const;
export const FOCUS_VISIBLE_SX = { outline: 'none', boxShadow: shadowLight } as const;
export const FAST_TRANSITION =
  'background-color 150ms cubic-bezier(0.22, 1, 0.36, 1), border-color 150ms cubic-bezier(0.22, 1, 0.36, 1), color 150ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 150ms cubic-bezier(0.22, 1, 0.36, 1), opacity 150ms cubic-bezier(0.22, 1, 0.36, 1)';

export type QueueStatusFilter = 'all' | 'failed' | 'waiting' | 'active' | 'delayed';
export type QueueDomainFilter = 'all' | OpsQueueDomain;
export type QueueLagLevel = 'normal' | 'warn' | 'error';
export type QueueRowSeverity = 'normal' | 'warn' | 'error';
export type QueueDrawerTab = OpsQueueJobState | 'schedulers' | 'events';

export const OPS_QUEUE_DOMAIN_LABEL_KEY_MAP = {
  dataset: i18nT('admin:ops_queue_domain_dataset'),
  workflow: i18nT('admin:ops_queue_domain_workflow'),
  cleanup: i18nT('admin:ops_queue_domain_cleanup'),
  ai_billing: i18nT('admin:ops_queue_domain_ai_billing'),
  notification: i18nT('admin:ops_queue_domain_notification')
} as const satisfies Record<OpsQueueDomain, string>;

export const OPS_QUEUE_NAME_LABEL_KEY_MAP = {
  datasetTraining: i18nT('admin:ops_queue_name_datasetTraining'),
  datasetSync: i18nT('admin:ops_queue_name_datasetSync'),
  datasetPermissionSync: i18nT('admin:ops_queue_name_datasetPermissionSync'),
  collectionUpdate: i18nT('admin:ops_queue_name_collectionUpdate'),
  datasetVectorIndex: i18nT('admin:ops_queue_name_datasetVectorIndex'),
  websiteSync: i18nT('admin:ops_queue_name_websiteSync'),
  workflowRealtime: i18nT('admin:ops_queue_name_workflowRealtime'),
  workflowAsync: i18nT('admin:ops_queue_name_workflowAsync'),
  s3FileDelete: i18nT('admin:ops_queue_name_s3FileDelete'),
  collectionDelete: i18nT('admin:ops_queue_name_collectionDelete'),
  datasetDelete: i18nT('admin:ops_queue_name_datasetDelete'),
  appDelete: i18nT('admin:ops_queue_name_appDelete'),
  agentSkillDelete: i18nT('admin:ops_queue_name_agentSkillDelete'),
  teamDelete: i18nT('admin:ops_queue_name_teamDelete'),
  teamMemberLeaveHandover: i18nT('admin:ops_queue_name_teamMemberLeaveHandover'),
  accountCancellation: i18nT('admin:ops_queue_name_accountCancellation'),
  agentSkillCreate: i18nT('admin:ops_queue_name_agentSkillCreate'),
  sandboxDiskCheck: i18nT('admin:ops_queue_name_sandboxDiskCheck'),
  modelIssueScan: i18nT('admin:ops_queue_name_modelIssueScan'),
  usageSettlement: i18nT('admin:ops_queue_name_usageSettlement'),
  evaluation: i18nT('admin:ops_queue_name_evaluation'),
  wechatPoll: i18nT('admin:ops_queue_name_wechatPoll'),
  wechatReply: i18nT('admin:ops_queue_name_wechatReply'),
  sendInform: i18nT('admin:ops_queue_name_sendInform'),
  modelDeprecationInform: i18nT('admin:ops_queue_name_modelDeprecationInform')
} as const satisfies Record<OpsQueueName, string>;

export const OPS_QUEUE_JOB_STATE_LABEL_KEY_MAP = {
  failed: i18nT('admin:ops_queue_state_failed'),
  waiting: i18nT('admin:ops_queue_state_waiting'),
  active: i18nT('admin:ops_queue_state_active'),
  delayed: i18nT('admin:ops_queue_state_delayed')
} as const satisfies Record<OpsQueueJobState, string>;

export const OPS_QUEUE_EVENT_LEVEL_LABEL_KEY_MAP = {
  error: i18nT('admin:ops_queue_event_level_error'),
  warn: i18nT('admin:ops_queue_event_level_warn')
} as const satisfies Record<OpsEventLevel, string>;

export const OPS_QUEUE_EVENT_OPERATION_LABEL_KEY_MAP = {
  job_failed: i18nT('admin:ops_queue_event_op_job_failed'),
  job_stalled: i18nT('admin:ops_queue_event_op_job_stalled'),
  worker_error: i18nT('admin:ops_queue_event_op_worker_error'),
  worker_closed: i18nT('admin:ops_queue_event_op_worker_closed'),
  worker_restart_failed: i18nT('admin:ops_queue_event_op_worker_restart_failed')
} as const satisfies Record<OpsQueueEventOperation, string>;

export const OPS_QUEUE_ERROR_CATEGORY_LABEL_KEY_MAP = {
  job_final_failed: i18nT('admin:ops_queue_event_cat_job_final_failed'),
  job_transient_failed: i18nT('admin:ops_queue_event_cat_job_transient_failed'),
  job_stalled: i18nT('admin:ops_queue_event_cat_job_stalled'),
  worker_disconnected: i18nT('admin:ops_queue_event_cat_worker_disconnected'),
  worker_error: i18nT('admin:ops_queue_event_cat_worker_error'),
  worker_restart_failed: i18nT('admin:ops_queue_event_cat_worker_restart_failed'),
  unknown: i18nT('admin:ops_queue_event_cat_unknown')
} as const satisfies Record<OpsQueueErrorCategory, string>;

export const OPS_QUEUE_REF_TYPE_LABEL_KEY_MAP = {
  dataset: i18nT('admin:ops_queue_ref_dataset'),
  collection: i18nT('admin:ops_queue_ref_collection'),
  app: i18nT('admin:ops_queue_ref_app'),
  skill: i18nT('admin:ops_queue_ref_skill'),
  team: i18nT('admin:ops_queue_ref_team'),
  user: i18nT('admin:ops_queue_ref_user'),
  workflow: i18nT('admin:ops_queue_ref_workflow'),
  outlink: i18nT('admin:ops_queue_ref_outlink'),
  sandbox: i18nT('admin:ops_queue_ref_sandbox'),
  evaluation: i18nT('admin:ops_queue_ref_evaluation'),
  inform: i18nT('admin:ops_queue_ref_inform')
} as const satisfies Record<OpsQueueRefType, string>;

export const OPS_QUEUE_EVENT_RANGE_LABEL_KEY_MAP = {
  '1h': i18nT('admin:ops_queue_event_range_1h'),
  '24h': i18nT('admin:ops_queue_event_range_24h'),
  '7d': i18nT('admin:ops_queue_event_range_7d')
} as const satisfies Record<OpsEventTimeRange, string>;

export const OPS_QUEUE_DELIVERY_LABEL_KEY_MAP = {
  at_most_once: i18nT('admin:ops_queue_delivery_at_most_once'),
  at_least_once: i18nT('admin:ops_queue_delivery_at_least_once')
} as const satisfies Record<OpsQueueDeliverySemantics, string>;

/** 单点收敛业务域文案键，未知跨版本域降级为「未知」。 */
export const getQueueDomainLabelKey = (domain: OpsQueueDomainRead): string =>
  domain === UNKNOWN_ENUM_VALUE
    ? i18nT('common:UnKnow')
    : (OPS_QUEUE_DOMAIN_LABEL_KEY_MAP[domain] ?? i18nT('common:UnKnow'));

/** 单点收敛队列显示名称文案键，未知跨版本队列名降级为「未知」。 */
export const getQueueNameLabelKey = (queueName: OpsQueueNameRead): string =>
  queueName === UNKNOWN_ENUM_VALUE
    ? i18nT('common:UnKnow')
    : (OPS_QUEUE_NAME_LABEL_KEY_MAP[queueName] ?? i18nT('common:UnKnow'));

/** 单点收敛任务状态文案键，未知跨版本状态降级为「未知」。 */
export const getQueueJobStateLabelKey = (state: OpsQueueJobStateRead): string =>
  state === UNKNOWN_ENUM_VALUE
    ? i18nT('common:UnKnow')
    : (OPS_QUEUE_JOB_STATE_LABEL_KEY_MAP[state] ?? i18nT('common:UnKnow'));

/** 单点收敛异常事件级别文案键，未知跨版本级别降级为「未知」。 */
export const getQueueEventLevelLabelKey = (level: OpsEventLevelRead): string =>
  level === UNKNOWN_ENUM_VALUE
    ? i18nT('common:UnKnow')
    : (OPS_QUEUE_EVENT_LEVEL_LABEL_KEY_MAP[level] ?? i18nT('common:UnKnow'));

/** 单点收敛异常操作类型文案键，未知跨版本操作降级为「未知」。 */
export const getQueueEventOperationLabelKey = (operation: OpsQueueEventOperationRead): string =>
  operation === UNKNOWN_ENUM_VALUE
    ? i18nT('common:UnKnow')
    : (OPS_QUEUE_EVENT_OPERATION_LABEL_KEY_MAP[operation] ?? i18nT('common:UnKnow'));

/** 单点收敛错误分类文案键，未知跨版本分类兜底为「其他异常」。 */
export const getQueueErrorCategoryLabelKey = (category: OpsQueueErrorCategoryRead): string =>
  OPS_QUEUE_ERROR_CATEGORY_LABEL_KEY_MAP[category] ??
  OPS_QUEUE_ERROR_CATEGORY_LABEL_KEY_MAP.unknown;

/** 单点收敛关联实体类型文案键，未知跨版本实体类型降级为「未知」。 */
export const getQueueRefTypeLabelKey = (refType: OpsQueueRefTypeRead): string =>
  refType === UNKNOWN_ENUM_VALUE
    ? i18nT('common:UnKnow')
    : (OPS_QUEUE_REF_TYPE_LABEL_KEY_MAP[refType] ?? i18nT('common:UnKnow'));

/** 单点收敛投递语义文案键，未知跨版本语义降级为「未知」。 */
export const getQueueDeliveryLabelKey = (semantics: OpsQueueDeliverySemanticsRead): string =>
  semantics === UNKNOWN_ENUM_VALUE
    ? i18nT('common:UnKnow')
    : (OPS_QUEUE_DELIVERY_LABEL_KEY_MAP[semantics] ?? i18nT('common:UnKnow'));

/** 将毫秒时长格式化为紧凑可读文本（ms / s / m s / h m），并守卫非法值与零值边界。 */
export function formatDurationMs(durationMs?: number | null): string {
  if (
    durationMs === undefined ||
    durationMs === null ||
    !Number.isFinite(durationMs) ||
    durationMs < 0
  ) {
    return '-';
  }
  if (durationMs < 1_000) {
    return `${Math.round(durationMs)} ms`;
  }
  if (durationMs < 59_950) {
    const seconds = durationMs / 1_000;
    const formatted = seconds
      .toFixed(seconds >= 10 ? 1 : 2)
      .replace(/(\.\d*?)0+$/, '$1')
      .replace(/\.$/, '');
    return `${formatted} s`;
  }
  const totalSeconds = Math.round(durationMs / 1_000);
  if (totalSeconds >= 3_600) {
    const hours = Math.floor(totalSeconds / 3_600);
    const remainMinutes = Math.floor((totalSeconds % 3_600) / 60);
    return remainMinutes > 0 ? `${hours}h ${remainMinutes}m` : `${hours}h`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const remainSeconds = totalSeconds % 60;
  return remainSeconds > 0 ? `${minutes}m ${remainSeconds}s` : `${minutes}m`;
}

/** 格式化排队等待时长；无等待或非正值统一显示为 `-`。 */
export function formatQueueWaitMs(waitingMs?: number | null): string {
  if (
    waitingMs === undefined ||
    waitingMs === null ||
    !Number.isFinite(waitingMs) ||
    waitingMs <= 0
  ) {
    return '-';
  }
  return formatDurationMs(waitingMs);
}

/** 将大计数压缩为紧凑展示（如 1250 -> 1.3k），保持顶栏与筛选计数宽度稳定。 */
export function formatCompactCount(count: number): string {
  if (!Number.isFinite(count) || count < 0) return '0';
  if (count >= 10_000) return `${(count / 1_000).toFixed(0)}k`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(count);
}

/** 格式化 ISO 时间为秒级完整时间文本。 */
export function formatDateTime(iso?: string | null): string {
  if (!iso) return '-';
  const parsed = dayjs(iso);
  return parsed.isValid() ? formatTime2YMDHMS(parsed.toDate()) : '-';
}

/** 格式化 ISO 时间为紧凑无年份秒级时间（MM-DD HH:mm:ss）。 */
export function formatShortDateTime(iso?: string | null): string {
  const full = formatDateTime(iso);
  return full.length > 5 ? full.slice(5) : full;
}

/** 格式化 ISO 时间为时分秒（HH:mm:ss），用于页头快照时间提示。 */
export function formatClockTime(iso?: string | null): string {
  const full = formatDateTime(iso);
  return full.length >= 8 && full !== '-' ? full.slice(-8) : full;
}

/** 将 ISO 时间格式化为简洁相对时间文本。 */
export function formatRelativeTime({
  iso,
  nowMs = Date.now(),
  t,
  emptyText = '-'
}: {
  iso?: string | null;
  nowMs?: number;
  t: (key: string, options?: Record<string, unknown>) => string;
  emptyText?: string;
}): string {
  const ts = iso ? Date.parse(iso) : Number.NaN;
  if (Number.isNaN(ts)) return emptyText;
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1_000));
  if (diffSec < 60) return t(i18nT('admin:ops_queue_time_just_now'));
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return t(i18nT('admin:ops_queue_time_minutes_ago'), { count: diffMin });
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return t(i18nT('admin:ops_queue_time_hours_ago'), { count: diffHour });
  return t(i18nT('admin:ops_queue_time_days_ago'), { count: Math.floor(diffHour / 24) });
}

/** 根据队列滞留告警阈值判定当前等待滞留级别。 */
export function getQueueLagLevel({
  oldestWaitingMs,
  lagWarnMs,
  lagErrorMs
}: Pick<AdminOpsQueueSummaryItem, 'oldestWaitingMs' | 'lagWarnMs' | 'lagErrorMs'>): QueueLagLevel {
  if (!Number.isFinite(oldestWaitingMs) || oldestWaitingMs <= 0) return 'normal';
  if (Number.isFinite(lagErrorMs) && lagErrorMs > 0 && oldestWaitingMs >= lagErrorMs) {
    return 'error';
  }
  if (Number.isFinite(lagWarnMs) && lagWarnMs > 0 && oldestWaitingMs >= lagWarnMs) {
    return 'warn';
  }
  return 'normal';
}

/**
 * 判定队列行左侧语义边线级别：
 * - `failed > 0` -> `error`（red.500）
 * - `isPaused` 或 `oldestWaitingMs >= lagWarnMs` -> `warn`（yellow.500）
 * - 其余保持静默中性（`normal`）
 */
export function getQueueRowSeverity(
  item: Pick<
    AdminOpsQueueSummaryItem,
    'counts' | 'isPaused' | 'oldestWaitingMs' | 'lagWarnMs' | 'lagErrorMs'
  >
): QueueRowSeverity {
  if (item.counts.failed > 0) return 'error';
  if (item.isPaused || getQueueLagLevel(item) !== 'normal') return 'warn';
  return 'normal';
}

/** 按状态、业务域与关键词筛选实时队列清单（不修改原数组）。 */
export function filterQueueSummaries({
  queues,
  statusFilter,
  domainFilter,
  keyword,
  getDisplayName
}: {
  queues: readonly AdminOpsQueueSummaryItem[];
  statusFilter: QueueStatusFilter;
  domainFilter: QueueDomainFilter;
  keyword: string;
  getDisplayName?: (queueName: OpsQueueNameRead) => string;
}): AdminOpsQueueSummaryItem[] {
  const normalizedKeyword = keyword.trim().toLowerCase();
  return queues.filter((item) => {
    if (domainFilter !== 'all' && item.domain !== domainFilter) return false;
    if (statusFilter === 'failed' && item.counts.failed <= 0) return false;
    if (
      statusFilter === 'waiting' &&
      item.counts.waiting <= 0 &&
      getQueueLagLevel(item) === 'normal'
    ) {
      return false;
    }
    if (statusFilter === 'active' && item.counts.active <= 0) return false;
    if (statusFilter === 'delayed' && item.counts.delayed <= 0) return false;

    if (!normalizedKeyword) return true;
    const rawName = item.queueName.toLowerCase();
    const displayName = (getDisplayName?.(item.queueName) ?? '').toLowerCase();
    return rawName.includes(normalizedKeyword) || displayName.includes(normalizedKeyword);
  });
}

/** 按 5 大业务域固定顺序分组，未知域归入末尾 `unknown` 组避免跨版本漏显。 */
export function groupQueueSummariesByDomain(
  queues: readonly AdminOpsQueueSummaryItem[]
): Array<{ domain: OpsQueueDomainRead; items: AdminOpsQueueSummaryItem[] }> {
  const groupMap = new Map<OpsQueueDomainRead, AdminOpsQueueSummaryItem[]>();
  for (const item of queues) {
    const existing = groupMap.get(item.domain);
    if (existing) {
      existing.push(item);
    } else {
      groupMap.set(item.domain, [item]);
    }
  }

  const orderedDomains: OpsQueueDomainRead[] = [...OpsQueueDomainValues];
  if (groupMap.has(UNKNOWN_ENUM_VALUE)) {
    orderedDomains.push(UNKNOWN_ENUM_VALUE);
  }
  return orderedDomains
    .map((domain) => ({ domain, items: groupMap.get(domain) ?? [] }))
    .filter((group) => group.items.length > 0);
}

/** 挑选点击队列行时默认打开的最有诊断价值的详情 Tab。 */
export function resolveDefaultQueueDrawerTab(
  item: Pick<AdminOpsQueueSummaryItem, 'counts' | 'schedulerCount'>
): QueueDrawerTab {
  if (item.counts.failed > 0) return 'failed';
  if (item.counts.waiting > 0) return 'waiting';
  if (item.counts.active > 0) return 'active';
  if (item.counts.delayed > 0) return 'delayed';
  if (item.schedulerCount > 0) return 'schedulers';
  return 'failed';
}

/** 将队列异常错误分类按计数降序排列，0 计数保持枚举顺序排在后方。 */
export function orderQueueErrorCategoriesByCount(
  summaryByCategory: readonly AdminOpsQueueEventCategoryCount[]
): Array<{ category: OpsQueueErrorCategory; count: number }> {
  const countMap = new Map<OpsQueueErrorCategory, number>();
  for (const entry of summaryByCategory) {
    countMap.set(entry.category, entry.count);
  }
  const ordered = OpsQueueErrorCategoryValues.map((category, index) => ({
    category,
    count: countMap.get(category) ?? 0,
    index
  }));
  ordered.sort((a, b) => {
    if (a.count !== b.count) return b.count - a.count;
    return a.index - b.index;
  });
  return ordered.map(({ category, count }) => ({ category, count }));
}

/** 计算水平分段条各段宽度百分比（全零返回全 0）。 */
export function getDistributionSegments(totals: {
  waiting: number;
  active: number;
  delayed: number;
  failed: number;
}): {
  total: number;
  waitingPct: number;
  activePct: number;
  delayedPct: number;
  failedPct: number;
} {
  const waiting = Math.max(0, totals.waiting);
  const active = Math.max(0, totals.active);
  const delayed = Math.max(0, totals.delayed);
  const failed = Math.max(0, totals.failed);
  const total = waiting + active + delayed + failed;
  if (total === 0) {
    return { total: 0, waitingPct: 0, activePct: 0, delayedPct: 0, failedPct: 0 };
  }
  return {
    total,
    waitingPct: (waiting / total) * 100,
    activePct: (active / total) * 100,
    delayedPct: (delayed / total) * 100,
    failedPct: (failed / total) * 100
  };
}
