/**
 * Agent Sandbox 统一结构化日志与异常事件持久化（`agent_sandbox_events`，`datasource: 'log'`）。
 *
 * - 统一收口全部 8 条 SigNoz 稳定 `body.__log_message` 与脱敏字段，绝不透传裸 `CommandExecutionError` 或 `rawBody`；
 * - 硬失败、`self_heal` 与孤儿 GC 命中 100% 实时非阻塞直写；高频准入拦截 `warn` 在 100% 精确记录 OTel Metrics 后，
 *   对日志与落库执行极简 60s 进程内去重（有界 Map，无定时器/无退出冲刷/无尾事件补偿）；
 * - 全部 DB 写入外包 `try/catch` Fail-open，绝不阻断沙盒主链路。
 */
import { injectRepo } from '@fastgpt/dal/db/container';
import { SandboxEventRepoToken } from '@fastgpt/dal/db/repos/sandboxEvent/repo';
import type { CreateSandboxEventWriteInput } from '@fastgpt/dal/db/repos/sandboxEvent/repo.type';
import type { SandboxInstanceDTO } from '@fastgpt/dal/db/repos/sandboxInstance/repo.type';
import { isSandboxSourceType } from '@fastgpt/global/common/chat/source';
import { GIB_BYTES, MIB_BYTES } from '@fastgpt/global/core/ai/sandbox/constants';
import type {
  SandboxErrorCategory,
  SandboxEventLevel,
  SandboxEventOperation,
  SandboxSourceType
} from '@fastgpt/global/core/ai/sandbox/type';
import { getLogger, LogCategories } from '../../../../common/logger';
import { getTraceLogContext } from '../../../../common/tracing/client';
import { getSessionVolumeClaimName } from '../infrastructure/volume/service';
import { sanitizeSandboxError } from '../utils';
import {
  extractSandboxErrorDiagnostic,
  safeGetAgentSandboxSecrets,
  type SandboxAdmissionReason,
  type SandboxDiagnosticStage,
  type SandboxErrorDiagnostic
} from './diagnostic';
import {
  getSandboxRuntimeLabel,
  recordSandboxAdmissionRejection,
  recordSandboxOrphanReconciled,
  type SandboxOrphanResource
} from './metrics';

export const SANDBOX_LOG_MESSAGES = {
  lifecycleOperationFailed: 'Sandbox lifecycle operation failed',
  lifecycleRecoveryFailed: 'Sandbox lifecycle recovery failed',
  runtimeFailed: 'Sandbox runtime failed',
  runtimeSelfHealed: 'Sandbox runtime self-healed',
  admissionRejected: 'Sandbox admission rejected',
  orphanReconciled: 'Sandbox orphan reconciled',
  orphanReconciliationFailed: 'Sandbox orphan reconciliation failed',
  pvcResizeFailed: 'Sandbox PVC resize failed'
} as const;

export type SandboxEventIdentityContext = {
  sandboxId?: string;
  instanceId?: string;
  claimName?: string;
  sourceType?: string;
  sourceId?: string;
  teamId?: string;
  userId?: string;
};

const logger = getLogger(LogCategories.MODULE.AI.SANDBOX);

const ADMISSION_DEDUP_WINDOW_MS = 60_000;
const ADMISSION_DEDUP_MAX_KEYS = 1000;
const admissionDedupMap = new Map<string, number>();

/** 追踪已在生命周期边界完成日志与事件落库的异常，防止外层恢复/编排 catch 二次重复上报。 */
const recordedSandboxErrors = new WeakSet<object>();

/** 追踪已计入准入拒绝的异常实例（如嵌套租约外层 `assertValid()` 重抛的同一 `RedisLeaseLostError`），防止 Counter 双计。 */
const recordedAdmissionErrors = new WeakSet<object>();

export const markSandboxErrorRecorded = (error: unknown): void => {
  if (typeof error === 'object' && error !== null) {
    recordedSandboxErrors.add(error);
  }
};

export const isSandboxErrorRecorded = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && recordedSandboxErrors.has(error);

const toNonEmptyString = (value?: string | null): string | undefined => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
};

