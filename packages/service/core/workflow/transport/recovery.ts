import {
  MAX_WORKFLOW_RECOVERY_EPOCHS,
  workflowRunStateStore,
  type WorkflowRunRecoveryReason,
  type WorkflowRunRecoveryTrigger,
  type WorkflowRunState,
  type WorkflowRunStateStore
} from '@fastgpt/dal/redis/workflow/runState';
import { getLogger, LogCategories } from '../../../common/logger';

const logger = getLogger(LogCategories.MODULE.WORKFLOW.STATUS);

export type WorkflowRecoveryScheduleOutcome =
  | { outcome: 'scheduled'; nextEpoch: number; state?: WorkflowRunState }
  | { outcome: 'stale_epoch' }
  | { outcome: 'rejected'; reason: WorkflowRunRecoveryReason | 'stopped' | 'enqueue_failed' }
  | {
      outcome: 'settle_interrupted';
      effectiveEpoch: number;
      reason: WorkflowRunRecoveryReason | 'stopped' | 'enqueue_failed';
      state?: WorkflowRunState;
    };

/**
 * 实时工作流（`workflowRealtime`）与定时工作流（`workflowAsync`）共用的统一恢复调度编排器：
 * - 优雅停机排空超时（`trigger: 'shutdown'`）与 Worker 硬崩停滞（`trigger: 'stall'`）均走同一入口，
 *   经 `wf:run:{runId}` 3 态状态机原子推进至 `scheduled(fromEpoch + 1)` 后立即投递独立新代次 Job `job(runId, fromEpoch + 1)`；
 * - 入队回执丢失时通过 `hasNextJob` + `getState`（以及可选 DB 代次回查）做权威核验：确认未入队才原子回滚或封口，
 *   确认已入队/被接管则静默让位，核验异常则保留状态保护并原样上抛。
 */
