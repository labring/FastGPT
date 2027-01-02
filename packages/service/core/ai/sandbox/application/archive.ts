/**
 * Sandbox Workspace 纯 `.tar.zst` 流式归档与恢复。
 *
 * - 远端副作用始终在 Lifecycle Lease 内、Mongo operation 抢占之后执行。
 * - 通过容器 `fastgpt-ide-agent` 的 `/archive/pack` 与 `/archive/extract` 流式打包/解压，
 *   容器 `/tmp` 零落盘，主站侧以常量级分片缓冲流式对接 S3；归档内容是用户自己的工作区，不做额外内容校验。
 * - 使用代次 S3 键实现 Copy-on-Write，提交新代次后再异步清理被取代的旧 S3 归档。
 */
import { randomUUID } from 'node:crypto';
import { addHours, subDays } from 'date-fns';
import { injectRepo } from '@fastgpt/dal/db/container';
import { SandboxInstanceRepoToken } from '@fastgpt/dal/db/repos/sandboxInstance/repo';
import type {
  SandboxArchiveCandidateCursor,
  SandboxArchiveInfoReadDTO,
  SandboxArchiveInfoType,
  SandboxInstanceDTO,
  SandboxStoragePatch
} from '@fastgpt/dal/db/repos/sandboxInstance/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';
import {
  LeaseCache,
  RedisLeaseUnavailableError,
  type RedisLeaseContext
} from '@fastgpt/dal/redis/caches';
import { sandboxArchiveRunCache } from '@fastgpt/dal/redis/caches/sandboxArchiveRun';
import {
  GIB_BYTES,
  MIB_BYTES,
  SandboxInstanceStatusEnum
} from '@fastgpt/global/core/ai/sandbox/constants';
import type {
  SandboxArchiveRun,
  SandboxResourceLimitsType
} from '@fastgpt/global/core/ai/sandbox/type';
import type {
  AgentSandboxOpsArchiveBody,
  AgentSandboxOpsArchiveResponse
} from '@fastgpt/global/openapi/admin/ops/agentSandbox';
import { extractToSandboxDirectory, packSandboxDirectory } from './ideAgent';
import { batchRun } from '@fastgpt/global/common/system/utils';
import { getLogger, LogCategories } from '../../../../common/logger';
import { S3_OBJECT_DELETE_DELAY_MS } from '../../../../common/s3/config/constants';
import {
  buildSandboxArchiveObjectKey,
  getS3SandboxSource,
  SANDBOX_ARCHIVE_UPLOAD_TTL_HOURS
} from '../../../../common/s3/sources/sandbox';
import { removeS3TTL, scheduleS3Deletion } from '../../../../common/s3/utils';
import {
  getAgentSandboxCommonConfig,
  getAgentSandboxLifecycleConcurrency,
  getAgentSandboxSecrets,
  getAgentSandboxStorageSizeGi,
  getInitialSandboxVolumeStorageSize,
  isAgentSandboxDynamicPvcResizeEnabled
} from '../config';
import {
  SANDBOX_LEASE_RENEW_INTERVAL_MS,
  SANDBOX_LEASE_TTL_MS,
  SANDBOX_PVC_RESIZE_INITIAL_GI
} from '../constants';
import { runWithSandboxPvcDiskFullRetry } from './pvcResize/service';
import { getOpenSandboxRuntimeConfig } from '../infrastructure/opensandbox/config';
import {
  createOpenSandboxResourceClient,
  createRuntimeOpenSandboxClient,
  disconnectSandbox,
  type OpenSandboxClient
} from '../infrastructure/opensandbox/opensandbox';
import type { SandboxCreateSpec } from '../infrastructure/opensandbox/type';
import {
  buildVolumeConfig,
  checkSessionVolumeExists,
  createSessionVolumeClaimName,
  deleteSessionVolume,
  getSessionVolumeClaimName,
  getSessionVolumeConfig
} from '../infrastructure/volume/service';
import { sanitizeSandboxError } from '../utils';
import { extractSandboxErrorDiagnostic } from '../observability/diagnostic';
import {
  isSandboxErrorRecorded,
  recordSandboxLifecycleOperationFailed,
  recordSandboxLifecycleRecoveryFailed,
  recordSandboxVolumeMissingEvent
} from '../observability/events';
import type { SandboxMetricStage } from '../observability/metrics';
import { withSandboxLease } from './lease';
import { SandboxOperationConflictError } from './lifecycle/error';
import {
  runSandboxLifecycleDeletion,
  runSandboxLifecycleOperation,
  type SandboxLifecycleDefinition,
  type SandboxLifecycleStep
} from './lifecycle/runner';
import {
  assertKnownSandboxSourceType,
  assertSandboxLifecycleControllable,
  buildArchivedBackupState,
  buildArchivedCheckpointSet,
  buildWarmStorageBackupPatch,
  canResumeSandboxOperation
} from './lifecycle/utils';
import { deleteOpenSandboxContainer, stopSandboxResourceWithinLease } from './resource';
import type { OwnedSandboxResource } from './runtime/type';

const logger = getLogger(LogCategories.MODULE.AI.SANDBOX);
const archiveSweepLeaseCache = new LeaseCache();
const SANDBOX_ARCHIVE_SWEEP_LEASE_KEY = 'agent-sandbox:archive-sweep';
const SANDBOX_ARCHIVE_KEYSET_BATCH_SIZE = 20;
const SANDBOX_ARCHIVE_RUN_RUNNING_TTL_MS = 60_000;
const SANDBOX_ARCHIVE_RUN_KEEPALIVE_INTERVAL_MS = 15_000;
const SANDBOX_ARCHIVE_RUN_FINISHED_TTL_MS = 60 * 60 * 1000;

type ArchiveCandidateSnapshot = Pick<SandboxInstanceDTO, 'status' | 'lastActiveAt'>;

type SandboxArchiveSingleResult =
  | { status: 'success'; resource: SandboxInstanceDTO }
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; error: string; cause?: unknown };

