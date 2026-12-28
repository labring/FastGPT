import { cloneDeep } from 'lodash-es';
import type z from 'zod';
import type {
  DagCursor,
  PendingInterruptEntry,
  ScopeCheckpoint,
  WorkflowInterruptAnswerItem,
  WorkflowInterruptAnswerPayload
} from '@fastgpt/global/core/workflow/checkpoint/type';
import { encodeScopeSegment } from '@fastgpt/global/core/workflow/checkpoint/utils';
import { getLogger, LogCategories } from '../../../common/logger';
import type {
  AnsweringInterruptInput,
  AnsweringInterruptRuntimeEntry,
  WorkflowCheckpointContext
} from './type';

const logger = getLogger(LogCategories.MODULE.WORKFLOW.DISPATCH);

export const ROOT_WORKFLOW_SCOPE_PATH = 'root';

/** 按路径段边界判断 targetScopePath 是否归属 ownerScopePath 本身或其子作用域（避免 agent1 误前缀命中 agent10）。 */
export const isScopePathWithin = (targetScopePath: string, ownerScopePath: string): boolean =>
  targetScopePath === ownerScopePath || targetScopePath.startsWith(`${ownerScopePath}/`);

export type WorkflowCheckpointInput = {
  scopes: Record<string, ScopeCheckpoint>;
  pendingInterrupts: PendingInterruptEntry[];
};

export type CreateWorkflowCheckpointContextParams = {
  /** 待恢复断点（来自 ChatCheckpointDomainDTO 或 DebugCheckpoint）；全新执行省略。 */
  checkpoint?: WorkflowCheckpointInput;
  /** 本轮正在回答的单个目标中断项（兼容旧调用方）；显式传 null 表示仅保留 carryover 不触发恢复。 */
  answeringInterrupt?: PendingInterruptEntry | null;
  /** 本轮正在并发回答的多中断集合（含各自独立答卷载荷）；优先于单条 answeringInterrupt。 */
  answeringInterrupts?: readonly AnsweringInterruptInput[];
  /** 根作用域路径，默认为 'root'。 */
  rootScopePath?: string;
};

type MutableAnsweringInterruptEntry = {
  entry: PendingInterruptEntry;
  payload?: WorkflowInterruptAnswerPayload;
  isStructuredAnswer: boolean;
  consumed: boolean;
  onConsumed?: () => void;
};

type SharedCheckpointRuntimeState = {
  isResuming: boolean;
  readonly answeringInterrupts: Map<string, MutableAnsweringInterruptEntry>;
  initialPendingInterrupts: readonly PendingInterruptEntry[];
  readonly draftScopes: Record<string, ScopeCheckpoint>;
  readonly resumeReadableScopes: Record<string, ScopeCheckpoint>;
};

const EMPTY_ANSWERING_MAP: ReadonlyMap<string, AnsweringInterruptRuntimeEntry> = new Map();

/** 按优先级稳定排序待处理中断队列：priority=0（paymentPause）恒排在 priority=1（业务交互）之前。 */
export const sortPendingInterrupts = (
  interrupts: readonly PendingInterruptEntry[]
): PendingInterruptEntry[] =>
  interrupts
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => a.entry.priority - b.entry.priority || a.index - b.index)
    .map(({ entry }) => entry);

const deleteScopeTree = (scopes: Record<string, ScopeCheckpoint>, targetScope: string): void => {
  for (const key of Object.keys(scopes)) {
    if (isScopePathWithin(key, targetScope)) {
      delete scopes[key];
    }
  }
};

const copyScopeTreeToReadable = ({
  draftScopes,
  resumeReadableScopes,
  targetScope
}: {
  draftScopes: Record<string, ScopeCheckpoint>;
  resumeReadableScopes: Record<string, ScopeCheckpoint>;
  targetScope: string;
}): void => {
  for (const [key, value] of Object.entries(draftScopes)) {
    if (isScopePathWithin(key, targetScope)) {
      resumeReadableScopes[key] = cloneDeep(value);
    }
  }
};

