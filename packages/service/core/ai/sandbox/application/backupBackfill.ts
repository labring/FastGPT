/** Agent Sandbox 阶段 C：存量无有效 `cleanStoppedAt` 的 `stopped` 温盘一次性补备，保温盘不删。 */
import { injectRepo } from '@fastgpt/dal/db/container';
import { SandboxInstanceRepoToken } from '@fastgpt/dal/db/repos/sandboxInstance/repo';
import { RedisLeaseUnavailableError } from '@fastgpt/dal/redis/caches';
import { getLogger, LogCategories } from '../../../../common/logger';
import {
  SANDBOX_PERIODIC_BACKUP_TIMEOUT_MS,
  SANDBOX_PRE_STOP_BACKUP_MAX_CONSECUTIVE_FAILURES
} from '../constants';
import { isUncertainControlPlaneError } from '../infrastructure/opensandbox/errors';
import {
  disconnectSandbox,
  type OpenSandboxClient
} from '../infrastructure/opensandbox/opensandbox';
import {
  checkSessionVolumeExists,
  getSessionVolumeClaimName
} from '../infrastructure/volume/service';
import { withTimeoutSignal } from '../utils';
import {
  connectSandboxForArchive,
  handleMissingVolumeOnArchiveWithinLease,
  promoteUploadedArchiveTx
} from './archive';
import {
  buildBackupErrorLogFields,
  isFatalSandboxDbError,
  isUnreadySkillEditSandbox,
  sweepBoundedPages,
  uploadPeriodicWorkspaceArchive
} from './backup';
import { withSandboxLease } from './lease';
import { SandboxLifecycleStateError, SandboxOperationConflictError } from './lifecycle/error';
import { runSandboxLifecycleOperation } from './lifecycle/runner';
import {
  recoverArchivingSandboxWithinLease,
  withRollbackResourceClient
} from './lifecycle/service';
import { assertSandboxLifecycleControllable } from './lifecycle/utils';

const logger = getLogger(LogCategories.MODULE.AI.SANDBOX);
const OP = 'legacy_backfill';

