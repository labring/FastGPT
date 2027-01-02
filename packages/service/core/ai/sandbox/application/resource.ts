/**
 * Sandbox 资源生命周期编排。
 *
 * 所有远端 stop/delete 都在 Lifecycle Lease 内先抢占 Mongo operation。
 */
import { injectRepo } from '@fastgpt/dal/db/container';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { SandboxInstanceRepoToken } from '@fastgpt/dal/db/repos/sandboxInstance/repo';
import type {
  SandboxInstanceDTO,
  SandboxOrphanReconcileSnapshotDTO,
  SandboxResourceRef
} from '@fastgpt/dal/db/repos/sandboxInstance/repo.type';
import { redisCacheAdapter } from '@fastgpt/dal/redis/adapter';
import { RedisLeaseUnavailableError, type RedisLeaseContext } from '@fastgpt/dal/redis/caches';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { batchRun, batchRunSettled } from '@fastgpt/global/common/system/utils';
import {
  expectedOperationByStatus,
  SandboxInstanceStatusEnum
} from '@fastgpt/global/core/ai/sandbox/constants';
import type { SandboxSourceType } from '@fastgpt/global/core/ai/sandbox/type';
import { getLogger, LogCategories } from '../../../../common/logger';
import { scheduleS3Deletion } from '../../../../common/s3/utils';
import {
  getAgentSandboxLifecycleConcurrency,
  isAgentSandboxOpenSandboxConfigured
} from '../config';
import { getOpenSandboxClientConfig } from '../infrastructure/opensandbox/config';
import {
  createOpenSandboxResourceClient,
  disconnectSandbox,
  killManagedOpenSandboxById,
  listManagedOpenSandboxes,
  type ManagedOpenSandboxItem
} from '../infrastructure/opensandbox/opensandbox';
import {
  deleteSessionVolume,
  getOrphanVolumeMarkerKey,
  getSessionVolumeClaimName,
  listSessionVolumes,
  parseSandboxIdFromVolumeClaimName
} from '../infrastructure/volume/service';
import { getVolumeManagerEnvConfig } from '../infrastructure/volume/config';
import {
  ORPHAN_VOLUME_GRACE_PERIOD_MS,
  ORPHAN_VOLUME_OBSERVATION_TTL_SECONDS,
  SANDBOX_STALE_OPERATION_TIMEOUT_MS
} from '../constants';
import {
  isSandboxErrorRecorded,
  recordSandboxLifecycleOperationFailed,
  recordSandboxLifecycleRecoveryFailed,
  recordSandboxOrphanReconciledEvent,
  recordSandboxOrphanReconciliationFailed
} from '../observability/events';
import { withSandboxLease } from './lease';
import { SandboxLifecycleStateError, SandboxOperationConflictError } from './lifecycle/error';
import {
  runSandboxLifecycleOperation,
  runSandboxLifecycleDeletion,
  type SandboxLifecycleDefinition,
  type SandboxLifecycleStep
} from './lifecycle/runner';
import {
  assertSandboxLifecycleControllable,
  buildWarmStorageBackupPatch,
  canResumeSandboxOperation
} from './lifecycle/utils';

const logger = getLogger(LogCategories.MODULE.AI.SANDBOX);
const ORPHAN_CONTAINER_GRACE_PERIOD_MS = 10 * 60_000;

export type SandboxBatchDeleteFailure = {
  sandboxId: string;
  sourceId?: string;
  error: string;
};

/** 批量清理 Sandbox 失败时抛出，保留每条失败实例的 `sandboxId` 与可选 `sourceId` 以便调用方精确归因。 */
export class SandboxBatchDeleteError extends Error {
  readonly failures: ReadonlyArray<SandboxBatchDeleteFailure>;

  constructor(failures: ReadonlyArray<SandboxBatchDeleteFailure>) {
    super(`Failed to delete ${failures.length} sandbox resources`);
    this.name = 'SandboxBatchDeleteError';
    this.failures = failures;
  }
}

