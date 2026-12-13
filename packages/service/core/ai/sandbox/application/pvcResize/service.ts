/**
 * K8s Agent Sandbox 动态 PVC 在线扩容编排（仅支持整 GiB PVC，不兼容存量非整 GiB PVC）。
 *
 * - 全写入口热路径零同步探盘：写操作与 keepalive 触发 10s 延迟去重 MQ，由 `application/diskCheck.ts` 后台 Worker 调用 `probeAndExpandSandboxPvc`；
 * - 全写入口统一通过 `expandSandboxPvcOnDiskFull` / `runWithSandboxPvcDiskFullRetry` 同步兜底 `ENOSPC`。
 */
import { randomBytes } from 'node:crypto';
import { GIB_BYTES, MIB_BYTES } from '@fastgpt/global/core/ai/sandbox/constants';
import type { SandboxFilesystemUsage } from '@fastgpt/global/core/ai/sandbox/type';
import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { delayWithSignal, throwIfAborted } from '@fastgpt/global/common/system/utils';
import { SimpleLRUCache } from '../../../../../common/cache/simpleLru';
import { getLogger, LogCategories } from '../../../../../common/logger';
import {
  getAgentSandboxOpenSandboxConfig,
  getAgentSandboxStorageSizeGi,
  isAgentSandboxDynamicPvcResizeEnabled
} from '../../config';
import { SANDBOX_PVC_RESIZE_INITIAL_GI } from '../../constants';
import {
  isConfirmedSandboxUnavailableError,
  isSandboxDiskFullError
} from '../../infrastructure/opensandbox/errors';
import type { OpenSandboxClient } from '../../infrastructure/opensandbox/opensandbox';
import {
  inspectSessionVolume,
  parseSandboxIdFromVolumeClaimName,
  resizeSessionVolume
} from '../../infrastructure/volume/service';
import { extractSandboxErrorDiagnostic } from '../../observability/diagnostic';
import { recordSandboxPvcResizeFailed } from '../../observability/events';
import { withTimeoutSignal } from '../../utils';
import { getSandboxFilesystemUsage, type IdeAgentEndpointClient } from '../ideAgent';

/** 动态 PVC 扩容与管理后台探针共用的最小沙盒探测客户端契约。 */
export type SandboxDiskProbeClient = IdeAgentEndpointClient & {
  /** 逻辑沙盒 ID（优先取 `OpenSandboxClient.sandboxId`，缺省时从 `claimName` 反解）。 */
  sandboxId?: string;
  workspaceClaimName?: string;
  sourceType?: ChatSourceTypeEnum;
  patchMetadata?: OpenSandboxClient['patchMetadata'];
};

export type FilesystemExpansionWaitResult = {
  totalBytes?: number;
  sawFileSystemResizePending: boolean;
  sawCapacityReached: boolean;
  nudgeSucceeded: boolean;
  lastNudgeError?: unknown;
};

type ClaimSkipEntry = { kind: 'maxed'; maxGi: number } | { kind: 'unsupported' };
type ResizeContext = 'enospc' | 'worker';

const logger = getLogger(LogCategories.MODULE.AI.SANDBOX);
const STEP_GI = 1;
const USAGE_RATIO_THRESHOLD = 0.8;
const MIN_AVAILABLE_BYTES = 200 * MIB_BYTES;
const FS_OVERHEAD_MULTIPLIER = 1.08; // 计入 ext4 元数据与 5% root 预留块后的可用空间倍率
const BLOCKING_WAIT_TIMEOUT_MS = 35_000;
/** 后台 Worker 等待预算覆盖 kubelet 默认 60s 同步周期，兼容未开启 `metadata_sync_pods` 的集群。 */
const BACKGROUND_WAIT_TIMEOUT_MS = 65_000;
const POLL_INTERVAL_MS = 300;
const MIN_EFFECTIVE_GROWTH_BYTES = 32 * MIB_BYTES;
const POD_NUDGE_LABEL_KEY = 'fastgpt.io/pvc-resize-nudge';
const NUDGE_RETRY_INTERVAL_MS = 3_000;
const MAX_PENDING_NUDGES = 3;
const CLAIM_SKIP_COOLDOWN_MS = 10 * 60 * 1000;