type ObserveStageFn = <R>(stage: SandboxMetricStage, fn: () => Promise<R>) => Promise<R>;

/** 归档/补备临时连接不刷新运行态 `lastActiveAt`，以 `createIfNotExists: false` 挂载已确认存在的既有持久卷（绝不触发新建空卷）。 */
export async function connectSandboxForArchive({
  resource,
  assertValid,
  signal,
  operationId,
  observeStage
}: {
  resource: SandboxInstanceDTO;
  assertValid: () => void;
  signal: AbortSignal;
  operationId?: string;
  observeStage: ObserveStageFn;
}): Promise<OpenSandboxClient> {
  const claimName = getSessionVolumeClaimName(resource.storage);
  if (!claimName) {
    throw new Error(`OpenSandbox ${resource.sandboxId} has no persisted workspace claimName`);
  }
  const sourceType = assertKnownSandboxSourceType(resource);
  const vmConfig = buildVolumeConfig(claimName);
  const sandbox = createRuntimeOpenSandboxClient({
    sandboxId: resource.sandboxId,
    remoteSandboxId: resource.instanceId,
    sourceType,
    volumes: vmConfig.volumes,
    createConfig: { metadata: { archive: 'true' } }
  });
  assertValid();
  await observeStage('provider_ensure', () => sandbox.ensureRunning({ signal, operationId }));
  return sandbox;
}

/** 仅删除 Mongo 中明确登记的 workspace PVC，不按前缀猜测其他 generation。 */
async function deleteSandboxVolumeResource(
  resource: SandboxInstanceDTO,
  observeStage: ObserveStageFn
) {
  const claimName = getSessionVolumeClaimName(resource.storage);
  if (!claimName) return;
  await observeStage('volume_delete', () => deleteSessionVolume(claimName));
}

/**
 * 把沙盒 `$HOME`（包含 `workspace/` 与用户安装的依赖/配置）整包流式打包为 `.tar.zst` 并上传至 S3 新代次键。
 *
 * 仅在目录完全为空（agent 返回 `204`）时返回 `sizeBytes: 0` 且不上传。
 */
export async function createAndUploadWorkspaceArchive(params: {
  sandbox: OpenSandboxClient;
  sandboxId: string;
  assertValid: () => void;
  signal: AbortSignal;
  excludePatterns?: string[];
  expiredTime?: Date;
}): Promise<SandboxArchiveInfoType> {
  const { signal, sandbox, sandboxId, excludePatterns, expiredTime } = params;
  const generation = randomUUID().replaceAll('-', '').slice(0, 12);
  const objectKey = buildSandboxArchiveObjectKey(sandboxId, generation);
  const archiveInfo = (sizeBytes: number): SandboxArchiveInfoType => ({
    objectKey,
    generation,
    format: 'tar.zst',
    sizeBytes,
    archivedAt: new Date()
  });

  const body = await packSandboxDirectory({
    sandbox,
    excludePatterns,
    assertValid: params.assertValid,
    signal
  });
  if (!body) return archiveInfo(0);

  params.assertValid();
  const { sizeBytes } = await getS3SandboxSource().uploadArchiveStream({
    key: objectKey,
    body,
    signal,
    ...(expiredTime ? { expiredTime } : {})
  });
  if (sizeBytes <= 0) {
    // 若已写入 Write-Ahead TTL 则交由 TTL 兜底，否则立即登记 0s Outbox 清理空对象，避免直删 S3。
    if (!expiredTime) {
      await scheduleS3Deletion({
        bucketName: 'private',
        key: objectKey,
        delayMs: 0
      }).catch(() => undefined);
    }
    throw new Error(`Received empty archive stream for sandbox ${sandboxId}`);
  }
  return archiveInfo(sizeBytes);
}

export type RestorableSandboxArchiveInfo = {
  objectKey: string;
  format: 'tar.zst';
  sizeBytes: number;
  generation?: string;
  archivedAt?: Date;
};

/** 在事务内转正新归档（移除 Write-Ahead TTL 并校验 `deletedCount >= 1`）并延迟 60s 删除被取代旧键。 */
export async function promoteUploadedArchiveTx(params: {
  newArchive?: SandboxArchiveInfoReadDTO;
  previousArchive?: SandboxArchiveInfoReadDTO;
  tx: DbSession;
}): Promise<void> {
  const { newArchive, previousArchive, tx } = params;
  if (newArchive?.objectKey && (newArchive.sizeBytes ?? 0) > 0) {
    const promoted = await removeS3TTL({ key: newArchive.objectKey, bucketName: 'private', tx });
    if ((promoted?.deletedCount ?? 0) < 1)
      throw new Error(
        `Sandbox archive write-ahead TTL expired before commit: ${newArchive.objectKey}`
      );
  }
  const prevKey = previousArchive?.objectKey;
  if (prevKey && prevKey !== newArchive?.objectKey && previousArchive?.sizeBytes !== 0)
    await scheduleS3Deletion({
      bucketName: 'private',
      key: prevKey,
      delayMs: S3_OBJECT_DELETE_DELAY_MS,
      tx
    });
}

/**
 * 校验已持久化归档元数据是否满足 `.tar.zst` 冷归档恢复所需字段：
 * - 仅要求恢复实际依赖的 `format === 'tar.zst'`、非负整数 `sizeBytes` 与非空 `objectKey`；
 * - 兼容仅缺展示用 `archivedAt` 或日志用 `generation` 的历史存量归档，并在合法时原样保留两者以便检查点回写不丢字段；
 * - 新增归档上传由 `SandboxArchiveInfoWriteSchema` 要求完整元数据。
 */