/** 仅销毁 OpenSandbox 容器实例，持久卷与 S3 清理由外层 checkpoint 保证幂等，供删除、归档复用。 */
export async function deleteOpenSandboxContainer(params: {
  sandboxId: string;
  instanceId?: string;
  signal?: AbortSignal;
}): Promise<void> {
  const client = createOpenSandboxResourceClient({
    sandboxId: params.sandboxId,
    instanceId: params.instanceId
  });
  try {
    await client.delete({
      signal: params.signal
    });
  } finally {
    await disconnectSandbox(client);
  }
}

/**
 * 删除接管旧过渡态前等待不可取消远端请求的保守隔离窗口。
 * 错误也可能来自超时或租约丢失，不能据此认定远端请求已终止。
 */
const assertDeleteCanFenceCurrentOperation = (resource: SandboxInstanceDTO) => {
  // 跨版本未知状态/来源/操作元数据禁止绕过隔离窗口执行破坏性删除
  assertSandboxLifecycleControllable(resource);
  if (!expectedOperationByStatus[resource.status]) return;
  if (!canResumeSandboxOperation(resource)) {
    throw new SandboxLifecycleStateError(
      resource.status,
      `Sandbox ${resource.sandboxId} is still inside the ${resource.status} delete isolation window`
    );
  }
};

/** 停止一条已发布的 running 资源；状态抢占失败时不会触发远端 stop。 */
export async function stopSandboxResource(
  resource: SandboxResourceRef,
  options?: { waitTimeoutMs?: number }
): Promise<void> {
  try {
    await withSandboxLease({
      sandboxId: resource.sandboxId,
      label: `stop-sandbox:${resource.sandboxId}`,
      waitTimeoutMs: options?.waitTimeoutMs,
      fn: async (lease) => {
        const current = await injectRepo(SandboxInstanceRepoToken).findBySandboxId({
          sandboxId: resource.sandboxId
        });
        await stopSandboxResourceWithinLease({
          current,
          matchLastActiveAt: resource.lastActiveAt,
          lease
        });
      }
    });
  } catch (error) {
    if (options?.waitTimeoutMs === 0 && error instanceof RedisLeaseUnavailableError) {
      return;
    }
    throw error;
  }
}

/** 锁内停止当前记录；运行准备可以续跑 stopping，不重复取得 lifecycle lease。传入 `cleanStoppedAt` 时写入干净停机标记。 */
export async function stopSandboxResourceWithinLease(params: {
  current: SandboxInstanceDTO | null;
  matchLastActiveAt?: Date;
  cleanStoppedAt?: Date;
  lease: RedisLeaseContext;
}) {
  const { current, matchLastActiveAt, cleanStoppedAt, lease } = params;

  if (
    !current ||
    (current.status !== SandboxInstanceStatusEnum.running &&
      current.status !== SandboxInstanceStatusEnum.stopping)
  ) {
    return null;
  }

  if (
    current.status === SandboxInstanceStatusEnum.running &&
    matchLastActiveAt &&
    current.lastActiveAt?.getTime() !== matchLastActiveAt.getTime()
  ) {
    return null;
  }

  if (
    current.status === SandboxInstanceStatusEnum.stopping &&
    !canResumeSandboxOperation(current)
  ) {
    throw new SandboxLifecycleStateError(current.status);
  }

  // 常规停机与护栏降级停机仅剥离过期 cleanStoppedAt，绝不清零 consecutiveBackupFailures（防止降级停机后被存量补备二次死循环重拉）。
  const shouldStripStaleCleanStop =
    cleanStoppedAt === undefined && current.storage?.backupState?.cleanStoppedAt !== undefined;

  const definition: SandboxLifecycleDefinition = {
    status: SandboxInstanceStatusEnum.stopping,
    steps: [
      {
        fromPhase: 'claimed',
        toPhase: 'providerStopped',
        metricStage: 'provider_delete',
        run: async ({ resource: claimed, lease: stepLease }) => {
          const client = createOpenSandboxResourceClient({
            sandboxId: claimed.sandboxId,
            instanceId: claimed.instanceId
          });
          try {
            await client.stop({ signal: stepLease.signal });
          } finally {
            await disconnectSandbox(client);
          }
        }
      }
    ],
    finish: {
      type: 'complete',
      status: SandboxInstanceStatusEnum.stopped,
      ...(cleanStoppedAt !== undefined || shouldStripStaleCleanStop
        ? {
            set: ({ resource: claimed }) => ({
              storage: buildWarmStorageBackupPatch({
                storage: claimed.storage,
                mode: cleanStoppedAt !== undefined ? 'clean_stop' : 'strip_clean_stop',
                cleanStoppedAt
              })
            })
          }
        : {}),
      unset: ['instanceId']
    }
  };
  return runSandboxLifecycleOperation({
    resource: {
      ...current,
      ...(matchLastActiveAt ? { lastActiveAt: matchLastActiveAt } : {})
    },
    lease,
    definition,
    claim: {
      type: 'claim',
      matchLastActiveAt:
        current.status === SandboxInstanceStatusEnum.running && Boolean(matchLastActiveAt),
      // 停止 running 实例时始终校验物理 instanceId 与 PVC generation，防止过期快照误停已重建的新容器。
      matchInstanceIdentity: current.status === SandboxInstanceStatusEnum.running
    }
  }).catch((error) => {
    if (error instanceof SandboxOperationConflictError) return null;
    throw error;
  });
}

