import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import type { ChatRecordScope } from '@fastgpt/dal/db/repos/chat/repo.type';
import {
  workflowRunStateStore,
  type WorkflowRunRecoveryReason,
  type WorkflowRunState
} from '@fastgpt/dal/redis/workflow/runState';
import { isSkipSaveChatId } from '@fastgpt/global/core/chat/constants';
import { scheduleWorkflowEpochRecovery, type WorkflowRecoveryScheduleOutcome } from './recovery';

type WorkflowEpochAuthorityState = 'active' | 'claimed' | 'superseded' | 'handed_off' | 'unknown';

type WorkflowEpochMetadataPatch = {
  leaseExpectedValue?: string;
  usageId?: string;
  chatId?: string;
  responseChatItemId?: string;
  humanDataId?: string;
};

/** 当前代次在运行中被确认已被更高代次接管或封口时抛出的受控中止异常（非系统故障，上层静默让位）。 */
export class WorkflowEpochSupersededError extends Error {
  readonly runId: string;
  readonly epoch: number;

  constructor(runId: string, epoch: number) {
    super(`Workflow epoch superseded (runId=${runId}, epoch=${epoch})`);
    this.name = 'WorkflowEpochSupersededError';
    this.runId = runId;
    this.epoch = epoch;
  }
}

const isPatchAppliedOnState = (
  runState: WorkflowRunState,
  patch: WorkflowEpochMetadataPatch
): boolean => {
  if (
    patch.leaseExpectedValue !== undefined &&
    runState.leaseExpectedValue !== patch.leaseExpectedValue
  )
    return false;
  if (patch.usageId !== undefined && runState.usageId !== patch.usageId) return false;
  if (patch.chatId !== undefined && runState.chatId !== patch.chatId) return false;
  if (
    patch.responseChatItemId !== undefined &&
    runState.responseChatItemId !== patch.responseChatItemId
  )
    return false;
  if (patch.humanDataId !== undefined && runState.humanDataId !== patch.humanDataId) return false;
  return true;
};

/**
 * 实时与定时工作流共用的多代次权威状态机（单一事实源，收口所有 `wf:run` 元数据更新、终态认领、
 * 交接异常核验与清理裁决）：
 * - 严格区分「已认领（claimed）」「确认被接管/已交接（superseded / handed_off）」「结果未知（unknown）」；
 * - 绝不将 Redis 超时/断连误判为已被接管而静默吞掉主结果：无法通过 Redis/DB 权威状态确认时，
 *   置位 `unknown` 保留外部状态/租约/输入载荷保护并向上抛出原异常。
 */
