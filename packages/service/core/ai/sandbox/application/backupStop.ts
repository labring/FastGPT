/** Agent Sandbox 阶段 B 与统一运行态维护：单扫盘锁/共享并发池优先处理闲置停机强制备份，其余活跃实例走周期直备。 */
import { injectRepo } from '@fastgpt/dal/db/container';
import { SandboxInstanceRepoToken } from '@fastgpt/dal/db/repos/sandboxInstance/repo';
import type { SandboxInstanceDTO } from '@fastgpt/dal/db/repos/sandboxInstance/repo.type';
import { RedisLeaseUnavailableError } from '@fastgpt/dal/redis/caches';
import { getLogger, LogCategories } from '../../../../common/logger';
import { getAgentSandboxCommonConfig, getAgentSandboxLifecycleConcurrency } from '../config';
import {
  SANDBOX_PRE_STOP_BACKUP_MAX_CONSECUTIVE_FAILURES,
  SANDBOX_PRE_STOP_BACKUP_MAX_IDLE_MS
} from '../constants';
import {
  hasMatchingErrorInCauseChain,
  isConfirmedSandboxUnavailableError,
  SandboxStateError
} from '../infrastructure/opensandbox/errors';
import {
  createOpenSandboxResourceClient,
  disconnectSandbox
} from '../infrastructure/opensandbox/opensandbox';
import {
  checkSessionVolumeExists,
  getSessionVolumeClaimName
} from '../infrastructure/volume/service';
import { withTimeoutSignal } from '../utils';
import { archiveSandboxResourceWithinLease } from './archive';
import {
  backupRunningSandbox,
  buildBackupErrorLogFields,
  RUNNING_BACKUP_SWEEP_LOCK_KEY,
  sweepBoundedPages,
  sweepRunningBackups
} from './backup';
import { withSandboxLease } from './lease';
import { SandboxLifecycleStateError } from './lifecycle/error';
import {
  stopSandboxResource,
  stopSandboxResources,
  stopSandboxResourceWithinLease
} from './resource';

const logger = getLogger(LogCategories.MODULE.AI.SANDBOX);
const DEAD_STATES = new Set(['Stopped', 'Error']);
const PRE_STOP_IDLE_BUFFER_MS = 2 * 60 * 60_000;
const suspendMs = () => getAgentSandboxCommonConfig().suspendMinutes * 60_000;
const ignoreExpectedStopError = (e: unknown) => {
  if (!(e instanceof RedisLeaseUnavailableError || e instanceof SandboxLifecycleStateError))
    throw e;
};
const assertArchiveOk = (r: Awaited<ReturnType<typeof archiveSandboxResourceWithinLease>>) => {
  if (r.status === 'failed') throw r.cause instanceof Error ? r.cause : new Error(r.error);
};
const fallbackStop = (t: SandboxInstanceDTO) => stopSandboxResource(t, { waitTimeoutMs: 0 });

const probeRemoteState = async (
  target: { sandboxId: string; instanceId: string },
  error: unknown
): Promise<'unexist' | 'dead' | 'other'> => {
  const isNonUnexist = (e: unknown) =>
    e instanceof SandboxStateError && e.currentState !== 'UnExist';
  if (
    isConfirmedSandboxUnavailableError(error) &&
    !hasMatchingErrorInCauseChain({ error, predicate: isNonUnexist })
  )
    return 'unexist';
  const c = createOpenSandboxResourceClient(target);
  try {
    const info = await c.getInfo({ signal: withTimeoutSignal(undefined, 10_000) });
    if (!info || info.id !== target.instanceId || info.status.state === 'UnExist') return 'unexist';
    return DEAD_STATES.has(info.status.state) ? 'dead' : 'other';
  } catch {
    return 'other';
  } finally {
    await disconnectSandbox(c);
  }
};

