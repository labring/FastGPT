/** Agent Sandbox 阶段 A：运行期定时 S3 直备、共享可续租分页扫盘框架与致命数据库异常边界。 */
import { addHours } from 'date-fns';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError, isDbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { SandboxInstanceRepoToken } from '@fastgpt/dal/db/repos/sandboxInstance/repo';
import type {
  SandboxArchiveCandidateCursor,
  SandboxInstanceDTO
} from '@fastgpt/dal/db/repos/sandboxInstance/repo.type';
import { resolveTransactionDialect, runInTransaction } from '@fastgpt/dal/db/transaction';
import type { RedisLeaseContext } from '@fastgpt/dal/redis/caches';
import { batchRun } from '@fastgpt/global/common/system/utils';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { getLogger, LogCategories } from '../../../../common/logger';
import { SANDBOX_ARCHIVE_UPLOAD_TTL_HOURS } from '../../../../common/s3/sources/sandbox';
import {
  getAgentSandboxCommonConfig,
  getAgentSandboxLifecycleConcurrency,
  getAgentSandboxPeriodicBackupIntervalMinutes,
  safeGetAgentSandboxSecrets
} from '../config';
import { SANDBOX_BACKUP_DIRTY_WINDOW_MS, SANDBOX_PERIODIC_BACKUP_TIMEOUT_MS } from '../constants';
import {
  createRuntimeOpenSandboxClient,
  disconnectSandbox,
  type OpenSandboxClient
} from '../infrastructure/opensandbox/opensandbox';
import { buildVolumeConfig, getSessionVolumeClaimName } from '../infrastructure/volume/service';
import { extractSandboxErrorDiagnostic } from '../observability/diagnostic';
import { sanitizeSandboxError, withTimeoutSignal } from '../utils';
import {
  createAndUploadWorkspaceArchive,
  promoteUploadedArchiveTx,
  tryWithSandboxKeyLease
} from './archive';
import { SandboxLifecycleStateError } from './lifecycle/error';
import {
  assertKnownSandboxSourceType,
  assertSandboxLifecycleControllable
} from './lifecycle/utils';

const logger = getLogger(LogCategories.MODULE.AI.SANDBOX);
const BACKUP_TX_REPOS = [SandboxInstanceRepoToken, S3TtlRepoToken];
const SAFE_ERROR_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const MAX_SAFE_STACK_FRAMES = 20;
type Target = { resource: SandboxInstanceDTO; instanceId: string; claim: string };

export const RUNNING_BACKUP_SWEEP_LOCK_KEY = 'agent-sandbox:running-backup-sweep';

export type RunningBackupResult =
  | ({ status: 'backed_up'; startedAt: Date; expectedVersionId?: string } & Target)
  | { status: 'skipped' }
  | { status: 'unbackupable'; resource: SandboxInstanceDTO }
  | ({ status: 'failed'; error: unknown } & Target);

export const isFatalSandboxDbError = (error: unknown): boolean =>
  error instanceof DbConfigurationError || isDbTransactionOutcomeUnknownError(error);

export const isUnreadySkillEditSandbox = (
  r: Pick<SandboxInstanceDTO, 'sourceType' | 'versionId'>
): boolean => r.sourceType === ChatSourceTypeEnum.skillEdit && !r.versionId;

const idleCutoff = (now: Date) =>
  now.getTime() - getAgentSandboxCommonConfig().suspendMinutes * 60_000;

const shouldSkipPeriodicBackup = (
  r: Pick<SandboxInstanceDTO, 'lastActiveAt' | 'storage'>,
  now: Date
): boolean => {
  const ts = r.storage?.backupState?.lastSnapshotAt?.getTime();
  return (
    ts !== undefined &&
    !Number.isNaN(ts) &&
    (now.getTime() - ts < getAgentSandboxPeriodicBackupIntervalMinutes() * 60_000 ||
      ts > r.lastActiveAt.getTime() + SANDBOX_BACKUP_DIRTY_WINDOW_MS)
  );
};

export const uploadPeriodicWorkspaceArchive = (p: {
  sandbox: OpenSandboxClient;
  sandboxId: string;
  assertValid: () => void;
  signal: AbortSignal;
}) =>
  createAndUploadWorkspaceArchive({
    ...p,
    expiredTime: addHours(new Date(), SANDBOX_ARCHIVE_UPLOAD_TTL_HOURS)
  });