export function parseRestorableSandboxArchive(
  archive?: SandboxArchiveInfoReadDTO | null
): RestorableSandboxArchiveInfo | null {
  if (!archive || archive.format !== 'tar.zst') return null;
  if (
    typeof archive.sizeBytes !== 'number' ||
    !Number.isInteger(archive.sizeBytes) ||
    archive.sizeBytes < 0
  ) {
    return null;
  }
  if (typeof archive.objectKey !== 'string' || archive.objectKey.length === 0) {
    return null;
  }
  const validArchivedAt =
    archive.archivedAt instanceof Date && !Number.isNaN(archive.archivedAt.getTime())
      ? archive.archivedAt
      : undefined;
  return {
    objectKey: archive.objectKey,
    format: 'tar.zst',
    sizeBytes: archive.sizeBytes,
    ...(typeof archive.generation === 'string' && archive.generation.length > 0
      ? { generation: archive.generation }
      : {}),
    ...(validArchivedAt !== undefined ? { archivedAt: validArchivedAt } : {})
  };
}

const buildContainerCleanupSteps = (enabled: boolean, toPhase: string): SandboxLifecycleStep[] =>
  enabled
    ? [
        {
          fromPhase: 'claimed',
          toPhase,
          metricStage: 'provider_delete',
          run: ({ resource: c, lease: s }) =>
            deleteOpenSandboxContainer({
              sandboxId: c.sandboxId,
              instanceId: c.instanceId,
              signal: s.signal
            })
        }
      ]
    : [];

/** 将 PVC 404 且持有有效归档的实例原子收口为 `archived`（非空档保 `versionId`，空档清 `versionId`；绝不建空卷或删 S3）。 */
export async function convergeMissingVolumeToArchivedWithinLease(params: {
  resource: SandboxInstanceDTO;
  archive: RestorableSandboxArchiveInfo;
  lease: RedisLeaseContext;
  eventOperation: 'archive' | 'recover';
  matchLastActiveAt?: boolean;
  cleanupContainer?: boolean;
}): Promise<SandboxInstanceDTO> {
  const { resource, archive, lease, eventOperation, matchLastActiveAt, cleanupContainer } = params;
  const isRunning = resource.status === SandboxInstanceStatusEnum.running;
  return runSandboxLifecycleOperation({
    resource,
    lease,
    eventOperation,
    claim: {
      type: 'claim',
      matchLastActiveAt:
        resource.status === SandboxInstanceStatusEnum.stopped || Boolean(matchLastActiveAt),
      matchInstanceIdentity: isRunning,
      ...(cleanupContainer ? {} : { initialPhase: 'volumeDeleted' }),
      ...(!isRunning && resource.versionId && archive.sizeBytes === 0
        ? { set: { versionId: '' } }
        : {})
    },
    definition: {
      status: SandboxInstanceStatusEnum.archiving,
      steps: buildContainerCleanupSteps(Boolean(cleanupContainer), 'volumeDeleted'),
      finish: {
        type: 'complete',
        status: SandboxInstanceStatusEnum.archived,
        set: ({ resource: claimed }) =>
          buildArchivedCheckpointSet(
            claimed,
            parseRestorableSandboxArchive(claimed.storage?.archive) ?? archive
          ),
        unset: ['instanceId', 'storage.volumes', 'storage.mountPath']
      }
    }
  });
}

/** 处理确认 PVC 404 的实例：有归档保 S3 收口 `archived`，无归档清理空记录。 */
export async function handleMissingVolumeOnArchiveWithinLease(params: {
  resource: SandboxInstanceDTO;
  claimName: string;
  lease: RedisLeaseContext;
  eventOperation?: 'archive' | 'recover';
  matchLastActiveAt?: boolean;
  needsContainerCleanup?: boolean;
  previousStatus?: string;
  instanceId?: string;
}): Promise<SandboxArchiveSingleResult> {
  const { resource, claimName, lease, eventOperation = 'archive', matchLastActiveAt } = params;
  const cleanupContainer = Boolean(params.needsContainerCleanup);
  const archive = parseRestorableSandboxArchive(resource.storage?.archive);
  const log = (fallbackAction: 'preserve_archive' | 'cleanup_unarchived') =>
    recordSandboxVolumeMissingEvent({
      operation: 'archive',
      fallbackAction,
      previousStatus: params.previousStatus ?? resource.status,
      resource,
      claimName,
      instanceId: params.instanceId ?? resource.instanceId,
      ...(archive ? { archive } : {})
    });
  if (archive) {
    const completed = await convergeMissingVolumeToArchivedWithinLease({
      resource,
      archive,
      lease,
      eventOperation,
      matchLastActiveAt,
      cleanupContainer
    });
    log('preserve_archive');
    return { status: 'success', resource: completed };
  }
  await runSandboxLifecycleDeletion({
    resource,
    lease,
    eventOperation,
    claim: {
      type: 'claim',
      matchLastActiveAt:
        resource.status === SandboxInstanceStatusEnum.stopped || Boolean(matchLastActiveAt),
      matchInstanceIdentity: resource.status === SandboxInstanceStatusEnum.running
    },
    definition: {
      status: SandboxInstanceStatusEnum.deleting,
      steps: buildContainerCleanupSteps(cleanupContainer, 'providerDeleted'),
      finish: { type: 'delete' }
    }
  });
  log('cleanup_unarchived');
  return {
    status: 'skipped',
    reason: 'Sandbox volume is missing and no archive exists; removed empty record'
  };
}

/**
 * 把 S3 `.tar.zst` 归档流式解压到新建的空 `$HOME` PVC。
 *
 * 恢复目标总是本次 `restoring` 新分配的空卷，因此空归档无需任何操作；同一阶段重试时重复解压同一归档是幂等的。
 * 若开启动态 PVC 扩容时因极端压缩比估算偏小导致解压触发 `ENOSPC`，自动在线扩至对应来源存储上限后重试一次。
 */