/** 阶段 B 单实例：主租约外强制备份 -> 死容器/丢 PVC 双向收口 / 干净停机 / CAS 失败计数与护栏降级停机。 */
export async function stopInactiveSandboxWithBackup(params: {
  resource: SandboxInstanceDTO;
  now?: Date;
}): Promise<void> {
  const { resource, now = new Date() } = params;
  const repo = injectRepo(SandboxInstanceRepoToken);
  const res = await backupRunningSandbox({ sandboxId: resource.sandboxId, mode: 'pre_stop', now });
  if (res.status === 'skipped') return;
  if (res.status === 'unbackupable') return fallbackStop(res.resource);
  if (res.status === 'failed') {
    const { resource: failed, instanceId, claim } = res;
    const state = await probeRemoteState({ sandboxId: failed.sandboxId, instanceId }, res.error);
    if (state !== 'other') {
      await withSandboxLease({
        sandboxId: failed.sandboxId,
        label: `stop-dead-container:${failed.sandboxId}`,
        waitTimeoutMs: 0,
        fn: async (lease) => {
          const cur = await repo.findBySandboxId({ sandboxId: failed.sandboxId });
          if (cur?.status !== 'running' || cur.instanceId !== instanceId) return;
          const vol = getSessionVolumeClaimName(cur.storage);
          const hasVol =
            !vol ||
            (await checkSessionVolumeExists(vol, { signal: lease.signal }).catch(() => true));
          lease.assertValid();
          if (!hasVol && state === 'unexist')
            return assertArchiveOk(
              await archiveSandboxResourceWithinLease({ resource: cur, lease })
            );
          logger.warn('Container dead before idle stop; falling back to regular stop', {
            sandboxId: cur.sandboxId,
            hasVol
          });
          const stopped = await stopSandboxResourceWithinLease({
            current: cur,
            matchLastActiveAt: cur.lastActiveAt,
            lease
          });
          if (!hasVol && stopped?.status === 'stopped')
            assertArchiveOk(await archiveSandboxResourceWithinLease({ resource: stopped, lease }));
        }
      }).catch(ignoreExpectedStopError);
      return;
    }
    const maxFail = SANDBOX_PRE_STOP_BACKUP_MAX_CONSECUTIVE_FAILURES;
    const prev = failed.storage?.backupState?.consecutiveBackupFailures ?? 0;
    const [next, idleMs] = [prev + 1, now.getTime() - failed.lastActiveAt.getTime()];
    const maxIdle = Math.max(
      SANDBOX_PRE_STOP_BACKUP_MAX_IDLE_MS,
      suspendMs() + PRE_STOP_IDLE_BUFFER_MS
    );
    const hit = next >= maxFail || idleMs >= maxIdle;
    const consecutiveBackupFailures = hit ? Math.max(next, maxFail) : next;
    const updated =
      (await repo.recordBackupFailure?.({
        sandboxId: failed.sandboxId,
        status: 'running',
        instanceId,
        workspaceClaimName: claim,
        expectedArchiveObjectKey: failed.storage?.archive?.objectKey,
        expectedConsecutiveFailures: prev,
        consecutiveBackupFailures
      })) ?? null;
    if (!updated) return;
    // 备份窗口内前台刷新 lastActiveAt 时禁止降级停机；停机传备份前 failed 守住 matchLastActiveAt CAS。
    const degrade = hit && updated.lastActiveAt.getTime() === failed.lastActiveAt.getTime();
    const msg = degrade
      ? 'Pre-stop backup guardrail triggered; degrading to regular stop'
      : 'Sandbox pre-stop forced backup failed; keeping running for retry';
    logger.error(
      msg,
      buildBackupErrorLogFields(res.error, {
        sandboxId: failed.sandboxId,
        operation: 'pre_stop_backup',
        consecutiveBackupFailures,
        idleMs
      })
    );
    if (degrade) await fallbackStop(failed).catch(ignoreExpectedStopError);
    return;
  }
  await withSandboxLease({
    sandboxId: res.resource.sandboxId,
    label: `stop-sandbox-clean:${res.resource.sandboxId}`,
    waitTimeoutMs: 0,
    fn: async (lease) => {
      const cur = await repo.findBySandboxId({ sandboxId: res.resource.sandboxId });
      const checkMs = Math.max(Date.now(), now.getTime());
      if (
        !cur ||
        cur.status !== 'running' ||
        cur.operation ||
        cur.instanceId !== res.instanceId ||
        getSessionVolumeClaimName(cur.storage) !== res.claim ||
        (res.expectedVersionId && cur.versionId !== res.expectedVersionId) ||
        checkMs - cur.lastActiveAt.getTime() < suspendMs() ||
        cur.lastActiveAt.getTime() > res.startedAt.getTime()
      )
        return;
      await stopSandboxResourceWithinLease({
        current: cur,
        matchLastActiveAt: cur.lastActiveAt,
        cleanStoppedAt: new Date(checkMs),
        lease
      });
    }
  }).catch(ignoreExpectedStopError);
}

/** 统一运行态维护扫盘：共享 `lifecycleConcurrency` 并发池，缺备份能力时降级为有界分页普通停机。 */
export async function stopInactiveSandboxes(now = new Date()): Promise<void> {
  const repo = injectRepo(SandboxInstanceRepoToken);
  if (!repo.findRunningBackupCandidates || !repo.commitRunningBackup) {
    const activeAtOrBefore = new Date(now.getTime() - suspendMs());
    await sweepBoundedPages({
      key: RUNNING_BACKUP_SWEEP_LOCK_KEY,
      label: 'stop-inactive-sandboxes',
      getLimit: getAgentSandboxLifecycleConcurrency,
      findPage: (page) =>
        repo.findArchiveCandidates({ statuses: ['running'], activeAtOrBefore, ...page }),
      onPage: async ({ items }) => stopSandboxResources(items)
    });
    return;
  }
  await sweepRunningBackups({
    now,
    onIdle: (resource) => stopInactiveSandboxWithBackup({ resource, now })
  });
}
