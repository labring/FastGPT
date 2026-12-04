/** 持久化生命周期执行器：统一 claim、运行期持久化心跳、checkpoint、失败记录和终态 CAS，不决定业务方向。 */
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { getErrText } from '@fastgpt/global/common/error/utils';
import type { RedisLeaseContext } from '@fastgpt/dal/redis/caches';
import {
  advanceSandboxOperation,
  claimSandboxOperation,
  completeSandboxOperation,
  deleteClaimedSandboxRecord,
  markSandboxOperationFailed,
  touchSandboxOperationHeartbeat,
  type SandboxResourceDoc,
  type SandboxUnsetField
} from '../../infrastructure/instance/repository';
import type {
  SandboxInstanceStatusType,
  SandboxStableStatusType
} from '@fastgpt/global/core/ai/sandbox/type';
import {
  expectedOperationByStatus,
  SANDBOX_OPERATION_HEARTBEAT_INTERVAL_MS
} from '../../constants';
import { isUncertainControlPlaneError } from '../../infrastructure/opensandbox/errors';
import { SandboxOperationConflictError } from './error';
import { getStaleOperationTimeoutMs } from './utils';

type SandboxLifecycleStepContext = {
  resource: SandboxResourceDoc;
  operationId: string;
  lease: RedisLeaseContext;
  assertValid: () => void;
};
type SandboxCheckpoint = Partial<
  Pick<SandboxResourceDoc, 'storage' | 'image' | 'versionId' | 'instanceId'>
> & {
  limit?: Partial<NonNullable<SandboxResourceDoc['limit']>>;
};

export type SandboxLifecycleStep = {
  fromPhase: string;
  toPhase: string;
  /** 返回值与阶段原子提交；后续 step 从 context.resource 读取持久化结果。 */
  run: (context: SandboxLifecycleStepContext) => Promise<void | SandboxCheckpoint>;
  /**
   * 可选事务内原子钩子：与 `advanceSandboxOperation` 处于同一个数据库事务中执行，
   * 仅允许纯数据库/Outbox 写入（严禁在事务内执行远端 I/O）。
   */
  onAdvanceTx?: (params: {
    previousResource: SandboxResourceDoc;
    advancedResource: SandboxResourceDoc;
    tx: DbSession;
  }) => Promise<void>;
};

type SandboxLifecycleSteps = {
  status: Exclude<SandboxInstanceStatusType, SandboxStableStatusType>;
  steps: readonly SandboxLifecycleStep[];
  /**
   * 滚动升级兼容：允许识别已废弃的历史阶段（例如曾持久化的 `archiveDeleted`），
   * 直接衔接到终态提交而不重放前置步骤。
   */
  legacyTerminalPhases?: readonly string[];
};
export type SandboxLifecycleDefinition = SandboxLifecycleSteps & {
  finish: {
    type: 'complete';
    status: SandboxStableStatusType;
    touchActive?: boolean;
    beforeComplete?: (context: SandboxLifecycleStepContext) => Promise<void>;
    set?: SandboxCheckpoint | ((context: SandboxLifecycleStepContext) => SandboxCheckpoint);
    unset?: readonly SandboxUnsetField[];
  };
};
type SandboxLifecycleDeleteDefinition = SandboxLifecycleSteps & {
  finish: {
    type: 'delete';
    /**
     * 可选事务内原子钩子：与 `deleteClaimedSandboxRecord` 处于同一个数据库事务中执行，
     * 仅允许纯数据库/Outbox 写入（严禁在事务内执行远端 I/O）。
     */
    onDeleteTx?: (params: { resource: SandboxResourceDoc; tx: DbSession }) => Promise<void>;
  };
};

type LifecycleClaim =
  | { type: 'created' }
  | {
      type: 'claim';
      initialPhase?: string;
      set?: SandboxCheckpoint;
      previousStatus?: SandboxStableStatusType;
      matchLastActiveAt?: boolean;
      matchInstanceIdentity?: boolean;
    };
type RunSandboxLifecycleParams = {
  resource: SandboxResourceDoc;
  lease: RedisLeaseContext;
  definition: SandboxLifecycleDefinition;
  claim?: LifecycleClaim;
};