export async function backfillLegacyStoppedSandbox(params: {
  sandboxId: string;
}): Promise<'backfilled' | 'skipped' | 'failed'> {
  const { sandboxId } = params;
  const repo = injectRepo(SandboxInstanceRepoToken);
  const warn = (msg: string) => (err: unknown) => {
    if (isFatalSandboxDbError(err)) throw err;
    logger.warn(msg, buildBackupErrorLogFields(err, { sandboxId, operation: OP }));
  };
  try {
    return await withSandboxLease({
      sandboxId,
      label: `backfill-stopped-sandbox:${sandboxId}`,
      waitTimeoutMs: 0,
      fn: async (lease) => {
        const cur = await repo.findBySandboxId({ sandboxId });
        const claimName = cur ? getSessionVolumeClaimName(cur.storage) : undefined;
        const bs = cur?.storage?.backupState;
        const failures = bs?.consecutiveBackupFailures ?? 0;
        if (
          !cur ||
          !claimName ||
          cur.status !== 'stopped' ||
          cur.operation ||
          cur.instanceId ||
          isUnreadySkillEditSandbox(cur) ||
          (bs?.cleanStoppedAt && bs.cleanStoppedAt.getTime() >= cur.lastActiveAt.getTime()) ||
          failures >= SANDBOX_PRE_STOP_BACKUP_MAX_CONSECUTIVE_FAILURES
        )
          return 'skipped';
        assertSandboxLifecycleControllable(cur);
        lease.assertValid();
        if (!(await checkSessionVolumeExists(claimName, { signal: lease.signal }))) {
          lease.assertValid();
          await handleMissingVolumeOnArchiveWithinLease({
            resource: cur,
            claimName,
            lease,
            matchLastActiveAt: true
          });
          return 'skipped';
        }
        let sandbox: OpenSandboxClient | undefined;
        let reachedRollback = false;
        try {
          await runSandboxLifecycleOperation({
            resource: cur,
            lease,
            eventOperation: 'archive',
            claim: { type: 'claim', matchLastActiveAt: true },
            definition: {
              status: 'archiving',
              steps: [
                {
                  fromPhase: 'claimed',
                  toPhase: 'rollbackClaimed',
                  run: async ({ resource: claimed, operationId, assertValid, observeStage }) => {
                    sandbox = await connectSandboxForArchive({
                      resource: claimed,
                      assertValid,
                      signal: lease.signal,
                      operationId,
                      observeStage
                    });
                    assertValid();
                    const startedAt = new Date();
                    const signal = withTimeoutSignal(
                      lease.signal,
                      SANDBOX_PERIODIC_BACKUP_TIMEOUT_MS
                    );
                    const archive = await observeStage('archive_upload', () =>
                      uploadPeriodicWorkspaceArchive({
                        sandbox: sandbox!,
                        sandboxId: claimed.sandboxId,
                        signal,
                        assertValid
                      })
                    );
                    const cleanStoppedAt = new Date(
                      Math.max(Date.now(), claimed.lastActiveAt.getTime())
                    );
                    const backupState = {
                      lastSnapshotAt: startedAt,
                      cleanStoppedAt,
                      consecutiveBackupFailures: 0
                    };
                    return {
                      storage: { ...(claimed.storage ?? {}), archive, backupState },
                      ...(sandbox.id ? { instanceId: sandbox.id } : {})
                    };
                  },
                  onAdvanceTx: ({ previousResource, advancedResource, tx }) =>
                    promoteUploadedArchiveTx({
                      newArchive: advancedResource.storage?.archive,
                      previousArchive: previousResource.storage?.archive,
                      tx
                    })
                },
                {
                  fromPhase: 'rollbackClaimed',
                  toPhase: 'rollbackProviderReleased',
                  metricStage: 'provider_delete',
                  run: async ({ resource: claimed, lease: stepLease, assertValid }) => {
                    reachedRollback = true;
                    await withRollbackResourceClient({
                      resource: claimed,
                      lease: stepLease,
                      fn: async ({ client, assertContainerReleased }) => {
                        await (sandbox ?? client).delete({ signal: stepLease.signal });
                        assertValid();
                        await assertContainerReleased();
                      }
                    });
                  }
                }
              ],
              finish: { type: 'complete', status: 'stopped', unset: ['instanceId'] }
            }
          });
          return 'backfilled';
        } catch (error) {
          const recoverable =
            !isFatalSandboxDbError(error) &&
            !(error instanceof SandboxOperationConflictError) &&
            !lease.signal.aborted &&
            !isUncertainControlPlaneError(error);
          if (recoverable) {
            const doc = await repo.findBySandboxId({ sandboxId: cur.sandboxId });
            if (doc?.status === 'archiving')
              await recoverArchivingSandboxWithinLease({
                resource: doc,
                lease,
                now: new Date(Date.now() + 1)
              }).catch(warn('Failed to recover archiving sandbox after backfill error'));
            if (!reachedRollback)
              await repo
                .recordBackupFailure?.({
                  sandboxId: cur.sandboxId,
                  status: 'stopped',
                  workspaceClaimName: claimName,
                  expectedArchiveObjectKey: cur.storage?.archive?.objectKey,
                  expectedConsecutiveFailures: failures,
                  consecutiveBackupFailures: failures + 1
                })
                .catch(warn('Failed to persist legacy backfill failure count'));
          }
          throw error;
        } finally {
          if (sandbox) await disconnectSandbox(sandbox);
        }
      }
    });
  } catch (error) {
    if (isFatalSandboxDbError(error)) throw error;
    if (error instanceof SandboxLifecycleStateError) {
      logger.debug('Skipped uncontrollable sandbox backfill', { sandboxId, reason: error.message });
      return 'skipped';
    }
    if (
      error instanceof RedisLeaseUnavailableError ||
      error instanceof SandboxOperationConflictError
    )
      return 'skipped';
    warn('Legacy stopped sandbox backfill failed')(error);
    return 'failed';
  }
}

export async function backfillLegacyStoppedSandboxes(): Promise<void> {
  const repo = injectRepo(SandboxInstanceRepoToken);
  const findStopped = repo.findStoppedBackupCandidates?.bind(repo);
  if (!findStopped) return;
  const maxConsecutiveFailures = SANDBOX_PRE_STOP_BACKUP_MAX_CONSECUTIVE_FAILURES;
  await sweepBoundedPages({
    key: 'agent-sandbox:legacy-backfill-sweep',
    label: 'backfill-legacy-stopped-sandboxes',
    findPage: (page) => findStopped({ maxConsecutiveFailures, ...page }),
    onPage: async ({ items, sweepLease }) => {
      for (const { sandboxId } of items) {
        sweepLease.assertValid();
        await backfillLegacyStoppedSandbox({ sandboxId });
      }
    }
  });
}