const getPrimaryAnsweringInterrupt = (
  answeringInterrupts: ReadonlyMap<string, MutableAnsweringInterruptEntry>
): PendingInterruptEntry | undefined => {
  let first: PendingInterruptEntry | undefined;
  for (const item of answeringInterrupts.values()) {
    if (!first) first = item.entry;
    if (!item.consumed) return item.entry;
  }
  return first;
};

const createScopedContext = ({
  state,
  scopePath,
  bypassed
}: {
  state: SharedCheckpointRuntimeState;
  scopePath: string;
  bypassed: boolean;
}): WorkflowCheckpointContext => {
  const context: WorkflowCheckpointContext = {
    get scopePath() {
      return scopePath;
    },
    get isResuming() {
      return state.isResuming && !bypassed;
    },
    get answeringInterrupt() {
      return bypassed ? undefined : getPrimaryAnsweringInterrupt(state.answeringInterrupts);
    },
    get answeringInterrupts(): ReadonlyMap<string, AnsweringInterruptRuntimeEntry> {
      return bypassed ? EMPTY_ANSWERING_MAP : state.answeringInterrupts;
    },
    get initialPendingInterrupts() {
      return bypassed ? [] : state.initialPendingInterrupts;
    },

    isOnResumePath() {
      if (!state.isResuming || bypassed || state.answeringInterrupts.size === 0) {
        return false;
      }
      for (const item of state.answeringInterrupts.values()) {
        if (item.consumed) continue;
        if (isScopePathWithin(item.entry.scopePath, scopePath)) {
          return true;
        }
      }
      return false;
    },

    hasPaymentPauseInScope(childSegment?: string) {
      if (bypassed || state.answeringInterrupts.size === 0) {
        return false;
      }
      const targetScope =
        childSegment !== undefined ? `${scopePath}/${encodeScopeSegment(childSegment)}` : scopePath;
      for (const item of state.answeringInterrupts.values()) {
        if (
          item.entry.prompt.type === 'paymentPause' &&
          isScopePathWithin(item.entry.scopePath, targetScope)
        ) {
          return true;
        }
      }
      return false;
    },

    forkScope(segment, opts) {
      const childScopePath = `${scopePath}/${encodeScopeSegment(segment)}`;
      const childBypassed = bypassed || Boolean(opts?.bypass);
      return createScopedContext({
        state,
        scopePath: childScopePath,
        bypassed: childBypassed
      });
    },

    readDagCursor() {
      if (!state.isResuming || bypassed) {
        return undefined;
      }
      const scope = state.resumeReadableScopes[scopePath];
      if (!scope?.dag) {
        return undefined;
      }
      // 严格一次性弹出，确保循环回连或后续迭代重入同一作用域时不会误读旧游标。
      const dag = scope.dag;
      delete scope.dag;
      if (scope.nodeState === undefined) {
        delete state.resumeReadableScopes[scopePath];
      }
      return cloneDeep(dag);
    },

    writeDagCursor(cursor: DagCursor) {
      const existing = state.draftScopes[scopePath];
      state.draftScopes[scopePath] = {
        ...existing,
        dag: cloneDeep(cursor)
      };
    },

    readNodeState<T>(schema: z.ZodType<T>): T | undefined {
      if (!state.isResuming || bypassed) {
        return undefined;
      }
      const scope = state.resumeReadableScopes[scopePath];
      if (!scope || scope.nodeState === undefined) {
        return undefined;
      }
      // 严格一次性弹出，避免同一容器在循环重入时重复恢复旧私有状态。
      const rawNodeState = scope.nodeState;
      delete scope.nodeState;
      if (scope.dag === undefined) {
        delete state.resumeReadableScopes[scopePath];
      }

      const parsed = schema.safeParse(rawNodeState);
      if (!parsed.success) {
        logger.warn('Failed to parse checkpoint nodeState against local container schema', {
          scopePath,
          issueCount: parsed.error.issues.length
        });
        return undefined;
      }
      return parsed.data;
    },

    writeNodeState(nodeState: Record<string, unknown>) {
      const existing = state.draftScopes[scopePath];
      state.draftScopes[scopePath] = {
        ...existing,
        nodeState: cloneDeep(nodeState)
      };
    },

    consumeLeafInterrupt(expectedType, nodeId) {
      if (!state.isResuming || bypassed || state.answeringInterrupts.size === 0) {
        return undefined;
      }
      for (const item of state.answeringInterrupts.values()) {
        if (item.consumed) continue;
        if (
          scopePath === item.entry.scopePath &&
          item.entry.sourceNodeId === nodeId &&
          item.entry.prompt.type === expectedType
        ) {
          item.consumed = true;
          item.onConsumed?.();
          return {
            interruptId: item.entry.interruptId,
            ...(item.payload !== undefined ? { answerPayload: cloneDeep(item.payload) } : {}),
            isStructuredAnswer: item.isStructuredAnswer
          };
        }
      }
      return undefined;
    },

    registerHotResumeAnswers(items, siblingPendingInterrupts = [], onHotLeafConsumed) {
      if (items.length === 0) return;
      state.isResuming = true;

      // 多波次热唤醒前清理前波已消费及同一 rootEntryNodeId 遗留条目，避免次波重入容器时误派发旧波子中断。
      const prunedIds = new Set<string>(items.map((item) => item.entry.interruptId));
      const wakingRootNodeIds = new Set<string>(items.map((item) => item.entry.rootEntryNodeId));
      for (const [id, existing] of state.answeringInterrupts.entries()) {
        if (existing.consumed || wakingRootNodeIds.has(existing.entry.rootEntryNodeId)) {
          prunedIds.add(id);
          state.answeringInterrupts.delete(id);
        }
      }

      // 剔除归属本次唤醒 rootEntryNodeId 及已消费/本次提交的旧快照条目，再并入本波权威兄弟待办，
      // 防止容器循环或嵌套子流程跨波次热唤醒时旧 interruptId 僵尸复活。
      const retainedInitial = state.initialPendingInterrupts.filter(
        (entry) =>
          !prunedIds.has(entry.interruptId) && !wakingRootNodeIds.has(entry.rootEntryNodeId)
      );
      const existingIds = new Set(retainedInitial.map((entry) => entry.interruptId));
      for (const sibling of siblingPendingInterrupts) {
        if (prunedIds.has(sibling.interruptId) || existingIds.has(sibling.interruptId)) continue;
        existingIds.add(sibling.interruptId);
        retainedInitial.push(cloneDeep(sibling));
      }
      state.initialPendingInterrupts = retainedInitial;

      for (const item of items) {
        const entry = cloneDeep(item.entry);
        const clonedPayload = item.payload !== undefined ? cloneDeep(item.payload) : undefined;
        state.answeringInterrupts.set(entry.interruptId, {
          entry,
          ...(clonedPayload !== undefined ? { payload: clonedPayload } : {}),
          isStructuredAnswer: true,
          consumed: false,
          ...(onHotLeafConsumed
            ? {
                onConsumed: () =>
                  onHotLeafConsumed({
                    entry,
                    ...(clonedPayload !== undefined ? { payload: clonedPayload } : {}),
                    isStructuredAnswer: true
                  })
              }
            : {})
        });
        // 仅迁移本次被热唤醒分支的子树状态，绝不触碰仍在并发运行或继续挂起的兄弟分支。
        const branchScope = `${scopePath}/${encodeScopeSegment(entry.rootEntryNodeId)}`;
        copyScopeTreeToReadable({
          draftScopes: state.draftScopes,
          resumeReadableScopes: state.resumeReadableScopes,
          targetScope: branchScope
        });
      }
    },

    clearScope(targetScope?: string) {
      const target = targetScope ?? scopePath;
      deleteScopeTree(state.draftScopes, target);
      deleteScopeTree(state.resumeReadableScopes, target);
    },

    snapshotScopes() {
      return cloneDeep(state.draftScopes);
    }
  };

  return context;
};