async function restoreWorkspaceArchive(params: {
  sandbox: OpenSandboxClient;
  sandboxId: string;
  archive: RestorableSandboxArchiveInfo;
  assertValid: () => void;
  signal: AbortSignal;
}) {
  const { sandbox, sandboxId, archive, signal } = params;
  if (archive.sizeBytes === 0) return;

  const extractOnce = () =>
    extractToSandboxDirectory({
      sandbox,
      openBody: () =>
        getS3SandboxSource().downloadArchiveStream({ key: archive.objectKey, sandboxId, signal }),
      assertValid: params.assertValid,
      signal
    });

  await runWithSandboxPvcDiskFullRetry({
    sandbox,
    strategy: 'max',
    signal,
    assertValid: params.assertValid,
    run: extractOnce
  });

  logger.info('Sandbox home restored from .tar.zst archive', {
    sandboxId,
    generation: archive.generation
  });
}

/** 在已持有的 Sandbox Lease 内执行归档流水线（上传 `.tar.zst` 到 S3、销毁容器并删除 PVC）。 */
export async function archiveSandboxResourceWithinLease(params: {
  resource: SandboxInstanceDTO;
  lease: RedisLeaseContext;
  expected?: ArchiveCandidateSnapshot;
  now?: Date;
  eventOperation?: 'archive' | 'recover';
}): Promise<SandboxArchiveSingleResult> {
  const { lease, expected, eventOperation = 'archive' } = params;
  const current = params.resource;
  // 带派发/扫盘快照约束时优先校验候选资格，避免他人提前归档被误计为本轮成功或放行已状态漂移的实例。
  if (expected) {
    if (current.status === SandboxInstanceStatusEnum.archived) {
      return { status: 'skipped', reason: 'Sandbox is already archived' };
    }
    if (
      current.status !== expected.status ||
      new Date(current.lastActiveAt).getTime() !== new Date(expected.lastActiveAt).getTime()
    ) {
      return { status: 'skipped', reason: 'Resource became active or changed state' };
    }
  }
  if (current.status === SandboxInstanceStatusEnum.archived) {
    return { status: 'success', resource: current };
  }
  if (
    current.status !== SandboxInstanceStatusEnum.running &&
    current.status !== SandboxInstanceStatusEnum.stopped &&
    current.status !== SandboxInstanceStatusEnum.archiving
  ) {
    return { status: 'skipped', reason: `Sandbox is ${current.status}` };
  }
  if (
    current.status === SandboxInstanceStatusEnum.archiving &&
    !canResumeSandboxOperation(current, params.now)
  ) {
    return { status: 'skipped', reason: 'Sandbox archive operation is still active' };
  }

  const startedFromStopped =
    current.status === SandboxInstanceStatusEnum.stopped ||
    (current.status === SandboxInstanceStatusEnum.archiving &&
      current.operation?.previousStatus === SandboxInstanceStatusEnum.stopped &&
      current.operation?.phase === 'claimed');

  let sandbox: OpenSandboxClient | undefined;
  let reachedArchiveUploaded = false;
  let containerDeleted = false;
  try {
    // 1. 上传前只读校验温盘 PVC 是否存在（绝不调用会自动建空卷的 ensureSessionVolume）：
    //    仅对尚未进入 archiveUploaded 后的阶段执行预检，已上传完成的崩溃续跑直接推完清理。
    const isPreUploadPhase =
      current.status !== SandboxInstanceStatusEnum.archiving ||
      current.operation?.phase === 'claimed';
    if (isPreUploadPhase) {
      assertSandboxLifecycleControllable(current);
      const claimName = getSessionVolumeClaimName(current.storage);
      if (claimName) {
        lease.assertValid();
        const volumeExists = await checkSessionVolumeExists(claimName, { signal: lease.signal });
        lease.assertValid();
        if (!volumeExists) {
          const previousStatus =
            current.status === SandboxInstanceStatusEnum.archiving
              ? (current.operation?.previousStatus ?? current.status)
              : current.status;
          const needsContainerCleanup =
            Boolean(current.instanceId) ||
            current.status === SandboxInstanceStatusEnum.running ||
            current.status === SandboxInstanceStatusEnum.archiving ||
            current.operation?.previousStatus === SandboxInstanceStatusEnum.running;

          if (needsContainerCleanup) {
            // 固定版 K8s volume-manager 对 Terminating 与已删除 PVC 均返回 404；
            // 清理前必须只读确认远端容器已进入 UnExist，存活或状态未决时保留现场 fail-fast，防止误删仍持有温数据的 Pod。
            const client = createOpenSandboxResourceClient({
              sandboxId: current.sandboxId,
              instanceId: current.instanceId
            });
            try {
              const info = await client.getInfo({ signal: lease.signal });
              lease.assertValid();
              if (info && info.status.state !== 'UnExist') {
                throw new Error(
                  `Sandbox ${current.sandboxId} volume is missing while remote container is still ${info.status.state}`
                );
              }
            } finally {
              await disconnectSandbox(client);
            }
          }

          // running 丢卷前先经 stopSandboxResourceWithinLease 原子围栏转 stopped，阻断无主锁并发 commitRunningBackup 竞态。
          const target =
            current.status === SandboxInstanceStatusEnum.running
              ? await stopSandboxResourceWithinLease({
                  current,
                  ...(expected ? { matchLastActiveAt: current.lastActiveAt } : {}),
                  lease
                })
              : current;
          if (!target) {
            return { status: 'skipped', reason: 'Resource was modified or occupied' };
          }
          return await handleMissingVolumeOnArchiveWithinLease({
            resource: target,
            claimName,
            lease,
            eventOperation,
            matchLastActiveAt: target === current && Boolean(expected),
            needsContainerCleanup: target === current && needsContainerCleanup,
            previousStatus,
            instanceId: current.instanceId
          });
        }
      }
    }

    // 2. 满 7 天免重启直转快路径（仅 stopped、无 instanceId、cleanStoppedAt >= lastActiveAt）；
    //    sizeBytes === 0 跳过 HEAD；sizeBytes > 0 必调 S3 HEAD（禁吞错），HEAD === false 清旧 cleanStoppedAt 回落重打。
    const cleanAt = current.storage?.backupState?.cleanStoppedAt;
    const cleanArchive =
      current.status === SandboxInstanceStatusEnum.stopped &&
      !current.instanceId &&
      cleanAt instanceof Date &&
      cleanAt.getTime() >= current.lastActiveAt.getTime()
        ? parseRestorableSandboxArchive(current.storage?.archive)
        : null;
    let canSkipRepackOnArchive = cleanArchive?.sizeBytes === 0;
    if (cleanArchive && cleanArchive.sizeBytes > 0) {
      lease.assertValid();
      canSkipRepackOnArchive = await getS3SandboxSource().isObjectExists(cleanArchive.objectKey);
      lease.assertValid();
      if (!canSkipRepackOnArchive) {
        logger.warn('Clean-stopped sandbox S3 archive missing on HEAD; falling back to repack', {
          sandboxId: current.sandboxId,
          objectKey: cleanArchive.objectKey
        });
      }
    }

    const definition: SandboxLifecycleDefinition = {
      status: SandboxInstanceStatusEnum.archiving,
      steps: [
        {
          fromPhase: 'claimed',
          toPhase: 'archiveUploaded',
          run: async ({ resource: claimed, operationId, assertValid, observeStage }) => {
            sandbox = await connectSandboxForArchive({
              resource: claimed,
              assertValid,
              signal: lease.signal,
              operationId,
              observeStage
            });
            assertValid();
            const backupStartedAt = new Date();
            const archiveInfo = await observeStage('archive_upload', () =>
              createAndUploadWorkspaceArchive({
                sandbox: sandbox!,
                sandboxId: claimed.sandboxId,
                signal: lease.signal,
                assertValid,
                expiredTime: addHours(new Date(), SANDBOX_ARCHIVE_UPLOAD_TTL_HOURS)
              })
            );
            return {
              storage: {
                ...(claimed.storage ?? {}),
                archive: archiveInfo,
                backupState: { lastSnapshotAt: backupStartedAt }
              },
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
          fromPhase: 'archiveUploaded',
          toPhase: 'providerDeleted',
          metricStage: 'provider_delete',
          run: async ({ resource: claimed, lease: stepLease }) => {
            reachedArchiveUploaded = true;
            if (sandbox) {
              await sandbox.delete({ signal: stepLease.signal });
            } else {
              await deleteOpenSandboxContainer({
                sandboxId: claimed.sandboxId,
                instanceId: claimed.instanceId,
                signal: stepLease.signal
              });
            }
            containerDeleted = true;
          }
        },
        {
          fromPhase: 'providerDeleted',
          toPhase: 'volumeDeleted',
          run: async ({ resource: claimed, observeStage }) => {
            await deleteSandboxVolumeResource(claimed, observeStage);
          }
        }
      ],
      finish: {
        type: 'complete',
        status: SandboxInstanceStatusEnum.archived,
        set: ({ resource: claimed }) => buildArchivedCheckpointSet(claimed),
        unset: ['instanceId', 'storage.volumes', 'storage.mountPath']
      }
    };

    const completed = await runSandboxLifecycleOperation({
      resource: current,
      lease,
      eventOperation,
      definition,
      claim: {
        type: 'claim',
        matchLastActiveAt: canSkipRepackOnArchive || Boolean(expected),
        ...(canSkipRepackOnArchive ? { initialPhase: 'providerDeleted' } : {}),
        ...(cleanArchive && !canSkipRepackOnArchive
          ? {
              set: {
                storage: buildWarmStorageBackupPatch({
                  storage: current.storage,
                  mode: 'strip_clean_stop'
                })
              }
            }
          : {})
      }
    });

    return { status: 'success', resource: completed };
  } catch (error) {
    if (error instanceof SandboxOperationConflictError) {
      return { status: 'skipped', reason: 'Resource was modified or occupied' };
    }
    if (
      startedFromStopped &&
      sandbox &&
      !reachedArchiveUploaded &&
      !containerDeleted &&
      !lease.signal.aborted
    ) {
      await sandbox.stop().catch(() => undefined);
    }
    const diagnostic = extractSandboxErrorDiagnostic(error);
    // 生命周期执行器内抛出的错误已记录过稳定错误日志与事件，此处仅兜底 runner 之外的异常。
    if (!isSandboxErrorRecorded(error)) {
      if (eventOperation === 'recover') {
        recordSandboxLifecycleRecoveryFailed({
          resource: current,
          phase: current.operation?.phase,
          previousStatus: current.operation?.previousStatus,
          error,
          diagnostic
        });
      } else {
        recordSandboxLifecycleOperationFailed({
          operation: 'archive',
          resource: current,
          phase: current.operation?.phase,
          previousStatus: current.operation?.previousStatus,
          error,
          diagnostic
        });
      }
    }
    return { status: 'failed', error: diagnostic.message, cause: error };
  } finally {
    if (sandbox) await disconnectSandbox(sandbox);
  }
}

/** 公开入口取得锁后重读；锁内编排直接消费当前快照，避免重复查询。 */
async function readAndArchiveSandbox(params: {
  sandboxId: string;
  lease: RedisLeaseContext;
  expected?: ArchiveCandidateSnapshot;
  now?: Date;
}): Promise<SandboxArchiveSingleResult> {
  const resource = await injectRepo(SandboxInstanceRepoToken).findBySandboxId({
    sandboxId: params.sandboxId
  });
  if (!resource) {
    return { status: 'skipped', reason: 'Sandbox record no longer exists' };
  }
  return archiveSandboxResourceWithinLease({
    resource,
    lease: params.lease,
    expected: params.expected,
    now: params.now
  });
}

/** 持非阻塞单实例租约重读并归档单个 sandbox，供直接触发、定时扫盘与批量派发共用。 */
async function archiveSingleSandbox(params: {
  sandboxId: string;
  expected?: ArchiveCandidateSnapshot;
}): Promise<SandboxArchiveSingleResult> {
  const { sandboxId, expected } = params;
  try {
    return await withSandboxLease({
      sandboxId,
      label: `archive-sandbox${expected ? '' : '-now'}:${sandboxId}`,
      waitTimeoutMs: 0,
      fn: (lease) =>
        readAndArchiveSandbox({
          sandboxId,
          lease,
          expected
        })
    });
  } catch (error) {
    if (error instanceof RedisLeaseUnavailableError) {
      return {
        status: 'skipped',
        reason: expected ? 'Sandbox lease is held by foreground' : 'Sandbox lease is held'
      };
    }
    throw error;
  }
}

/** 持非阻塞单实例租约立即归档单个 sandbox（既有上游导出，供沙盒集成测试调用）。 */
export async function archiveSandboxResource(
  resource: SandboxInstanceDTO
): Promise<SandboxArchiveSingleResult> {
  return archiveSingleSandbox({ sandboxId: resource.sandboxId });
}

/**
 * 按 `(lastActiveAt, _id)` 无状态 keyset 分批扫描并冷归档候选，受 `common.lifecycleConcurrency` 限制防止风暴；
 * 每次翻页与派发前同步校验扫盘租约，失租立即停止，并彻底规避 Mongo 长游标 10 分钟空闲超时。
 */
async function archiveSandboxCandidates(params: {
  statuses: readonly ('running' | 'stopped')[];
  sweepLease: RedisLeaseContext;
  inactiveBefore?: Date;
  activeAtOrBefore?: Date;
  onResult?: (result: SandboxArchiveSingleResult) => void;
}) {
  const { statuses, sweepLease, inactiveBefore, activeAtOrBefore, onResult } = params;
  const sandboxRepo = injectRepo(SandboxInstanceRepoToken);
  let cursor: SandboxArchiveCandidateCursor | undefined;

  while (true) {
    // 同步校验截止时间，避免到期定时器尚未触发时仍凭未 abort 的 signal 派发新批次。
    sweepLease.assertValid();
    // 每批读取最新并发配置，确保后台调整热生效且拉取量不小于并发上限。
    const concurrency = getAgentSandboxLifecycleConcurrency();
    const batchLimit = Math.max(SANDBOX_ARCHIVE_KEYSET_BATCH_SIZE, concurrency);
    const { items: candidates, nextCursor } = await sandboxRepo.findArchiveCandidates({
      statuses,
      inactiveBefore,
      activeAtOrBefore,
      cursor,
      limit: batchLimit
    });
    if (candidates.length === 0 && !nextCursor) return;

    if (candidates.length > 0) {
      await batchRun({
        arr: candidates,
        fn: async (candidate) => {
          sweepLease.assertValid();
          const result = await archiveSingleSandbox({
            sandboxId: candidate.sandboxId,
            expected: { status: candidate.status, lastActiveAt: candidate.lastActiveAt }
          }).catch((error): SandboxArchiveSingleResult => {
            const diagnostic = extractSandboxErrorDiagnostic(error);
            if (!isSandboxErrorRecorded(error)) {
              recordSandboxLifecycleOperationFailed({
                operation: 'archive',
                error,
                diagnostic,
                context: { sandboxId: candidate.sandboxId }
              });
            }
            return { status: 'failed', error: diagnostic.message, cause: error };
          });
          onResult?.(result);
        },
        batchSize: concurrency
      });
    }

    if (!nextCursor) {
      return;
    }
    cursor = nextCursor;
  }
}

/** 非阻塞获取可续租分布式租约；入口已被占用时返回 `{ acquired: false }`（临界区内部同名异常继续上抛）。 */
export async function tryWithSandboxKeyLease<T>(params: {
  key: string;
  label: string;
  fn: (lease: RedisLeaseContext) => Promise<T>;
}): Promise<{ acquired: true; value: T } | { acquired: false }> {
  let entered = false;
  try {
    return {
      acquired: true,
      value: await archiveSweepLeaseCache.withLease({
        ...params,
        ttlMs: SANDBOX_LEASE_TTL_MS,
        renewIntervalMs: SANDBOX_LEASE_RENEW_INTERVAL_MS,
        fn: (lease) => ((entered = true), params.fn(lease))
      })
    };
  } catch (error) {
    if (!entered && error instanceof RedisLeaseUnavailableError) return { acquired: false };
    throw error;
  }
}

/**
 * 扫描并冷归档超期闲置的 `stopped` 沙盒。
 * 通过可自动续租的分布式扫描租约串行化全局归档轮次，避免长耗时归档跨轮次叠加并发。
 */
export async function archiveInactiveSandboxes(now = new Date()) {
  const res = await tryWithSandboxKeyLease({
    key: SANDBOX_ARCHIVE_SWEEP_LEASE_KEY,
    label: 'archive-inactive-sandboxes',
    fn: async (sweepLease) => {
      const inactiveBefore = subDays(now, getAgentSandboxCommonConfig().archiveInactiveDays);
      await archiveSandboxCandidates({
        statuses: [SandboxInstanceStatusEnum.stopped],
        sweepLease,
        inactiveBefore
      });
    }
  });
  if (!res.acquired) {
    logger.info('Skipped sandbox archive sweep because a previous run is still active');
  }
}

/** 单写者归档运行记录追踪器：串行化进度写入与 15s TTL 续期，每次写入前校验租约仍有效，终态保留 1h。 */
function createArchiveRunTracker(params: {
  runId: string;
  matchedCount: number;
  lease: RedisLeaseContext;
}) {
  const state: SandboxArchiveRun = {
    runId: params.runId,
    matchedCount: params.matchedCount,
    succeeded: 0,
    skipped: 0,
    failed: 0,
    finished: false
  };

  let writeChain: Promise<void> = Promise.resolve();
  let keepaliveTimer: ReturnType<typeof setInterval> | undefined;

  const snapshot = (): SandboxArchiveRun => ({
    runId: state.runId,
    matchedCount: state.matchedCount,
    succeeded: state.succeeded,
    skipped: state.skipped,
    failed: state.failed,
    ...(state.interrupted ? { interrupted: true } : {}),
    ...(state.reason ? { reason: state.reason } : {}),
    finished: state.finished
  });

  const persist = (): Promise<void> => {
    const next = writeChain.then(async () => {
      params.lease.assertValid();
      const ttlMs = state.finished
        ? SANDBOX_ARCHIVE_RUN_FINISHED_TTL_MS
        : SANDBOX_ARCHIVE_RUN_RUNNING_TTL_MS;
      await sandboxArchiveRunCache.save({ run: snapshot(), ttlMs });
    });
    writeChain = next.catch((error) => {
      logger.warn('Failed to persist sandbox archive run state', {
        runId: state.runId,
        finished: state.finished,
        error
      });
    });
    return next;
  };

  return {
    async start(): Promise<SandboxArchiveRun> {
      await persist();
      keepaliveTimer = setInterval(() => {
        if (state.finished || params.lease.signal.aborted) return;
        void persist().catch(() => undefined);
      }, SANDBOX_ARCHIVE_RUN_KEEPALIVE_INTERVAL_MS);
      keepaliveTimer.unref?.();
      return snapshot();
    },
    record(result: SandboxArchiveSingleResult) {
      if (result.status === 'success') {
        state.succeeded += 1;
      } else if (result.status === 'skipped') {
        state.skipped += 1;
        // 已有失败或任务中断原因时优先保留，避免被后续 skip 原因覆盖。
        if (state.failed === 0 && !state.interrupted && result.reason) {
          state.reason = sanitizeSandboxError({
            error: result.reason,
            secrets: getAgentSandboxSecrets()
          });
        }
      } else {
        state.failed += 1;
        state.reason = sanitizeSandboxError({
          error: result.error,
          secrets: getAgentSandboxSecrets()
        });
      }
      state.matchedCount = Math.max(
        state.matchedCount,
        state.succeeded + state.skipped + state.failed
      );
      void persist().catch(() => undefined);
    },
    recordRunFailure(error: unknown) {
      // 扫盘分页、租约失效等任务级异常单独标记 interrupted，不计入逐实例 failed。
      state.interrupted = true;
      state.reason = sanitizeSandboxError({
        error,
        secrets: getAgentSandboxSecrets()
      });
    },
    async finish() {
      if (keepaliveTimer !== undefined) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = undefined;
      }
      state.finished = true;
      await persist().catch(() => undefined);
    }
  };
}

/**
 * 统一的租约内异步归档派发器（单实例与批量共用）：
 * - 响应 Promise 严格只结算一次：锁内完成决策后立即返回 `dispatched` / `empty`，锁前冲突返回 `busy`，其余锁前异常透传拒绝；
 * - 锁内派发后执行异常统一记录到 run 快照并在 `finally` 中收敛为 `finished: true`。
 */
async function dispatchAfterLeaseEntry(params: {
  acquireLease: (fn: (lease: RedisLeaseContext) => Promise<void>) => Promise<void>;
  prepare: (lease: RedisLeaseContext) => Promise<
    | { outcome: 'empty' }
    | {
        outcome: 'dispatched';
        matchedCount: number;
        execute: (record: (result: SandboxArchiveSingleResult) => void) => Promise<void>;
      }
  >;
  logContext: Record<string, unknown>;
}): Promise<AgentSandboxOpsArchiveResponse> {
  let settled = false;
  let resolveResponse!: (res: AgentSandboxOpsArchiveResponse) => void;
  let rejectResponse!: (error: unknown) => void;
  const responsePromise = new Promise<AgentSandboxOpsArchiveResponse>((resolve, reject) => {
    resolveResponse = (res) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    rejectResponse = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
  });

  const backgroundTask = params
    .acquireLease(async (lease) => {
      const decision = await params.prepare(lease);
      if (decision.outcome === 'empty') {
        resolveResponse({ outcome: 'empty' });
        return;
      }

      const tracker = createArchiveRunTracker({
        runId: randomUUID(),
        matchedCount: decision.matchedCount,
        lease
      });
      const initialRun = await tracker.start();
      resolveResponse({ outcome: 'dispatched', run: initialRun });

      try {
        await decision.execute((result) => tracker.record(result));
      } catch (error) {
        logger.error('Admin archive background execution failed', {
          ...params.logContext,
          runId: initialRun.runId,
          error
        });
        tracker.recordRunFailure(error);
      } finally {
        await tracker.finish();
      }
    })
    .catch((error) => {
      if (!settled) {
        if (error instanceof RedisLeaseUnavailableError) {
          resolveResponse({ outcome: 'busy' });
          return;
        }
        rejectResponse(error);
        return;
      }
      logger.error('Admin archive background lease task failed', {
        ...params.logContext,
        error
      });
    });
  void backgroundTask;

  return responsePromise;
}

/**
 * 管理员冷归档统一异步派发入口（支持单实例与批量范围）：
 * - 单实例：抢占非阻塞单实例租约后立即返回 `dispatched`（`matchedCount: 1`），后台重读并执行归档状态机；
 * - 批量：抢占与 cron 共享的全局归档扫盘租约，按派发时刻 `cutoff` 统计初始匹配数并直接复用无状态 keyset 扫盘
 *   （`lastActiveAt <= cutoff`），保持 O(20) 常量内存、无人工条数上限、无 Redis 目标快照生命周期风险，且派发后新建/活跃实例不会被卷入。
 */
export async function dispatchSandboxArchive(
  params: AgentSandboxOpsArchiveBody
): Promise<AgentSandboxOpsArchiveResponse> {
  if (params.scope === 'instance') {
    const { sandboxId } = params;
    logger.info('Dispatching admin ops instance sandbox archive', { sandboxId });
    return dispatchAfterLeaseEntry({
      logContext: { scope: 'instance', sandboxId },
      acquireLease: (fn) =>
        withSandboxLease({
          sandboxId,
          label: `archive-sandbox-now:${sandboxId}`,
          waitTimeoutMs: 0,
          fn
        }),
      prepare: async (lease) => ({
        outcome: 'dispatched',
        matchedCount: 1,
        execute: async (record) => {
          record(await readAndArchiveSandbox({ sandboxId, lease }));
        }
      })
    });
  }

  const targetStatuses: readonly ('running' | 'stopped')[] = params.includeRunning
    ? [SandboxInstanceStatusEnum.stopped, SandboxInstanceStatusEnum.running]
    : [SandboxInstanceStatusEnum.stopped];
  logger.info('Dispatching admin ops batch sandbox archive', {
    includeRunning: params.includeRunning
  });
  return dispatchAfterLeaseEntry({
    logContext: { scope: 'batch', includeRunning: params.includeRunning },
    acquireLease: (fn) =>
      archiveSweepLeaseCache.withLease({
        key: SANDBOX_ARCHIVE_SWEEP_LEASE_KEY,
        label: 'admin-batch-archive-sandboxes',
        ttlMs: SANDBOX_LEASE_TTL_MS,
        renewIntervalMs: SANDBOX_LEASE_RENEW_INTERVAL_MS,
        fn
      }),
    prepare: async (sweepLease) => {
      sweepLease.assertValid();
      const cutoff = new Date();
      const matchedCount = await injectRepo(SandboxInstanceRepoToken).countArchiveCandidates({
        statuses: targetStatuses,
        activeAtOrBefore: cutoff
      });
      if (matchedCount === 0) {
        return { outcome: 'empty' };
      }
      return {
        outcome: 'dispatched',
        matchedCount,
        execute: (record) =>
          archiveSandboxCandidates({
            statuses: targetStatuses,
            sweepLease,
            activeAtOrBefore: cutoff,
            onResult: record
          })
      };
    }
  });
}

/**
 * 在运行编排已有的 lifecycle lease 内恢复 `.tar.zst` 冷归档。
 *
 * - Step 1 (`claimed -> volumeAssigned`): 生成新 generation PVC `claimName`，同时完整保留 `storage.archive`。
 * - Step 2 (`volumeAssigned -> archiveInstalled`): 建卷起容器，从 S3 流式下载 `.tar.zst` 并校验解压。
 */
export async function restoreArchivedSandboxWithinLease(params: {
  resource: OwnedSandboxResource;
  lease: RedisLeaseContext;
  resourceLimit?: Partial<SandboxResourceLimitsType>;
  createConfig?: SandboxCreateSpec;
}) {
  const { resource, lease } = params;
  const archive = parseRestorableSandboxArchive(resource.storage?.archive);
  if (!archive) {
    throw new Error(`Sandbox ${resource.sandboxId} has no valid tar.zst archive metadata`);
  }

  const { image: runtimeImage } = getOpenSandboxRuntimeConfig({
    createConfig: params.createConfig
  });
  let sandbox: OpenSandboxClient | undefined;
  try {
    return await runSandboxLifecycleOperation({
      resource,
      lease,
      claim: { type: 'claim', previousStatus: 'archived' },
      definition: {
        status: 'restoring',
        steps: [
          {
            fromPhase: 'claimed',
            toPhase: 'volumeAssigned',
            run: async ({ resource: claimed }) => {
              const claimName = createSessionVolumeClaimName({ sandboxId: claimed.sandboxId });
              const volumeResult = buildVolumeConfig(claimName);
              const restoredBackupState = buildArchivedBackupState(claimed.storage?.backupState);
              const nextStorage: SandboxStoragePatch = {
                ...volumeResult.storage,
                archive,
                ...(restoredBackupState ? { backupState: restoredBackupState } : {})
              };
              return {
                storage: nextStorage,
                ...(runtimeImage ? { image: runtimeImage } : {}),
                ...(params.resourceLimit ? { limit: params.resourceLimit } : {})
              };
            }
          },
          {
            fromPhase: 'volumeAssigned',
            toPhase: 'archiveInstalled',
            run: async ({ resource: claimed, operationId, assertValid, observeStage }) => {
              const claimName = getSessionVolumeClaimName(claimed.storage);
              if (!claimName) {
                throw new Error(
                  `OpenSandbox ${claimed.sandboxId} has no assigned workspace claimName`
                );
              }
              const sourceType = assertKnownSandboxSourceType(claimed);

              const storageSize = (() => {
                if (!isAgentSandboxDynamicPvcResizeEnabled()) {
                  return getInitialSandboxVolumeStorageSize(sourceType);
                }
                const maxGi = getAgentSandboxStorageSizeGi(sourceType);
                if (archive.sizeBytes <= 0) return `${SANDBOX_PVC_RESIZE_INITIAL_GI}Gi`;
                // 按常见 `.tar.zst` 4× 解压比 + 8% 文件系统开销 + 200MiB 余量预估初卷；极端高压缩比由解压 ENOSPC 重试兜底。
                const neededBytes = archive.sizeBytes * 4 * 1.08 + 200 * MIB_BYTES;
                const targetGi = Math.min(
                  maxGi,
                  Math.max(SANDBOX_PVC_RESIZE_INITIAL_GI, Math.ceil(neededBytes / GIB_BYTES))
                );
                return `${targetGi}Gi`;
              })();
              const vmConfig = await observeStage('ensure_volume', () =>
                getSessionVolumeConfig(claimName, { storageSize })
              );
              assertValid();
              sandbox = createRuntimeOpenSandboxClient({
                sandboxId: claimed.sandboxId,
                sourceType,
                volumes: vmConfig.volumes,
                createConfig: params.createConfig
              });
              await observeStage('provider_ensure', () =>
                sandbox!.ensureRunning({ signal: lease.signal, operationId })
              );
              assertValid();
              await observeStage('archive_restore', () =>
                restoreWorkspaceArchive({
                  sandbox: sandbox!,
                  sandboxId: claimed.sandboxId,
                  archive,
                  signal: lease.signal,
                  assertValid
                })
              );
              return sandbox.id ? { instanceId: sandbox.id } : undefined;
            }
          }
        ],
        finish: { type: 'complete', status: 'running', touchActive: true }
      }
    });
  } finally {
    if (sandbox) await disconnectSandbox(sandbox);
  }
}
