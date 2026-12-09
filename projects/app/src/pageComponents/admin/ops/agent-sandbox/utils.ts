import dayjs from 'dayjs';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { formatTime2YMDHMS } from '@fastgpt/global/common/string/time';
import { shadowLight } from '@fastgpt/web/styles/theme';
import type { ColorSchemaType } from '@fastgpt/web/components/common/Tag';
import type {
  SandboxArchiveRun,
  SandboxInstanceStatusType,
  SandboxRemoteState,
  SandboxSourceType
} from '@fastgpt/global/core/ai/sandbox/type';
import type {
  AgentSandboxOpsActionType,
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

/** 格式化 ISO 时间为紧凑日期（同年 MM-DD，跨年 YYYY-MM-DD）。 */
export function formatShortDate(iso?: string | null, nowMs = Date.now()): string {
  if (!iso) return '-';
  const parsed = dayjs(iso);
  if (!parsed.isValid()) return '-';
  return parsed.format(parsed.year() === dayjs(nowMs).year() ? 'MM-DD' : 'YYYY-MM-DD');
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

export const getUsageColorScheme = (ratio: number): 'red' | 'orange' | 'blue' =>
  ratio >= 1 ? 'red' : ratio >= 0.8 ? 'orange' : 'blue';

export const getSandboxStatusColor = (status: SandboxInstanceStatusType): ColorSchemaType =>
  SANDBOX_STATUS_COLOR_MAP[status];

export const getRemoteStateColor = (state: SandboxRemoteState): ColorSchemaType =>
  REMOTE_STATE_COLOR_MAP[state];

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
