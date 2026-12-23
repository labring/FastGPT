import dayjs from 'dayjs';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { OPS_EVENT_TIME_RANGE_MS_MAP } from '@fastgpt/global/common/opsEvent/constants';
import type {
  OpsEventLevel,
  OpsEventLevelRead,
  OpsEventTimeRange
} from '@fastgpt/global/common/opsEvent/type';
import {
  isSandboxLifecycleControllable,
  SandboxErrorCategoryValues
} from '@fastgpt/global/core/ai/sandbox/constants';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { formatTime2YMDHMS } from '@fastgpt/global/common/string/time';
import { shadowLight } from '@fastgpt/web/styles/theme';
import type { ColorSchemaType } from '@fastgpt/web/components/common/Tag';
import type {
  OpenSandboxRuntimeRead,
  SandboxArchiveRun,
  SandboxErrorCategory,
  SandboxEventOperation,
  SandboxEventOperationRead,
  SandboxInstanceStatusRead,
  SandboxInstanceStatusType,
  SandboxOperationTypeRead,
  SandboxRemoteState,
  SandboxRemoteStateRead,
  SandboxSourceType,
  SandboxSourceTypeRead,
  SandboxStableStatusRead
} from '@fastgpt/global/core/ai/sandbox/type';
import type {
  AgentSandboxOpsActionType,
  AgentSandboxOpsEventCategoryCount,
  AgentSandboxOpsEventItem,
  AgentSandboxOpsInstanceItem,
  AgentSandboxOpsTopTeamItem
} from '@fastgpt/global/openapi/admin/ops/agentSandbox';

const BYTE_UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB'] as const;

export type SelectedSandboxTeam = Pick<AgentSandboxOpsTopTeamItem, 'teamId' | 'teamName'>;
export type SandboxOpsRowActionType = AgentSandboxOpsActionType | 'archive';

export type ArchiveRunWatch = {
  runId: string;
  scope: 'instance' | 'batch';
  sandboxId?: string;
  run: SandboxArchiveRun;
};

export type ArchiveRunTerminalToast = {
  status: 'success' | 'warning' | 'error';
  title: string;
  description?: string;
};

export const TABULAR_NUMS_SX = { fontVariantNumeric: 'tabular-nums' } as const;
export const FOCUS_VISIBLE_SX = { outline: 'none', boxShadow: shadowLight } as const;
export const FAST_TRANSITION =
  'background-color 150ms ease, border-color 150ms ease, color 150ms ease';
export const USAGE_BAR_COLOR_MAP = {
  blue: 'primary.500',
  orange: 'yellow.500',
  red: 'red.500'
} as const;

export const SANDBOX_STATUS_LABEL_KEY_MAP = {
  provisioning: i18nT('admin:ops_sandbox_status_provisioning'),
  running: i18nT('admin:ops_sandbox_status_running'),
  stopping: i18nT('admin:ops_sandbox_status_stopping'),
  stopped: i18nT('admin:ops_sandbox_status_stopped'),
  archiving: i18nT('admin:ops_sandbox_status_archiving'),
  archived: i18nT('admin:ops_sandbox_status_archived'),
  restoring: i18nT('admin:ops_sandbox_status_restoring'),
  deleting: i18nT('admin:ops_sandbox_status_deleting')
} as const satisfies Record<SandboxInstanceStatusType, string>;

export const SANDBOX_SOURCE_LABEL_KEY_MAP = {
  [ChatSourceTypeEnum.app]: i18nT('admin:ops_sandbox_source_app'),
  [ChatSourceTypeEnum.workflowBuilder]: i18nT('admin:ops_sandbox_source_workflow_builder'),
  [ChatSourceTypeEnum.skillEdit]: i18nT('admin:ops_sandbox_source_skill_edit')
} as const satisfies Record<SandboxSourceType, string>;

export const SANDBOX_EVENT_LEVEL_LABEL_KEY_MAP = {
  error: i18nT('admin:ops_sandbox_event_level_error'),
  warn: i18nT('admin:ops_sandbox_event_level_warn')
} as const satisfies Record<OpsEventLevel, string>;

