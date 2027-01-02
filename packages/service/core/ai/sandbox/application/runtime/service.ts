/** 运行准备的唯一编排入口：归属、恢复、静默升级和激活；client 不解释生命周期。 */
import { injectRepo } from '@fastgpt/dal/db/container';
import { SandboxInstanceRepoToken } from '@fastgpt/dal/db/repos/sandboxInstance/repo';
import type { SandboxInstanceDTO } from '@fastgpt/dal/db/repos/sandboxInstance/repo.type';
import { isRedisLeaseError, type RedisLeaseContext } from '@fastgpt/dal/redis/caches';
import { isSandboxSourceType } from '@fastgpt/global/common/chat/source';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import { UserError } from '@fastgpt/global/common/error/utils';
import { SandboxInstanceStatusEnum } from '@fastgpt/global/core/ai/sandbox/constants';
import { isSandboxRuntimeImageMatched } from '@fastgpt/global/core/ai/sandbox/image';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { getLogger, LogCategories } from '../../../../../common/logger';
import {
  getOpenSandboxRuntimeConfig,
  type OpenSandboxRuntimeConfig
} from '../../infrastructure/opensandbox/config';
import {
  isConfirmedSandboxUnavailableError,
  isTransientSandboxConnectError,
  isUncertainControlPlaneError
} from '../../infrastructure/opensandbox/errors';
import {
  createRuntimeOpenSandboxClient,
  disconnectSandbox,
  type OpenSandboxClient
} from '../../infrastructure/opensandbox/opensandbox';
import {
  buildVolumeConfig,
  checkSessionVolumeExists,
  createSessionVolumeClaimName,
  ensureSessionVolume,
  getSessionVolumeClaimName
} from '../../infrastructure/volume/service';
import { getInitialSandboxVolumeStorageSize } from '../../config';
import { ensureSandboxTeamOwnership } from '../ownership';
import { checkSandboxQuota } from '../quota';
import { assertSandboxSourceActive } from '../sourceGuard';
import { withSandboxLease } from '../lease';
import {
  recoverArchivingSandboxWithinLease,
  recoverSandboxActivationWithinLease
} from '../lifecycle/service';
import { runSandboxLifecycleOperation } from '../lifecycle/runner';
import { assertKnownSandboxSourceType, buildWarmStorageBackupPatch } from '../lifecycle/utils';
import { SandboxLifecycleStateError, SandboxOperationConflictError } from '../lifecycle/error';
import {
  convergeMissingVolumeToArchivedWithinLease,
  parseRestorableSandboxArchive,
  restoreArchivedSandboxWithinLease
} from '../archive';
import { stopSandboxResourceWithinLease } from '../resource';
import { createAgentSandboxInitializingError } from '../../error';
import { extractSandboxErrorDiagnostic } from '../../observability/diagnostic';
import {
  recordSandboxAdmissionRejectionEvent,
  recordSandboxRuntimeSelfHealed,
  recordSandboxVolumeMissingEvent
} from '../../observability/events';
import { withSandboxSpan } from '../../observability/tracing';
import type {
  SandboxClientQuery,
  SandboxRuntimeOptions,
  OwnedSandboxResource,
  PreparedSandboxRuntime
} from './type';

const logger = getLogger(LogCategories.MODULE.AI.SANDBOX);

/** 内部错误：标识运行态快路径连接时发现实例已处于非 `running` 终态，触发慢路径租约重读收敛。 */
class SandboxRuntimeNotRunningError extends Error {
  constructor(readonly sandboxId: string) {
    super('Sandbox runtime instance is not running');
    this.name = 'SandboxRuntimeNotRunningError';
  }
}

/** 仅当错误来自已确认的容器丢失、非 Running 状态或工作区结构无效时，才允许进入停止重建流程。 */
const isConfirmedContainerDeadError = (error: unknown): boolean =>
  error instanceof SandboxRuntimeNotRunningError || isConfirmedSandboxUnavailableError(error);