export const scheduleWorkflowEpochRecovery = async ({
  runId,
  fromEpoch,
  trigger,
  maxEpochs = MAX_WORKFLOW_RECOVERY_EPOCHS,
  leaseExpectedValue = '',
  stateStore = workflowRunStateStore,
  checkStopped,
  touchSharedPayload,
  enqueueNextEpoch,
  hasNextJob,
  isDbSuperseded
}: {
  runId: string;
  fromEpoch: number;
  trigger: WorkflowRunRecoveryTrigger;
  maxEpochs?: number;
  leaseExpectedValue?: string;
  stateStore?: Pick<
    WorkflowRunStateStore,
    'planRecovery' | 'rollbackScheduledRecovery' | 'getState'
  >;
  checkStopped?: () => Promise<boolean>;
  touchSharedPayload?: () => Promise<void>;
  enqueueNextEpoch: (nextEpoch: number) => Promise<unknown>;
  hasNextJob: (nextEpoch: number) => Promise<boolean>;
  isDbSuperseded?: () => Promise<boolean>;
}): Promise<WorkflowRecoveryScheduleOutcome> => {
  const stoppedByUser = checkStopped ? await checkStopped().catch(() => false) : false;
  if (stoppedByUser) {
    if (trigger === 'shutdown') {
      return { outcome: 'rejected', reason: 'stopped' };
    }
    // 硬崩停滞前用户已主动停止：仍需经 planRecovery 校验代次并原子封口，防止旧代次误结算或重复续跑。
    const stopPlan = await stateStore.planRecovery({
      runId,
      fromEpoch,
      trigger: 'stall',
      maxEpochs: 0
    });
    if (stopPlan.decision === 'stale_epoch') {
      return { outcome: 'stale_epoch' };
    }
    return {
      outcome: 'settle_interrupted',
      effectiveEpoch: stopPlan.epoch,
      reason: 'stopped',
      state: stopPlan.state
    };
  }

  const plan = await stateStore.planRecovery({
    runId,
    fromEpoch,
    trigger,
    maxEpochs,
    leaseExpectedValue
  });

  if (plan.decision === 'stale_epoch') {
    if (
      trigger === 'shutdown' &&
      plan.state?.phase === 'scheduled' &&
      plan.state.epoch === fromEpoch
    ) {
      throw new Error(
        `Workflow shutdown handoff encountered unconfirmed scheduled state (runId=${runId}, epoch=${fromEpoch})`
      );
    }
    return { outcome: 'stale_epoch' };
  }
  if (plan.decision === 'rejected') {
    return { outcome: 'rejected', reason: plan.reason };
  }
  if (plan.decision === 'settle_interrupted' || plan.decision === 'missing') {
    return {
      outcome: 'settle_interrupted',
      effectiveEpoch: plan.epoch,
      reason: plan.reason,
      state: plan.state
    };
  }

  const nextEpoch = plan.epoch;
  if (plan.decision === 'already_scheduled') {
    const nextExists = await hasNextJob(nextEpoch);
    if (nextExists) {
      return { outcome: 'scheduled', nextEpoch, state: plan.state };
    }
    // 复核状态机：若检查队列间隙继任 Job 已激活、完成或封口，则立即让位，绝不重复补投。
    const latestState = await stateStore.getState(runId);
    if (
      !latestState ||
      latestState.phase !== 'scheduled' ||
      latestState.epoch !== fromEpoch ||
      latestState.scheduledEpoch !== nextEpoch
    ) {
      return { outcome: 'stale_epoch' };
    }
    logger.warn('Workflow recovery scheduled state had no queued successor job; re-enqueueing', {
      runId,
      fromEpoch,
      toEpoch: nextEpoch,
      trigger
    });
  }

  try {
    await touchSharedPayload?.().catch(() => undefined);
    await enqueueNextEpoch(nextEpoch);
    logger.info('Workflow recovery epoch scheduled', {
      runId,
      fromEpoch,
      toEpoch: nextEpoch,
      trigger
    });
    return { outcome: 'scheduled', nextEpoch, state: plan.state };
  } catch (enqueueError) {
    logger.warn('Workflow recovery enqueue threw; verifying successor job ownership', {
      runId,
      fromEpoch,
      toEpoch: nextEpoch,
      trigger,
      error: enqueueError
    });

    try {
      const [state, nextExists] = await Promise.all([
        stateStore.getState(runId),
        hasNextJob(nextEpoch)
      ]);
      if (
        !nextExists &&
        state &&
        state.phase === 'scheduled' &&
        state.epoch === fromEpoch &&
        state.scheduledEpoch === nextEpoch
      ) {
        // 确认下一代未入队且状态仍停在本代 scheduled，继续按 trigger 回滚或放行
      } else if (nextExists) {
        return { outcome: 'scheduled', nextEpoch, state: state ?? plan.state };
      } else if (
        (state && (state.epoch > fromEpoch || state.phase === 'terminal_sealed')) ||
        (await isDbSuperseded?.())
      ) {
        return { outcome: 'stale_epoch' };
      } else {
        throw enqueueError;
      }
    } catch {
      throw enqueueError;
    }

    if (trigger === 'shutdown') {
      let rollbackError: unknown;
      try {
        const rolledBack = await stateStore.rollbackScheduledRecovery({ runId, fromEpoch });
        if (rolledBack) {
          return { outcome: 'rejected', reason: 'enqueue_failed' };
        }
      } catch (err) {
        rollbackError = err;
      }

      // 回滚未命中或写入应答丢失时统一回查权威状态：确认回退到本代 running 才允许本地收尾，确认高代/封口才让位，其余一律上抛。
      const latestState = await stateStore.getState(runId);
      if (latestState?.phase === 'running' && latestState.epoch === fromEpoch) {
        return { outcome: 'rejected', reason: 'enqueue_failed' };
      }
      if (
        latestState &&
        (latestState.epoch > fromEpoch || latestState.phase === 'terminal_sealed')
      ) {
        return { outcome: 'stale_epoch' };
      }
      throw (
        rollbackError ??
        new Error(
          `Workflow shutdown rollback did not confirm running or superseded state (runId=${runId}, epoch=${fromEpoch})`
        )
      );
    }

    // stall 确认未入队后直接走 scheduled 条件封口（单次 Lua 原子推进至 terminal_sealed），省去易撕裂的中间回滚。
    try {
      const sealedPlan = await stateStore.planRecovery({
        runId,
        fromEpoch,
        trigger: 'stall',
        maxEpochs: 0
      });
      if (sealedPlan.decision === 'stale_epoch') {
        return { outcome: 'stale_epoch' };
      }
      return {
        outcome: 'settle_interrupted',
        effectiveEpoch: sealedPlan.epoch,
        reason: 'enqueue_failed',
        state: sealedPlan.state
      };
    } catch (sealError) {
      // 封口应答未知时必须回查权威状态确认是否已落盘终态，未确认前严禁按可结算或已让位放行。
      const latestState = await stateStore.getState(runId);
      if (latestState?.phase === 'terminal_sealed' && latestState.epoch === nextEpoch) {
        return {
          outcome: 'settle_interrupted',
          effectiveEpoch: nextEpoch,
          reason: 'enqueue_failed',
          state: latestState
        };
      }
      if (latestState && latestState.epoch > fromEpoch) {
        return { outcome: 'stale_epoch' };
      }
      throw sealError;
    }
  }
};

