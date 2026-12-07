/** K8s Agent Sandbox 动态 PVC 在线扩容编排（仅支持整 GiB PVC，不兼容存量非整 GiB PVC）。 */
import { randomBytes } from 'node:crypto';
import { GIB_BYTES, MIB_BYTES } from '@fastgpt/global/core/ai/sandbox/constants';
import type { SandboxFilesystemUsage } from '@fastgpt/global/core/ai/sandbox/type';
import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { delayWithSignal, throwIfAborted } from '@fastgpt/global/common/system/utils';
import { SimpleLRUCache } from '../../../../../common/cache/simpleLru';
import { getLogger, LogCategories } from '../../../../../common/logger';
import { getAgentSandboxStorageSizeGi, isAgentSandboxDynamicPvcResizeEnabled } from '../../config';
import { SANDBOX_PVC_RESIZE_INITIAL_GI } from '../../constants';
import {
  isRecoverableSandboxError,
  isSandboxDiskFullError
} from '../../infrastructure/opensandbox/errors';
import type { OpenSandboxClient } from '../../infrastructure/opensandbox/opensandbox';
import { inspectSessionVolume, resizeSessionVolume } from '../../infrastructure/volume/service';
import { withTimeoutSignal } from '../../utils';
import { getSandboxFilesystemUsage, type IdeAgentEndpointClient } from '../ideAgent';