/** 持久化 workspace 是连接真值，禁止用调用方旧 volume 配置覆盖新 generation。 */
function buildRuntimeConnection({
  resource,
  options,
  runtimeConfig
}: {
  resource: SandboxInstanceDTO;
  options: SandboxRuntimeOptions;
  runtimeConfig?: OpenSandboxRuntimeConfig;
}): OpenSandboxClient {
  const claimName = getSessionVolumeClaimName(resource.storage);
  if (!claimName) {
    throw new Error(`OpenSandbox ${resource.sandboxId} has no persisted workspace claimName`);
  }
  const sourceType = assertKnownSandboxSourceType(resource);
  return createRuntimeOpenSandboxClient({
    sandboxId: resource.sandboxId,
    remoteSandboxId: resource.instanceId || undefined,
    sourceType,
    resourceLimits: options.resourceLimits,
    volumes: buildVolumeConfig(claimName).volumes,
    createConfig: options.createConfig,
    ...(runtimeConfig ? { runtimeConfig } : {})
  });
}

/**
 * 无锁连接已有 `running` 实例（快路径），不创建、不恢复、不升级；
 * 通过 `touchRunningSandboxInstance` 的 `workspaceClaimName` CAS 防止旧连接跨 generation 复用。
 */
async function connectRunningSandbox(params: {
  query: SandboxClientQuery;
  options: SandboxRuntimeOptions;
  resource: OwnedSandboxResource;
  opensandbox?: OpenSandboxClient;
  verifyHealth?: boolean;
  skipSourceCheck?: boolean;
  requiresSyncedSkillEdit?: boolean;
  runtimeConfig: OpenSandboxRuntimeConfig;
}): Promise<PreparedSandboxRuntime> {
  const { query, options, resource } = params;
  if (!params.skipSourceCheck) {
    await assertSandboxSourceActive(query);
  }

  if (resource.status !== SandboxInstanceStatusEnum.running) {
    throw new SandboxRuntimeNotRunningError(query.sandboxId);
  }
  if (params.requiresSyncedSkillEdit && !resource.versionId) {
    throw new UserError(SkillErrEnum.editSandboxNotRunning);
  }
  const touched = await injectRepo(SandboxInstanceRepoToken).touchRunning({
    sandboxId: query.sandboxId,
    sourceType: query.sourceType,
    sourceId: query.sourceId,
    userId: query.userId,
    expectedWorkspaceClaimName: getSessionVolumeClaimName(resource.storage)
  });
  if (!touched) throw new SandboxRuntimeNotRunningError(query.sandboxId);
  if (params.requiresSyncedSkillEdit && !touched.versionId) {
    throw new UserError(SkillErrEnum.editSandboxNotRunning);
  }

  const opensandbox =
    params.opensandbox ??
    buildRuntimeConnection({
      resource: touched,
      options,
      runtimeConfig: params.runtimeConfig
    });
  try {
    await opensandbox.connectRunning({
      verifyHealth: params.verifyHealth,
      remoteSandboxId: touched.instanceId || undefined
    });
    return {
      resource: {
        ...touched,
        teamId: resource.teamId
      },
      opensandbox
    };
  } catch (error) {
    if (!params.opensandbox) await disconnectSandbox(opensandbox);
    if (isConfirmedContainerDeadError(error)) {
      throw new SandboxRuntimeNotRunningError(query.sandboxId);
    }
    throw error;
  }
}

/**
 * 运行准备与激活的统一决策链。慢路径在 Lifecycle Lease 内重读后，以当前记录执行全部操作。
 * 首次创建采用 Mongo `provisioning` 占位 + Store-Load 屏障，不额外持有 Source Mutation Lease。
 */
