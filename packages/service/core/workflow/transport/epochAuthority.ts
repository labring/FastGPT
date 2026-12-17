import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import type { ChatRecordScope } from '@fastgpt/dal/db/repos/chat/repo.type';
import {
  workflowRunGateStore,
  type WorkflowRunGateState
} from '@fastgpt/dal/redis/workflow/runGate';
import { isSkipSaveChatId } from '@fastgpt/global/core/chat/constants';

type WorkflowEpochAuthorityState = 'active' | 'claimed' | 'superseded' | 'handed_off' | 'unknown';

type WorkflowEpochGateMetadataPatch = {
  leaseExpectedValue?: string;
  usageId?: string;
  chatId?: string;
  responseChatItemId?: string;
  humanDataId?: string;
  handoffRequested?: boolean;
  handoffReason?: string;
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

const isPatchAppliedOnGate = (
  gate: WorkflowRunGateState,
  patch: WorkflowEpochGateMetadataPatch
): boolean => {
  if (
    patch.leaseExpectedValue !== undefined &&
    gate.leaseExpectedValue !== patch.leaseExpectedValue
  )
    return false;
  if (patch.usageId !== undefined && gate.usageId !== patch.usageId) return false;
  if (patch.chatId !== undefined && gate.chatId !== patch.chatId) return false;
  if (
    patch.responseChatItemId !== undefined &&
    gate.responseChatItemId !== patch.responseChatItemId
  )
    return false;
  if (patch.humanDataId !== undefined && gate.humanDataId !== patch.humanDataId) return false;
  if (patch.handoffRequested !== undefined && gate.handoffRequested !== patch.handoffRequested)
    return false;
  if (patch.handoffReason !== undefined && (gate.handoffReason ?? '') !== patch.handoffReason)
    return false;
  return true;
};

/**
 * 实时与定时工作流共用的多代次权威状态机（单一事实源，收口所有 `wf:gate` 元数据更新、终态认领、
 * 交接异常核验与清理裁决）：
 * - 严格区分「已认领（claimed）」「确认被接管/已收口（superseded / handed_off）」「结果未知（unknown）」；
 * - 绝不将 Redis 超时/断连误判为已被接管而静默吞掉主结果或返回成功：无法通过 Redis/DB 权威状态确认时，
 *   置位 `unknown` 保留外部闸门/租约/输入载荷保护并向上抛出原异常。
 */
export const createWorkflowEpochAuthority = ({
  runId,
  epoch,
  ownsRunGate,
  getChatScope
}: {
  runId: string;
  epoch: number;
  ownsRunGate: boolean;
  getChatScope?: () => ChatRecordScope | undefined;
}) => {
  let state: WorkflowEpochAuthorityState = 'active';

  const probeDbSuperseded = async (): Promise<boolean> => {
    const scope = getChatScope?.();
    if (!scope || !scope.chatId || isSkipSaveChatId(scope.chatId)) return false;
    const dbState = await injectRepo(ChatRepoToken)
      .findGenerationStateBySourceChatId(scope)
      .catch(() => null);
    if (!dbState) return false;
    return Boolean(
      (dbState.genRunId && dbState.genRunId !== runId) ||
      (dbState.genEpoch !== undefined && dbState.genEpoch > epoch) ||
      dbState.genFinalized === true
    );
  };

  /**
   * 统一执行按代次门控的闸门写操作，并按 Redis 三态与 DB 权威回查收敛结果：
   * - `'ok'` → 确认生效；
   * - `'conflict'` / 回查确认高代接管或已封口 → 置位 `'superseded'`；
   * - `'missing'` 或 Redis 异常且回查无法确认 → 置位 `'unknown'` 并向上抛错（保留保护）。
   */
  const runGateMutation = async ({
    operation,
    mutate,
    isConfirmedAppliedOnGate
  }: {
    operation: string;
    mutate: () => Promise<'ok' | 'conflict' | 'missing'>;
    isConfirmedAppliedOnGate: (gate: WorkflowRunGateState) => boolean;
  }): Promise<'applied' | 'superseded'> => {
    let status: 'ok' | 'conflict' | 'missing';
    try {
      status = await mutate();
    } catch (error) {
      const gate = await workflowRunGateStore.getGate(runId).catch(() => undefined);
      if (gate) {
        if (isConfirmedAppliedOnGate(gate)) return 'applied';
        if (gate.epoch > epoch || gate.terminalSealed) {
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
      `Workflow run gate missing during ${operation} while epoch outcome is unconfirmed (runId=${runId}, epoch=${epoch})`
    );
  };

  /** 按代次更新闸门元数据：确认写入返回 `'ok'`，确认被接管返回 `'superseded'`，缺键/异常无法确认则置位 `'unknown'` 并抛错。 */
  const patchMetadata = async (
    patch: WorkflowEpochGateMetadataPatch
  ): Promise<'ok' | 'superseded'> => {
    if (!ownsRunGate) return 'ok';
    if (state === 'superseded' || state === 'handed_off') return 'superseded';

    const outcome = await runGateMutation({
      operation: 'patchMetadata',
      mutate: () => workflowRunGateStore.patchMetadata({ runId, epoch, ...patch }),
      isConfirmedAppliedOnGate: (gate) =>
        gate.epoch === epoch && !gate.terminalSealed && isPatchAppliedOnGate(gate, patch)
    });
    return outcome === 'applied' ? 'ok' : 'superseded';
  };

  /** 原子认领当前代次终态权：确认持有返回 `'claimed'`，确认被接管返回 `'superseded'`，缺键/异常无法确认则置位 `'unknown'` 并抛错。 */
  const claimTerminal = async (reason = 'terminal'): Promise<'claimed' | 'superseded'> => {
    if (state === 'claimed') return 'claimed';
    if (!ownsRunGate) {
      state = 'claimed';
      return 'claimed';
    }
    if (state === 'superseded' || state === 'handed_off') return 'superseded';

    const outcome = await runGateMutation({
      operation: 'claimTerminal',
      mutate: () =>
        workflowRunGateStore.claimTerminalIfEpochMatches({ runId, expectedEpoch: epoch, reason }),
      isConfirmedAppliedOnGate: (gate) =>
        gate.epoch === epoch && Boolean(gate.terminalSealed) && gate.handoffReason === reason
    });
    if (outcome === 'applied') {
      state = 'claimed';
      return 'claimed';
    }
    return 'superseded';
  };

  /**
   * 停机交接入队抛错（如 ACK 丢失）时的权威归属核验：
   * - 返回 `'confirmed_not_enqueued'`：明确确认仍在当前代次、未封口且队列不存在下一代 job，允许安全回退当前代次中断收尾；
   * - 返回 `'confirmed_handed_off'`：明确确认下一代 job 已入队或已被继任代次接管，当前代次静默让位；
   * - 核验自身异常或结果不明：置位 `'unknown'`（保留 `handoffRequested`、闸门、租约与输入载荷保护）并向上抛出原入队错误。
   */
  const verifyHandoffEnqueueError = async ({
    enqueueError,
    hasNextJob
  }: {
    enqueueError: unknown;
    hasNextJob: () => Promise<boolean>;
  }): Promise<'confirmed_not_enqueued' | 'confirmed_handed_off'> => {
    try {
      const [gate, nextJobExists] = await Promise.all([
        workflowRunGateStore.getGate(runId),
        hasNextJob()
      ]);
      if (gate && gate.epoch === epoch && !gate.terminalSealed && !nextJobExists) {
        return 'confirmed_not_enqueued';
      }
      if (nextJobExists || (gate && (gate.epoch > epoch || gate.terminalSealed))) {
        state = 'handed_off';
        return 'confirmed_handed_off';
      }
      if (await probeDbSuperseded()) {
        state = 'superseded';
        return 'confirmed_handed_off';
      }
      state = 'unknown';
      throw enqueueError;
    } catch {
      state = 'unknown';
      throw enqueueError;
    }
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
    markHandedOff: () => {
      state = 'handed_off';
    },
    patchMetadata,
    claimTerminal,
    verifyHandoffEnqueueError
  };
};
