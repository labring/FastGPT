import { cloneDeep } from 'lodash-es';
import type z from 'zod';
import type {
  DagCursor,
  PendingInterruptEntry,
  ScopeCheckpoint
} from '@fastgpt/global/core/workflow/checkpoint/type';
import { encodeScopeSegment } from '@fastgpt/global/core/workflow/checkpoint/utils';
import { getLogger, LogCategories } from '../../../common/logger';
import type { WorkflowCheckpointContext } from './type';

const logger = getLogger(LogCategories.MODULE.WORKFLOW.DISPATCH);

export const ROOT_WORKFLOW_SCOPE_PATH = 'root';

export type WorkflowCheckpointInput = {
  scopes: Record<string, ScopeCheckpoint>;
  pendingInterrupts: PendingInterruptEntry[];
};

export type CreateWorkflowCheckpointContextParams = {
  /** 待恢复断点（来自 ChatCheckpointDomainDTO 或 DebugCheckpoint）；全新执行省略。 */
  checkpoint?: WorkflowCheckpointInput;
  /** 本轮正在回答的目标中断项；缺省时默认取 checkpoint.pendingInterrupts[0]，显式传 null 表示仅保留 carryover 不触发恢复。 */
  answeringInterrupt?: PendingInterruptEntry | null;
  /** 根作用域路径，默认为 'root'。 */
  rootScopePath?: string;
};

type SharedCheckpointRuntimeState = {
  readonly isResuming: boolean;
  readonly answeringInterrupt?: PendingInterruptEntry;
  readonly initialPendingInterrupts: readonly PendingInterruptEntry[];
  readonly draftScopes: Record<string, ScopeCheckpoint>;
  readonly resumeReadableScopes: Record<string, ScopeCheckpoint>;
  answeringConsumed: boolean;
};

/** 按优先级稳定排序待处理中断队列：priority=0（paymentPause）恒排在 priority=1（业务交互）之前。 */
export const sortPendingInterrupts = (
  interrupts: readonly PendingInterruptEntry[]
): PendingInterruptEntry[] =>
  interrupts
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => a.entry.priority - b.entry.priority || a.index - b.index)
    .map(({ entry }) => entry);

const deleteScopeTree = (scopes: Record<string, ScopeCheckpoint>, targetScope: string): void => {
  const prefix = `${targetScope}/`;
  for (const key of Object.keys(scopes)) {
    if (key === targetScope || key.startsWith(prefix)) {
      delete scopes[key];
    }
  }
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
      return bypassed ? undefined : state.answeringInterrupt;
    },
    get initialPendingInterrupts() {
      return bypassed ? [] : state.initialPendingInterrupts;
    },

    isOnResumePath() {
      if (!state.isResuming || bypassed || !state.answeringInterrupt) {
        return false;
      }
      const target = state.answeringInterrupt.scopePath;
      return scopePath === target || target.startsWith(`${scopePath}/`);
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
      if (!state.isResuming || bypassed || state.answeringConsumed || !state.answeringInterrupt) {
        return undefined;
      }
      if (
        scopePath !== state.answeringInterrupt.scopePath ||
        state.answeringInterrupt.sourceNodeId !== nodeId ||
        state.answeringInterrupt.prompt.type !== expectedType
      ) {
        return undefined;
      }
      state.answeringConsumed = true;
      return { interruptId: state.answeringInterrupt.interruptId };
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
 * 创建根作用域的 WorkflowCheckpointContext：
 * - 恢复启动时以 `cloneDeep(checkpoint.scopes)` 同时初始化可写草稿 `draftScopes`（保留兄弟分支）
 *   与一次性只读池 `resumeReadableScopes`（消费即弹出，防止循环回连与 LoopRun 后续迭代误消费）。
 */
export const createWorkflowCheckpointContext = ({
  checkpoint,
  answeringInterrupt,
  rootScopePath = ROOT_WORKFLOW_SCOPE_PATH
}: CreateWorkflowCheckpointContextParams = {}): WorkflowCheckpointContext => {
  const resolvedAnsweringInterrupt =
    answeringInterrupt === null
      ? undefined
      : (answeringInterrupt ?? checkpoint?.pendingInterrupts[0]);
  const isResuming = Boolean(checkpoint && resolvedAnsweringInterrupt);

  const state: SharedCheckpointRuntimeState = {
    isResuming,
    answeringInterrupt: isResuming ? cloneDeep(resolvedAnsweringInterrupt) : undefined,
    initialPendingInterrupts: checkpoint ? cloneDeep(checkpoint.pendingInterrupts) : [],
    draftScopes: checkpoint ? cloneDeep(checkpoint.scopes) : {},
    resumeReadableScopes: checkpoint ? cloneDeep(checkpoint.scopes) : {},
    answeringConsumed: false
  };

  return createScopedContext({
    state,
    scopePath: rootScopePath,
    bypassed: false
  });
};