/** 进程内按 `claimName` 缓存已满容或旧镜像 `/filesystem-usage` 404 的 10min 冷却态（上调上限或扩容后清除）。 */
const claimSkipCache = new SimpleLRUCache<string, ClaimSkipEntry>(512, CLAIM_SKIP_COOLDOWN_MS);
/** 进程内按 sandboxId 合并在途 Pod nudge，防止 OpenSandbox 无 CAS 的 BatchSandbox 标签 PATCH 并发覆盖。 */
const inFlightNudges = new Set<string>();

const posBytes = (v?: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
const resolveLogicalSandboxId = (
  sandbox: Pick<SandboxDiskProbeClient, 'sandboxId'>,
  claimName: string
): string | undefined => {
  const direct = sandbox.sandboxId?.trim();
  if (direct) return direct;
  try {
    const { volumeNamePrefix } = getAgentSandboxOpenSandboxConfig();
    return parseSandboxIdFromVolumeClaimName({ claimName, volumeNamePrefix });
  } catch {
    return undefined;
  }
};
const calcDeficitBytes = (incoming: number, avail: number) =>
  Math.ceil(Math.max(0, incoming + MIN_AVAILABLE_BYTES - avail) * FS_OVERHEAD_MULTIPLIER);
const hasExpanded = (params: {
  fs: SandboxFilesystemUsage;
  beforeTotalBytes: number;
  incomingBytes: number;
  growthBytes?: number;
}) =>
  params.fs.totalBytes - params.beforeTotalBytes >=
    (params.growthBytes ?? MIN_EFFECTIVE_GROWTH_BYTES) &&
  (params.incomingBytes <= 0 || params.fs.availableBytes >= params.incomingBytes);
const probeFs = (params: {
  sandbox: IdeAgentEndpointClient;
  signal: AbortSignal;
  callerSignal?: AbortSignal;
}) =>
  getSandboxFilesystemUsage(params.sandbox, { signal: params.signal }).catch((err) => {
    if (params.callerSignal?.aborted) throw err;
    return null;
  });

/** 判断该 PVC 是否处于满容或旧镜像 404 冷却态；若管理员上调了存储上限则立即清除满容冷却。 */
export function shouldSkipSandboxPvcClaim(
  claimName: string,
  sourceType?: ChatSourceTypeEnum
): boolean {
  const entry = claimSkipCache.get(claimName);
  if (!entry) return false;
  if (entry.kind === 'unsupported' || getAgentSandboxStorageSizeGi(sourceType) <= entry.maxGi) {
    return true;
  }
  claimSkipCache.delete(claimName);
  return false;
}

/**
 * 纯函数：基于 `statvfs` 计算幂等整 GiB 扩容目标（`1Gi` 阶梯扩容，封顶 `maxGi`）。
 * `force: true`（撞 `ENOSPC` 兜底）跳过水位门禁；满容或未达水位返回 `undefined`。
 */
export function computeTargetPvcSizeGi(params: {
  filesystem: SandboxFilesystemUsage;
  maxStorageSizeGi: number;
  incomingBytes?: number;
  force?: boolean;
}): number | undefined {
  const { totalBytes, availableBytes, usedBytes } = params.filesystem;
  const currentGi = Math.max(SANDBOX_PVC_RESIZE_INITIAL_GI, Math.ceil(totalBytes / GIB_BYTES));
  if (totalBytes <= 0 || currentGi >= params.maxStorageSizeGi) return undefined;

  if (!params.force) {
    // 按非特权视角（与 df Use% 一致）算使用率，使可用空间耗尽时自然达到 100%。
    const usableTotal = usedBytes + availableBytes;
    const usedRatio = usableTotal > 0 ? usedBytes / usableTotal : 1;
    if (!(usedRatio >= USAGE_RATIO_THRESHOLD && availableBytes < MIN_AVAILABLE_BYTES)) {
      return undefined;
    }
  }
  const deficit = calcDeficitBytes(posBytes(params.incomingBytes), availableBytes);
  return Math.min(
    params.maxStorageSizeGi,
    Math.max(currentGi + STEP_GI, Math.ceil((totalBytes + deficit) / GIB_BYTES))
  );
}

/**
 * 轮询容器内 `statvfs` 与只读 PVC 状态直到文件系统扩容达标；
 * 观测到 `FileSystemResizePending=True` 时通过 OpenSandbox 1.3.0 `patchMetadata` 异步触发 Pod label nudge，
 * 绕开 kubelet 60s 同步周期完成在线 `resize2fs`（每阶段最多 3 次、间隔 3s，脱离主循环不阻塞轮询与取消）。
 */
export async function waitForFilesystemExpansion(params: {
  sandbox: SandboxDiskProbeClient;
  claimName: string;
  targetGi: number;
  beforeTotalBytes: number;
  requiredGrowthBytes?: number;
  incomingBytes?: number;
  waitTimeoutMs: number;
  postNudgeTimeoutMs?: number;
  signal?: AbortSignal;
}): Promise<FilesystemExpansionWaitResult> {
  const {
    sandbox,
    claimName,
    targetGi,
    beforeTotalBytes,
    waitTimeoutMs,
    postNudgeTimeoutMs,
    signal
  } = params;
  throwIfAborted(signal);
  if (waitTimeoutMs <= 0) {
    return { sawFileSystemResizePending: false, sawCapacityReached: false, nudgeSucceeded: false };
  }

  const deadline = Date.now() + waitTimeoutMs;
  const waitSignal = withTimeoutSignal(signal, waitTimeoutMs);
  const growth = params.requiredGrowthBytes ?? MIN_EFFECTIVE_GROWTH_BYTES;
  const incoming = posBytes(params.incomingBytes);
  const targetBytes = targetGi * GIB_BYTES;

  let sawFileSystemResizePending = false;
  let sawCapacityReached = false;
  let nudgeSucceeded = false;
  let lastNudgeError: unknown;
  let firstPendingAt: number | undefined;
  let wasPending = false;
  let lastNudgeAt = 0;
  let pendingNudgeCount = 0;

  const buildResult = (totalBytes?: number): FilesystemExpansionWaitResult => ({
    ...(totalBytes !== undefined ? { totalBytes } : {}),
    sawFileSystemResizePending,
    sawCapacityReached,
    nudgeSucceeded,
    ...(lastNudgeError !== undefined ? { lastNudgeError } : {})
  });

  const launchPodNudge = (): boolean => {
    const logicalSandboxId = resolveLogicalSandboxId(sandbox, claimName);
    const nudgeKey = logicalSandboxId ?? sandbox.id;
    if (!sandbox.patchMetadata || (nudgeKey && inFlightNudges.has(nudgeKey))) return false;
    // 每次写入不同的合法 K8s 标签值，确保触发 apiserver watch UPDATE 与 kubelet podsDifferSemantically。
    const labelValue = `${targetGi}gi-${Date.now()}-${randomBytes(2).toString('hex')}`;
    if (nudgeKey) inFlightNudges.add(nudgeKey);
    // SDK `patchMetadata` 不支持 `AbortSignal`，脱离主轮询链异步执行，避免阻塞 `statvfs` 或调用方取消。
    void Promise.resolve()
      .then(() => sandbox.patchMetadata?.({ [POD_NUDGE_LABEL_KEY]: labelValue }))
      .then(
        () => {
          nudgeSucceeded = true;
          lastNudgeError = undefined;
        },
        (error: unknown) => {
          lastNudgeError = error;
          logger.warn('[Sandbox PvcResize] Best-effort Pod metadata nudge failed', {
            sandboxId: logicalSandboxId,
            instanceId: sandbox.id,
            claimName,
            targetStorageSize: `${targetGi}Gi`,
            error: extractSandboxErrorDiagnostic(error, { stage: 'pvc_resize' }).message
          });
        }
      )
      .finally(() => {
        if (nudgeKey) inFlightNudges.delete(nudgeKey);
      });
    return true;
  };

  while (!waitSignal.aborted) {
    const effectiveDeadline =
      postNudgeTimeoutMs !== undefined && firstPendingAt !== undefined
        ? Math.min(deadline, firstPendingAt + postNudgeTimeoutMs)
        : deadline;
    const remainingMs = effectiveDeadline - Date.now();
    if (remainingMs <= 0) break;

    try {
      await delayWithSignal(Math.min(POLL_INTERVAL_MS, remainingMs), waitSignal);
    } catch (error) {
      if (signal?.aborted) throw error;
      break;
    }

    const fs = await probeFs({ sandbox, signal: waitSignal, callerSignal: signal });
    throwIfAborted(signal);
    if (waitSignal.aborted) break;
    if (fs && hasExpanded({ fs, beforeTotalBytes, incomingBytes: incoming, growthBytes: growth })) {
      return buildResult(fs.totalBytes);
    }

    const inspected = await inspectSessionVolume(claimName, { signal: waitSignal }).catch((err) => {
      if (signal?.aborted) throw err;
      return null;
    });
    throwIfAborted(signal);
    if (waitSignal.aborted || !inspected) continue;

    if (inspected.capacityBytes !== undefined && inspected.capacityBytes >= targetBytes) {
      sawCapacityReached = true;
    }
    if (inspected.fileSystemResizePending) {
      const now = Date.now();
      sawFileSystemResizePending = true;
      firstPendingAt ??= now;
      if (
        (!wasPending ||
          (pendingNudgeCount < MAX_PENDING_NUDGES &&
            now - lastNudgeAt >= NUDGE_RETRY_INTERVAL_MS)) &&
        launchPodNudge()
      ) {
        wasPending = true;
        lastNudgeAt = now;
        pendingNudgeCount += 1;
      }
    } else if (inspected.fileSystemResizePending === false && wasPending) {
      // 链式扩容上一阶段完成后复位，待下一阶段重新进入 pending 时即时补推。
      wasPending = false;
      lastNudgeAt = 0;
      pendingNudgeCount = 0;
    }
  }

  return buildResult();
}

/**
 * 统一的「冷却短路 → `statvfs` 探盘 → 404/满容冷却 → 目标计算 → 幂等 PATCH + 并发/`>=40GiB` ext4 兜底 + 等待生效」核心编排，
 * 供撞 `ENOSPC` 同步兜底与统一后台 `sandboxDiskCheck` Worker 的 K8s 分支共用。
 */
export async function probeAndExpandSandboxPvc(params: {
  sandbox: SandboxDiskProbeClient;
  claimName: string;
  sourceType?: ChatSourceTypeEnum;
  context: ResizeContext;
  /** 后台 `worker` 路径下标识当前是否为 BullMQ 最终尝试；仅在最终尝试仍失败时上报 `pvc_resize` 硬错误。 */
  isFinalAttempt?: boolean;
  incomingBytes?: number;
  mode?: 'threshold' | 'auto' | 'max';
  signal?: AbortSignal;
}): Promise<boolean> {
  const { sandbox, claimName, context, signal } = params;
  const sourceType = params.sourceType ?? sandbox.sourceType;
  if (shouldSkipSandboxPvcClaim(claimName, sourceType)) return false;

  const incomingBytes = posBytes(params.incomingBytes);
  const mode = params.mode ?? 'threshold';
  const maxGi = getAgentSandboxStorageSizeGi(sourceType);
  const waitTimeoutMs =
    context === 'worker' ? BACKGROUND_WAIT_TIMEOUT_MS : BLOCKING_WAIT_TIMEOUT_MS;
  const logicalSandboxId = resolveLogicalSandboxId(sandbox, claimName);
  const startedAt = Date.now();

  let targetGi: number | undefined;
  try {
    const before = await getSandboxFilesystemUsage(sandbox, { signal });
    if (!before) {
      claimSkipCache.set(claimName, { kind: 'unsupported' }, CLAIM_SKIP_COOLDOWN_MS);
      return false;
    }
    if (before.totalBytes <= 0) return false;

    targetGi =
      mode === 'max'
        ? Math.ceil(before.totalBytes / GIB_BYTES) >= maxGi
          ? undefined
          : maxGi
        : computeTargetPvcSizeGi({
            filesystem: before,
            maxStorageSizeGi: maxGi,
            incomingBytes,
            force: mode === 'auto'
          });
    if (targetGi === undefined) {
      if (Math.ceil(before.totalBytes / GIB_BYTES) >= maxGi) {
        claimSkipCache.set(claimName, { kind: 'maxed', maxGi }, CLAIM_SKIP_COOLDOWN_MS);
      }
      return false;
    }

    const deadline = Date.now() + waitTimeoutMs;
    const budgetSignal = withTimeoutSignal(signal, waitTimeoutMs);
    const isBudgetTimedOut = () => !signal?.aborted && budgetSignal.aborted;
    const logTimeout = (wait?: FilesystemExpansionWaitResult): false => {
      recordSandboxPvcResizeFailed({
        sandboxId: logicalSandboxId,
        instanceId: sandbox.id,
        claimName,
        sourceType,
        durationMs: Date.now() - startedAt,
        message: `Timed out waiting for PVC expansion to ${targetGi}Gi after ${waitTimeoutMs}ms`,
        extraLogFields: {
          context,
          targetStorageSize: `${targetGi}Gi`,
          waitTimeoutMs,
          sawFileSystemResizePending: wait?.sawFileSystemResizePending ?? false,
          nudgeSucceeded: wait?.nudgeSucceeded ?? false
        }
      });
      return false;
    };
    const runPatch = (gi: number) =>
      resizeSessionVolume(claimName, { storageSize: `${gi}Gi`, signal: budgetSignal }).catch(
        (error) => (isBudgetTimedOut() ? undefined : Promise.reject(error))
      );

    let res = await runPatch(targetGi);
    if (!res) return logTimeout();
    const cap = res.capacityBytes;

    // resized=false 且块容量已达目标：先复探 statvfs 确认并发扩容是否刚落地，再区分满容与 >=40GiB ext4 缺口补齐。
    if (!res.resized && cap !== undefined && cap >= targetGi * GIB_BYTES) {
      const latest = await probeFs({ sandbox, signal: budgetSignal, callerSignal: signal });
      if (
        latest &&
        hasExpanded({ fs: latest, beforeTotalBytes: before.totalBytes, incomingBytes })
      ) {
        claimSkipCache.delete(claimName);
        return true;
      }
      if (isBudgetTimedOut()) return logTimeout();
      if (cap >= maxGi * GIB_BYTES) {
        claimSkipCache.set(claimName, { kind: 'maxed', maxGi }, CLAIM_SKIP_COOLDOWN_MS);
        return false;
      }
      const deficit =
        incomingBytes > 0
          ? calcDeficitBytes(incomingBytes, latest?.availableBytes ?? before.availableBytes)
          : 0;
      targetGi = Math.min(
        maxGi,
        Math.max(Math.floor(cap / GIB_BYTES) + STEP_GI, Math.ceil((cap + deficit) / GIB_BYTES))
      );
      res = await runPatch(targetGi);
      if (!res) return logTimeout();
    }

    const wait = await waitForFilesystemExpansion({
      sandbox,
      claimName,
      targetGi,
      beforeTotalBytes: before.totalBytes,
      incomingBytes,
      waitTimeoutMs: deadline - Date.now(),
      signal
    });
    if (wait.totalBytes === undefined) return logTimeout(wait);

    claimSkipCache.delete(claimName);
    logger.info('[Sandbox PvcResize] PVC online expansion became visible in container', {
      context,
      sandboxId: logicalSandboxId,
      instanceId: sandbox.id,
      claimName,
      beforeTotalBytes: before.totalBytes,
      afterTotalBytes: wait.totalBytes,
      targetStorageSize: `${targetGi}Gi`,
      patched: res.resized,
      nudged: wait.nudgeSucceeded
    });
    return true;
  } catch (error) {
    if (signal?.aborted) {
      throw error;
    }
    if (context === 'worker' && isConfirmedSandboxUnavailableError(error)) {
      logger.debug('[Sandbox PvcResize] Skipping resize check for unavailable sandbox container', {
        sandboxId: logicalSandboxId,
        instanceId: sandbox.id,
        claimName
      });
      return false;
    }
    // 仅前置 statvfs 探盘失败（尚未发起任何扩容请求）时不误报 `pvc_resize` 硬故障：
    // worker 路径直接抛回 diskCheck 打 warn 并走 BullMQ 重试，enospc 路径打 warn 返回 false。
    if (targetGi === undefined) {
      if (context === 'worker') {
        throw error;
      }
      logger.warn('[Sandbox PvcResize] Failed to probe sandbox filesystem', {
        context,
        sandboxId: logicalSandboxId,
        instanceId: sandbox.id,
        claimName,
        ...(incomingBytes > 0 ? { incomingBytes } : {}),
        error: extractSandboxErrorDiagnostic(error).message
      });
      return false;
    }
    // 真正发起扩容后的失败：enospc 立即上报；worker 仅在 BullMQ 最终尝试仍失败时上报，避免中间重试击穿 P1 告警。
    if (context === 'enospc' || (params.isFinalAttempt ?? true)) {
      recordSandboxPvcResizeFailed({
        error,
        sandboxId: logicalSandboxId,
        instanceId: sandbox.id,
        claimName,
        sourceType,
        durationMs: Date.now() - startedAt,
        extraLogFields: {
          context,
          targetStorageSize: `${targetGi}Gi`
        }
      });
    }
    if (context === 'worker') {
      // 可重试的 PATCH 瞬时错误交回 BullMQ 执行 fastRetryJobOptions 退避重试。
      throw error;
    }
    return false;
  }
}

/**
 * 写操作撞 `ENOSPC` 时的统一同步在线扩容兜底原语（35s 阻塞预算 + Pod nudge）：
 * - `strategy: 'auto'`（默认）：跳过水位门禁按 `1Gi` 阶梯与需求扩容（适用于确认作用于工作卷的写入）；
 * - `strategy: 'threshold'`：先以工作卷 `statvfs` 确认真实容量压力再扩容（用于 `sandbox_shell` 避免 `/tmp` 满误扩工作卷）；
 * - `strategy: 'max'`：直拉来源存储上限。确认生效返回 `true`。
 */
export async function expandSandboxPvcOnDiskFull(params: {
  sandbox: SandboxDiskProbeClient;
  incomingBytes?: number;
  strategy?: 'threshold' | 'auto' | 'max';
  signal?: AbortSignal;
  assertValid?: () => void;
}): Promise<boolean> {
  const claimName = params.sandbox.workspaceClaimName;
  if (params.signal?.aborted || !claimName || !isAgentSandboxDynamicPvcResizeEnabled()) {
    return false;
  }
  params.assertValid?.();
  const expanded = await probeAndExpandSandboxPvc({
    sandbox: params.sandbox,
    claimName,
    context: 'enospc',
    incomingBytes: params.incomingBytes,
    mode: params.strategy ?? 'auto',
    signal: params.signal
  });
  if (expanded) params.assertValid?.();
  return expanded;
}

/**
 * 幂等写操作遇 `ENOSPC`（异常或命令结果谓词）时的统一「同步在线扩容 + 自动重试 1 次」包装器；
 * 仅用于用户手动/系统自动的安全可重放入口，严禁用于 AI 工具（`sandbox_write_file`、`sandbox_edit_file`、`sandbox_shell` 须直接调用 `expandSandboxPvcOnDiskFull` 并交由模型决定是否重试）。
 */
export async function runWithSandboxPvcDiskFullRetry<T>(
  params: Parameters<typeof expandSandboxPvcOnDiskFull>[0] & {
    beforeRetry?: () => Promise<void>;
    isResultDiskFull?: (result: T) => boolean;
    run: () => Promise<T>;
  }
): Promise<T> {
  try {
    const result = await params.run();
    if (!params.isResultDiskFull?.(result) || !(await expandSandboxPvcOnDiskFull(params))) {
      return result;
    }
  } catch (error) {
    if (!isSandboxDiskFullError(error) || !(await expandSandboxPvcOnDiskFull(params))) {
      throw error;
    }
  }
  await params.beforeRetry?.();
  return params.run();
}

/** 清理本进程动态扩容冷却缓存与在途 nudge 去重集（仅供单测使用）。 */
export function resetSandboxPvcResizeStateForTest(): void {
  claimSkipCache.clear();
  inFlightNudges.clear();
}
