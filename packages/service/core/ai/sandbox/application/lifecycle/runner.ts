/** 持久化生命周期执行器：统一 claim、运行期持久化心跳、checkpoint、失败记录和终态 CAS，不决定业务方向。 */
import { injectRepo } from '@fastgpt/dal/db/container';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { SandboxInstanceRepoToken } from '@fastgpt/dal/db/repos/sandboxInstance/repo';
import type {
  SandboxCheckpointPatch,
  SandboxInstanceDTO,
  SandboxUnsetField
} from '@fastgpt/dal/db/repos/sandboxInstance/repo.type';
import { resolveTransactionDialect, runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession, DialectAwareRepoToken } from '@fastgpt/dal/db/types';
import { expectedOperationByStatus } from '@fastgpt/global/core/ai/sandbox/constants';
import type {
  SandboxEventOperation,
  SandboxStableStatusType,
  SandboxTransitionalStatusType
} from '@fastgpt/global/core/ai/sandbox/type';
import { RedisLeaseUnavailableError, type RedisLeaseContext } from '@fastgpt/dal/redis/caches';
import { SANDBOX_OPERATION_HEARTBEAT_INTERVAL_MS } from '../../constants';
import { isUncertainControlPlaneError } from '../../infrastructure/opensandbox/errors';
import {
  extractSandboxErrorDiagnostic,
  type SandboxDiagnosticStage
} from '../../observability/diagnostic';
import {
  recordSandboxLifecycleOperationFailed,
  recordSandboxLifecycleRecoveryFailed
} from '../../observability/events';
import {
  recordSandboxLifecycleMetric,
  recordSandboxStageDuration,
  type SandboxMetricStage
} from '../../observability/metrics';
import { withSandboxSpan } from '../../observability/tracing';
import { SandboxOperationConflictError } from './error';
import { assertSandboxLifecycleControllable, getStaleOperationTimeoutMs } from './utils';

type SandboxLifecycleStepContext = {
  resource: SandboxInstanceDTO;
  operationId: string;
  lease: RedisLeaseContext;
  assertValid: () => void;
  /** 在步骤内观测子阶段耗时，统一采集 `stage.duration`、Span 与事件 `stages` 映射。 */
  observeStage: <R>(stage: SandboxMetricStage, fn: () => Promise<R>) => Promise<R>;
};

export type SandboxLifecycleStep = {
  fromPhase: string;
  toPhase: string;
  /** 可选阶段指标标识；单阶段步骤可直接声明，多阶段步骤在 `run` 内显式调用 `observeStage`。 */
  metricStage?: SandboxMetricStage;
  /** 返回值与阶段原子提交；后续 step 从 context.resource 读取持久化结果。 */
  run: (context: SandboxLifecycleStepContext) => Promise<void | SandboxCheckpointPatch>;
  /**
   * 可选事务内原子钩子：与 `advanceOperation` 处于同一个数据库事务中执行，
   * 仅允许纯数据库/Outbox 写入（严禁在事务内执行远端 I/O）。
   */
  onAdvanceTx?: (params: {
    previousResource: SandboxInstanceDTO;
    advancedResource: SandboxInstanceDTO;
    tx: DbSession;
  }) => Promise<void>;
};

type SandboxLifecycleSteps = {
  status: SandboxTransitionalStatusType;
  steps: readonly SandboxLifecycleStep[];
};
export type SandboxLifecycleDefinition = SandboxLifecycleSteps & {
  finish: {
    type: 'complete';
    status: SandboxStableStatusType;
    touchActive?: boolean;
    beforeComplete?: (context: SandboxLifecycleStepContext) => Promise<void>;
    set?:
      | SandboxCheckpointPatch
      | ((context: SandboxLifecycleStepContext) => SandboxCheckpointPatch);
    unset?: readonly SandboxUnsetField[];
  };
};
type SandboxLifecycleDeleteDefinition = SandboxLifecycleSteps & {
  finish: {
    type: 'delete';
    beforeDelete?: (context: SandboxLifecycleStepContext) => Promise<void>;
    /**
     * 可选动态推导完成事务参与的仓储列表（默认 `[SandboxInstanceRepoToken, S3TtlRepoToken]`）。
     * 执行器会在抢占及不可逆远端步骤前预检 `resolveTransactionDialect`，
     * 防止混合模式下提前销毁远端容器和卷后才在完成事务阶段因方言不兼容失败。
     */
    getTxRepos?: (resource: SandboxInstanceDTO) => readonly DialectAwareRepoToken[];
    /**
     * 可选事务内前置校验钩子：在 `deleteClaimed` 前执行，用于动态裁剪 `repos` 场景的 TOCTOU 复核。
     */
    beforeDeleteTx?: (params: {
      resource: SandboxInstanceDTO;
      tx: DbSession;
      txRepos: readonly DialectAwareRepoToken[];
    }) => Promise<void>;
    /**
     * 可选事务内原子钩子：与 `deleteClaimed` 处于同一个数据库事务中执行，
     * 仅允许纯数据库/Outbox 写入（严禁在事务内执行远端 I/O）。
     */
    onDeleteTx?: (params: {
      resource: SandboxInstanceDTO;
      tx: DbSession;
      txRepos: readonly DialectAwareRepoToken[];
    }) => Promise<void>;
  };
};

