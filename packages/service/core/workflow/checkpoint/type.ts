import type z from 'zod';
import type {
  DagCursor,
  PendingInterruptEntry,
  ScopeCheckpoint
} from '@fastgpt/global/core/workflow/checkpoint/type';
import type { ClientInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';

/** 工作流或子容器因交互节点 / 欠费暂停时向上返回的轻量结果。 */
export type WorkflowSuspendResult = {
  pendingInterrupts: PendingInterruptEntry[];
  clientCard: ClientInteractiveCard;
  scopes: Record<string, ScopeCheckpoint>;
};

/**
 * 作用域感知的扁平断点运行期上下文（挂于 WorkflowContextData，严禁携带数据库事务句柄）。
 */
export type WorkflowCheckpointContext = {
  readonly scopePath: string;
  readonly isResuming: boolean;
  readonly answeringInterrupt?: PendingInterruptEntry;
  /** 本轮恢复启动时原始断点中的全部待处理中断只读快照（用于队列计算 carryover）。 */
  readonly initialPendingInterrupts: readonly PendingInterruptEntry[];

  /** 判断当前作用域是否处于本次恢复目标路径上（被 pre_execute bypass 时恒为 false）。 */
  isOnResumePath: () => boolean;

  /** 派生子作用域上下文；'pre_execute' 节点与 LoopRun 非恢复迭代传 bypass: true 彻底隔离旧断点。 */
  forkScope: (segment: string, opts?: { bypass?: boolean }) => WorkflowCheckpointContext;

  /** 一次性读取当前作用域的 DAG 游标（从 resumeReadableScopes 弹出，防止循环重入二次读取）。 */
  readDagCursor: () => DagCursor | undefined;
  /** 写入当前作用域的 DAG 游标到共享 checkpointDraft。 */
  writeDagCursor: (cursor: DagCursor) => void;

  /** 容器使用自身本地 Zod Schema 一次性读取私有状态（从 resumeReadableScopes 弹出）。 */
  readNodeState: <T>(schema: z.ZodType<T>) => T | undefined;
  /** 容器暂停时写入私有状态到 checkpointDraft.scopes[scopePath].nodeState。 */
  writeNodeState: (state: Record<string, unknown>) => void;

  /** 严格一次性消费本次叶子回答（置 answeringConsumed = true），替代 node.isEntry && lastInteractive?.type。 */
  consumeLeafInterrupt: (
    expectedType: 'userSelect' | 'userInput',
    nodeId: string
  ) => { interruptId: string } | undefined;

  /** 节点正常完成（返回 0 中断）后清理当前作用域及 `${scopePath}/` 后代，不影响兄弟作用域。 */
  clearScope: (targetScope?: string) => void;

  /** 导出待持久化的完整 scopes 快照（保留未触碰的兄弟作用域）。 */
  snapshotScopes: () => Record<string, ScopeCheckpoint>;
};