type WorkflowEpochJobEntryDecision =
  | { action: 'execute'; isRecovery: boolean; epoch: number; state?: WorkflowRunState }
  | { action: 'skip' }
  | {
      action: 'settle_interrupted';
      effectiveEpoch: number;
      previousEpoch: number;
      reason: WorkflowRunRecoveryReason | 'stopped' | 'enqueue_failed';
      state?: WorkflowRunState;
    };

/**
 * 实时与定时工作流共用的任务入口裁决器：
 * 1. `epoch > 1` 优先尝试原子激活 `scheduled(epoch - 1 → epoch)`（同时覆盖首次领取与激活前宕机后的 stall 重投）；
 * 2. `epoch <= 1 && attemptsStarted === 1` 原子初始化首代；
 * 3. `attemptsStarted > 1` 且目标代次已激活或首代已运行，则走统一 `scheduleWorkflowEpochRecovery` 调度续跑或收敛终态。
 */
export const resolveWorkflowEpochJobEntry = async ({
  runId,
  epoch,
  attemptsStarted = 1,
  maxEpochs = MAX_WORKFLOW_RECOVERY_EPOCHS,
  stateStore = workflowRunStateStore,
  initRun,
  checkStopped,
  touchSharedPayload,
  enqueueNextEpoch,
  hasNextJob
}: {
  runId: string;
  epoch: number;
  attemptsStarted?: number;
  maxEpochs?: number;
  stateStore?: Pick<
    WorkflowRunStateStore,
    'activateScheduledEpoch' | 'planRecovery' | 'rollbackScheduledRecovery' | 'getState'
  >;
  initRun: () => Promise<boolean>;
  checkStopped?: () => Promise<boolean>;
  touchSharedPayload?: () => Promise<void>;
  enqueueNextEpoch: (nextEpoch: number) => Promise<unknown>;
  hasNextJob: (nextEpoch: number) => Promise<boolean>;
}): Promise<WorkflowEpochJobEntryDecision> => {
  const normalizedAttempts = Math.max(1, attemptsStarted);

  if (epoch > maxEpochs) {
    return { action: 'skip' };
  }

  if (epoch > 1) {
    const activation = await stateStore.activateScheduledEpoch({
      runId,
      targetEpoch: epoch
    });
    if (activation.decision === 'activated') {
      return {
        action: 'execute',
        isRecovery: true,
        epoch: activation.epoch,
        state: activation.state
      };
    }
    if (normalizedAttempts === 1) {
      if (activation.decision === 'stale_epoch') {
        return { action: 'skip' };
      }
      return {
        action: 'settle_interrupted',
        effectiveEpoch: activation.epoch,
        previousEpoch: Math.max(1, epoch - 1),
        reason: activation.reason,
        state: activation.state
      };
    }
  } else if (normalizedAttempts === 1) {
    const initialized = await initRun();
    if (!initialized) {
      return { action: 'skip' };
    }
    return { action: 'execute', isRecovery: false, epoch: 1 };
  }

  const scheduleOutcome = await scheduleWorkflowEpochRecovery({
    runId,
    fromEpoch: epoch,
    trigger: 'stall',
    maxEpochs,
    stateStore,
    checkStopped,
    touchSharedPayload,
    enqueueNextEpoch,
    hasNextJob
  });

  if (scheduleOutcome.outcome === 'settle_interrupted') {
    return {
      action: 'settle_interrupted',
      effectiveEpoch: scheduleOutcome.effectiveEpoch,
      previousEpoch: epoch,
      reason: scheduleOutcome.reason,
      state: scheduleOutcome.state
    };
  }
  return { action: 'skip' };
};
