/** K8s Agent Sandbox 动态 PVC 在线扩容编排（仅支持整 GiB PVC，不兼容存量非整 GiB PVC）。 */
import { GIB_BYTES, MIB_BYTES } from '@fastgpt/global/core/ai/sandbox/constants';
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
import { resizeSessionVolume } from '../../infrastructure/volume/service';
import { withTimeoutSignal } from '../../utils';
import {
  getSandboxFilesystemUsage,
  type IdeAgentEndpointClient,
  type SandboxFilesystemUsage
} from '../ideAgent';

/** 写前磁盘检查与动态 PVC 扩容共用的最小沙盒探测客户端契约。 */
export type SandboxDiskProbeClient = IdeAgentEndpointClient & {
  workspaceClaimName?: string;
  sourceType?: ChatSourceTypeEnum;
};

const logger = getLogger(LogCategories.MODULE.AI.SANDBOX);
const STEP_GI = 1;
const USAGE_RATIO_THRESHOLD = 0.8;
const MIN_AVAILABLE_BYTES = 200 * MIB_BYTES;
const FS_OVERHEAD_MULTIPLIER = 1.08; // 计入 ext4 元数据与 5% root 预留块后的可用空间倍率
const WAIT_TIMEOUT_MS = 10_000;
const BLOCKING_WAIT_TIMEOUT_MS = 90_000; // 覆盖 kubelet 默认 60s 同步周期
const POLL_INTERVAL_MS = 500;
const COOLDOWN_MS = 30_000;
const MIN_EFFECTIVE_GROWTH_BYTES = 32 * MIB_BYTES;

/** 短冷却表：blocked 短路失败/满容/404/阻塞超时；pending 仅短路非阻塞写入，大写入仍进入 90s 等待。 */
const resizeCooldownCache = new SimpleLRUCache<string, 'blocked' | 'pending'>(512, COOLDOWN_MS);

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

/** 轮询容器内 `statvfs` 直到总容量增长达标（已知 `incomingBytes` 时同时要求可用空间足够）。 */
export async function waitForFilesystemExpansion(params: {
  sandbox: IdeAgentEndpointClient;
  beforeTotalBytes: number;
  requiredGrowthBytes?: number;
  incomingBytes?: number;
  waitTimeoutMs: number;
  signal?: AbortSignal;
}): Promise<number | undefined> {
  const { sandbox, beforeTotalBytes, waitTimeoutMs, signal } = params;
  throwIfAborted(signal);
  if (waitTimeoutMs <= 0) return undefined;

  const deadline = Date.now() + waitTimeoutMs;
  const waitSignal = withTimeoutSignal(signal, waitTimeoutMs);
  const growth = params.requiredGrowthBytes ?? MIN_EFFECTIVE_GROWTH_BYTES;
  const incoming = posBytes(params.incomingBytes);

  while (Date.now() < deadline && !waitSignal.aborted) {
    try {
      await delayWithSignal(
        Math.min(POLL_INTERVAL_MS, Math.max(1, deadline - Date.now())),
        waitSignal
      );
    } catch (error) {
      if (signal?.aborted) throw error;
      return undefined;
    }
    const fs = await probeFs({ sandbox, signal: waitSignal, caller: signal });
    throwIfAborted(signal);
    if (waitSignal.aborted) return undefined;
    if (fs && hasExpanded({ fs, before: beforeTotalBytes, growth, incoming })) return fs.totalBytes;
  }
  return undefined;
}

/** 单次幂等 PATCH + 并发落地/`>=40GiB` ext4 兜底判断 + 轮询等待容器内文件系统生效。 */
async function expandAndWait(params: {
  sandbox: IdeAgentEndpointClient;
  claimName: string;
  before: SandboxFilesystemUsage;
  targetGi: number;
  maxGi: number;
  incomingBytes?: number;
  waitTimeoutMs: number;
  signal?: AbortSignal;
}): Promise<'expanded' | 'maxed' | 'timed_out'> {
  const { sandbox, claimName, before, maxGi, signal } = params;
  const deadline = Date.now() + params.waitTimeoutMs;
  const remainingMs = () => deadline - Date.now();
  const opSignal = () => withTimeoutSignal(signal, remainingMs());
  const incomingBytes = posBytes(params.incomingBytes);
  const patch = (gi: number) =>
    resizeSessionVolume(claimName, { storageSize: `${gi}Gi`, signal: opSignal() });

  let targetGi = params.targetGi;
  let res = await patch(targetGi);
  const cap = res.capacityBytes;

  // resized=false 且块容量已达目标：先复探 statvfs 确认并发扩容是否刚落地，再区分满容与 >=40GiB ext4 缺口补齐。
  if (!res.resized && cap !== undefined && cap >= targetGi * GIB_BYTES) {
    const latest = await probeFs({ sandbox, signal: opSignal(), caller: signal });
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
      return 'expanded';
    }
    if (cap >= maxGi * GIB_BYTES) return 'maxed';

    const avail = latest?.availableBytes ?? before.availableBytes;
    const deficit = incomingBytes > 0 ? calcDeficitBytes(incomingBytes, avail) : 0;
    targetGi = Math.min(
      maxGi,
      Math.max(Math.floor(cap / GIB_BYTES) + STEP_GI, Math.ceil((cap + deficit) / GIB_BYTES))
    );
    res = await patch(targetGi);
  }

  const afterTotalBytes = await waitForFilesystemExpansion({
    sandbox,
    beforeTotalBytes: before.totalBytes,
    incomingBytes,
    waitTimeoutMs: remainingMs(),
    signal
  });
  if (afterTotalBytes === undefined) return 'timed_out';

  resizeCooldownCache.delete(claimName);
  logger.info('[Sandbox PvcResize] PVC online expansion became visible in container', {
    sandboxId: sandbox.id,
    claimName,
    beforeTotalBytes: before.totalBytes,
    afterTotalBytes,
    targetStorageSize: `${targetGi}Gi`,
    patched: res.resized
  });
  return 'expanded';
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
    resizeCooldownCache.set(claimName, 'blocked'); // 旧镜像 404，静默冷却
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
    if (outcome === 'maxed') {
      resizeCooldownCache.set(claimName, 'blocked');
    } else if (outcome === 'timed_out') {
      resizeCooldownCache.set(claimName, requiresBlockingWait ? 'blocked' : 'pending');
      logger.warn('[Sandbox PvcResize] Timed out waiting for resized filesystem in container', {
        sandboxId: sandbox.id,
        claimName,
        targetStorageSize: `${targetGi}Gi`,
        waitTimeoutMs
      });
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    resizeCooldownCache.set(claimName, 'blocked');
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

    const outcome = await expandAndWait({
      sandbox,
      claimName,
      before: baseline,
      targetGi: maxGi,
      maxGi,
      waitTimeoutMs: BLOCKING_WAIT_TIMEOUT_MS,
      signal
    }).catch((err) => {
      if (signal?.aborted) throw err;
      logger.warn('[Sandbox PvcResize] Failed to expand PVC to max capacity for retry', {
        sandboxId: sandbox.id,
        claimName,
        targetStorageSize: `${maxGi}Gi`,
        error: err
      });
      return 'timed_out' as const;
    });
    if (outcome !== 'expanded') {
      if (outcome === 'maxed') resizeCooldownCache.set(claimName, 'blocked');
      throw error;
    }

    assertValid?.();
    await beforeRetry?.();
    return await run();
  }
}

/** 清理本进程动态扩容冷却表（仅供单测使用）。 */
export function resetSandboxPvcResizeStateForTest(): void {
  resizeCooldownCache.clear();
}
