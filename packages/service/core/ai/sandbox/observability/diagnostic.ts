/**
 * Agent Sandbox 统一错误诊断与分类提取层。
 *
 * 沿 cause 链收敛所有业务准入错误（SandboxErrEnum 511000-511005）、磁盘满、Pod 就绪超时、
 * 容器不可用、Volume Manager、归档及 OpenSandbox 控制面/传输层异常，并统一执行凭据与命令/rawBody 脱敏。
 */
import { SandboxApiException, SandboxReadyTimeoutException } from '@alibaba-group/opensandbox';
import { SandboxErrEnum } from '@fastgpt/global/common/error/code/sandbox';
import { isUserConfigError, UserError } from '@fastgpt/global/common/error/utils';
import type { SandboxErrorCategory } from '@fastgpt/global/core/ai/sandbox/type';
import { getAgentSandboxSecrets } from '../config';
import {
  CommandExecutionError,
  ConnectionError,
  getSafeReason,
  isConfirmedSandboxUnavailableError,
  isSandboxDiskFullError,
  isTransientTransportError,
  iterCauseChain,
  SandboxOutcomeUnknownError
} from '../infrastructure/opensandbox/errors';
import { VolumeManagerError } from '../infrastructure/volume/service';
import { sanitizeSandboxError } from '../utils';

export type SandboxDiagnosticStage =
  | 'ensure_volume'
  | 'provider_ensure'
  | 'archive_upload'
  | 'archive_restore'
  | 'provider_delete'
  | 'volume_delete'
  | 'pvc_resize';

export type SandboxAdmissionReason = 'system_quota' | 'team_quota' | 'lease_timeout' | 'disk_quota';

export type SandboxErrorDiagnostic = {
  errorCategory: SandboxErrorCategory;
  upstreamStatus?: number;
  upstreamCode?: string;
  message: string;
  shouldIgnoreEvent: boolean;
};

const VOLUME_STAGES = new Set<SandboxDiagnosticStage>([
  'ensure_volume',
  'volume_delete',
  'pvc_resize'
]);
const ARCHIVE_STAGES = new Set<SandboxDiagnosticStage>(['archive_upload', 'archive_restore']);

/** 安全读取沙盒敏感配置凭据（配置未初始化时降级返回空列表），供诊断与事件模块共用。 */
export const safeGetAgentSandboxSecrets = (): ReadonlyArray<string | undefined> => {
  try {
    return getAgentSandboxSecrets();
  } catch {
    return [];
  }
};

const isVolumeManagerError = (node: unknown): node is VolumeManagerError =>
  node instanceof VolumeManagerError;

const isValidHttpStatus = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599;

const readHttpStatusFromNode = (node: object): number | undefined => {
  if (node instanceof SandboxApiException) {
    return isValidHttpStatus(node.statusCode) ? node.statusCode : undefined;
  }
  if (isVolumeManagerError(node)) {
    return isValidHttpStatus(node.statusCode) ? node.statusCode : undefined;
  }
  if ('statusCode' in node && isValidHttpStatus(node.statusCode)) {
    return node.statusCode;
  }
  if ('status' in node && isValidHttpStatus(node.status)) {
    return node.status;
  }
  if (
    '$metadata' in node &&
    typeof node.$metadata === 'object' &&
    node.$metadata !== null &&
    'httpStatusCode' in node.$metadata &&
    isValidHttpStatus(node.$metadata.httpStatusCode)
  ) {
    return node.$metadata.httpStatusCode;
  }
  return undefined;
};

const formatApiException = (ex: SandboxApiException): string => {
  const tagParts: string[] = [];
  if (isValidHttpStatus(ex.statusCode)) {
    tagParts.push(String(ex.statusCode));
  }
  const code = typeof ex.error?.code === 'string' ? ex.error.code.trim() : '';
  if (code) {
    tagParts.push(code);
  }
  const rawBodyTrimmed = typeof ex.rawBody === 'string' ? ex.rawBody.trim() : '';
  const errorMessage = typeof ex.error?.message === 'string' ? ex.error.message.trim() : '';
  // 严禁回显 rawBody；若上游构造器把整段 rawBody 直接塞进 error.message，则丢弃详情仅保留状态码与错误码。
  const safeDetail =
    errorMessage && (!rawBodyTrimmed || errorMessage !== rawBodyTrimmed) ? errorMessage : '';
  const tag = tagParts.length > 0 ? `[${tagParts.join(' ')}]` : '';
  if (tag && safeDetail) return `${tag} ${safeDetail}`;
  return tag || safeDetail || 'Sandbox API request failed';
};

const formatCauseNodeMessage = (node: object): string | undefined => {
  if (node instanceof CommandExecutionError) {
    // CommandExecutionError.message 内嵌原始 command，严禁读取。
    return undefined;
  }
  if (node instanceof SandboxOutcomeUnknownError) {
    return node.reason.trim() || undefined;
  }
  if (node instanceof SandboxApiException) {
    return formatApiException(node);
  }
  if (node instanceof UserError) {
    const display =
      typeof node.displayMessage === 'string' ? node.displayMessage.trim() : undefined;
    return display || node.message.trim() || undefined;
  }
  if (node instanceof Error) {
    return node.message.trim() || undefined;
  }
  if ('message' in node && typeof node.message === 'string') {
    return node.message.trim() || undefined;
  }
  return undefined;
};