export const createWorkflowEpochAuthority = ({
  runId,
  epoch,
  ownsRunState,
  getChatScope
}: {
  runId: string;
  epoch: number;
  ownsRunState: boolean;
  getChatScope?: () => ChatRecordScope | undefined;
}) => {
  let state: WorkflowEpochAuthorityState = 'active';

  const probeDbSuperseded = async (): Promise<boolean> => {
    const scope = getChatScope?.();
    if (!scope || !scope.chatId || isSkipSaveChatId(scope.chatId)) return false;
    const chatRepo = injectRepo(ChatRepoToken);
    if (!chatRepo.findGenerationStateBySourceChatId) return false;
    const dbState = await chatRepo.findGenerationStateBySourceChatId(scope).catch(() => null);
    if (!dbState) return false;
    return Boolean(
      (dbState.genRunId && dbState.genRunId !== runId) ||
      (dbState.genEpoch !== undefined && dbState.genEpoch > epoch) ||
      dbState.genFinalized === true
    );
  };

  /**
   * 统一执行按代次门控的状态写操作，并按 Redis 三态与 DB 权威回查收敛结果：
   * - `'ok'` → 确认生效；
   * - `'conflict'` / 回查确认高代接管或已封口 → 置位 `'superseded'`；
   * - `'missing'` 或 Redis 异常且回查无法确认 → 置位 `'unknown'` 并向上抛错（保留保护）。
   */
  const runStateMutation = async ({
    operation,
    mutate,
    isConfirmedAppliedOnState
  }: {
    operation: string;
    mutate: () => Promise<'ok' | 'conflict' | 'missing'>;
    isConfirmedAppliedOnState: (runState: WorkflowRunState) => boolean;
  }): Promise<'applied' | 'superseded'> => {
    let status: 'ok' | 'conflict' | 'missing';
    try {
      status = await mutate();
    } catch (error) {
      const current = await workflowRunStateStore.getState(runId).catch(() => undefined);
      if (current) {
        if (isConfirmedAppliedOnState(current)) return 'applied';
        if (current.epoch > epoch || current.phase !== 'running') {
          state = 'superseded';
          return 'superseded';
        }
      } else if (await probeDbSuperseded()) {
        state = 'superseded';
        return 'superseded';
      }
      state = 'unknown';
      throw error;
    }

    if (status === 'ok') return 'applied';
    if (status === 'conflict' || (await probeDbSuperseded())) {
      state = 'superseded';
      return 'superseded';
    }
    state = 'unknown';
    throw new Error(
      `Workflow run state missing during ${operation} while epoch outcome is unconfirmed (runId=${runId}, epoch=${epoch})`
    );
  };

  /** 按代次更新跨代续跑元数据：确认写入返回 `'ok'`，确认被接管返回 `'superseded'`，缺键/异常无法确认则置位 `'unknown'` 并抛错。 */
  const patchMetadata = async (patch: WorkflowEpochMetadataPatch): Promise<'ok' | 'superseded'> => {
    if (!ownsRunState) return 'ok';
    if (state === 'superseded' || state === 'handed_off') return 'superseded';
    if (state === 'unknown') {
      throw new Error(
        `Workflow epoch authority is unknown during patchMetadata (runId=${runId}, epoch=${epoch})`
      );
    }

    const outcome = await runStateMutation({
      operation: 'patchMetadata',
      mutate: () => workflowRunStateStore.patchMetadata({ runId, epoch, ...patch }),
      isConfirmedAppliedOnState: (current) =>
        current.phase === 'running' &&
        current.epoch === epoch &&
        isPatchAppliedOnState(current, patch)
    });
    return outcome === 'applied' ? 'ok' : 'superseded';
  };

  /** 原子认领当前代次终态权：确认持有返回 `'claimed'`，确认被接管返回 `'superseded'`，缺键/异常无法确认则置位 `'unknown'` 并抛错。 */
  const claimTerminal = async (reason = 'terminal'): Promise<'claimed' | 'superseded'> => {
    if (state === 'claimed') return 'claimed';
    if (!ownsRunState) {
      state = 'claimed';
      return 'claimed';
    }
    if (state === 'superseded' || state === 'handed_off') return 'superseded';
    if (state === 'unknown') {
      throw new Error(
        `Workflow epoch authority is unknown during claimTerminal (runId=${runId}, epoch=${epoch})`
      );
    }

    const outcome = await runStateMutation({
      operation: 'claimTerminal',
      mutate: () =>
        workflowRunStateStore.claimTerminalIfEpochMatches({ runId, expectedEpoch: epoch, reason }),
      isConfirmedAppliedOnState: (current) =>
        current.phase === 'terminal_sealed' && current.epoch === epoch && current.reason === reason
    });
    if (outcome === 'applied') {
      state = 'claimed';
      return 'claimed';
    }
    return 'superseded';
  };

  /**
   * 统一覆盖停机交接全生命周期（登记 `planRecovery` → 投递下代 → 异常核验 → 回滚收敛）：
   * - 仅在确认下代已入队或已被高代接管时置 `handed_off` / `superseded` 让位；
   * - 仅在确认未变或已回滚至本代 `running` 时返回 `rejected` 交由当前 Worker 本地收尾；
   * - 任意环节发生超时/断连且无法确认接管或回滚时，统一置位 `unknown` 保留输入与租约保护并上抛，
   *   彻底杜绝外层异常分支再用 `claimTerminal` 冲突把未确认的 `scheduled` 误判为已接管而静默返回。
   */
  const handoffShutdown = async (params: {
    maxEpochs?: number;
    leaseExpectedValue?: string;
    checkStopped?: () => Promise<boolean>;
    touchSharedPayload?: () => Promise<void>;
    enqueueNextEpoch: (nextEpoch: number) => Promise<unknown>;
    hasNextJob: (nextEpoch: number) => Promise<boolean>;
  }): Promise<
    | { status: 'handed_off' }
    | { status: 'superseded' }
    | { status: 'rejected'; reason: WorkflowRunRecoveryReason | 'stopped' | 'enqueue_failed' }
  > => {
    if (!ownsRunState) {
      return { status: 'rejected', reason: 'missing' };
    }
    if (state === 'handed_off') return { status: 'handed_off' };
    if (state === 'superseded') return { status: 'superseded' };
    if (state === 'unknown') {
      throw new Error(
        `Workflow epoch authority is unknown during shutdown handoff (runId=${runId}, epoch=${epoch})`
      );
    }

    let outcome: WorkflowRecoveryScheduleOutcome;
    try {
      outcome = await scheduleWorkflowEpochRecovery({
        runId,
        fromEpoch: epoch,
        trigger: 'shutdown',
        maxEpochs: params.maxEpochs,
        leaseExpectedValue: params.leaseExpectedValue,
        checkStopped: params.checkStopped,
        touchSharedPayload: params.touchSharedPayload,
        enqueueNextEpoch: params.enqueueNextEpoch,
        hasNextJob: params.hasNextJob,
        isDbSuperseded: probeDbSuperseded
      });
    } catch (error) {
      if (await probeDbSuperseded()) {
        state = 'superseded';
        return { status: 'superseded' };
      }
      state = 'unknown';
      throw error;
    }

    if (outcome.outcome === 'scheduled') {
      state = 'handed_off';
      return { status: 'handed_off' };
    }
    if (outcome.outcome === 'stale_epoch') {
      state = 'superseded';
      return { status: 'superseded' };
    }
    if (outcome.outcome === 'rejected') {
      return { status: 'rejected', reason: outcome.reason };
    }

    if (await probeDbSuperseded()) {
      state = 'superseded';
      return { status: 'superseded' };
    }
    state = 'unknown';
    throw new Error(
      `Workflow run state missing during shutdown handoff while epoch outcome is unconfirmed (runId=${runId}, epoch=${epoch})`
    );
  };

  return {
    isSuperseded: () => state === 'superseded',
    isHandedOff: () => state === 'handed_off',
    isUnknown: () => state === 'unknown',
    shouldPreserveSharedResources: () =>
      state === 'superseded' || state === 'handed_off' || state === 'unknown',
    shouldCleanupOwnedResources: () => state === 'claimed',
    markSuperseded: () => {
      state = 'superseded';
    },
    markUnknown: () => {
      state = 'unknown';
    },
    patchMetadata,
    claimTerminal,
    handoffShutdown
  };
};