export const SANDBOX_EVENT_OPERATION_LABEL_KEY_MAP = {
  provision: i18nT('admin:ops_sandbox_event_op_provision'),
  restore: i18nT('admin:ops_sandbox_event_op_restore'),
  archive: i18nT('admin:ops_sandbox_event_op_archive'),
  stop: i18nT('admin:ops_sandbox_event_op_stop'),
  delete: i18nT('admin:ops_sandbox_event_op_delete'),
  recover: i18nT('admin:ops_sandbox_event_op_recover'),
  reconcile: i18nT('admin:ops_sandbox_event_op_reconcile'),
  runtime: i18nT('admin:ops_sandbox_event_op_runtime'),
  self_heal: i18nT('admin:ops_sandbox_event_op_self_heal'),
  pvc_resize: i18nT('admin:ops_sandbox_event_op_pvc_resize'),
  admission: i18nT('admin:ops_sandbox_event_op_admission')
} as const satisfies Record<SandboxEventOperation, string>;

export const SANDBOX_ERROR_CATEGORY_LABEL_KEY_MAP = {
  pod_ready_timeout: i18nT('admin:ops_sandbox_event_cat_pod_ready_timeout'),
  volume_error: i18nT('admin:ops_sandbox_event_cat_volume_error'),
  provider_5xx: i18nT('admin:ops_sandbox_event_cat_provider_5xx'),
  provider_4xx: i18nT('admin:ops_sandbox_event_cat_provider_4xx'),
  provider_transport: i18nT('admin:ops_sandbox_event_cat_provider_transport'),
  container_unavailable: i18nT('admin:ops_sandbox_event_cat_container_unavailable'),
  archive_error: i18nT('admin:ops_sandbox_event_cat_archive_error'),
  quota_exceeded: i18nT('admin:ops_sandbox_event_cat_quota_exceeded'),
  lease_conflict: i18nT('admin:ops_sandbox_event_cat_lease_conflict'),
  disk_full: i18nT('admin:ops_sandbox_event_cat_disk_full'),
  orphan_reconciled: i18nT('admin:ops_sandbox_event_cat_orphan_reconciled'),
  unknown: i18nT('admin:ops_sandbox_event_cat_unknown')
} as const satisfies Record<SandboxErrorCategory, string>;

export const SANDBOX_EVENT_RANGE_LABEL_KEY_MAP = {
  '1h': i18nT('admin:ops_sandbox_event_range_1h'),
  '24h': i18nT('admin:ops_sandbox_event_range_24h'),
  '7d': i18nT('admin:ops_sandbox_event_range_7d')
} as const satisfies Record<OpsEventTimeRange, string>;

/** 单处收敛实例生命周期状态文案键，跨版本未知状态安全兜底为「未知」。 */
export const getSandboxStatusLabelKey = (
  status: SandboxInstanceStatusRead | SandboxStableStatusRead
): string =>
  status === UNKNOWN_ENUM_VALUE
    ? i18nT('common:UnKnow')
    : (SANDBOX_STATUS_LABEL_KEY_MAP[status] ?? i18nT('common:UnKnow'));

/** 单处收敛沙盒业务来源类型文案键，跨版本未知来源安全兜底为「未知」。 */
export const getSandboxSourceLabelKey = (sourceType: SandboxSourceTypeRead): string =>
  sourceType === UNKNOWN_ENUM_VALUE
    ? i18nT('common:UnKnow')
    : (SANDBOX_SOURCE_LABEL_KEY_MAP[sourceType] ?? i18nT('common:UnKnow'));

/** 单处收敛过渡态操作类型展示文本，跨版本未知操作类型回退为「未知」。 */
export const getSandboxOperationTypeLabel = (
  type: SandboxOperationTypeRead,
  t: (key: string) => string
): string => (type === UNKNOWN_ENUM_VALUE ? t(i18nT('common:UnKnow')) : type);

/** 单处收敛远端容器状态展示文本，跨版本未知远端状态回退为「未知」。 */
export const getRemoteStateLabel = (
  state: SandboxRemoteStateRead,
  t: (key: string) => string
): string => (state === UNKNOWN_ENUM_VALUE ? t(i18nT('common:UnKnow')) : state);