/** 执行机制共用，完成与删除各自返回明确结果；接管资格由上层统一策略决定。 */
async function executeSandboxLifecycle<T>(
  params: Omit<RunSandboxLifecycleParams, 'definition'> & { definition: SandboxLifecycleSteps },
  finish: (context: SandboxLifecycleStepContext) => Promise<T>
): Promise<T> {
  const { resource, lease, definition } = params;
  const operationType = expectedOperationByStatus[definition.status];
  lease.assertValid();
  const claim = params.claim;
  const claimed =
    claim?.type === 'created'
      ? resource
      : await claimSandboxOperation({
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
  const context = {
    resource: claimed,
    operationId: operation.id,
    lease,
    assertValid: () => lease.assertValid()
  };

  // 长耗时单阶段（如大工作区归档上传或恢复下载）期间定期刷新 Mongo 心跳，确保活跃操作不会被后台扫描误判为孤儿记录。
  let heartbeatActive = true;
  let heartbeatInFlight = false;
  const heartbeatTimer = setInterval(() => {
    if (!heartbeatActive || heartbeatInFlight || lease.signal.aborted) return;
    heartbeatInFlight = true;
    void touchSandboxOperationHeartbeat({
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
    const phases = [
      definition.steps[0]?.fromPhase ?? operation.phase,
      ...definition.steps.map((step) => step.toPhase)
    ];
    let phaseIndex = phases.indexOf(operation.phase);
    if (phaseIndex < 0 && definition.legacyTerminalPhases?.includes(operation.phase)) {
      phaseIndex = definition.steps.length;
    }
    if (phaseIndex < 0) throw new Error(`Unsupported ${operationType} phase: ${operation.phase}`);
    for (const [stepIndex, step] of definition.steps.entries()) {
      if (phaseIndex > stepIndex) continue;
      if (phaseIndex !== stepIndex || step.fromPhase !== phases[stepIndex]) {
        throw new Error(
          `Unsupported ${operationType} phase transition: ${context.resource.operation?.phase} -> ${step.toPhase}`
        );
      }
      context.assertValid();
      const set = await step.run(context);
      context.assertValid();
      const previousResource = context.resource;
      const onAdvanceTx = step.onAdvanceTx;
      const advanced = onAdvanceTx
        ? await runInTransaction(
            async (tx) => {
              const next = await advanceSandboxOperation({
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
              await onAdvanceTx({ previousResource, advancedResource: next, tx });
              return next;
            },
            { dialect: 'mongo' }
          )
        : await advanceSandboxOperation({
            resource: claimed,
            operationId: operation.id,
            status: definition.status,
            phase: step.toPhase,
            set: set ?? undefined
          });
      if (!advanced)
        throw new Error(`Sandbox ${operationType} operation lost ownership after ${step.toPhase}`);
      context.resource = advanced;
      phaseIndex = stepIndex + 1;
    }
    context.assertValid();
    return await finish(context);
  } catch (error) {
    // 失去租约的旧执行者严禁写入失败标记（交由阶段对应心跳超时兜底）；
    // 确定性业务/数据面失败写入当前时间允许立即回滚或重试；控制面未收到响应的传输未决异常按当前阶段冷却（在途创建 240s / 其余阶段 60s）。
    context.assertValid();
    const cooldownMs = isUncertainControlPlaneError(error)
      ? getStaleOperationTimeoutMs(context.resource)
      : 0;
    await markSandboxOperationFailed({
      resource: claimed,
      operationId: operation.id,
      status: definition.status,
      error: getErrText(error),
      retryAfter: new Date(Date.now() + cooldownMs)
    }).catch(() => undefined);
    throw error;
  } finally {
    heartbeatActive = false;
    clearInterval(heartbeatTimer);
  }
}

/** 成功完成一定返回最新记录；抢占冲突和终态 CAS 失败抛错，不用 null 表示多种结果。 */
export async function runSandboxLifecycleOperation(
  params: RunSandboxLifecycleParams
): Promise<SandboxResourceDoc> {
  return executeSandboxLifecycle(params, async (context) => {
    const finish = params.definition.finish;
    await finish.beforeComplete?.(context);
    context.assertValid();
    const completed = await completeSandboxOperation({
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

/** 删除成功返回 void；只有 deleting token 可以移除实例记录。 */
export async function runSandboxLifecycleDeletion(
  params: Omit<RunSandboxLifecycleParams, 'definition'> & {
    definition: SandboxLifecycleDeleteDefinition;
  }
): Promise<void> {
  const onDeleteTx = params.definition.finish.onDeleteTx;
  await executeSandboxLifecycle(params, async ({ resource, operationId }) => {
    if (onDeleteTx) {
      await runInTransaction(
        async (tx) => {
          const deleted = await deleteClaimedSandboxRecord({ resource, operationId, tx });
          if (deleted.deletedCount !== 1) {
            throw new Error('Sandbox delete operation lost ownership before record cleanup');
          }
          await onDeleteTx({ resource, tx });
        },
        { dialect: 'mongo' }
      );
      return;
    }

    const deleted = await deleteClaimedSandboxRecord({ resource, operationId });
    if (deleted.deletedCount !== 1)
      throw new Error('Sandbox delete operation lost ownership before record cleanup');
  });
}