/**
 * 从跨进程运行输入（`activeCheckpoint`、`answeringInterrupt` 与 `interruptAnswers`）
 * 还原按 `interruptId` 对齐的 `AnsweringInterruptInput[]` 列表（被 appChat / appTest / skillDebug 共享）。
 */
export const resolveAnsweringInterruptInputs = ({
  checkpoint,
  answeringInterrupt,
  interruptAnswers
}: {
  checkpoint?: Pick<WorkflowCheckpointInput, 'pendingInterrupts'>;
  answeringInterrupt?: PendingInterruptEntry;
  interruptAnswers?: readonly WorkflowInterruptAnswerItem[];
}): AnsweringInterruptInput[] | undefined => {
  if (!checkpoint) return undefined;
  if (interruptAnswers && interruptAnswers.length > 0) {
    const pendingById = new Map(
      checkpoint.pendingInterrupts.map((entry) => [entry.interruptId, entry])
    );
    const matched: AnsweringInterruptInput[] = [];
    for (const answer of interruptAnswers) {
      const entry = pendingById.get(answer.interruptId);
      if (entry) {
        matched.push({
          entry,
          ...(answer.payload !== undefined ? { payload: answer.payload } : {}),
          isStructuredAnswer: true
        });
      }
    }
    if (matched.length > 0) {
      return matched;
    }
  }
  return answeringInterrupt ? [{ entry: answeringInterrupt }] : undefined;
};