/** 单处收敛 OpenSandbox 底层容器运行时展示文本，避免跨版本未知运行时误标为 Docker。 */
export const getOpenSandboxRuntimeLabel = (
  runtime: OpenSandboxRuntimeRead,
  t: (key: string) => string
): string => {
  if (runtime === 'kubernetes') return 'Kubernetes';
  if (runtime === 'docker') return 'Docker';
  return t(i18nT('common:UnKnow'));
};

/** 单处收敛异常事件级别文案键，跨版本未知级别安全兜底为「未知」。 */
export const getSandboxEventLevelLabelKey = (level: OpsEventLevelRead): string =>
  level === UNKNOWN_ENUM_VALUE
    ? i18nT('common:UnKnow')
    : (SANDBOX_EVENT_LEVEL_LABEL_KEY_MAP[level] ?? i18nT('common:UnKnow'));

/** 单处收敛异常事件操作类型文案键，跨版本未知操作安全兜底为「未知」。 */
export const getSandboxEventOperationLabelKey = (operation: SandboxEventOperationRead): string =>
  operation === UNKNOWN_ENUM_VALUE
    ? i18nT('common:UnKnow')
    : (SANDBOX_EVENT_OPERATION_LABEL_KEY_MAP[operation] ?? i18nT('common:UnKnow'));

/** 单处收敛错误分类文案键，跨版本未知分类安全兜底为「其他异常」。 */
export const getSandboxErrorCategoryLabelKey = (category: SandboxErrorCategory): string =>
  SANDBOX_ERROR_CATEGORY_LABEL_KEY_MAP[category] ?? SANDBOX_ERROR_CATEGORY_LABEL_KEY_MAP.unknown;

const SANDBOX_STATUS_COLOR_MAP: Record<SandboxInstanceStatusType, ColorSchemaType> = {
  running: 'green',
  stopped: 'gray',
  archived: 'lightGray',
  provisioning: 'blue',
  restoring: 'blue',
  stopping: 'yellow',
  archiving: 'yellow',
  deleting: 'red'
};

const REMOTE_STATE_COLOR_MAP: Record<SandboxRemoteState, ColorSchemaType> = {
  Running: 'green',
  Starting: 'blue',
  Stopped: 'yellow',
  Deleting: 'red',
  Error: 'red',
  UnExist: 'gray'
};

/** 将字节数格式化为 IEC 二进制单位（与 K8s PVC / 容器 memoryMiB 口径一致），并处理四舍五入满 1024 进位。 */
export function formatBytes(bytes?: number | null): string {
  if (bytes === undefined || bytes === null || !Number.isFinite(bytes) || bytes < 0) return '-';
  if (bytes === 0) return '0 B';
  let unitIndex = Math.max(
    0,
    Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), BYTE_UNITS.length - 1)
  );
  const toFixedStr = (idx: number) => {
    const val = bytes / 1024 ** idx;
    return idx === 0 ? Math.round(val).toString() : val.toFixed(val >= 100 ? 0 : val >= 10 ? 1 : 2);
  };
  let formatted = toFixedStr(unitIndex);
  if (unitIndex < BYTE_UNITS.length - 1 && Number(formatted) >= 1024) {
    unitIndex += 1;
    formatted = toFixedStr(unitIndex);
  }
  return `${formatted} ${BYTE_UNITS[unitIndex]}`;
}

