/**
 * 检查 Sandbox 激活配额与 Docker 运行时异步磁盘软限制（后台 MQ 同步 Redis，前台纯读 Redis 零 WAN RTT）。
 *
 * - 激活配额：Mongo 活跃实例数是唯一计数来源；检查与后续写入之间允许存在并发窗口。
 * - Docker 软限制（仅 `runtime === 'docker'` 生效）：
 *   - 写操作与 keepalive 异步投递 10s 延迟去重 `sandboxDiskCheck` MQ，后台 Worker 调用 `syncDockerSandboxDiskQuota`
 *     探测容器 `GET /disk-usage?refresh=1`（强制刷新绕过容器 15s 绿区缓存与 1s 超限防抖，确保一次性延迟任务读到写后真实用量），
 *     超限时写入 Redis 键 `agent-sandbox:docker-disk-exceeded:${claimName}`（JSON `{ usedBytes, limitBytes }`，TTL 60s），
 *     恢复正常后删除该键（绿区 Redis 0 key）；
 *   - 前台热路径写前仅读 1 次 Redis，永不穿透容器（缺失或 Redis 异常 fail-open）；
 * - Kubernetes 动态 PVC 在线扩容独立收敛在 `application/pvcResize/service.ts`。
 */
import z from 'zod';
import { injectRepo } from '@fastgpt/dal/db/container';
import { SandboxInstanceRepoToken } from '@fastgpt/dal/db/repos/sandboxInstance/repo';
import type { SandboxInstanceDTO } from '@fastgpt/dal/db/repos/sandboxInstance/repo.type';
import { asRedisLogicalKey, redisCacheAdapter } from '@fastgpt/dal/redis/adapter';
import {
  GIB_BYTES,
  isSandboxActiveStatus,
  MIB_BYTES,
  OPEN_SANDBOX_DEFAULT_HOME_PATH
} from '@fastgpt/global/core/ai/sandbox/constants';
import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { getLogger, LogCategories } from '../../../../common/logger';
import {
  getAgentSandboxCommonConfig,
  getAgentSandboxDiskBytes,
  getAgentSandboxOpenSandboxConfig
} from '../config';
import { isSandboxDiskFullError } from '../infrastructure/opensandbox/errors';
import {
  createAgentSandboxDiskQuotaExceededError,
  createAgentSandboxLimitReachedError,
  createAgentSandboxTeamLimitReachedError
} from '../error';
import {
  recordSandboxAdmissionRejectionEvent,
  recordSandboxDiskQuotaEvent,
  type SandboxEventIdentityContext
} from '../observability/events';
import { getSandboxDiskUsage, type IdeAgentEndpointClient } from './ideAgent';

const logger = getLogger(LogCategories.MODULE.AI.SANDBOX);
const DOCKER_DISK_EXCEEDED_KEY_PREFIX = 'agent-sandbox:docker-disk-exceeded';
/** Docker 超限兜底过期 TTL（60s，覆盖 IDE 端外清理等未触发主站写入口的场景）；未超限不写 Redis（0 key）。 */
const DOCKER_DISK_EXCEEDED_TTL_MS = 60_000;

const DockerDiskExceededPayloadSchema = z.object({
  usedBytes: z.number().nonnegative(),
  limitBytes: z.number().positive()
});

const getDockerDiskExceededKey = (claimName: string) =>
  asRedisLogicalKey(`${DOCKER_DISK_EXCEEDED_KEY_PREFIX}:${claimName}`);

type DockerDiskQuotaTarget = {
  sandboxId?: string;
  workspaceClaimName?: string;
  sourceType?: ChatSourceTypeEnum;
};

export type DockerDiskProbeClient = IdeAgentEndpointClient & DockerDiskQuotaTarget;

export type SandboxDiskQuotaStatus = {
  enabled: boolean;
  exceeded: boolean;
  usedBytes: number;
  limitBytes: number;
};

/**
 * 对已经确定团队归属的实例检查系统及团队 Quota。
 * 活跃记录跳过重复准入检查；非活跃实例超限抛业务错误。
 * Mongo 查询错误原样传播；检查与后续写入不是原子操作，允许并发超额。
 */