const appendUniqueMessageSegment = (segments: string[], segment: string | undefined) => {
  const trimmed = segment?.trim();
  if (!trimmed) return;
  if (segments.some((existing) => existing === trimmed || existing.includes(trimmed))) {
    return;
  }
  segments.push(trimmed);
};

const matchSandboxUserError = (
  userError: UserError
): Pick<SandboxErrorDiagnostic, 'errorCategory' | 'shouldIgnoreEvent'> => {
  switch (userError.message) {
    case SandboxErrEnum.agentSandboxPermissionDenied:
      // 511000 属于正常套餐或管理员开关权限拦截，不写入异常事件表。
      return {
        errorCategory: 'unknown',
        shouldIgnoreEvent: true
      };
    case SandboxErrEnum.agentSandboxInitializing:
      return {
        errorCategory: 'lease_conflict',
        shouldIgnoreEvent: false
      };
    case SandboxErrEnum.agentSandboxLimitReached:
    case SandboxErrEnum.agentSandboxTeamLimitReached:
      return {
        errorCategory: 'quota_exceeded',
        shouldIgnoreEvent: false
      };
    case SandboxErrEnum.agentSandboxDiskQuotaExceeded:
      return {
        errorCategory: 'disk_full',
        shouldIgnoreEvent: false
      };
    default:
      return {
        errorCategory: 'unknown',
        shouldIgnoreEvent: true
      };
  }
};

/**
 * 统一从任意沙盒异常及其 `cause` 链提取结构化诊断分类、上游状态码与脱敏摘要。
 */
export function extractSandboxErrorDiagnostic(
  error: unknown,
  options?: {
    stage?: SandboxDiagnosticStage;
    secrets?: ReadonlyArray<string | undefined>;
  }
): SandboxErrorDiagnostic {
  const stage = options?.stage;
  const secrets = options?.secrets ?? safeGetAgentSandboxSecrets();

  let matchedUserError: UserError | undefined;
  let hasPodReadyTimeout = false;
  let hasVolumeManagerError = false;
  let hasTransportError = false;
  let upstreamStatus: number | undefined;
  let upstreamCode: string | undefined;

  const messageSegments: string[] = [];

  for (const node of iterCauseChain(error)) {
    if (!matchedUserError && node instanceof UserError) {
      matchedUserError = node;
    }

    if (
      node instanceof SandboxReadyTimeoutException ||
      (node instanceof SandboxApiException && node.error?.code === 'KUBERNETES::POD_READY_TIMEOUT')
    ) {
      hasPodReadyTimeout = true;
    }

    if (isVolumeManagerError(node)) {
      hasVolumeManagerError = true;
    }

    if (node instanceof ConnectionError || isTransientTransportError(node)) {
      hasTransportError = true;
    }

    if (upstreamStatus === undefined) {
      upstreamStatus = readHttpStatusFromNode(node);
    }

    if (upstreamCode === undefined && node instanceof SandboxApiException) {
      const apiCode = typeof node.error?.code === 'string' ? node.error.code.trim() : '';
      if (apiCode) {
        upstreamCode = apiCode;
      }
    }

    appendUniqueMessageSegment(messageSegments, formatCauseNodeMessage(node));
  }

  const combinedRaw =
    messageSegments.length > 0
      ? messageSegments.join(': ')
      : error instanceof CommandExecutionError
        ? getSafeReason(error, 'Command execution failed')
        : error;

  const message = sanitizeSandboxError({
    error: combinedRaw,
    secrets,
    fallback: 'Unknown sandbox error'
  });

  // 1. 优先匹配显式业务 UserError 与 SandboxErrEnum（511000-511005）。
  if (matchedUserError) {
    return {
      ...matchSandboxUserError(matchedUserError),
      ...(upstreamStatus !== undefined ? { upstreamStatus } : {}),
      ...(upstreamCode !== undefined ? { upstreamCode } : {}),
      message
    };
  }
  if (isUserConfigError(error)) {
    return {
      errorCategory: 'unknown',
      shouldIgnoreEvent: true,
      ...(upstreamStatus !== undefined ? { upstreamStatus } : {}),
      ...(upstreamCode !== undefined ? { upstreamCode } : {}),
      message
    };
  }

  // 2. 按权威优先级判定系统错误分类：disk_full > pod_ready_timeout > container_unavailable > 阶段专属 > provider > unknown。
  const errorCategory: SandboxErrorCategory = (() => {
    if (isSandboxDiskFullError(error)) {
      return 'disk_full';
    }
    if (hasPodReadyTimeout) {
      return 'pod_ready_timeout';
    }
    if (isConfirmedSandboxUnavailableError(error)) {
      return 'container_unavailable';
    }
    if (hasVolumeManagerError || (stage !== undefined && VOLUME_STAGES.has(stage))) {
      return 'volume_error';
    }
    if (stage !== undefined && ARCHIVE_STAGES.has(stage)) {
      return 'archive_error';
    }
    if (upstreamStatus !== undefined && upstreamStatus >= 500 && upstreamStatus < 600) {
      return 'provider_5xx';
    }
    if (upstreamStatus !== undefined && upstreamStatus >= 400 && upstreamStatus < 500) {
      return 'provider_4xx';
    }
    if (hasTransportError) {
      return 'provider_transport';
    }
    return 'unknown';
  })();

  return {
    errorCategory,
    ...(upstreamStatus !== undefined ? { upstreamStatus } : {}),
    ...(upstreamCode !== undefined ? { upstreamCode } : {}),
    message,
    shouldIgnoreEvent: false
  };
}
