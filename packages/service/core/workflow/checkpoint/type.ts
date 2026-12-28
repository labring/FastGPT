import type z from 'zod';
import type {
  DagCursor,
  PendingInterruptEntry,
  ScopeCheckpoint,
  WorkflowInterruptAnswerPayload
} from '@fastgpt/global/core/workflow/checkpoint/type';
import type { ClientInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';

/** 单条待消费的交互续跑项（含服务端权威中断描述与该中断专属答卷载荷）。 */
export type AnsweringInterruptRuntimeEntry = {
  readonly entry: PendingInterruptEntry;
  readonly payload?: WorkflowInterruptAnswerPayload;
  readonly isStructuredAnswer: boolean;
  readonly consumed: boolean;
};

/** 构造或热唤醒多中断续跑上下文时的输入项。 */
export type AnsweringInterruptInput = {
  entry: PendingInterruptEntry;
  payload?: WorkflowInterruptAnswerPayload;
  /** 标记该条来自结构化 `interruptAnswers` 或热通道（禁用共享 `props.query` 回退，防止跨分支串读）。 */
  isStructuredAnswer?: boolean;
};

/** 叶子交互节点一次性消费返回的命中结果。 */
type ConsumedLeafInterrupt = {
  interruptId: string;
  answerPayload?: WorkflowInterruptAnswerPayload;
  /** 为 true 时严禁回退读取共享 `props.query`，仅旧单卡协议（false）允许兼容回退。 */
  isStructuredAnswer: boolean;
};

/** 工作流或子容器因交互节点 / 欠费暂停时向上返回的轻量结果。 */
export type WorkflowSuspendResult = {
  pendingInterrupts: PendingInterruptEntry[];
  /** 队首卡片（用于单卡兼容入口与错误/日志摘要）。 */
  clientCard: ClientInteractiveCard;
  scopes: Record<string, ScopeCheckpoint>;
};

/**
 * 作用域感知的扁平断点运行期上下文（挂于 WorkflowContextData，严禁携带数据库事务句柄）。
 */
export type WorkflowCheckpointContext = {
  readonly scopePath: string;
  readonly isResuming: boolean;
  /** 兼容旧单中断调用方：返回首个待消费或首个已注册的回答中断。 */
  readonly answeringInterrupt?: PendingInterruptEntry;
  /** 本轮（或热唤醒注入）全部待恢复的中断映射（按 interruptId 索引，支持多分支并发恢复）。 */
  readonly answeringInterrupts: ReadonlyMap<string, AnsweringInterruptRuntimeEntry>;
  /** 本轮恢复启动时原始断点中的全部待处理中断只读快照（用于队列计算 carryover）。 */
  readonly initialPendingInterrupts: readonly PendingInterruptEntry[];

  /** 判断当前作用域是否处于本次任意恢复目标路径上（被 pre_execute bypass 时恒为 false）。 */
  isOnResumePath: () => boolean;
  /** 判断当前作用域（或指定子段）内是否存在正在恢复的欠费暂停中断。 */
  hasPaymentPauseInScope: (childSegment?: string) => boolean;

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

  /** 严格一次性消费当前作用域匹配的叶子回答（置对应条目 consumed = true），并返回该中断专属答卷载荷。 */
  consumeLeafInterrupt: (
    expectedType: 'userSelect' | 'userInput',
    nodeId: string
  ) => ConsumedLeafInterrupt | undefined;

  /**
   * 运行中热唤醒注入：将指定中断对应的 `draftScopes` 分支子树局部迁移至 `resumeReadableScopes`
   * 并写入 `answeringInterrupts`，同时将同根容器内尚未作答的兄弟中断并入 `initialPendingInterrupts`
   * 以便容器内层队列正确保留 carryover；可选 `onHotLeafConsumed` 在叶子实际消费该热答卷时触发回执提交。
   */
  registerHotResumeAnswers: (
    items: readonly AnsweringInterruptInput[],
    siblingPendingInterrupts?: readonly PendingInterruptEntry[],
    onHotLeafConsumed?: (item: AnsweringInterruptInput) => void
  ) => void;

  /** 节点正常完成（返回 0 中断）后清理当前作用域及 `${scopePath}/` 后代，不影响兄弟作用域。 */
  clearScope: (targetScope?: string) => void;

  /** 导出待持久化的完整 scopes 快照（保留未触碰的兄弟作用域）。 */
  snapshotScopes: () => Record<string, ScopeCheckpoint>;
};