async function prepareSandboxRuntime(params: {
  query: SandboxClientQuery;
  options: SandboxRuntimeOptions;
  connection?: PreparedSandboxRuntime;
  verifyHealth?: boolean;
}): Promise<PreparedSandboxRuntime> {
  const { query, options } = params;
  // 目标连接和创建配置先完成纯解析；配置错误不能发生在旧容器清理或创建之后。
  const runtimeConfig = getOpenSandboxRuntimeConfig({
    sourceType: query.sourceType,
    resourceLimits: options.resourceLimits,
    createConfig: options.createConfig
  });
  const image = runtimeConfig.image;

  const owned = params.connection
    ? { teamId: params.connection.resource.teamId, resource: params.connection.resource }
    : await ensureSandboxTeamOwnership(query);

  const matchesConfiguration = (resource: SandboxInstanceDTO) =>
    isSandboxRuntimeImageMatched(image, resource.image);
  const requiresSyncedSkillEdit =
    query.sourceType === ChatSourceTypeEnum.skillEdit && !options.allowUnsyncedSkillEdit;
  const assertSyncedSkillEdit = (resource: SandboxInstanceDTO | null | undefined) => {
    if (requiresSyncedSkillEdit && !resource?.versionId) {
      throw new UserError(SkillErrEnum.editSandboxNotRunning);
    }
  };

  let forceVerifyHealth = params.verifyHealth === true;

  if (
    owned.resource &&
    matchesConfiguration(owned.resource) &&
    owned.resource.status === SandboxInstanceStatusEnum.running
  ) {
    try {
      return await connectRunningSandbox({
        query,
        options,
        resource: params.connection?.resource ?? { ...owned.resource, teamId: owned.teamId },
        opensandbox: params.connection?.opensandbox,
        verifyHealth: params.verifyHealth,
        skipSourceCheck: !params.connection,
        requiresSyncedSkillEdit,
        runtimeConfig
      });
    } catch (error) {
      if (isConfirmedContainerDeadError(error)) {
        // 已确认容器失效，进入租约内重读快照并决定是否停止重建。
      } else if (isTransientSandboxConnectError(error)) {
        // 控制面/网关/探测瞬时未决：进入租约后强制做真实远端健康核验，不直接销毁旧容器。
        forceVerifyHealth = true;
      } else {
        throw error;
      }
    }
  }

  return withSandboxSpan(
    {
      name: 'sandbox.runtime.prepare',
      operation: 'provision'
    },
    () =>
      withSandboxLease({
        sandboxId: query.sandboxId,
        label: `prepare-sandbox:${query.sandboxId}`,
        fn: async (lease: RedisLeaseContext) => {
          await assertSandboxSourceActive(query);
          lease.assertValid();
          const sandboxRepo = injectRepo(SandboxInstanceRepoToken);
          let current = await sandboxRepo.findBySource(query);

          const bindOwnedResource = (resource: SandboxInstanceDTO): OwnedSandboxResource => {
            if (resource.sandboxId !== query.sandboxId || resource.teamId !== owned.teamId) {
              throw new Error(`Sandbox identity or team ownership mismatch: ${query.sandboxId}`);
            }
            return { ...resource, teamId: owned.teamId };
          };

          let upgraded = false;
          let wasRunningBeforeRestart = false;
          let previousStatusBeforeStop: string | undefined;
          let previousInstanceIdBeforeStop: string | undefined;
          if (current) {
            bindOwnedResource(current);
            current = await recoverSandboxActivationWithinLease({
              resource: current,
              lease
            });
            // 首次建盒失败回滚会物理撤回占位记录并返回 null，交由下方 if (!current) 重新检查配额并新建占位。
            if (current) {
              if (current.status === SandboxInstanceStatusEnum.stopping) {
                current = await stopSandboxResourceWithinLease({ current, lease });
                if (!current) throw new SandboxOperationConflictError(query.sandboxId);
              }
              if (current.status === SandboxInstanceStatusEnum.archiving) {
                current = await recoverArchivingSandboxWithinLease({ resource: current, lease });
              }
              if (
                current.status !== SandboxInstanceStatusEnum.running &&
                current.status !== SandboxInstanceStatusEnum.stopped &&
                current.status !== SandboxInstanceStatusEnum.archived
              ) {
                throw new SandboxLifecycleStateError(current.status);
              }
            }
          }

          // 非初始化入口访问 skillEdit 时，实例必须已存在且已完成版本同步（versionId 非空），
          // 统一阻断绕过初始化的新建空盒、升级或唤醒未同步工作区；上方先完成过渡态恢复防滞留脏态。
          assertSyncedSkillEdit(current);

          // 同 PVC 静默换镜像：先停掉旧容器卸载 RWO PVC（保留原 claimName，不走 S3 归档），再按新镜像原位重拉。
          if (
            current &&
            (current.status === SandboxInstanceStatusEnum.running ||
              current.status === SandboxInstanceStatusEnum.stopped) &&
            !matchesConfiguration(current)
          ) {
            upgraded = true;
            options.onUpgrade?.();
            if (current.status === SandboxInstanceStatusEnum.running) {
              wasRunningBeforeRestart = true;
              previousStatusBeforeStop = current.status;
              previousInstanceIdBeforeStop = current.instanceId;
              // 显式镜像升级有意中断旧镜像活跃会话（不传 matchLastActiveAt），同时由 stopSandboxResourceWithinLease 校验 instanceId 与 PVC generation。
              current = await stopSandboxResourceWithinLease({
                current,
                lease
              });
              if (!current) throw new SandboxOperationConflictError(query.sandboxId);
            }
          }

          let alreadyClaimed = false;
          if (!current) {
            await checkSandboxQuota({ teamId: owned.teamId, current: null, query });
            const claimName = createSessionVolumeClaimName({
              sandboxId: query.sandboxId,
              generationId: '0'
            });
            if (!isSandboxSourceType(query.sourceType)) {
              throw new Error(`Unsupported sandbox source type: ${query.sourceType}`);
            }
            const created = await sandboxRepo.createProvisioning({
              data: {
                sandboxId: query.sandboxId,
                sourceType: query.sourceType,
                sourceId: query.sourceId,
                userId: query.userId,
                teamId: owned.teamId,
                storage: buildVolumeConfig(claimName).storage,
                ...(image ? { image } : {}),
                ...(options.resourceLimits ? { limit: options.resourceLimits } : {})
              }
            });
            current = created.instance;
            alreadyClaimed = created.created;
            if (!current) throw new SandboxOperationConflictError(query.sandboxId);

            // Store-Load 屏障：落库 `provisioning` 占位后再次确认 source 未软删；若已删除则撤回占位记录。
            try {
              await assertSandboxSourceActive(query);
            } catch (error) {
              if (alreadyClaimed && current.operation?.id) {
                await sandboxRepo
                  .deleteClaimed({
                    resource: current,
                    operationId: current.operation.id,
                    status: SandboxInstanceStatusEnum.provisioning
                  })
                  .catch(() => undefined);
              }
              throw error;
            }

            bindOwnedResource(current);
            if (!alreadyClaimed) {
              if (
                current.status !== SandboxInstanceStatusEnum.running &&
                current.status !== SandboxInstanceStatusEnum.stopped
              ) {
                throw new SandboxLifecycleStateError(current.status);
              }
            }
          }

          // 1. 已有运行态优先尝试直连；仅确认容器死亡时收口到 stopped 并在下方统一校验温盘 PVC。
          if (current.status === SandboxInstanceStatusEnum.running) {
            const existingOpensandbox = buildRuntimeConnection({
              resource: current,
              options,
              runtimeConfig
            });
            try {
              lease.assertValid();
              await existingOpensandbox.connectRunning({
                verifyHealth: forceVerifyHealth,
                remoteSandboxId: current.instanceId || undefined
              });
              lease.assertValid();
              return {
                resource: bindOwnedResource(current),
                opensandbox: existingOpensandbox
              };
            } catch (error) {
              await disconnectSandbox(existingOpensandbox);
              // 仅在远端已明确证实容器失效/丢失时才进入 stopping 重建；瞬时 502/503 等结果未决错误保留原运行实例并向上抛错。
              if (!isConfirmedContainerDeadError(error)) {
                throw error;
              }
              recordSandboxRuntimeSelfHealed({ resource: current, error });
              previousStatusBeforeStop = current.status;
              previousInstanceIdBeforeStop = current.instanceId;
              // 远端容器已失效或驱逐：先收口到 stopped（卸载残留并 unset instanceId），再核查持久卷决定温启动或 S3 恢复；
              // 已在同一租约内确认远端容器失效，不按 lastActiveAt 拦截，但仍由 stopSandboxResourceWithinLease 校验物理实例代次。
              const stopped = await stopSandboxResourceWithinLease({
                current,
                lease
              });
              if (!stopped) throw new SandboxOperationConflictError(query.sandboxId);
              current = stopped;
              // 本次调用入口原为 running（已占配额），同锁内自愈重建不因并发占满或调低配额而异常自阻断。
              wasRunningBeforeRestart = true;
            }
          }

          // 原生 archived 与丢卷收口后的 archived 统一复用的冷恢复 + 同租约确定性失败立即回滚。
          const restoreArchivedWithImmediateRollback = async (
            archivedResource: SandboxInstanceDTO
          ): Promise<SandboxInstanceDTO> => {
            try {
              return await restoreArchivedSandboxWithinLease({
                resource: bindOwnedResource(archivedResource),
                lease,
                resourceLimit: options.resourceLimits,
                createConfig: options.createConfig
              });
            } catch (error) {
              // 数据面 /restore 或确定性拒绝失败时控制面状态已明确，立即在同一租约内销毁临时容器与新 PVC 并退回 archived 释放配额；
              // 仅当控制面创建本身处于未收到响应的传输未决状态时保留 240s 冷却窗口防止在途创建迟到逃逸。
              if (!lease.signal.aborted && !isUncertainControlPlaneError(error)) {
                const targetSandboxId = archivedResource.sandboxId;
                const failed = await sandboxRepo.findBySandboxId({
                  sandboxId: targetSandboxId
                });
                if (failed) {
                  await recoverSandboxActivationWithinLease({
                    resource: failed,
                    lease,
                    now: new Date(Date.now() + 1)
                  }).catch((recoverError) => {
                    logger.warn('Failed to immediately recover sandbox restore failure', {
                      sandboxId: targetSandboxId,
                      error: extractSandboxErrorDiagnostic(recoverError).message
                    });
                  });
                }
              }
              throw error;
            }
          };

          // 2. 全部进入 stopped 的路径（原 stopped、过渡态恢复、换镜像停机、running 死容自愈）统一检查配额与温盘 PVC 存活：
          //    PVC 存在则原样温启动；PVC 确认 404 且有有效归档则收口 archived 并交由既有冷恢复状态机分配新卷解压；无归档则告警并建空卷。
          let quotaChecked = false;
          let pvcLostFallbackEmpty = false;
          if (current.status === SandboxInstanceStatusEnum.stopped) {
            if (!wasRunningBeforeRestart) {
              await checkSandboxQuota({ teamId: owned.teamId, current, query });
              quotaChecked = true;
            }
            const claimName = getSessionVolumeClaimName(current.storage);
            if (claimName) {
              lease.assertValid();
              const volumeExists = await checkSessionVolumeExists(claimName, {
                signal: lease.signal
              });
              lease.assertValid();
              if (!volumeExists) {
                const previousStatus = previousStatusBeforeStop ?? current.status;
                const previousInstanceId = previousInstanceIdBeforeStop ?? current.instanceId;
                const restorableArchive = parseRestorableSandboxArchive(current.storage?.archive);
                if (restorableArchive) {
                  // 严禁原地复用旧 claimName 解压：先原子收口 archived，再由 restoreArchivedSandboxWithinLease 分配全新 8 位 hex PVC。
                  current = await convergeMissingVolumeToArchivedWithinLease({
                    resource: current,
                    archive: restorableArchive,
                    lease,
                    eventOperation: 'recover'
                  });
                  recordSandboxVolumeMissingEvent({
                    operation: 'self_heal',
                    fallbackAction: 'restore_from_archive',
                    previousStatus,
                    resource: current,
                    claimName,
                    instanceId: previousInstanceId,
                    archive: restorableArchive
                  });
                } else {
                  // skillEdit 非初始化入口遇无归档丢盘时禁止静默建空卷，保留 stopped 现场等待 init 重建并部署权威版本。
                  if (requiresSyncedSkillEdit) {
                    throw new UserError(SkillErrEnum.editSandboxNotRunning);
                  }
                  pvcLostFallbackEmpty = true;
                  recordSandboxVolumeMissingEvent({
                    operation: 'self_heal',
                    fallbackAction: 'recreate_empty_volume',
                    previousStatus,
                    resource: current,
                    claimName,
                    instanceId: previousInstanceId
                  });
                }
              }
            }
          }

          // 3. 标准 archived 稳态与丢盘收口后的 archived 统一走冷恢复状态机（含 S3 404 fail-closed 立即回滚）。
          if (current.status === SandboxInstanceStatusEnum.archived) {
            // 若上方因丢盘收口为 archived 且清空了 versionId，非初始化入口在此直接 fail-closed，避免拉起旧归档未同步容器。
            assertSyncedSkillEdit(current);
            if (!wasRunningBeforeRestart && !quotaChecked) {
              await checkSandboxQuota({ teamId: owned.teamId, current, query });
            }
            current = await restoreArchivedWithImmediateRollback(current);

            const restoredOpensandbox = buildRuntimeConnection({
              resource: current,
              options,
              runtimeConfig
            });
            try {
              lease.assertValid();
              await restoredOpensandbox.connectRunning({
                verifyHealth: forceVerifyHealth,
                remoteSandboxId: current.instanceId || undefined
              });
              lease.assertValid();
              if (upgraded) {
                options.onUpgradeComplete?.();
              }
              return {
                resource: bindOwnedResource(current),
                opensandbox: restoredOpensandbox
              };
            } catch (error) {
              await disconnectSandbox(restoredOpensandbox);
              throw error;
            }
          }

          // 4. 首次建盒、温盘存活唤醒或无归档丢盘兜底：仅首次建盒或确认无归档丢盘时调用 ensureSessionVolume 建卷；
          //    无归档 PVC 404 轮换全新随机 8 位 hex claimName 并先于 buildRuntimeConnection 替换，防切备中心后回切误挂旧 -0 卷；
          //    温启动已探测卷存在，直接按 createIfNotExists: false 挂载既有卷，并清除旧 cleanStoppedAt 标记。
          const shouldEnsureVolume = alreadyClaimed || pvcLostFallbackEmpty;
          const rotatedStorage = pvcLostFallbackEmpty
            ? buildVolumeConfig(createSessionVolumeClaimName({ sandboxId: current.sandboxId }))
                .storage
            : undefined;
          const bs = current.storage?.backupState;
          const nextClaimStorage =
            rotatedStorage ??
            (current.status === SandboxInstanceStatusEnum.stopped &&
            (bs?.cleanStoppedAt !== undefined || (bs?.consecutiveBackupFailures ?? 0) > 0)
              ? buildWarmStorageBackupPatch({ storage: current.storage, mode: 'wakeup' })
              : undefined);
          const claimSet =
            nextClaimStorage || (pvcLostFallbackEmpty && current.versionId)
              ? {
                  ...(nextClaimStorage ? { storage: nextClaimStorage } : {}),
                  ...(pvcLostFallbackEmpty && current.versionId ? { versionId: '' } : {})
                }
              : undefined;
          const opensandbox = buildRuntimeConnection({
            resource: rotatedStorage ? { ...current, storage: rotatedStorage } : current,
            options,
            runtimeConfig
          });
          try {
            const activated = await runSandboxLifecycleOperation({
              resource: current,
              lease,
              // stopped 态补齐 matchLastActiveAt CAS 防失租漂移误抢占；无归档丢盘重建空卷时同步轮换 claimName 并清空旧版 Skill 部署标记。
              claim: alreadyClaimed
                ? { type: 'created' }
                : {
                    type: 'claim',
                    matchLastActiveAt: current.status === SandboxInstanceStatusEnum.stopped,
                    ...(claimSet ? { set: claimSet } : {})
                  },
              definition: {
                status: SandboxInstanceStatusEnum.provisioning,
                steps: [
                  {
                    fromPhase: 'claimed',
                    toPhase: 'providerEnsured',
                    run: async ({ resource, operationId, assertValid, observeStage }) => {
                      const claimName = getSessionVolumeClaimName(resource.storage);
                      if (shouldEnsureVolume && claimName) {
                        const sourceType = assertKnownSandboxSourceType(resource);
                        await observeStage('ensure_volume', () =>
                          ensureSessionVolume(claimName, {
                            storageSize: getInitialSandboxVolumeStorageSize(sourceType),
                            signal: lease.signal
                          })
                        );
                      }
                      assertValid();
                      await observeStage('provider_ensure', () =>
                        opensandbox.ensureRunning({ signal: lease.signal, operationId })
                      );
                      return {
                        ...(image ? { image } : {}),
                        ...(opensandbox.id ? { instanceId: opensandbox.id } : {})
                      };
                    }
                  }
                ],
                finish: {
                  type: 'complete',
                  status: SandboxInstanceStatusEnum.running,
                  touchActive: true
                }
              }
            });
            if (upgraded) {
              options.onUpgradeComplete?.();
            }
            return { resource: bindOwnedResource(activated), opensandbox };
          } catch (error) {
            await disconnectSandbox(opensandbox);
            throw error;
          }
        }
      })
  );
}

/** 完整激活入口，所有业务使用与 client 再次使用都经过同一决策链。 */
export async function ensureSandboxRuntime(params: {
  query: SandboxClientQuery;
  options?: SandboxRuntimeOptions;
  connection?: PreparedSandboxRuntime;
  verifyHealth?: boolean;
}): Promise<PreparedSandboxRuntime> {
  try {
    return await prepareSandboxRuntime({
      ...params,
      options: params.options ?? {}
    });
  } catch (error) {
    if (
      isRedisLeaseError(error) ||
      error instanceof SandboxOperationConflictError ||
      error instanceof SandboxLifecycleStateError
    ) {
      recordSandboxAdmissionRejectionEvent({
        reason: 'lease_timeout',
        errorCategory: 'lease_conflict',
        error,
        context: {
          sandboxId: params.query.sandboxId,
          sourceType: params.query.sourceType,
          sourceId: params.query.sourceId,
          userId: params.query.userId,
          teamId: params.connection?.resource.teamId
        }
      });
      throw createAgentSandboxInitializingError();
    }
    throw error;
  }
}
