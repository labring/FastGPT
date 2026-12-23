/** Agent Sandbox 统一异步磁盘检查与后台扩容编排（写操作与 keepalive 投递 10s 延迟去重 MQ；Docker 刷新 Redis 限额，K8s 执行 1Gi 阶梯在线扩容）。 */
import { injectRepo } from '@fastgpt/dal/db/container';
import { SandboxInstanceRepoToken } from '@fastgpt/dal/db/repos/sandboxInstance/repo';
import {
  sandboxDiskCheckMQService,
  type SandboxDiskCheckJobData
} from '@fastgpt/dal/redis/bullmq/services/sandboxDiskCheck';
import { isSandboxSourceType } from '@fastgpt/global/common/chat/source';
import { SandboxInstanceStatusEnum } from '@fastgpt/global/core/ai/sandbox/constants';
import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { getLogger, LogCategories } from '../../../../common/logger';
import { isAgentSandboxDynamicPvcResizeEnabled } from '../config';
import { isConfirmedSandboxUnavailableError } from '../infrastructure/opensandbox/errors';
import {
  connectToOpenSandbox,
  disconnectSandbox,
  type OpenSandboxClient
} from '../infrastructure/opensandbox/opensandbox';
import { getSessionVolumeClaimName } from '../infrastructure/volume/service';
import { extractSandboxErrorDiagnostic } from '../observability/diagnostic';
import { probeAndExpandSandboxPvc, shouldSkipSandboxPvcClaim } from './pvcResize/service';
import { isDockerSandboxDiskSoftLimitEnabled, syncDockerSandboxDiskQuota } from './quota';

const logger = getLogger(LogCategories.MODULE.AI.SANDBOX);
const WORKER_CONNECT_TIMEOUT_MS = 15_000;

const isSandboxAsyncDiskCheckEnabled = (): boolean =>
  isDockerSandboxDiskSoftLimitEnabled() || isAgentSandboxDynamicPvcResizeEnabled();

const shouldCheckClaim = (claimName: string, sourceType?: ChatSourceTypeEnum): boolean =>
  isDockerSandboxDiskSoftLimitEnabled() ||
  (isAgentSandboxDynamicPvcResizeEnabled() && !shouldSkipSandboxPvcClaim(claimName, sourceType));

/**
 * 写操作或 keepalive 后异步投递 10s 延迟去重磁盘检查任务（fire-and-forget + fail-open）。
 * 开关关闭、必填字段为空或 K8s PVC 处于满容/404 冷却态时直接零开销跳过。
 */
export function enqueueSandboxDiskCheck(params: {
  sandboxId?: string;
  workspaceClaimName?: string;
  sourceType?: ChatSourceTypeEnum;
}): void {
  if (!isSandboxAsyncDiskCheckEnabled()) return;
  const sandboxId = params.sandboxId?.trim();
  const claimName = params.workspaceClaimName?.trim();
  if (!sandboxId || !claimName || !shouldCheckClaim(claimName, params.sourceType)) return;

  const onError = (error: unknown) => {
    logger.warn('[Sandbox DiskCheck] Failed to enqueue', { sandboxId, claimName, error });
  };
  try {
    void Promise.resolve(
      sandboxDiskCheckMQService.addJob({
        sandboxId,
        claimName,
        ...(params.sourceType !== undefined ? { sourceType: params.sourceType } : {})
      })
    ).catch(onError);
  } catch (error) {
    onError(error);
  }
}

/** 后台 Worker 处理器：回源 Mongo 核验 `running` 且卷代次匹配，绝不隐式唤醒非活跃实例。 */
export async function processSandboxDiskCheckJob(
  data: SandboxDiskCheckJobData,
  options?: { isFinalAttempt?: boolean }
): Promise<void> {
  const { sandboxId, claimName } = data;
  if (!isSandboxAsyncDiskCheckEnabled() || !sandboxId || !claimName) return;

  const doc = await injectRepo(SandboxInstanceRepoToken).findBySandboxId({ sandboxId });
  if (
    doc?.status !== SandboxInstanceStatusEnum.running ||
    doc.operation ||
    !doc.instanceId ||
    !isSandboxSourceType(doc.sourceType) ||
    getSessionVolumeClaimName(doc.storage) !== claimName ||
    !shouldCheckClaim(claimName, doc.sourceType)
  ) {
    return;
  }

  let client: OpenSandboxClient | undefined;
  try {
    client = await connectToOpenSandbox({
      sandboxId: doc.sandboxId,
      remoteSandboxId: doc.instanceId,
      verifyHealth: false,
      signal: AbortSignal.timeout(WORKER_CONNECT_TIMEOUT_MS)
    });
    const opts = { claimName, sourceType: doc.sourceType };
    await (isDockerSandboxDiskSoftLimitEnabled()
      ? syncDockerSandboxDiskQuota(client, opts)
      : probeAndExpandSandboxPvc({
          sandbox: client,
          ...opts,
          context: 'worker',
          ...(options?.isFinalAttempt !== undefined
            ? { isFinalAttempt: options.isFinalAttempt }
            : {})
        }));
  } catch (error) {
    if (isConfirmedSandboxUnavailableError(error)) return;
    logger.warn('[Sandbox DiskCheck] Background worker failed', {
      sandboxId,
      claimName,
      error: extractSandboxErrorDiagnostic(error).message
    });
    // 将可重试的连接或探针失败交回 BullMQ 执行 fastRetryJobOptions（最多 3 次指数退避）。
    throw error;
  } finally {
    if (client) await disconnectSandbox(client);
  }
}

export const initSandboxDiskCheckWorker = () =>
  sandboxDiskCheckMQService.getWorker((job) =>
    processSandboxDiskCheckJob(job.data, {
      isFinalAttempt: job.attemptsMade + 1 >= (job.opts.attempts ?? 1)
    })
  );