const hasCommittedSandboxArchive = (resource: SandboxInstanceDTO): boolean => {
  const archive = resource.storage?.archive;
  return Boolean(
    archive?.objectKey && typeof archive.sizeBytes === 'number' && archive.sizeBytes > 0
  );
};

/**
 * 在已持有的 Lifecycle Lease 内删除单条 v3 资源。
 */
export async function deleteSandboxResourceWithinLease({
  current,
  lease
}: {
  current: SandboxInstanceDTO;
  lease: RedisLeaseContext;
}): Promise<void> {
  assertDeleteCanFenceCurrentOperation(current);

  const steps: readonly SandboxLifecycleStep[] = [
    {
      fromPhase: 'claimed',
      toPhase: 'providerDeleted',
      run: async ({ resource: claimed, lease: stepLease, observeStage }) => {
        const hasPossibleContainer =
          Boolean(claimed.instanceId) ||
          claimed.operation?.previousStatus !== SandboxInstanceStatusEnum.archived;
        if (!hasPossibleContainer && !isAgentSandboxOpenSandboxConfigured()) {
          return;
        }
        await observeStage('provider_delete', () =>
          deleteOpenSandboxContainer({
            sandboxId: claimed.sandboxId,
            instanceId: claimed.instanceId,
            signal: stepLease.signal
          })
        );
      }
    },
    {
      fromPhase: 'providerDeleted',
      toPhase: 'volumeDeleted',
      run: async ({ resource: claimed, observeStage }) => {
        const claimName = getSessionVolumeClaimName(claimed.storage);
        if (claimName) {
          await observeStage('volume_delete', () => deleteSessionVolume(claimName));
        }
      }
    }
  ];

  await runSandboxLifecycleDeletion({
    resource: current,
    lease,
    definition: {
      status: SandboxInstanceStatusEnum.deleting,
      steps,
      finish: {
        type: 'delete',
        // 仅当实例确实存在已提交的非空归档时才声明 S3TtlRepoToken；无归档实例在混合模式下可直接走 OceanBase 事务删除。
        getTxRepos: (target) =>
          hasCommittedSandboxArchive(target)
            ? [SandboxInstanceRepoToken, S3TtlRepoToken]
            : [SandboxInstanceRepoToken],
        // 动态裁剪 S3TtlRepoToken 时必须在事务内复核最新归档状态，防止 TOCTOU 越界漏写 Outbox 或撞方言错误。
        beforeDeleteTx: async ({ resource, tx, txRepos }) => {
          if (txRepos.includes(S3TtlRepoToken)) return;
          const latest = await injectRepo(SandboxInstanceRepoToken).findBySandboxId({
            sandboxId: resource.sandboxId,
            tx
          });
          if (latest && hasCommittedSandboxArchive(latest)) {
            throw new Error(
              `Sandbox ${resource.sandboxId} archive changed after delete claim; retrying with S3TtlRepoToken required`
            );
          }
        },
        onDeleteTx: async ({ resource, tx }) => {
          // 仅登记当前被删实例已提交的唯一代次 objectKey，严禁按可复用的 sandboxId 前缀删除，
          // 避免旧删除任务延后执行时误删重建沙盒的新归档；未提交代次由上传期 Write-Ahead TTL 兜底。
          if (hasCommittedSandboxArchive(resource)) {
            await scheduleS3Deletion({
              bucketName: 'private',
              key: resource.storage!.archive!.objectKey!,
              delayMs: 0,
              tx
            });
          }
        }
      }
    }
  });
}