export async function checkSandboxQuota(identity: {
  teamId: string;
  current: SandboxInstanceDTO | null;
  query?: {
    sandboxId?: string;
    sourceType?: ChatSourceTypeEnum;
    sourceId?: string;
    userId?: string;
  };
}): Promise<void> {
  const current = identity.current;
  // 已占用配额的实例继续使用，不因当前配额已满而中断。
  if (current && isSandboxActiveStatus(current.status)) return;

  const eventContext: SandboxEventIdentityContext = {
    sandboxId: current?.sandboxId ?? identity.query?.sandboxId,
    sourceType: current?.sourceType ?? identity.query?.sourceType,
    sourceId: current?.sourceId ?? identity.query?.sourceId,
    userId: current?.userId ?? identity.query?.userId,
    teamId: identity.teamId
  };

  // 系统和团队共用活跃状态口径，系统上限先于团队上限检查。
  const { maxEditDebug, maxPerTeam } = getAgentSandboxCommonConfig();
  const sandboxRepo = injectRepo(SandboxInstanceRepoToken);
  if ((await sandboxRepo.countActive()) >= maxEditDebug) {
    recordSandboxAdmissionRejectionEvent({
      reason: 'system_quota',
      errorCategory: 'quota_exceeded',
      message: `Agent sandbox system limit reached (${maxEditDebug})`,
      context: eventContext
    });
    throw createAgentSandboxLimitReachedError();
  }
  if (
    maxPerTeam !== null &&
    maxPerTeam !== undefined &&
    (await sandboxRepo.countActive({ teamId: identity.teamId })) >= maxPerTeam
  ) {
    recordSandboxAdmissionRejectionEvent({
      reason: 'team_quota',
      errorCategory: 'quota_exceeded',
      message: `Agent sandbox team limit reached (${maxPerTeam})`,
      context: eventContext
    });
    throw createAgentSandboxTeamLimitReachedError();
  }
}

/**
 * 构造面向 Agent 工具的磁盘容量超限提示。
 *
 * - 传入 `status`：Docker 卷软限制拦截/降级提示（含精确用量与 `RLIMIT_FSIZE=0` 说明）；
 * - 省略 `status`：K8s PVC 写满或执行期触发 `ENOSPC`/`SIGXFSZ` 时的通用提示；
 * - 明确禁止 Agent 擅自删除文件，引导其先排查占用并询问/建议用户确认清理。
 */
export function formatAgentDiskQuotaNotice(
  status: Pick<SandboxDiskQuotaStatus, 'usedBytes' | 'limitBytes'> | undefined,
  mode: 'write' | 'shell' | 'fileSizeLimit'
): string {
  const formatBytes = (bytes: number): string =>
    bytes >= GIB_BYTES
      ? `${(bytes / GIB_BYTES).toFixed(2)} GiB`
      : `${(bytes / MIB_BYTES).toFixed(1)} MiB`;
  const guidance = `Do NOT delete files automatically. You may inspect disk usage (e.g. \`du -sh ${OPEN_SANDBOX_DEFAULT_HOME_PATH}/* ${OPEN_SANDBOX_DEFAULT_HOME_PATH}/workspace/* 2>/dev/null\`), then inform the user and ask for their confirmation before deleting any files`;

  if (mode === 'fileSizeLimit') {
    const limit = status?.limitBytes ? ` (${formatBytes(status.limitBytes)})` : '';
    return `[Sandbox single-file write limit exceeded${limit} in ${OPEN_SANDBOX_DEFAULT_HOME_PATH}. ${guidance}.]`;
  }

  if (!status) {
    if (mode === 'shell') {
      return `[Sandbox disk space is full (${OPEN_SANDBOX_DEFAULT_HOME_PATH}). ${guidance}.]`;
    }
    return `Sandbox disk space is full (${OPEN_SANDBOX_DEFAULT_HOME_PATH}). Cannot create or modify files. ${guidance}.`;
  }

  const usage = `${formatBytes(status.usedBytes)} / ${formatBytes(status.limitBytes)} used in ${OPEN_SANDBOX_DEFAULT_HOME_PATH}`;

  if (mode === 'shell') {
    return `[Sandbox disk quota exceeded (${usage}). Shell ran in read/delete-only mode (RLIMIT_FSIZE=0): file writes are blocked by the kernel. ${guidance}.]`;
  }
  return `Sandbox disk quota exceeded (${usage}). Cannot create or modify files. sandbox_shell is currently in read/delete-only mode (RLIMIT_FSIZE=0; file writes are blocked by the kernel). ${guidance}.`;
}

/** 构造 Agent 工具撞 `ENOSPC` 且 K8s PVC 自动扩容成功后的提示（AI 工具绝不自动重放，交由模型自行决定是否重试）。 */
export function formatAgentDiskExpandedNotice(): string {
  return `[Sandbox ran out of disk space, and the disk volume (${OPEN_SANDBOX_DEFAULT_HOME_PATH}) has been automatically expanded. The operation was NOT automatically re-run. Inspect the current workspace state before deciding whether to continue or retry.]`;
}

/** 判断当前运行时配置是否启用 Docker 磁盘软限制（仅 `runtime === 'docker'` 生效）。 */
export function isDockerSandboxDiskSoftLimitEnabled(): boolean {
  return getAgentSandboxOpenSandboxConfig().runtime === 'docker';
}

/**
 * 供后台 `sandboxDiskCheck` Worker 调用：强制刷新探测 Docker 容器 `GET /disk-usage?refresh=1` 并将超限状态同步至 Redis；
 * 探针或 Redis 异常向上抛出交由 BullMQ 执行退避重试。
 */