/** 脱敏结构化错误日志：校验安全错误名、剥离 V8 多行消息头后逐帧脱敏限帧，绝不泄露凭据或原始命令。 */
export const buildBackupErrorLogFields = (
  error: unknown,
  extra: Record<string, unknown>
): Record<string, unknown> => {
  const secrets = safeGetAgentSandboxSecrets();
  const diag = extractSandboxErrorDiagnostic(error, { secrets });
  const safeError = new Error(diag.message);
  if (error instanceof Error) {
    safeError.name = SAFE_ERROR_NAME_RE.test(error.name) ? error.name : 'Error';
    const [rawStack, rawMsg] = [error.stack || '', error.message || ''];
    const prefix =
      rawMsg &&
      [error.name, error.constructor?.name || 'Error', 'Error']
        .map((n) => `${n}: ${rawMsg}`)
        .concat(rawMsg)
        .find((p) => rawStack.startsWith(p));
    const body = prefix ? rawStack.slice(prefix.length) : rawStack.replace(/^[^\n]*\n?/, '');
    const frames = body
      .split('\n')
      .filter((l) => /^\s+at\s/.test(l))
      .slice(0, MAX_SAFE_STACK_FRAMES)
      .map((l) => `    ${sanitizeSandboxError({ error: l, secrets, fallback: 'at <redacted>' })}`);
    safeError.stack = [`${safeError.name}: ${diag.message}`, ...frames].join('\n');
  }
  return {
    ...extra,
    errorCategory: diag.errorCategory,
    ...(diag.upstreamStatus !== undefined ? { upstreamStatus: diag.upstreamStatus } : {}),
    ...(diag.upstreamCode !== undefined ? { upstreamCode: diag.upstreamCode } : {}),
    error: safeError
  };
};

type PageRes<T> = { items: T[]; nextCursor?: SandboxArchiveCandidateCursor };
export const sweepBoundedPages = <TItem>(p: {
  key: string;
  label: string;
  getLimit?: () => number;
  findPage: (a: {
    cursor?: SandboxArchiveCandidateCursor;
    limit: number;
  }) => Promise<PageRes<TItem>>;
  onPage: (a: { items: TItem[]; sweepLease: RedisLeaseContext }) => Promise<void>;
}) =>
  tryWithSandboxKeyLease({
    key: p.key,
    label: p.label,
    fn: async (sweepLease) => {
      for (let cursor: SandboxArchiveCandidateCursor | undefined; ; ) {
        sweepLease.assertValid();
        const page = await p.findPage({ cursor, limit: Math.max(20, p.getLimit?.() ?? 20) });
        if (page.items.length) await p.onPage({ items: page.items, sweepLease });
        if (!page.nextCursor) return;
        cursor = page.nextCursor;
      }
    }
  });