/**
 * 删除一条 v3 资源。
 *
 * 重试会重新 fencing 旧 deleting operation，并幂等重放各远端删除步骤。
 */
export async function deleteSandboxResource(
  resource: SandboxResourceRef,
  options?: { waitTimeoutMs?: number }
): Promise<void> {
  try {
    await withSandboxLease({
      sandboxId: resource.sandboxId,
      label: `delete-sandbox:${resource.sandboxId}`,
      waitTimeoutMs: options?.waitTimeoutMs,
      fn: async (lease) => {
        const current = await injectRepo(SandboxInstanceRepoToken).findBySandboxId({
          sandboxId: resource.sandboxId
        });
        if (!current) return;
        await deleteSandboxResourceWithinLease({ current, lease });
      }
    });
  } catch (error) {
    if (options?.waitTimeoutMs === 0 && error instanceof RedisLeaseUnavailableError) {
      return;
    }
    throw error;
  }
}

/** 删除一批 Sandbox 资源；全部任务收敛后统一记录失败资源并阻止后续清理阶段。 */
const deleteSandboxResourceBatch = async (instances: SandboxResourceRef[]) => {
  const results = await batchRunSettled({
    arr: instances,
    fn: (instance) => deleteSandboxResource(instance),
    batchSize: getAgentSandboxLifecycleConcurrency()
  });
  const failures: SandboxBatchDeleteFailure[] = results.flatMap((result, index) => {
    if (result.success) return [];
    const instance = instances[index];
    return [
      {
        sandboxId: instance.sandboxId,
        ...(instance.sourceId ? { sourceId: instance.sourceId } : {}),
        error: getErrText(result.error, 'Unknown sandbox deletion error')
      }
    ];
  });
  if (failures.length === 0) return;

  logger.error('Failed to delete sandbox resources', {
    failureCount: failures.length,
    failures: failures.map(({ sandboxId, error }) => ({ sandboxId, error }))
  });
  throw new SandboxBatchDeleteError(failures);
};

/** 调用方须先确认业务 source 已打删除标记，再查询并清理该 source 的全部资源。 */
export const deleteSandboxResourcesBySource = async (params: {
  sourceType: SandboxSourceType;
  sourceId: string;
}) => {
  const instances = await injectRepo(SandboxInstanceRepoToken).findManyBySource(params);
  await deleteSandboxResourceBatch(instances);
};

/** 清理已打删除标记 Skill 的 Sandbox 资源。 */
export const deleteSkillEditSandboxes = async (skillIds: string[]) => {
  if (skillIds.length === 0) return;
  const instances = await injectRepo(SandboxInstanceRepoToken).findBySkillIds({ skillIds });
  await deleteSandboxResourceBatch(instances);
};

