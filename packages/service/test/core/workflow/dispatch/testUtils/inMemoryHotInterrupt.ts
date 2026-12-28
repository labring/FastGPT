import type { ChatCheckpointActiveRun } from '@fastgpt/dal/db/repos/chatCheckpoint/repo.type';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type {
  PendingInterruptEntry,
  WorkflowInterruptAnswerItem
} from '@fastgpt/global/core/workflow/checkpoint/type';
import {
  createWorkflowHotInterruptController,
  type WorkflowHotInterruptController
} from '@fastgpt/service/core/workflow/interrupt/hotChannel';

/**
 * 内存仓储薄封装：直接驱动真实 `createWorkflowHotInterruptController`，
 * 专供 Vitest 确定性验证并行热唤醒、缓冲兄弟热答卷与封口线性化竞态。
 */
export const createInMemoryHotInterruptController = async ({
  initialActiveEntries = [],
  onRegisterActive
}: {
  initialActiveEntries?: readonly PendingInterruptEntry[];
  onRegisterActive?: (entry: PendingInterruptEntry) => void;
} = {}): Promise<{
  controller: WorkflowHotInterruptController;
  isSealed: () => boolean;
  listActive: () => PendingInterruptEntry[];
  submitAnswers: (
    answers: readonly WorkflowInterruptAnswerItem[]
  ) =>
    | { status: 'accepted'; acceptedInterruptIds: string[] }
    | { status: 'not_running' }
    | { status: 'already_submitted'; interruptId: string }
    | { status: 'invalid_interrupt'; interruptId: string };
}> => {
  const activeMap = new Map<string, PendingInterruptEntry>();
  const consumed = new Set<string>();
  const queued = new Map<string, WorkflowInterruptAnswerItem>();
  let sealed = false;
  let wakeListener: (() => void) | undefined;

  const controller = (await createWorkflowHotInterruptController({
    teamId: '65f000000000000000000001',
    sourceType: ChatSourceTypeEnum.app,
    sourceId: '65f000000000000000000002',
    chatId: 'chat-in-memory',
    aiChatItemDataId: 'ai-in-memory',
    runId: 'run-in-memory',
    initialActiveEntries,
    mux: {
      subscribe: async (_runId, onWake) => {
        wakeListener = onWake;
        return async () => {
          wakeListener = undefined;
        };
      }
    },
    checkpointRepo: {
      findActiveRunByChat: async (): Promise<ChatCheckpointActiveRun | null> =>
        sealed
          ? null
          : {
              runId: 'run-in-memory',
              activeInterrupts: Array.from(activeMap.values()),
              consumedInterruptIds: Array.from(consumed),
              queuedAnswers: Array.from(queued.values()).map((item) => ({
                ...item,
                submittedAt: new Date()
              }))
            },
      initActiveRun: async ({ initialActiveEntries: init = [], initialConsumedIds = [] }) => {
        init.forEach((e) => activeMap.set(e.interruptId, e));
        initialConsumedIds.forEach((id) => consumed.add(id));
      },
      registerActiveRunInterrupt: async ({ entry }) => {
        if (sealed || consumed.has(entry.interruptId)) return false;
        activeMap.set(entry.interruptId, entry);
        onRegisterActive?.(entry);
        return true;
      },
      ackQueuedAnswers: async ({ interruptIds }) => {
        interruptIds.forEach((id) => queued.delete(id));
        return interruptIds.length;
      },
      trySealActiveRun: async () => {
        if (queued.size > 0) {
          return { status: 'has_pending_answers' as const, answers: Array.from(queued.values()) };
        }
        sealed = true;
        return { status: 'sealed' as const };
      },
      clearActiveRun: async () => {
        sealed = true;
        activeMap.clear();
        queued.clear();
      }
    }
  }))!;

  return {
    controller,
    isSealed: () => sealed || !controller.enabled,
    listActive: () => (sealed ? [] : Array.from(activeMap.values())),
    submitAnswers: (answers) => {
      if (sealed) return { status: 'not_running' };
      const seen = new Set<string>();
      for (const item of answers) {
        if (seen.has(item.interruptId)) {
          return { status: 'invalid_interrupt', interruptId: item.interruptId };
        }
        seen.add(item.interruptId);
        if (!activeMap.has(item.interruptId)) {
          return consumed.has(item.interruptId)
            ? { status: 'already_submitted', interruptId: item.interruptId }
            : { status: 'invalid_interrupt', interruptId: item.interruptId };
        }
      }
      const acceptedInterruptIds: string[] = [];
      for (const item of answers) {
        activeMap.delete(item.interruptId);
        consumed.add(item.interruptId);
        queued.set(item.interruptId, item);
        acceptedInterruptIds.push(item.interruptId);
      }
      wakeListener?.();
      return { status: 'accepted', acceptedInterruptIds };
    }
  };
};