/**
 * 创建根作用域的 WorkflowCheckpointContext：
 * - 支持多中断并发恢复（`answeringInterrupts`）与旧单中断兼容入口（`answeringInterrupt`）；
 * - 恢复启动时以 `cloneDeep(checkpoint.scopes)` 同时初始化可写草稿 `draftScopes`（保留兄弟分支）
 *   与一次性只读池 `resumeReadableScopes`（消费即弹出，防止循环回连与 LoopRun 后续迭代误消费）。
 */
export const createWorkflowCheckpointContext = ({
  checkpoint,
  answeringInterrupt,
  answeringInterrupts,
  rootScopePath = ROOT_WORKFLOW_SCOPE_PATH
}: CreateWorkflowCheckpointContextParams = {}): WorkflowCheckpointContext => {
  const resolvedEntries: AnsweringInterruptInput[] = (() => {
    if (answeringInterrupts && answeringInterrupts.length > 0) {
      return [...answeringInterrupts];
    }
    if (answeringInterrupt === null) {
      return [];
    }
    const single = answeringInterrupt ?? checkpoint?.pendingInterrupts[0];
    return single ? [{ entry: single }] : [];
  })();

  const isResuming = Boolean(checkpoint && resolvedEntries.length > 0);
  const answeringMap = new Map<string, MutableAnsweringInterruptEntry>();
  if (isResuming) {
    for (const item of resolvedEntries) {
      const clonedEntry = cloneDeep(item.entry);
      answeringMap.set(clonedEntry.interruptId, {
        entry: clonedEntry,
        ...(item.payload !== undefined ? { payload: cloneDeep(item.payload) } : {}),
        isStructuredAnswer: Boolean(item.isStructuredAnswer),
        consumed: false
      });
    }
  }

  const state: SharedCheckpointRuntimeState = {
    isResuming,
    answeringInterrupts: answeringMap,
    initialPendingInterrupts: checkpoint ? cloneDeep(checkpoint.pendingInterrupts) : [],
    draftScopes: checkpoint ? cloneDeep(checkpoint.scopes) : {},
    resumeReadableScopes: checkpoint ? cloneDeep(checkpoint.scopes) : {}
  };

  return createScopedContext({
    state,
    scopePath: rootScopePath,
    bypassed: false
  });
};