/** cron 批量 stop（非阻塞让路前台）；单条失败会记录并允许同批其他资源继续。 */
export async function stopSandboxResources(resources: SandboxResourceRef[]): Promise<void> {
  await batchRun({
    arr: resources,
    fn: async (resource) => {
      await stopSandboxResource(resource, { waitTimeoutMs: 0 }).catch((error) => {
        if (error instanceof SandboxLifecycleStateError) {
          logger.debug('Skipped stopping sandbox in transitional state', {
            sandboxId: resource.sandboxId,
            reason: error.message
          });
          return;
        }
        if (!isSandboxErrorRecorded(error)) {
          recordSandboxLifecycleOperationFailed({
            operation: 'stop',
            error,
            context: {
              sandboxId: resource.sandboxId,
              sourceId: resource.sourceId
            }
          });
        }
      });
    },
    batchSize: getAgentSandboxLifecycleConcurrency()
  });
}

/** 重新 fencing 超过孤儿超时阈值的 stopping operation，并幂等重放 container stop。 */
export async function retryStaleStoppingSandboxes(now = new Date()): Promise<void> {
  if (!isAgentSandboxOpenSandboxConfigured()) return;

  const stale = await injectRepo(SandboxInstanceRepoToken).findStaleOperations({
    statuses: [SandboxInstanceStatusEnum.stopping],
    now,
    heartbeatBefore: new Date(now.getTime() - SANDBOX_STALE_OPERATION_TIMEOUT_MS)
  });
  await stopSandboxResources(stale.filter((resource) => canResumeSandboxOperation(resource, now)));
}

/** 重新 fencing 超过孤儿超时阈值的 deleting operation，并幂等重放物理资源清理。 */
export async function retryStaleDeletingSandboxes(now = new Date()): Promise<void> {
  if (!isAgentSandboxOpenSandboxConfigured()) return;

  const stale = await injectRepo(SandboxInstanceRepoToken).findStaleOperations({
    statuses: [SandboxInstanceStatusEnum.deleting],
    now,
    heartbeatBefore: new Date(now.getTime() - SANDBOX_STALE_OPERATION_TIMEOUT_MS)
  });
  await batchRun({
    arr: stale.filter((resource) => canResumeSandboxOperation(resource, now)),
    fn: async (resource) => {
      await deleteSandboxResource(resource, { waitTimeoutMs: 0 }).catch((error) => {
        if (error instanceof SandboxLifecycleStateError) {
          logger.debug('Skipped retrying stale deleting sandbox', {
            sandboxId: resource.sandboxId,
            reason: error.message
          });
          return;
        }
        if (!isSandboxErrorRecorded(error)) {
          recordSandboxLifecycleRecoveryFailed({
            error,
            context: {
              sandboxId: resource.sandboxId,
              sourceId: resource.sourceId
            }
          });
        }
      });
    },
    batchSize: getAgentSandboxLifecycleConcurrency()
  });
}

/** 判断带 `operationId` 标签的容器是否已被当前 Mongo 记录状态或新代次操作取代。 */
const hasSupersededOperationId = (
  item: ManagedOpenSandboxItem,
  doc: SandboxOrphanReconcileSnapshotDTO | null | undefined
): boolean => {
  const itemOperationId = item.metadata?.operationId;
  if (!itemOperationId || !doc) return false;
  if (doc.instanceId && doc.instanceId === item.id) return false;
  if (doc.operation?.id && doc.operation.id === itemOperationId) return false;
  return true;
};

const isOrphanManagedContainer = (
  item: ManagedOpenSandboxItem,
  doc: SandboxOrphanReconcileSnapshotDTO | null | undefined
): boolean => {
  if (!doc) return true;
  if (
    doc.status === SandboxInstanceStatusEnum.stopped ||
    doc.status === SandboxInstanceStatusEnum.archived
  ) {
    return true;
  }
  if (
    doc.status === SandboxInstanceStatusEnum.running &&
    Boolean(doc.instanceId) &&
    doc.instanceId !== item.id
  ) {
    return true;
  }
  if (hasSupersededOperationId(item, doc)) {
    return true;
  }
  return false;
};