/** 独立非阻塞备份锁内执行运行中沙盒直备（绝不持 `withSandboxLease`，零阻塞前台操作）。 */
export async function backupRunningSandbox(params: {
  sandboxId: string;
  mode: 'periodic' | 'pre_stop';
  now: Date;
}): Promise<RunningBackupResult> {
  const { sandboxId, mode, now } = params;
  const repo = injectRepo(SandboxInstanceRepoToken);
  const commit = repo.commitRunningBackup?.bind(repo);
  if (!commit) return { status: 'skipped' };
  const lock = await tryWithSandboxKeyLease({
    key: `agent-sandbox:backup:${sandboxId}`,
    label: `sandbox-${mode}-backup:${sandboxId}`,
    fn: async (lease): Promise<RunningBackupResult> => {
      const cur = await repo.findBySandboxId({ sandboxId });
      if (!cur || cur.status !== 'running' || cur.operation) return { status: 'skipped' };
      assertSandboxLifecycleControllable(cur);
      const cutoff = idleCutoff(now);
      const due =
        mode === 'periodic'
          ? cur.lastActiveAt.getTime() > cutoff && !shouldSkipPeriodicBackup(cur, now)
          : cur.lastActiveAt.getTime() <= cutoff;
      if (!due) return { status: 'skipped' };
      const claim = getSessionVolumeClaimName(cur.storage);
      const unready = isUnreadySkillEditSandbox(cur);
      if (!claim || !cur.instanceId || (unready && mode === 'pre_stop'))
        return { status: 'unbackupable', resource: cur };
      if (unready) return { status: 'skipped' };
      resolveTransactionDialect(BACKUP_TX_REPOS);
      const expectedVersionId =
        cur.sourceType === ChatSourceTypeEnum.skillEdit ? cur.versionId : undefined;
      const signal = withTimeoutSignal(lease.signal, SANDBOX_PERIODIC_BACKUP_TIMEOUT_MS);
      const { instanceId } = cur;
      const sandbox = createRuntimeOpenSandboxClient({
        sandboxId: cur.sandboxId,
        remoteSandboxId: instanceId,
        sourceType: assertKnownSandboxSourceType(cur),
        volumes: buildVolumeConfig(claim).volumes
      });
      try {
        lease.assertValid();
        await sandbox.connectRunning({ remoteSandboxId: instanceId, signal });
        lease.assertValid();
        const startedAt = new Date(Math.max(Date.now(), now.getTime()));
        const archive = await uploadPeriodicWorkspaceArchive({
          sandbox,
          sandboxId: cur.sandboxId,
          assertValid: () => lease.assertValid(),
          signal
        });
        lease.assertValid();
        const prev = cur.storage?.archive;
        const committed = await runInTransaction(
          async (tx) => {
            const updated = await commit({
              sandboxId: cur.sandboxId,
              instanceId,
              workspaceClaimName: claim,
              expectedArchiveObjectKey: prev?.objectKey,
              expectedVersionId,
              archive,
              backupState: { lastSnapshotAt: startedAt, consecutiveBackupFailures: 0 },
              tx
            });
            if (updated)
              await promoteUploadedArchiveTx({ newArchive: archive, previousArchive: prev, tx });
            return updated;
          },
          { repos: BACKUP_TX_REPOS }
        );
        return committed
          ? {
              status: 'backed_up',
              resource: committed,
              startedAt,
              expectedVersionId,
              instanceId,
              claim
            }
          : { status: 'skipped' };
      } catch (error) {
        if (isFatalSandboxDbError(error)) throw error;
        return { status: 'failed', error, resource: cur, instanceId, claim };
      } finally {
        await disconnectSandbox(sandbox);
      }
    }
  });
  return lock.acquired ? lock.value : { status: 'skipped' };
}

/** 统一运行态分页扫盘：单扫盘租约、共享 `lifecycleConcurrency` 并发池与异常边界，隔离闲置停机与活跃直备。 */
export async function sweepRunningBackups(params: {
  now: Date;
  onIdle: (resource: SandboxInstanceDTO) => Promise<void>;
}): Promise<void> {
  const { now, onIdle } = params;
  const repo = injectRepo(SandboxInstanceRepoToken);
  const findRunning = repo.findRunningBackupCandidates?.bind(repo);
  if (!findRunning || !repo.commitRunningBackup) return;
  const cutoff = idleCutoff(now);
  await sweepBoundedPages({
    key: RUNNING_BACKUP_SWEEP_LOCK_KEY,
    label: 'running-sandbox-maintenance',
    getLimit: getAgentSandboxLifecycleConcurrency,
    findPage: findRunning,
    onPage: async ({ items, sweepLease }) => {
      const work = items.filter(
        (r) =>
          r.lastActiveAt.getTime() <= cutoff ||
          (r.instanceId &&
            getSessionVolumeClaimName(r.storage) &&
            !isUnreadySkillEditSandbox(r) &&
            !shouldSkipPeriodicBackup(r, now))
      );
      if (!work.length) return;
      await batchRun({
        arr: work,
        batchSize: getAgentSandboxLifecycleConcurrency(),
        fn: async (resource) => {
          sweepLease.assertValid();
          const isIdle = resource.lastActiveAt.getTime() <= cutoff;
          try {
            if (isIdle) return await onIdle(resource);
            const res = await backupRunningSandbox({
              sandboxId: resource.sandboxId,
              mode: 'periodic',
              now
            });
            if (res.status === 'failed') throw res.error;
          } catch (error) {
            if (isFatalSandboxDbError(error)) throw error;
            sweepLease.assertValid();
            const operation = isIdle ? 'pre_stop_backup' : 'periodic_backup';
            if (error instanceof SandboxLifecycleStateError) {
              logger.debug('Skipped uncontrollable sandbox', {
                sandboxId: resource.sandboxId,
                operation,
                reason: error.message
              });
              return;
            }
            const msg = isIdle
              ? 'Idle sandbox stop with forced backup failed'
              : 'Periodic running sandbox S3 backup failed';
            logger[isIdle ? 'error' : 'warn'](
              msg,
              buildBackupErrorLogFields(error, { sandboxId: resource.sandboxId, operation })
            );
          }
        }
      });
    }
  });
}