/** 将大计数压缩为紧凑展示（如 1250 -> 1.3k），避免状态 Tab 宽度失控。 */
export function formatCompactCount(count: number): string {
  if (!Number.isFinite(count) || count < 0) return '0';
  if (count >= 10_000) return `${(count / 1000).toFixed(0)}k`;
  if (count >= 1000) return `${(count / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(count);
}

/** 提取镜像用于表格与页头展示的简洁版本标识（优先取 tag，仅有 digest 时截断）。 */
export function formatShortImageTag(image?: string | null): string {
  const normalized = image?.trim();
  if (!normalized) return '-';
  const atIdx = normalized.indexOf('@');
  const nameAndTag = atIdx > -1 ? normalized.slice(0, atIdx) : normalized;
  const colonIdx = nameAndTag.lastIndexOf(':');
  if (colonIdx > nameAndTag.lastIndexOf('/')) {
    return nameAndTag.slice(colonIdx + 1);
  }
  if (atIdx > -1) {
    const digest = normalized.slice(atIdx + 1);
    return digest.length > 16 ? `${digest.slice(0, 16)}…` : digest;
  }
  return normalized.split('/').filter(Boolean).pop() || normalized;
}

/** 格式化 ISO 时间为统一秒级时间文本（含非法值守卫）。 */
export function formatDateTime(iso?: string | null): string {
  if (!iso) return '-';
  const parsed = dayjs(iso);
  return parsed.isValid() ? formatTime2YMDHMS(parsed.toDate()) : '-';
}

/** 格式化 ISO 时间为紧凑无年份秒级时间（MM-DD HH:mm:ss，非法值返回 `-`）。 */
export function formatShortDateTime(iso?: string | null): string {
  const full = formatDateTime(iso);
  return full.length > 5 ? full.slice(5) : full;
}

/** 将 ISO 时间格式化为简洁相对时长文案。 */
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
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return t(i18nT('admin:ops_sandbox_time_just_now'));
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return t(i18nT('admin:ops_sandbox_time_minutes_ago'), { count: diffMin });
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return t(i18nT('admin:ops_sandbox_time_hours_ago'), { count: diffHour });
  return t(i18nT('admin:ops_sandbox_time_days_ago'), { count: Math.floor(diffHour / 24) });
}

/** 计算距今已流逝分钟数（用于过渡态心跳超时耗时展示）。 */
export function getElapsedMinutes(iso?: string | null, nowMs = Date.now()): number | null {
  const ts = iso ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(ts) ? null : Math.max(1, Math.floor((nowMs - ts) / 60_000));
}

/** 将毫秒耗时格式化为易读紧凑文本（ms / s / m s），处理非法值与满 60s 进位。 */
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
  const minutes = Math.floor(totalSeconds / 60);
  const remainSeconds = totalSeconds % 60;
  return remainSeconds > 0 ? `${minutes}m ${remainSeconds}s` : `${minutes}m`;
}

export const getUsageColorScheme = (ratio: number): 'red' | 'orange' | 'blue' =>
  ratio >= 1 ? 'red' : ratio >= 0.8 ? 'orange' : 'blue';

export const getSandboxStatusColor = (status: SandboxInstanceStatusRead): ColorSchemaType =>
  status === UNKNOWN_ENUM_VALUE ? 'gray' : (SANDBOX_STATUS_COLOR_MAP[status] ?? 'gray');

export const getRemoteStateColor = (state: SandboxRemoteStateRead): ColorSchemaType =>
  state === UNKNOWN_ENUM_VALUE ? 'gray' : (REMOTE_STATE_COLOR_MAP[state] ?? 'gray');

/** 按共享生命周期可控判定返回实例允许的运维动作集合，供列表与详情抽屉共用单一事实源。 */
export const getSandboxOpsAllowedActions = (
  instance: Pick<AgentSandboxOpsInstanceItem, 'status' | 'sourceType' | 'operation'>
): { canStop: boolean; canArchive: boolean; canDelete: boolean } => {
  if (!isSandboxLifecycleControllable(instance)) {
    return { canStop: false, canArchive: false, canDelete: false };
  }
  return {
    canStop: instance.status === 'running',
    canArchive: instance.status === 'running' || instance.status === 'stopped',
    canDelete: true
  };
};

/** 仅在必要时放宽事件时间范围以覆盖目标事件时间，不收窄用户当前选择。 */
export function resolveEventsRangeForTimestamp({
  iso,
  currentRange,
  nowMs = Date.now()
}: {
  iso?: string | null;
  currentRange: OpsEventTimeRange;
  nowMs?: number;
}): OpsEventTimeRange {
  const ts = iso ? Date.parse(iso) : Number.NaN;
  if (Number.isNaN(ts)) return currentRange;
  const ageMs = Math.max(0, nowMs - ts);
  if (ageMs <= OPS_EVENT_TIME_RANGE_MS_MAP[currentRange]) return currentRange;
  if (ageMs <= OPS_EVENT_TIME_RANGE_MS_MAP['24h']) return '24h';
  return '7d';
}

/** 判断实例 operation.error 是否已被最新异常事件 message 覆盖，避免抽屉同屏重复渲染同一报错。 */
export function isOperationErrorCoveredByEvent(
  opError?: string | null,
  latestEventMessage?: string | null
): boolean {
  const normalizedOpError = opError?.trim();
  const normalizedEventMessage = latestEventMessage?.trim();
  if (!normalizedOpError || !normalizedEventMessage) return false;
  return (
    normalizedEventMessage.includes(normalizedOpError) ||
    normalizedOpError.includes(normalizedEventMessage)
  );
}

/** 判断事件详情是否需要额外渲染上游状态/错误码行（message 已包含 upstreamCode 时隐藏去重）。 */
export function shouldShowEventUpstream(
  event: Pick<AgentSandboxOpsEventItem, 'message' | 'upstreamStatus' | 'upstreamCode'>
): boolean {
  const hasUpstream = event.upstreamStatus !== undefined || Boolean(event.upstreamCode?.trim());
  if (!hasUpstream) return false;
  const normalizedCode = event.upstreamCode?.trim();
  if (normalizedCode && event.message?.includes(normalizedCode)) return false;
  return true;
}

/**
 * 将全部错误分类按当前汇总计数降序排列：有计数的排在前面（同计数按枚举顺序稳定排序），计数为 0 的排在后面。
 */
export function orderSandboxErrorCategoriesByCount(
  summaryByCategory: readonly AgentSandboxOpsEventCategoryCount[]
): Array<{ category: SandboxErrorCategory; count: number }> {
  const countMap = new Map<SandboxErrorCategory, number>();
  for (const item of summaryByCategory) {
    countMap.set(item.category, item.count);
  }
  const ordered = SandboxErrorCategoryValues.map((category, index) => ({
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

export const isNotFoundError = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === 404;

/** 根据服务端权威归档运行终态快照生成提示状态与文案，不从汇总计数猜测成败。 */
export function buildArchiveRunTerminalToast({
  scope,
  run,
  t
}: {
  scope: 'instance' | 'batch';
  run: SandboxArchiveRun;
  t: (key: string, options?: Record<string, unknown>) => string;
}): ArchiveRunTerminalToast {
  const description = run.reason ? { description: run.reason } : {};
  if (scope === 'instance') {
    if (run.failed > 0 || run.interrupted) {
      return {
        status: 'error',
        title: t(i18nT('admin:ops_sandbox_archive_instance_failed'), { reason: run.reason || '-' })
      };
    }
    if (run.skipped > 0 && run.succeeded === 0) {
      return {
        status: 'warning',
        title: t(i18nT('admin:ops_sandbox_action_skipped'), { reason: run.reason || '-' })
      };
    }
    return { status: 'success', title: t(i18nT('admin:ops_sandbox_action_archive_success')) };
  }

  if (run.interrupted) {
    return {
      status: run.succeeded > 0 ? 'warning' : 'error',
      title: t(i18nT('admin:ops_sandbox_batch_archive_interrupted'), {
        succeeded: run.succeeded,
        skipped: run.skipped,
        failed: run.failed
      }),
      ...description
    };
  }
  if (run.failed > 0) {
    return {
      status: run.succeeded > 0 ? 'warning' : 'error',
      title: t(i18nT('admin:ops_sandbox_batch_archive_finished_with_errors'), {
        succeeded: run.succeeded,
        skipped: run.skipped,
        failed: run.failed
      }),
      ...description
    };
  }
  if (run.succeeded === 0) {
    return {
      status: 'warning',
      title: t(i18nT('admin:ops_sandbox_batch_archive_skipped_only'), {
        skipped: run.skipped > 0 ? run.skipped : run.matchedCount
      }),
      ...description
    };
  }
  if (run.skipped > 0) {
    return {
      status: 'success',
      title: t(i18nT('admin:ops_sandbox_batch_archive_done_with_skipped'), {
        succeeded: run.succeeded,
        skipped: run.skipped
      }),
      ...description
    };
  }
  return { status: 'success', title: t(i18nT('admin:ops_sandbox_batch_archive_done')) };
}