export type OrphanReconcileScope = {
  /** 限定本次对账处理的 sessionId 集合；传入 `scope` 但未提供时视为空集合，避免波及其他会话。 */
  sessionIds?: ReadonlySet<string>;
  /** 限定本次对账处理的持久卷 claimName 集合；传入 `scope` 但未提供时视为空集合，避免误删其他会话卷。 */
  claimNames?: ReadonlySet<string>;
};

/**
 * 反向对账并清理本系统孤儿 OpenSandbox 容器（未打代次标签或无记录容器保留 10 分钟宽限期，过期 `operationId` 迟到容器可立即识别）。
 * 严格限定 `app: 'fastgpt'` 标签，不干扰过渡态和活跃代次容器，且删除前持非阻塞租约二次复核。
 */
async function reconcileOrphanSandboxContainers({
  now = new Date(),
  scope,
  getManagedContainers = () => listManagedOpenSandboxes(getOpenSandboxClientConfig())
}: {
  now?: Date;
  scope?: OrphanReconcileScope;
  getManagedContainers?: () => Promise<ManagedOpenSandboxItem[]>;
} = {}): Promise<void> {
  if (!isAgentSandboxOpenSandboxConfigured()) return;

  const scopedSessionIds = scope ? (scope.sessionIds ?? new Set<string>()) : undefined;
  if (scopedSessionIds && scopedSessionIds.size === 0) return;

  const clientConfig = getOpenSandboxClientConfig();
  const allManaged = await getManagedContainers();
  const managed = scopedSessionIds
    ? allManaged.filter(
        (item) => item.sessionId !== undefined && scopedSessionIds.has(item.sessionId)
      )
    : allManaged;
  if (managed.length === 0) return;

  const sessionIds = Array.from(
    new Set(managed.map((item) => item.sessionId).filter((id): id is string => Boolean(id)))
  );
  const sandboxRepo = injectRepo(SandboxInstanceRepoToken);
  const docs =
    sessionIds.length > 0
      ? await sandboxRepo.findOrphanReconcileSnapshotsBySandboxIds({ sandboxIds: sessionIds })
      : [];
  const docBySandboxId = new Map(docs.map((doc) => [doc.sandboxId, doc]));

  const candidates = managed.filter((item) => {
    const doc = item.sessionId ? docBySandboxId.get(item.sessionId) : undefined;
    const pastGracePeriod =
      now.getTime() - item.createdAt.getTime() >= ORPHAN_CONTAINER_GRACE_PERIOD_MS;
    if (!pastGracePeriod && !hasSupersededOperationId(item, doc)) {
      return false;
    }
    return isOrphanManagedContainer(item, doc);
  });
  if (candidates.length === 0) return;

  await batchRun({
    arr: candidates,
    fn: async (item) => {
      const targetSessionId = item.sessionId;
      if (!targetSessionId) {
        try {
          await killManagedOpenSandboxById(
            {
              remoteSandboxId: item.id
            },
            clientConfig
          );
          recordSandboxOrphanReconciledEvent({
            resource: 'container',
            instanceId: item.id,
            message: `Reconciled sessionless orphan OpenSandbox container ${item.id}`
          });
        } catch (error) {
          recordSandboxOrphanReconciliationFailed({
            resource: 'container',
            instanceId: item.id,
            error
          });
        }
        return;
      }

      try {
        await withSandboxLease({
          sandboxId: targetSessionId,
          label: `reconcile-orphan-container:${targetSessionId}`,
          waitTimeoutMs: 0,
          fn: async (lease) => {
            const [latest] = await sandboxRepo.findOrphanReconcileSnapshotsBySandboxIds({
              sandboxIds: [targetSessionId]
            });
            lease.assertValid();
            if (!isOrphanManagedContainer(item, latest)) return;

            await killManagedOpenSandboxById(
              {
                sessionId: targetSessionId,
                remoteSandboxId: item.id
              },
              clientConfig
            );
            recordSandboxOrphanReconciledEvent({
              resource: 'container',
              sandboxId: targetSessionId,
              instanceId: item.id,
              message: `Reconciled orphan OpenSandbox container ${item.id} (status: ${latest?.status ?? 'missing'})`
            });
          }
        });
      } catch (error) {
        if (error instanceof RedisLeaseUnavailableError) return;
        recordSandboxOrphanReconciliationFailed({
          resource: 'container',
          sandboxId: targetSessionId,
          instanceId: item.id,
          error
        });
      }
    },
    batchSize: getAgentSandboxLifecycleConcurrency()
  });
}