/** 写前磁盘检查与动态 PVC 扩容共用的最小沙盒探测客户端契约。 */
export type SandboxDiskProbeClient = IdeAgentEndpointClient & {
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

type ExpandAndWaitResult =
  | { status: 'expanded' }
  | { status: 'maxed' }
  | { status: 'timed_out'; wait: FilesystemExpansionWaitResult };

const EMPTY_WAIT_RESULT: FilesystemExpansionWaitResult = {
  sawFileSystemResizePending: false,
  sawCapacityReached: false,
  nudgeSucceeded: false
};

const logger = getLogger(LogCategories.MODULE.AI.SANDBOX);
const STEP_GI = 1;
const USAGE_RATIO_THRESHOLD = 0.8;
const MIN_AVAILABLE_BYTES = 200 * MIB_BYTES;
const FS_OVERHEAD_MULTIPLIER = 1.08; // 计入 ext4 元数据与 5% root 预留块后的可用空间倍率
const WAIT_TIMEOUT_MS = 3_000;
const BLOCKING_WAIT_TIMEOUT_MS = 35_000;
const POLL_INTERVAL_MS = 300;
const PENDING_COOLDOWN_MS = 5_000;
const BLOCKED_COOLDOWN_MS = 30_000;
const MIN_EFFECTIVE_GROWTH_BYTES = 32 * MIB_BYTES;
const POD_NUDGE_LABEL_KEY = 'fastgpt.io/pvc-resize-nudge';
const NUDGE_RETRY_INTERVAL_MS = 3_000;
const MAX_PENDING_NUDGES = 3;

/** 短冷却表：blocked(30s) 短路失败/满容/404/阻塞超时；pending(5s) 仅短路非阻塞写入，大写入仍进入 35s 阻塞等待。 */
const resizeCooldownCache = new SimpleLRUCache<string, 'blocked' | 'pending'>(
  512,
  BLOCKED_COOLDOWN_MS
);
/** 进程内按 sandboxId 合并在途 Pod nudge，防止 OpenSandbox 无 CAS 的 BatchSandbox 标签 PATCH 并发覆盖。 */
const inFlightNudges = new Set<string>();

const posBytes = (v?: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
const calcDeficitBytes = (incoming: number, avail: number) =>
  Math.ceil(Math.max(0, incoming + MIN_AVAILABLE_BYTES - avail) * FS_OVERHEAD_MULTIPLIER);
const hasExpanded = (p: {
  fs: SandboxFilesystemUsage;
  before: number;
  growth: number;
  incoming: number;
}) =>
  p.fs.totalBytes - p.before >= p.growth && (p.incoming <= 0 || p.fs.availableBytes >= p.incoming);
const probeFs = (p: {
  sandbox: IdeAgentEndpointClient;
  signal: AbortSignal;
  caller?: AbortSignal;
}) =>
  getSandboxFilesystemUsage(p.sandbox, { signal: p.signal }).catch((err) => {
    if (p.caller?.aborted) throw err;
    return null;
  });

/** 纯函数：基于 statvfs 计算幂等整 GiB 扩容目标（仅支持整 GiB PVC，满容或未达水位返回 undefined）。 */
export function computeTargetPvcSizeGi(params: {
  filesystem: SandboxFilesystemUsage;
  maxStorageSizeGi: number;
  incomingBytes?: number;
}): number | undefined {
  const { totalBytes, availableBytes, usedBytes } = params.filesystem;
  const currentGi = Math.max(SANDBOX_PVC_RESIZE_INITIAL_GI, Math.ceil(totalBytes / GIB_BYTES));
  if (totalBytes <= 0 || currentGi >= params.maxStorageSizeGi) return undefined;

  const incomingBytes = posBytes(params.incomingBytes);
  // 按非特权视角（与 df Use% 一致）算使用率，使可用空间耗尽时自然达到 100%。
  const usableTotal = usedBytes + availableBytes;
  const usedRatio = usableTotal > 0 ? usedBytes / usableTotal : 1;
  if (
    !(usedRatio >= USAGE_RATIO_THRESHOLD && availableBytes < MIN_AVAILABLE_BYTES) &&
    !(incomingBytes > 0 && availableBytes - incomingBytes < MIN_AVAILABLE_BYTES)
  ) {
    return undefined;
  }
  const deficit = calcDeficitBytes(incomingBytes, availableBytes);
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
  if (waitTimeoutMs <= 0) return EMPTY_WAIT_RESULT;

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
    if (!sandbox.patchMetadata) return false;
    const sandboxId = sandbox.id;
    if (sandboxId && inFlightNudges.has(sandboxId)) return false;

    // 每次写入不同的合法 K8s 标签值，确保触发 apiserver watch UPDATE 与 kubelet podsDifferSemantically。
    const labelValue = `${targetGi}gi-${Date.now()}-${randomBytes(2).toString('hex')}`;
    if (sandboxId) inFlightNudges.add(sandboxId);

    // SDK `patchMetadata` 不支持 `AbortSignal`，脱离主轮询链异步执行，避免阻塞 `statvfs` 或调用方取消。
    void Promise.resolve()
      .then(() => sandbox.patchMetadata?.({ [POD_NUDGE_LABEL_KEY]: labelValue }))
      .then(
        () => {
          nudgeSucceeded = true;
          lastNudgeError = undefined;
        },
        (err: unknown) => {
          lastNudgeError = err;
          logger.warn('[Sandbox PvcResize] Best-effort Pod metadata nudge failed', {
            sandboxId,
            claimName,
            targetStorageSize: `${targetGi}Gi`,
            error: err
          });
        }
      )
      .finally(() => {
        if (sandboxId) inFlightNudges.delete(sandboxId);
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

    const fs = await probeFs({ sandbox, signal: waitSignal, caller: signal });
    throwIfAborted(signal);
    if (waitSignal.aborted) break;
    if (fs && hasExpanded({ fs, before: beforeTotalBytes, growth, incoming })) {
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
        !wasPending ||
        (pendingNudgeCount < MAX_PENDING_NUDGES && now - lastNudgeAt >= NUDGE_RETRY_INTERVAL_MS)
      ) {
        if (launchPodNudge()) {
          wasPending = true;
          lastNudgeAt = now;
          pendingNudgeCount += 1;
        }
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

/** 单次幂等 PATCH + 并发落地/`>=40GiB` ext4 兜底判断 + 条件驱动 Pod nudge 等待容器内文件系统生效。 */
async function expandAndWait(params: {
  sandbox: SandboxDiskProbeClient;
  claimName: string;
  before: SandboxFilesystemUsage;
  targetGi: number;
  maxGi: number;
  incomingBytes?: number;
  waitTimeoutMs: number;
  signal?: AbortSignal;
}): Promise<ExpandAndWaitResult> {
  const { sandbox, claimName, before, maxGi, signal } = params;
  const deadline = Date.now() + params.waitTimeoutMs;
  const remainingMs = () => deadline - Date.now();
  const budgetSignal = withTimeoutSignal(signal, params.waitTimeoutMs);
  const isBudgetTimedOut = () => !signal?.aborted && budgetSignal.aborted;
  const incomingBytes = posBytes(params.incomingBytes);

  // 共享单一等待预算：自身预算耗尽（而非调用方取消或明确 4xx/5xx 失败）统一返回 timed_out，
  // 避免短等待在 PVC PATCH 回包前超时被误判为 confirmed error 而写入 blocked。
  const runPatch = async (gi: number) => {
    try {
      return await resizeSessionVolume(claimName, { storageSize: `${gi}Gi`, signal: budgetSignal });
    } catch (error) {
      if (isBudgetTimedOut()) return undefined;
      throw error;
    }
  };

  let targetGi = params.targetGi;
  let res = await runPatch(targetGi);
  if (!res) return { status: 'timed_out', wait: EMPTY_WAIT_RESULT };
  const cap = res.capacityBytes;

  // resized=false 且块容量已达目标：先复探 statvfs 确认并发扩容是否刚落地，再区分满容与 >=40GiB ext4 缺口补齐。
  if (!res.resized && cap !== undefined && cap >= targetGi * GIB_BYTES) {
    const latest = await probeFs({ sandbox, signal: budgetSignal, caller: signal });
    if (
      latest &&
      hasExpanded({
        fs: latest,
        before: before.totalBytes,
        growth: MIN_EFFECTIVE_GROWTH_BYTES,
        incoming: incomingBytes
      })
    ) {
      resizeCooldownCache.delete(claimName);
      return { status: 'expanded' };
    }
    if (isBudgetTimedOut()) return { status: 'timed_out', wait: EMPTY_WAIT_RESULT };
    if (cap >= maxGi * GIB_BYTES) return { status: 'maxed' };

    const avail = latest?.availableBytes ?? before.availableBytes;
    const deficit = incomingBytes > 0 ? calcDeficitBytes(incomingBytes, avail) : 0;
    targetGi = Math.min(
      maxGi,
      Math.max(Math.floor(cap / GIB_BYTES) + STEP_GI, Math.ceil((cap + deficit) / GIB_BYTES))
    );
    res = await runPatch(targetGi);
    if (!res) return { status: 'timed_out', wait: EMPTY_WAIT_RESULT };
  }

  const wait = await waitForFilesystemExpansion({
    sandbox,
    claimName,
    targetGi,
    beforeTotalBytes: before.totalBytes,
    incomingBytes,
    waitTimeoutMs: remainingMs(),
    signal
  });
  if (wait.totalBytes === undefined) return { status: 'timed_out', wait };

  resizeCooldownCache.delete(claimName);
  logger.info('[Sandbox PvcResize] PVC online expansion became visible in container', {
    sandboxId: sandbox.id,
    claimName,
    beforeTotalBytes: before.totalBytes,
    afterTotalBytes: wait.totalBytes,
    targetStorageSize: `${targetGi}Gi`,
    patched: res.resized,
    nudged: wait.nudgeSucceeded
  });
  return { status: 'expanded' };
}

/** 写前检查 K8s 沙盒 PVC 水位，命中阈值时自动在线扩容并等待生效，异常或超时 fail-open。 */
export async function ensureSandboxPvcCapacity(params: {
  sandbox: SandboxDiskProbeClient;
  incomingBytes?: number;
  signal?: AbortSignal;
  rethrowRecoverable?: boolean;
}): Promise<void> {
  const { sandbox, signal, rethrowRecoverable } = params;
  const claimName = sandbox.workspaceClaimName;
  if (!isAgentSandboxDynamicPvcResizeEnabled() || !claimName) return;

  throwIfAborted(signal);
  const incomingBytes = posBytes(params.incomingBytes);
  const cooldown = resizeCooldownCache.get(claimName);
  if (cooldown === 'blocked' || (cooldown === 'pending' && incomingBytes === 0)) return;

  let filesystem: SandboxFilesystemUsage | null;
  try {
    filesystem = await getSandboxFilesystemUsage(sandbox, { signal });
  } catch (error) {
    if (signal?.aborted || (rethrowRecoverable && isRecoverableSandboxError(error))) throw error;
    logger.warn('[Sandbox PvcResize] Failed to probe sandbox filesystem usage, failing open', {
      sandboxId: sandbox.id,
      claimName,
      error
    });
    return;
  }
  if (!filesystem) {
    resizeCooldownCache.set(claimName, 'blocked', BLOCKED_COOLDOWN_MS); // 旧镜像 404，静默冷却
    return;
  }

  const requiresBlockingWait = incomingBytes > filesystem.availableBytes;
  if (cooldown === 'pending' && !requiresBlockingWait) return;

  const maxGi = getAgentSandboxStorageSizeGi(sandbox.sourceType);
  const targetGi = computeTargetPvcSizeGi({ filesystem, maxStorageSizeGi: maxGi, incomingBytes });
  if (targetGi === undefined) return;

  const waitTimeoutMs = requiresBlockingWait ? BLOCKING_WAIT_TIMEOUT_MS : WAIT_TIMEOUT_MS;
  try {
    const outcome = await expandAndWait({
      sandbox,
      claimName,
      before: filesystem,
      targetGi,
      maxGi,
      incomingBytes,
      waitTimeoutMs,
      signal
    });
    if (outcome.status === 'maxed') {
      resizeCooldownCache.set(claimName, 'blocked', BLOCKED_COOLDOWN_MS);
    } else if (outcome.status === 'timed_out') {
      // 任何短等待预算耗尽均尚未确认失败（PATCH 回包中或文件系统仍在扩容），保留 pending(5s) 使大上传可重探等待；
      // 仅阻塞等待（35s）超时才记 blocked(30s)。
      resizeCooldownCache.set(
        claimName,
        requiresBlockingWait ? 'blocked' : 'pending',
        requiresBlockingWait ? BLOCKED_COOLDOWN_MS : PENDING_COOLDOWN_MS
      );
      logger.warn('[Sandbox PvcResize] Timed out waiting for resized filesystem in container', {
        sandboxId: sandbox.id,
        claimName,
        targetStorageSize: `${targetGi}Gi`,
        waitTimeoutMs,
        sawFileSystemResizePending: outcome.wait.sawFileSystemResizePending,
        nudgeSucceeded: outcome.wait.nudgeSucceeded
      });
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    resizeCooldownCache.set(claimName, 'blocked', BLOCKED_COOLDOWN_MS);
    logger.warn('[Sandbox PvcResize] Failed to expand PVC, failing open', {
      sandboxId: sandbox.id,
      claimName,
      targetStorageSize: `${targetGi}Gi`,
      error
    });
  }
}

/** 流式解压遭遇 `ENOSPC` 时扩至来源上限重试一次（仅支持整 GiB PVC，已满零 RPC 透传原错误）。 */
export async function runWithSandboxPvcMaxCapacityRetry<T>(params: {
  sandbox: SandboxDiskProbeClient;
  signal?: AbortSignal;
  assertValid?: () => void;
  beforeRetry?: () => Promise<void>;
  run: () => Promise<T>;
}): Promise<T> {
  const { sandbox, signal, assertValid, beforeRetry, run } = params;
  try {
    return await run();
  } catch (error) {
    const claimName = sandbox.workspaceClaimName;
    if (
      signal?.aborted ||
      !claimName ||
      !isAgentSandboxDynamicPvcResizeEnabled() ||
      !isSandboxDiskFullError(error)
    ) {
      throw error;
    }

    assertValid?.();
    const maxGi = getAgentSandboxStorageSizeGi(sandbox.sourceType);
    const baseline = await probeFs({
      sandbox,
      signal: withTimeoutSignal(signal, BLOCKING_WAIT_TIMEOUT_MS),
      caller: signal
    });
    if (
      !baseline ||
      baseline.totalBytes <= 0 ||
      Math.ceil(baseline.totalBytes / GIB_BYTES) >= maxGi
    )
      throw error;

    let outcome: ExpandAndWaitResult;
    try {
      outcome = await expandAndWait({
        sandbox,
        claimName,
        before: baseline,
        targetGi: maxGi,
        maxGi,
        waitTimeoutMs: BLOCKING_WAIT_TIMEOUT_MS,
        signal
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      logger.warn('[Sandbox PvcResize] Failed to expand PVC to max capacity for retry', {
        sandboxId: sandbox.id,
        claimName,
        targetStorageSize: `${maxGi}Gi`,
        error: err
      });
      throw error;
    }
    if (outcome.status !== 'expanded') {
      if (outcome.status === 'maxed') {
        resizeCooldownCache.set(claimName, 'blocked', BLOCKED_COOLDOWN_MS);
      } else {
        logger.warn('[Sandbox PvcResize] Timed out expanding PVC to max capacity for retry', {
          sandboxId: sandbox.id,
          claimName,
          targetStorageSize: `${maxGi}Gi`,
          sawFileSystemResizePending: outcome.wait.sawFileSystemResizePending,
          nudgeSucceeded: outcome.wait.nudgeSucceeded
        });
      }
      throw error;
    }

    assertValid?.();
    await beforeRetry?.();
    return await run();
  }
}

/** 清理本进程动态扩容冷却表与在途 nudge 去重集（仅供单测使用）。 */
export function resetSandboxPvcResizeStateForTest(): void {
  resizeCooldownCache.clear();
  inFlightNudges.clear();
}
