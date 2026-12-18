import type {
  PendingInterruptEntry,
  WorkflowInterruptAnswerItem
} from '@fastgpt/global/core/workflow/checkpoint/type';
import type { WorkflowHotInterruptController } from '@fastgpt/service/core/workflow/interrupt/hotChannel';

/** 内存版热中断控制器（专供 Vitest 确定性验证并行热唤醒、缓冲兄弟热答卷与封口竞态）。 */
export const createInMemoryHotInterruptController = ({
  initialActiveEntries = [],
  onRegisterActive
}: {
  initialActiveEntries?: readonly PendingInterruptEntry[];
  onRegisterActive?: (entry: PendingInterruptEntry) => void;
} = {}): {
  controller: WorkflowHotInterruptController;
  getState: () => 'RUNNING' | 'CLOSING' | 'CLEANED';
  listActive: () => PendingInterruptEntry[];
  submitAnswers: (
    answers: readonly WorkflowInterruptAnswerItem[]
  ) =>
    | { status: 'hot_accepted'; acceptedInterruptIds: string[] }
    | { status: 'closing' }
    | { status: 'not_running' }
    | { status: 'already_submitted'; interruptId: string }
    | { status: 'invalid_interrupt'; interruptId: string };
} => {
  let state: 'RUNNING' | 'CLOSING' | 'CLEANED' = 'RUNNING';
  const activeMap = new Map<string, PendingInterruptEntry>(
    initialActiveEntries.map((entry) => [entry.interruptId, entry])
  );
  const initialActiveIds = new Set<string>(initialActiveEntries.map((entry) => entry.interruptId));
  const consumed = new Set<string>();
  const cmds = new Map<string, WorkflowInterruptAnswerItem>();
  let pendingResolvers: Array<() => void> = [];
  let wakeQueued = false;

  const notify = () => {
    wakeQueued = true;
    const list = pendingResolvers;
    pendingResolvers = [];
    for (const resolve of list) {
      resolve();
    }
  };

  const controller: WorkflowHotInterruptController = {
    get enabled() {
      return state === 'RUNNING';
    },

    initialActiveIds,

    async registerActiveInterrupt(entry) {
      if (state !== 'RUNNING' || consumed.has(entry.interruptId)) return false;
      activeMap.set(entry.interruptId, entry);
      onRegisterActive?.(entry);
      return true;
    },

    async drainPendingAnswers() {
      if (cmds.size === 0) return [];
      return Array.from(cmds.values());
    },

    async ackAppliedAnswers(interruptIds) {
      for (const id of interruptIds) {
        cmds.delete(id);
      }
    },

    async waitForWakeSignal() {
      if (state !== 'RUNNING' || wakeQueued) {
        wakeQueued = false;
        return;
      }
      await new Promise<void>((resolve) => {
        pendingResolvers.push(() => {
          wakeQueued = false;
          resolve();
        });
      });
    },

    async tryBeginClosing() {
      if (cmds.size > 0) {
        return {
          status: 'has_pending_cmds',
          answers: Array.from(cmds.values())
        };
      }
      state = 'CLOSING';
      notify();
      return { status: 'closing' };
    },

    async stopListening() {
      if (state === 'RUNNING') {
        state = 'CLOSING';
      }
      notify();
    },

    async cleanup() {
      state = 'CLEANED';
      activeMap.clear();
      cmds.clear();
      notify();
    }
  };

  return {
    controller,
    getState: () => state,
    listActive: () => (state === 'RUNNING' ? Array.from(activeMap.values()) : []),
    submitAnswers: (answers) => {
      if (state === 'CLEANED') return { status: 'not_running' };
      if (state !== 'RUNNING') return { status: 'closing' };
      const seen = new Set<string>();
      for (const item of answers) {
        if (seen.has(item.interruptId)) {
          return { status: 'invalid_interrupt', interruptId: item.interruptId };
        }
        seen.add(item.interruptId);
        if (!activeMap.has(item.interruptId)) {
          if (consumed.has(item.interruptId)) {
            return { status: 'already_submitted', interruptId: item.interruptId };
          }
          return { status: 'invalid_interrupt', interruptId: item.interruptId };
        }
      }
      const acceptedInterruptIds: string[] = [];
      for (const item of answers) {
        activeMap.delete(item.interruptId);
        consumed.add(item.interruptId);
        cmds.set(item.interruptId, item);
        acceptedInterruptIds.push(item.interruptId);
      }
      notify();
      return { status: 'hot_accepted', acceptedInterruptIds };
    }
  };
};