/**
 * 反向对账并清理本系统孤儿持久卷（Redis 30 分钟两阶段观察期）。
 * 仅处理符合命名 prefix 的卷，避免误删并发新建或升级中尚未挂定的 PVC；可传入 `scope` 限定待检查的卷集合。
 */
export async function reconcileOrphanSandboxVolumes({
  now = new Date(),
  scope,
  getManagedContainers = () => listManagedOpenSandboxes(getOpenSandboxClientConfig())
}: {
  now?: Date;
  scope?: OrphanReconcileScope;
  getManagedContainers?: () => Promise<ManagedOpenSandboxItem[]>;
} = {}): Promise<void> {
  if (!isAgentSandboxOpenSandboxConfigured()) return;

  const scopedClaimNames = scope ? (scope.claimNames ?? new Set<string>()) : undefined;
  if (scopedClaimNames && scopedClaimNames.size === 0) return;

  const listedVolumes = await listSessionVolumes();
  const rawVolumes = scopedClaimNames
    ? listedVolumes.filter((claimName) => scopedClaimNames.has(claimName))
    : listedVolumes;
  if (rawVolumes.length === 0) return;

  const { volumeNamePrefix } = getVolumeManagerEnvConfig();
  const referencedClaims = new Set(
    await injectRepo(SandboxInstanceRepoToken).findExistingVolumeClaimNames({
      claimNames: rawVolumes
    })
  );

  type CandidateOrphanVolume = {
    claimName: string;
    candidateSandboxId: string;
  };
  const unreferencedVolumes: CandidateOrphanVolume[] = [];

  for (const claimName of rawVolumes) {
    const candidateSandboxId = parseSandboxIdFromVolumeClaimName({ claimName, volumeNamePrefix });

    if (!candidateSandboxId) {
      if (referencedClaims.has(claimName)) {
        await redisCacheAdapter.delete(getOrphanVolumeMarkerKey(claimName)).catch(() => undefined);
      } else {
        logger.warn('Skipping unmanaged PVC during orphan volume reconciliation', {
          claimName,
          volumeNamePrefix
        });
      }
      continue;
    }

    if (referencedClaims.has(claimName)) {
      await redisCacheAdapter.delete(getOrphanVolumeMarkerKey(claimName)).catch(() => undefined);
      continue;
    }

    unreferencedVolumes.push({ claimName, candidateSandboxId });
  }
  if (unreferencedVolumes.length === 0) return;

  const candidateSandboxIds = Array.from(
    new Set(unreferencedVolumes.map((item) => item.candidateSandboxId))
  );
  const sandboxDocs =
    (await injectRepo(SandboxInstanceRepoToken).findOrphanReconcileSnapshotsBySandboxIds({
      sandboxIds: candidateSandboxIds
    })) ?? [];
  const activeClaimNamesBySandboxId = new Map<string, Set<string>>();
  for (const doc of sandboxDocs) {
    const claimSet = new Set<string>();
    for (const volume of doc.storage?.volumes ?? []) {
      if (volume.claimName) claimSet.add(volume.claimName);
    }
    if (claimSet.size > 0) {
      activeClaimNamesBySandboxId.set(doc.sandboxId.toLowerCase(), claimSet);
    }
  }

  const containers = await getManagedContainers();

  const activeSessionIds = new Set(
    containers
      .map((item) => item.sessionId?.toLowerCase())
      .filter((id): id is string => Boolean(id))
  );

  await batchRun({
    arr: unreferencedVolumes,
    fn: async ({ claimName, candidateSandboxId }) => {
      const markerKey = getOrphanVolumeMarkerKey(claimName);
      const normalizedSandboxId = candidateSandboxId.toLowerCase();
      const mongoActiveClaims = activeClaimNamesBySandboxId.get(normalizedSandboxId);
      const hasDifferentActiveMongoClaim = Boolean(
        mongoActiveClaims && mongoActiveClaims.size > 0 && !mongoActiveClaims.has(claimName)
      );
      if (activeSessionIds.has(normalizedSandboxId) && !hasDifferentActiveMongoClaim) {
        await redisCacheAdapter.delete(markerKey).catch(() => undefined);
        return;
      }

      const firstSeenRaw = await redisCacheAdapter.get(markerKey).catch(() => null);
      const firstSeenMs = firstSeenRaw !== null ? Number(firstSeenRaw) : Number.NaN;
      if (!Number.isFinite(firstSeenMs)) {
        await redisCacheAdapter
          .set({
            key: markerKey,
            value: String(now.getTime()),
            ttlMs: ORPHAN_VOLUME_OBSERVATION_TTL_SECONDS * 1000
          })
          .catch(() => undefined);
        return;
      }

      if (now.getTime() - firstSeenMs < ORPHAN_VOLUME_GRACE_PERIOD_MS) {
        return;
      }

      try {
        await withSandboxLease({
          sandboxId: candidateSandboxId,
          label: `reconcile-orphan-volume:${claimName}`,
          waitTimeoutMs: 0,
          fn: async (lease) => {
            lease.assertValid();
            const stillReferenced = new Set(
              await injectRepo(SandboxInstanceRepoToken).findExistingVolumeClaimNames({
                claimNames: [claimName]
              })
            );
            if (stillReferenced.has(claimName)) {
              await redisCacheAdapter.delete(markerKey).catch(() => undefined);
              return;
            }
            await deleteSessionVolume(claimName);
            recordSandboxOrphanReconciledEvent({
              resource: 'volume',
              sandboxId: candidateSandboxId,
              claimName,
              message: `Reconciled orphan OpenSandbox volume ${claimName}`
            });
          }
        });
      } catch (error) {
        if (error instanceof RedisLeaseUnavailableError) return;
        recordSandboxOrphanReconciliationFailed({
          resource: 'volume',
          stage: 'volume_delete',
          sandboxId: candidateSandboxId,
          claimName,
          error
        });
      }
    },
    batchSize: getAgentSandboxLifecycleConcurrency()
  });
}

/** 执行本部署容器与持久卷的双向孤儿资源对账清理，子任务互不影响；可传入 `scope` 收窄处理范围。 */
export async function reconcileOrphanSandboxResources(
  now = new Date(),
  scope?: OrphanReconcileScope
): Promise<void> {
  if (!isAgentSandboxOpenSandboxConfigured()) return;

  let managedContainersPromise: Promise<ManagedOpenSandboxItem[]> | undefined;
  const getManagedContainers = () =>
    (managedContainersPromise ??= listManagedOpenSandboxes(getOpenSandboxClientConfig()));

  const [containerResult, volumeResult] = await Promise.allSettled([
    reconcileOrphanSandboxContainers({ now, scope, getManagedContainers }),
    reconcileOrphanSandboxVolumes({ now, scope, getManagedContainers })
  ]);
  if (containerResult.status === 'rejected') {
    recordSandboxOrphanReconciliationFailed({
      resource: 'container',
      error: containerResult.reason
    });
  }
  if (volumeResult.status === 'rejected') {
    recordSandboxOrphanReconciliationFailed({
      resource: 'volume',
      stage: 'volume_delete',
      error: volumeResult.reason
    });
  }
}