const toValidSourceType = (value?: string): SandboxSourceType | undefined =>
  value && isSandboxSourceType(value) ? value : undefined;

const toSafeDurationMs = (value?: number): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;

const toSafeStages = (stages?: Record<string, number>): Record<string, number> | undefined => {
  if (!stages) return undefined;
  const cleaned: Record<string, number> = {};
  for (const [key, rawMs] of Object.entries(stages)) {
    if (
      !key ||
      key.startsWith('$') ||
      key.includes('.') ||
      key === '__proto__' ||
      key === 'constructor' ||
      key === 'prototype'
    ) {
      continue;
    }
    if (typeof rawMs === 'number' && Number.isFinite(rawMs) && rawMs >= 0) {
      cleaned[key] = Math.round(rawMs);
    }
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
};

const sanitizeText = (text: string): string =>
  sanitizeSandboxError({
    error: text,
    secrets: safeGetAgentSandboxSecrets(),
    fallback: 'Unknown sandbox error'
  });

const extractResourceContext = (
  resource?: Partial<
    Pick<
      SandboxInstanceDTO,
      'sandboxId' | 'instanceId' | 'storage' | 'sourceType' | 'sourceId' | 'teamId' | 'userId'
    >
  >
): SandboxEventIdentityContext => {
  if (!resource) return {};
  return {
    sandboxId: resource.sandboxId,
    instanceId: resource.instanceId,
    claimName: getSessionVolumeClaimName(resource.storage),
    sourceType: resource.sourceType,
    sourceId: resource.sourceId,
    teamId: resource.teamId,
    userId: resource.userId
  };
};

/** 极简 60s 进程内准入去重：首条放行，60s 内同 key 跳过，达上限时清理过期条目并按 FIFO 淘汰。 */
const shouldEmitAdmissionSample = (key: string, nowMs = Date.now()): boolean => {
  const lastMs = admissionDedupMap.get(key);
  if (lastMs !== undefined && nowMs - lastMs < ADMISSION_DEDUP_WINDOW_MS) {
    return false;
  }

  if (lastMs === undefined && admissionDedupMap.size >= ADMISSION_DEDUP_MAX_KEYS) {
    for (const [existingKey, existingMs] of admissionDedupMap) {
      if (nowMs - existingMs >= ADMISSION_DEDUP_WINDOW_MS) {
        admissionDedupMap.delete(existingKey);
      }
    }
    if (admissionDedupMap.size >= ADMISSION_DEDUP_MAX_KEYS) {
      const oldestKey = admissionDedupMap.keys().next().value;
      if (oldestKey !== undefined) {
        admissionDedupMap.delete(oldestKey);
      }
    }
  }

  // 刷新插入顺序，保持近似 FIFO 淘汰。
  admissionDedupMap.delete(key);
  admissionDedupMap.set(key, nowMs);
  return true;
};

/** 非阻塞写入 `agent_sandbox_events`；DB 故障或无伴生 Mongo 仅打 `warn` Fail-open，绝不影响主链路。 */
const persistSandboxEvent = (data: CreateSandboxEventWriteInput): void => {
  const handleFailure = (dbError: unknown) => {
    logger.warn('Failed to persist sandbox observability event', {
      operation: data.operation,
      errorCategory: data.errorCategory,
      sandboxId: data.sandboxId,
      error: sanitizeSandboxError({ error: dbError, secrets: safeGetAgentSandboxSecrets() })
    });
  };

  try {
    const repo = injectRepo(SandboxEventRepoToken);
    void Promise.resolve()
      .then(() => repo.create({ data }))
      .catch(handleFailure);
  } catch (dbError) {
    handleFailure(dbError);
  }
};

const buildEventWriteInput = (params: {
  level: SandboxEventLevel;
  operation: SandboxEventOperation;
  errorCategory: SandboxErrorCategory;
  message: string;
  phase?: string;
  previousStatus?: string;
  upstreamStatus?: number;
  upstreamCode?: string;
  context?: SandboxEventIdentityContext;
  durationMs?: number;
  stages?: Record<string, number>;
}): CreateSandboxEventWriteInput => {
  const ctx = params.context;
  const traceId = toNonEmptyString(getTraceLogContext()?.traceId);
  const phase = toNonEmptyString(params.phase);
  const previousStatus = toNonEmptyString(params.previousStatus);
  const upstreamCode = toNonEmptyString(params.upstreamCode);
  const sandboxId = toNonEmptyString(ctx?.sandboxId);
  const instanceId = toNonEmptyString(ctx?.instanceId);
  const claimName = toNonEmptyString(ctx?.claimName);
  const sourceType = toValidSourceType(ctx?.sourceType);
  const sourceId = toNonEmptyString(ctx?.sourceId);
  const teamId = toNonEmptyString(ctx?.teamId);
  const userId = toNonEmptyString(ctx?.userId);
  const durationMs = toSafeDurationMs(params.durationMs);
  const stages = toSafeStages(params.stages);
  const upstreamStatus =
    typeof params.upstreamStatus === 'number' &&
    Number.isInteger(params.upstreamStatus) &&
    params.upstreamStatus >= 0
      ? params.upstreamStatus
      : undefined;

  return {
    level: params.level,
    operation: params.operation,
    errorCategory: params.errorCategory,
    message: sanitizeText(params.message),
    ...(phase !== undefined ? { phase } : {}),
    ...(previousStatus !== undefined ? { previousStatus } : {}),
    ...(upstreamStatus !== undefined ? { upstreamStatus } : {}),
    ...(upstreamCode !== undefined ? { upstreamCode } : {}),
    ...(sandboxId !== undefined ? { sandboxId } : {}),
    ...(instanceId !== undefined ? { instanceId } : {}),
    ...(claimName !== undefined ? { claimName } : {}),
    ...(sourceType !== undefined ? { sourceType } : {}),
    ...(sourceId !== undefined ? { sourceId } : {}),
    ...(teamId !== undefined ? { teamId } : {}),
    ...(userId !== undefined ? { userId } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(stages !== undefined ? { stages } : {}),
    ...(traceId !== undefined ? { traceId } : {})
  };
};

const emitSandboxEvent = (params: {
  logMessage: string;
  level: SandboxEventLevel;
  operation: SandboxEventOperation;
  errorCategory: SandboxErrorCategory;
  message: string;
  phase?: string;
  previousStatus?: string;
  upstreamStatus?: number;
  upstreamCode?: string;
  context?: SandboxEventIdentityContext;
  durationMs?: number;
  stages?: Record<string, number>;
  extraLogFields?: Record<string, unknown>;
  sourceError?: unknown;
}): void => {
  const data = buildEventWriteInput(params);
  const runtime = getSandboxRuntimeLabel();

  const logPayload: Record<string, unknown> = {
    operation: data.operation,
    errorCategory: data.errorCategory,
    runtime,
    ...(data.phase !== undefined ? { phase: data.phase } : {}),
    ...(data.previousStatus !== undefined ? { previousStatus: data.previousStatus } : {}),
    ...(data.upstreamStatus !== undefined ? { upstreamStatus: data.upstreamStatus } : {}),
    ...(data.upstreamCode !== undefined ? { upstreamCode: data.upstreamCode } : {}),
    ...(data.sandboxId !== undefined ? { sandboxId: data.sandboxId } : {}),
    ...(data.instanceId !== undefined ? { instanceId: data.instanceId } : {}),
    ...(data.claimName !== undefined ? { claimName: data.claimName } : {}),
    ...(data.sourceType !== undefined ? { sourceType: data.sourceType } : {}),
    ...(data.sourceId !== undefined ? { sourceId: data.sourceId } : {}),
    ...(data.teamId !== undefined ? { teamId: data.teamId } : {}),
    ...(data.userId !== undefined ? { userId: data.userId } : {}),
    ...(data.durationMs !== undefined ? { durationMs: data.durationMs } : {}),
    ...(data.stages !== undefined ? { stages: data.stages } : {}),
    ...(data.traceId !== undefined ? { traceId: data.traceId } : {}),
    ...params.extraLogFields,
    error: data.message
  };

  if (params.level === 'warn') {
    logger.warn(params.logMessage, logPayload);
  } else {
    logger.error(params.logMessage, logPayload);
  }

  if (params.sourceError !== undefined) {
    markSandboxErrorRecorded(params.sourceError);
  }

  persistSandboxEvent(data);
};

/** 记录主生命周期（provision / restore / archive / stop / delete）硬失败。 */
export const recordSandboxLifecycleOperationFailed = (params: {
  operation: SandboxEventOperation;
  error: unknown;
  diagnostic?: SandboxErrorDiagnostic;
  stage?: SandboxDiagnosticStage;
  resource?: Partial<
    Pick<
      SandboxInstanceDTO,
      'sandboxId' | 'instanceId' | 'storage' | 'sourceType' | 'sourceId' | 'teamId' | 'userId'
    >
  >;
  context?: SandboxEventIdentityContext;
  phase?: string;
  previousStatus?: string;
  durationMs?: number;
  stages?: Record<string, number>;
}): void => {
  const diagnostic =
    params.diagnostic ?? extractSandboxErrorDiagnostic(params.error, { stage: params.stage });
  if (diagnostic.shouldIgnoreEvent) return;

  emitSandboxEvent({
    logMessage: SANDBOX_LOG_MESSAGES.lifecycleOperationFailed,
    level: 'error',
    operation: params.operation,
    errorCategory: diagnostic.errorCategory,
    message: diagnostic.message,
    phase: params.phase,
    previousStatus: params.previousStatus,
    upstreamStatus: diagnostic.upstreamStatus,
    upstreamCode: diagnostic.upstreamCode,
    context: { ...extractResourceContext(params.resource), ...params.context },
    durationMs: params.durationMs,
    stages: params.stages,
    sourceError: params.error
  });
};

/** 记录后台 Cron 或前台接管恢复卡死过渡态失败。 */
export const recordSandboxLifecycleRecoveryFailed = (params: {
  error: unknown;
  diagnostic?: SandboxErrorDiagnostic;
  stage?: SandboxDiagnosticStage;
  resource?: Partial<
    Pick<
      SandboxInstanceDTO,
      'sandboxId' | 'instanceId' | 'storage' | 'sourceType' | 'sourceId' | 'teamId' | 'userId'
    >
  >;
  context?: SandboxEventIdentityContext;
  phase?: string;
  previousStatus?: string;
  durationMs?: number;
  stages?: Record<string, number>;
}): void => {
  const diagnostic =
    params.diagnostic ?? extractSandboxErrorDiagnostic(params.error, { stage: params.stage });
  if (diagnostic.shouldIgnoreEvent) return;

  emitSandboxEvent({
    logMessage: SANDBOX_LOG_MESSAGES.lifecycleRecoveryFailed,
    level: 'error',
    operation: 'recover',
    errorCategory: diagnostic.errorCategory,
    message: diagnostic.message,
    phase: params.phase,
    previousStatus: params.previousStatus,
    upstreamStatus: diagnostic.upstreamStatus,
    upstreamCode: diagnostic.upstreamCode,
    context: { ...extractResourceContext(params.resource), ...params.context },
    durationMs: params.durationMs,
    stages: params.stages,
    sourceError: params.error
  });
};

/** 记录运行态命令执行、初始化或文件操作失败（自动过滤预期 UserError 并脱敏）。 */
export const recordSandboxRuntimeFailed = (params: {
  error: unknown;
  level?: SandboxEventLevel;
  stage?: SandboxDiagnosticStage;
  context?: SandboxEventIdentityContext;
  extraLogFields?: Record<string, unknown>;
}): void => {
  const diagnostic = extractSandboxErrorDiagnostic(params.error, { stage: params.stage });
  if (diagnostic.shouldIgnoreEvent) return;

  emitSandboxEvent({
    logMessage: SANDBOX_LOG_MESSAGES.runtimeFailed,
    level: params.level ?? 'error',
    operation: 'runtime',
    errorCategory: diagnostic.errorCategory,
    message: diagnostic.message,
    upstreamStatus: diagnostic.upstreamStatus,
    upstreamCode: diagnostic.upstreamCode,
    context: params.context,
    extraLogFields: params.extraLogFields,
    sourceError: params.error
  });
};

/** 记录运行中容器被确认死亡（OOMKilled / 驱逐）并触发原地自愈重建。 */
export const recordSandboxRuntimeSelfHealed = (params: {
  resource: Pick<
    SandboxInstanceDTO,
    'sandboxId' | 'instanceId' | 'storage' | 'sourceType' | 'sourceId' | 'teamId' | 'userId'
  >;
  error: unknown;
}): void => {
  const diagnostic = extractSandboxErrorDiagnostic(params.error);
  emitSandboxEvent({
    logMessage: SANDBOX_LOG_MESSAGES.runtimeSelfHealed,
    level: 'warn',
    operation: 'self_heal',
    errorCategory: 'container_unavailable',
    message: diagnostic.message,
    upstreamStatus: diagnostic.upstreamStatus,
    upstreamCode: diagnostic.upstreamCode,
    context: extractResourceContext(params.resource),
    sourceError: params.error
  });
};

/**
 * 记录高频准入拦截（配额满 / 等锁超时 / 磁盘满）：
 * - OTel Metrics 100% 精确计数；
 * - 日志与事件表执行 60s 进程内去重（按 `(sandboxId || teamId || 'global', errorCategory)`）。
 */
export const recordSandboxAdmissionRejectionEvent = (params: {
  reason: SandboxAdmissionReason;
  errorCategory: Extract<SandboxErrorCategory, 'quota_exceeded' | 'lease_conflict' | 'disk_full'>;
  message?: string;
  error?: unknown;
  context?: SandboxEventIdentityContext;
}): void => {
  // 同一异常实例在嵌套租约外层重抛（如 RedisLeaseLostError）时跳过重复计数与上报。
  if (typeof params.error === 'object' && params.error !== null) {
    if (recordedAdmissionErrors.has(params.error)) {
      return;
    }
    recordedAdmissionErrors.add(params.error);
  }

  // 1. OTel Metrics 100% 精确计数，不受去重窗口影响。
  recordSandboxAdmissionRejection({ reason: params.reason });

  // 2. 60s 进程内去重后再输出 warn 日志并异步落库。
  const scopeKey =
    toNonEmptyString(params.context?.sandboxId) ??
    toNonEmptyString(params.context?.teamId) ??
    'global';
  const dedupeKey = `${scopeKey}:${params.errorCategory}`;
  if (!shouldEmitAdmissionSample(dedupeKey)) {
    return;
  }

  const resolvedMessage =
    params.message ??
    (params.error !== undefined
      ? extractSandboxErrorDiagnostic(params.error).message
      : `Sandbox admission rejected (${params.reason})`);

  emitSandboxEvent({
    logMessage: SANDBOX_LOG_MESSAGES.admissionRejected,
    level: 'warn',
    operation: 'admission',
    errorCategory: params.errorCategory,
    message: resolvedMessage,
    context: params.context,
    extraLogFields: { reason: params.reason }
  });
};

const formatDiskBytes = (bytes: number): string =>
  bytes >= GIB_BYTES
    ? `${(bytes / GIB_BYTES).toFixed(2)} GiB`
    : `${(bytes / MIB_BYTES).toFixed(1)} MiB`;

/** 统一满盘观测钩子（Docker 软限、K8s ENOSPC、AI 工具满盘降级与 zip 解压共用）：100% 计 `disk_quota` + 60s 去重 `disk_full` 事件。 */
export const recordSandboxDiskQuotaEvent = (
  params: SandboxEventIdentityContext & {
    error?: unknown;
    message?: string;
    usedBytes?: number;
    limitBytes?: number;
  }
): void => {
  const defaultMessage =
    typeof params.usedBytes === 'number' &&
    typeof params.limitBytes === 'number' &&
    params.limitBytes > 0
      ? `Sandbox disk quota exceeded (${formatDiskBytes(params.usedBytes)} / ${formatDiskBytes(params.limitBytes)})`
      : undefined;

  recordSandboxAdmissionRejectionEvent({
    reason: 'disk_quota',
    errorCategory: 'disk_full',
    message: params.message ?? defaultMessage,
    error: params.error,
    context: {
      sandboxId: params.sandboxId,
      instanceId: params.instanceId,
      claimName: params.claimName,
      sourceType: params.sourceType,
      sourceId: params.sourceId,
      teamId: params.teamId,
      userId: params.userId
    }
  });
};

/** 记录双向孤儿 GC 实际命中清理容器或卷（0 孤儿常规巡检不调用）。 */
export const recordSandboxOrphanReconciledEvent = (params: {
  resource: SandboxOrphanResource;
  message: string;
  sandboxId?: string;
  instanceId?: string;
  claimName?: string;
}): void => {
  recordSandboxOrphanReconciled({ resource: params.resource, outcome: 'ok' });

  emitSandboxEvent({
    logMessage: SANDBOX_LOG_MESSAGES.orphanReconciled,
    level: 'warn',
    operation: 'reconcile',
    errorCategory: 'orphan_reconciled',
    message: params.message,
    context: {
      sandboxId: params.sandboxId,
      instanceId: params.instanceId,
      claimName: params.claimName
    },
    extraLogFields: { resource: params.resource }
  });
};

/** 记录双向孤儿 GC 单项清理失败或整轮对账失败。 */
export const recordSandboxOrphanReconciliationFailed = (params: {
  resource: SandboxOrphanResource;
  error: unknown;
  stage?: SandboxDiagnosticStage;
  sandboxId?: string;
  instanceId?: string;
  claimName?: string;
}): void => {
  recordSandboxOrphanReconciled({ resource: params.resource, outcome: 'error' });
  const diagnostic = extractSandboxErrorDiagnostic(params.error, { stage: params.stage });

  emitSandboxEvent({
    logMessage: SANDBOX_LOG_MESSAGES.orphanReconciliationFailed,
    level: 'error',
    operation: 'reconcile',
    errorCategory: diagnostic.errorCategory,
    message: diagnostic.message,
    upstreamStatus: diagnostic.upstreamStatus,
    upstreamCode: diagnostic.upstreamCode,
    context: {
      sandboxId: params.sandboxId,
      instanceId: params.instanceId,
      claimName: params.claimName
    },
    extraLogFields: { resource: params.resource },
    sourceError: params.error
  });
};

/** 记录 K8s 动态 PVC 在线扩容超时或硬失败（统一使用逻辑 `sandboxId`）。 */
export const recordSandboxPvcResizeFailed = (params: {
  error?: unknown;
  message?: string;
  sandboxId?: string;
  instanceId?: string;
  claimName: string;
  sourceType?: string;
  durationMs?: number;
  extraLogFields?: Record<string, unknown>;
}): void => {
  const diagnostic =
    params.error !== undefined
      ? extractSandboxErrorDiagnostic(params.error, { stage: 'pvc_resize' })
      : {
          errorCategory: 'volume_error' as const,
          message: sanitizeText(params.message ?? 'PVC expansion failed'),
          shouldIgnoreEvent: false
        };

  emitSandboxEvent({
    logMessage: SANDBOX_LOG_MESSAGES.pvcResizeFailed,
    level: 'error',
    operation: 'pvc_resize',
    errorCategory: diagnostic.errorCategory,
    message: params.message ? sanitizeText(params.message) : diagnostic.message,
    upstreamStatus: diagnostic.upstreamStatus,
    upstreamCode: diagnostic.upstreamCode,
    context: {
      sandboxId: params.sandboxId,
      instanceId: params.instanceId,
      claimName: params.claimName,
      sourceType: params.sourceType
    },
    durationMs: params.durationMs,
    extraLogFields: params.extraLogFields,
    sourceError: params.error
  });
};

/** 重置准入事件 60s 去重窗口缓存（仅供单测调用）。 */
export const resetSandboxEventDedupeForTest = (): void => {
  admissionDedupMap.clear();
};