type LifecycleClaim =
  | { type: 'created' }
  | {
      type: 'claim';
      initialPhase?: string;
      set?: SandboxCheckpointPatch;
      previousStatus?: SandboxStableStatusType;
      matchLastActiveAt?: boolean;
      matchInstanceIdentity?: boolean;
    };
type RunSandboxLifecycleParams = {
  resource: SandboxInstanceDTO;
  lease: RedisLeaseContext;
  definition: SandboxLifecycleDefinition;
  claim?: LifecycleClaim;
  /** 可选覆盖观测事件与指标归属的操作类型（如后台/前台恢复传 `'recover'`）。 */
  eventOperation?: SandboxEventOperation;
};

const SANDBOX_ADVANCE_TX_REPOS = [SandboxInstanceRepoToken, S3TtlRepoToken] as const;

/** 执行机制共用，完成与删除各自返回明确结果；接管资格由上层统一策略决定。 */
async function executeSandboxLifecycle<T>(
  params: Omit<RunSandboxLifecycleParams, 'definition'> & { definition: SandboxLifecycleSteps },
  finish: (context: SandboxLifecycleStepContext) => Promise<T>,
  hooks?: {
    preflight?: (resource: SandboxInstanceDTO) => void;
    beforeSteps?: (context: SandboxLifecycleStepContext) => void;
  }
): Promise<T> {
  const { resource, lease, definition } = params;
  const operationType = expectedOperationByStatus[definition.status];
  const eventOperation: SandboxEventOperation = params.eventOperation ?? operationType;
  const startedAt = Date.now();
  const stages: Record<string, number> = {};
  let activeStage: SandboxDiagnosticStage | undefined;

  const phases = [
    definition.steps[0]?.fromPhase ?? resource.operation?.phase,
    ...definition.steps.map((step) => step.toPhase)
  ];
  const resolvePhaseIndex = (phase: string): number =>
    definition.steps[0] ? phases.indexOf(phase) : phase === phases[0] ? 0 : 0;
  const assertPendingStepsTxSupported = (startIndex: number) => {
    if (definition.steps.slice(startIndex).some((step) => step.onAdvanceTx !== undefined)) {
      resolveTransactionDialect(SANDBOX_ADVANCE_TX_REPOS);
    }
  };
  const preflightPendingStepsTx = (target: SandboxInstanceDTO) => {
    if (target.status === definition.status && target.operation?.type === operationType) {
      const existingIndex = resolvePhaseIndex(target.operation.phase);
      if (existingIndex >= 0) {
        assertPendingStepsTxSupported(existingIndex);
      }
      return;
    }
    if (params.claim?.type === 'claim' && params.claim.initialPhase) {
      const initialIndex = resolvePhaseIndex(params.claim.initialPhase);
      if (initialIndex >= 0) {
        assertPendingStepsTxSupported(initialIndex);
      }
      return;
    }
    assertPendingStepsTxSupported(0);
  };

  lease.assertValid();
  assertSandboxLifecycleControllable(resource);
  // 抢占前仅预检尚未执行的 onAdvanceTx 步骤依赖，避免混合模式下先改状态、启容器和上传后再失败，
  // 同时不阻断已越过 archiveUploaded 且后续无事务步骤的恢复清理。
  preflightPendingStepsTx(resource);
  hooks?.preflight?.(resource);
  const claim = params.claim;
  const claimed =
    claim?.type === 'created'
      ? resource
      : await injectRepo(SandboxInstanceRepoToken).claimOperation({
          resource,
          status: definition.status,
          type: operationType,
          phase: claim?.initialPhase,
          set: claim?.set,
          previousStatus: claim?.previousStatus,
          matchLastActiveAt: claim?.matchLastActiveAt,
          matchInstanceIdentity: claim?.matchInstanceIdentity
        });
  if (!claimed) throw new SandboxOperationConflictError(resource.sandboxId);
  const operation = claimed.operation;
  if (!operation || claimed.status !== definition.status || operation.type !== operationType) {
    throw new Error(
      `Sandbox ${resource.sandboxId} does not own the expected ${operationType} operation`
    );
  }

  const observeStage = async <R>(stage: SandboxMetricStage, fn: () => Promise<R>): Promise<R> => {
    const stageStartedAt = Date.now();
    activeStage = stage;
    try {
      const result = await withSandboxSpan(
        {
          name: `sandbox.stage.${stage}`,
          operation: eventOperation,
          stage
        },
        fn
      );
      const stageDurationMs = Math.max(0, Date.now() - stageStartedAt);
      stages[stage] = (stages[stage] ?? 0) + stageDurationMs;
      recordSandboxStageDuration({ stage, outcome: 'ok', durationMs: stageDurationMs });
      activeStage = undefined;
      return result;
    } catch (stageError) {
      const stageDurationMs = Math.max(0, Date.now() - stageStartedAt);
      stages[stage] = (stages[stage] ?? 0) + stageDurationMs;
      recordSandboxStageDuration({ stage, outcome: 'error', durationMs: stageDurationMs });
      throw stageError;
    }
  };

  const context: SandboxLifecycleStepContext = {
    resource: claimed,
    operationId: operation.id,
    lease,
    assertValid: () => lease.assertValid(),
    observeStage
  };

  // 长耗时单阶段（如大工作区归档上传或恢复下载）期间定期刷新 Mongo 心跳，确保活跃操作不会被后台扫描误判为孤儿记录。
  let heartbeatActive = true;
  let heartbeatInFlight = false;
  const heartbeatTimer = setInterval(() => {
    if (!heartbeatActive || heartbeatInFlight || lease.signal.aborted) return;
    heartbeatInFlight = true;
    void injectRepo(SandboxInstanceRepoToken)
      .touchOperationHeartbeat({
        resource: claimed,
        operationId: operation.id,
        status: definition.status
      })
      .catch(() => undefined)
      .finally(() => {
        heartbeatInFlight = false;
      });
  }, SANDBOX_OPERATION_HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref?.();

  try {
    const result = await withSandboxSpan(
      {
        name: `sandbox.lifecycle.${eventOperation}`,
        operation: eventOperation,
        phase: operation.phase
      },
      async () => {
        const effectivePhases = [
          definition.steps[0]?.fromPhase ?? operation.phase,
          ...definition.steps.map((step) => step.toPhase)
        ];
        let phaseIndex = effectivePhases.indexOf(operation.phase);
        if (phaseIndex < 0) {
          throw new Error(`Unsupported ${operationType} phase: ${operation.phase}`);
        }
        assertPendingStepsTxSupported(phaseIndex);
        hooks?.beforeSteps?.(context);
        for (const [stepIndex, step] of definition.steps.entries()) {
          if (phaseIndex > stepIndex) continue;
          if (phaseIndex !== stepIndex || step.fromPhase !== effectivePhases[stepIndex]) {
            throw new Error(
              `Unsupported ${operationType} phase transition: ${context.resource.operation?.phase} -> ${step.toPhase}`
            );
          }
          context.assertValid();
          const set = step.metricStage
            ? await observeStage(step.metricStage, () => step.run(context))
            : await step.run(context);
          context.assertValid();
          const previousResource = context.resource;
          const onAdvanceTx = step.onAdvanceTx;
          const advance = async (tx?: DbSession) => {
            const next = await injectRepo(SandboxInstanceRepoToken).advanceOperation({
              resource: claimed,
              operationId: operation.id,
              status: definition.status,
              phase: step.toPhase,
              set: set ?? undefined,
              tx
            });
            if (!next) {
              throw new Error(
                `Sandbox ${operationType} operation lost ownership after ${step.toPhase}`
              );
            }
            return next;
          };
          const advanced = onAdvanceTx
            ? await runInTransaction(
                async (tx) => {
                  const next = await advance(tx);
                  await onAdvanceTx({ previousResource, advancedResource: next, tx });
                  return next;
                },
                { repos: SANDBOX_ADVANCE_TX_REPOS }
              )
            : await advance();
          context.resource = advanced;
          phaseIndex = stepIndex + 1;
        }
        context.assertValid();
        return await finish(context);
      }
    );
    recordSandboxLifecycleMetric({
      operation: eventOperation,
      outcome: 'ok',
      durationMs: Math.max(0, Date.now() - startedAt)
    });
    return result;
  } catch (error) {
    const durationMs = Math.max(0, Date.now() - startedAt);
    const diagnostic = extractSandboxErrorDiagnostic(error, { stage: activeStage });
    const isExpectedConflict =
      error instanceof SandboxOperationConflictError || error instanceof RedisLeaseUnavailableError;
    if (!isExpectedConflict && !diagnostic.shouldIgnoreEvent) {
      recordSandboxLifecycleMetric({
        operation: eventOperation,
        outcome: 'error',
        durationMs,
        errorCategory: diagnostic.errorCategory,
        upstreamStatus: diagnostic.upstreamStatus
      });
      const eventParams = {
        error,
        diagnostic,
        resource: context.resource,
        phase: context.resource.operation?.phase,
        previousStatus: context.resource.operation?.previousStatus,
        durationMs,
        stages
      };
      if (eventOperation === 'recover') {
        recordSandboxLifecycleRecoveryFailed(eventParams);
      } else {
        recordSandboxLifecycleOperationFailed({
          operation: eventOperation,
          ...eventParams
        });
      }
    }

    // 失去租约的旧执行者严禁写入失败标记（交由阶段对应心跳超时兜底）；
    // 确定性业务/数据面失败写入当前时间允许立即回滚或重试；控制面未收到响应的传输未决异常按当前阶段冷却（在途创建 240s / 其余阶段 60s）。
    context.assertValid();
    const cooldownMs = isUncertainControlPlaneError(error)
      ? getStaleOperationTimeoutMs(context.resource)
      : 0;
    await injectRepo(SandboxInstanceRepoToken)
      .markOperationFailed({
        resource: claimed,
        operationId: operation.id,
        status: definition.status,
        error: diagnostic.message,
        retryAfter: new Date(Date.now() + cooldownMs)
      })
      .catch(() => undefined);
    throw error;
  } finally {
    heartbeatActive = false;
    clearInterval(heartbeatTimer);
  }
}

/** 成功完成一定返回最新记录；抢占冲突和终态 CAS 失败抛错，不用 null 表示多种结果。 */
export async function runSandboxLifecycleOperation(
  params: RunSandboxLifecycleParams
): Promise<SandboxInstanceDTO> {
  return executeSandboxLifecycle(params, async (context) => {
    const finish = params.definition.finish;
    await finish.beforeComplete?.(context);
    context.assertValid();
    const completed = await injectRepo(SandboxInstanceRepoToken).completeOperation({
      resource: context.resource,
      operationId: context.operationId,
      fromStatus: params.definition.status,
      status: finish.status,
      touchActive: finish.touchActive,
      set: typeof finish.set === 'function' ? finish.set(context) : finish.set,
      unset: finish.unset
    });
    if (!completed) throw new Error(`Sandbox operation lost ownership before terminal commit`);
    return completed;
  });
}

/** 删除成功返回 void；支持 `deleting` 彻底删除及未激活 `provisioning` 占位回滚撤回。 */
export async function runSandboxLifecycleDeletion(
  params: Omit<RunSandboxLifecycleParams, 'definition'> & {
    definition: SandboxLifecycleDeleteDefinition;
  }
): Promise<void> {
  const finish = params.definition.finish;
  const onDeleteTx = finish.onDeleteTx;
  const resolveFinishTxRepos = (target: SandboxInstanceDTO): readonly DialectAwareRepoToken[] =>
    finish.getTxRepos ? finish.getTxRepos(target) : SANDBOX_ADVANCE_TX_REPOS;

  await executeSandboxLifecycle(
    params,
    async (context) => {
      await finish.beforeDelete?.(context);
      context.assertValid();
      const { resource, operationId } = context;
      const deleteRecord = async (tx?: DbSession) => {
        const deletedCount = await injectRepo(SandboxInstanceRepoToken).deleteClaimed({
          resource,
          operationId,
          status: params.definition.status,
          tx
        });
        if (deletedCount !== 1) {
          throw new Error('Sandbox delete operation lost ownership before record cleanup');
        }
      };
      if (onDeleteTx) {
        const txRepos = resolveFinishTxRepos(resource);
        await runInTransaction(
          async (tx) => {
            await finish.beforeDeleteTx?.({ resource, tx, txRepos });
            await deleteRecord(tx);
            await onDeleteTx({ resource, tx, txRepos });
          },
          { repos: txRepos }
        );
        return;
      }

      await deleteRecord();
    },
    onDeleteTx
      ? {
          preflight: (target) => {
            resolveTransactionDialect(resolveFinishTxRepos(target));
          },
          beforeSteps: (context) => {
            resolveTransactionDialect(resolveFinishTxRepos(context.resource));
          }
        }
      : undefined
  );
}