export async function syncDockerSandboxDiskQuota(
  sandbox: DockerDiskProbeClient,
  options: {
    claimName?: string;
    sourceType?: ChatSourceTypeEnum;
  } = {}
): Promise<void> {
  if (!isDockerSandboxDiskSoftLimitEnabled()) return;
  const claimName = (options.claimName ?? sandbox.workspaceClaimName)?.trim();
  if (!claimName) return;

  const limitBytes = getAgentSandboxDiskBytes(options.sourceType ?? sandbox.sourceType);
  // 延迟去重任务可能是写后唯一一次采样，必须传 refresh: true 绕过容器 15s 绿区缓存与 1s 超限防抖。
  const usage = await getSandboxDiskUsage({ sandbox, refresh: true });
  // 优先使用容器启动时注入的限额，保证主站与容器内 IDE 判定口径一致。
  const effectiveLimitBytes =
    typeof usage.limitBytes === 'number' && usage.limitBytes > 0 ? usage.limitBytes : limitBytes;
  const key = getDockerDiskExceededKey(claimName);
  if (usage.usedBytes >= effectiveLimitBytes) {
    await redisCacheAdapter.set({
      key,
      value: JSON.stringify({ usedBytes: usage.usedBytes, limitBytes: effectiveLimitBytes }),
      ttlMs: DOCKER_DISK_EXCEEDED_TTL_MS
    });
  } else {
    await redisCacheAdapter.delete(key);
  }
}

/**
 * Docker 运行时写前软限检查（纯读 Redis，永不穿透容器，0 WAN RTT）：
 * 非 Docker 零开销返回 `enabled: false`；Docker 缺失或 Redis 异常 fail-open 返回未超限。
 */
export async function checkDockerSandboxDiskQuota(
  sandbox: DockerDiskQuotaTarget
): Promise<SandboxDiskQuotaStatus> {
  const limitBytes = getAgentSandboxDiskBytes(sandbox.sourceType);
  if (!isDockerSandboxDiskSoftLimitEnabled()) {
    return { enabled: false, exceeded: false, usedBytes: 0, limitBytes };
  }

  const claimName = sandbox.workspaceClaimName?.trim();
  if (!claimName) {
    return { enabled: true, exceeded: false, usedBytes: 0, limitBytes };
  }

  try {
    const raw = await redisCacheAdapter.get(getDockerDiskExceededKey(claimName));
    if (raw === null) {
      return { enabled: true, exceeded: false, usedBytes: 0, limitBytes };
    }
    try {
      const parsed = DockerDiskExceededPayloadSchema.safeParse(JSON.parse(raw));
      if (parsed.success) {
        return {
          enabled: true,
          exceeded: true,
          usedBytes: parsed.data.usedBytes,
          limitBytes: parsed.data.limitBytes
        };
      }
    } catch {
      // 兼容旧版非 JSON 标记，按默认配额保守拦截。
    }
    return { enabled: true, exceeded: true, usedBytes: limitBytes, limitBytes };
  } catch (error) {
    logger.warn('[Sandbox DiskQuota] Failed to read Redis disk quota status, failing open', {
      claimName,
      error
    });
    return { enabled: true, exceeded: false, usedBytes: 0, limitBytes };
  }
}

/** Docker 运行时写前校验（上传、附件注入）；超限抛业务错误，其余情况 0 WAN RTT 放行。 */
export async function assertDockerSandboxWorkspaceWritable(
  sandbox: DockerDiskQuotaTarget,
  context?: SandboxEventIdentityContext
): Promise<void> {
  const status = await checkDockerSandboxDiskQuota(sandbox);
  if (status.exceeded) {
    recordSandboxDiskQuotaEvent({
      sandboxId: context?.sandboxId ?? sandbox.sandboxId,
      instanceId: context?.instanceId,
      claimName: context?.claimName ?? sandbox.workspaceClaimName,
      sourceType: context?.sourceType ?? sandbox.sourceType,
      sourceId: context?.sourceId,
      teamId: context?.teamId,
      userId: context?.userId,
      usedBytes: status.usedBytes,
      limitBytes: status.limitBytes
    });
    throw createAgentSandboxDiskQuotaExceededError();
  }
}

/** 将沙盒底层磁盘写满异常转换为面向用户的配额超限业务错误，其余异常原样抛出（强制要求调用方透传归属上下文，防止退化为全局去重）。 */
export function rethrowSandboxDiskQuotaExceededError(
  error: unknown,
  context: SandboxEventIdentityContext
): never {
  if (isSandboxDiskFullError(error)) {
    recordSandboxDiskQuotaEvent({
      error,
      ...context
    });
    throw createAgentSandboxDiskQuotaExceededError();
  }
  throw error;
}
