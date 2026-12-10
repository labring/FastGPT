import z from 'zod';
import { strictEnum } from '../../../common/zod/enum';
import { NodeOutputItemSchema } from '../runtime/type';
import {
  InteractiveContinuationModeSchema,
  InteractivePromptPayloadSchema
} from '../template/system/interactive/type';

/**
 * 编码稀疏边状态映射的唯一键，避免与 handleId 中的 `:` / `->` / `|` 冲突；
 * 缺省 `'waiting'` 不落库，仅保存 `'active'` / `'skipped'`。
 */
export const encodeEdgeStateKey = (edge: {
  source: string;
  sourceHandle: string;
  target: string;
  targetHandle: string;
}): string =>
  `${encodeURIComponent(edge.source)}|${encodeURIComponent(edge.sourceHandle)}|${encodeURIComponent(edge.target)}|${encodeURIComponent(edge.targetHandle)}`;

/**
 * 编码单个作用域路径段，保证 `${scopePath}/${segment}` 前缀匹配不会与节点 ID（如 `node1` / `node10`）冲突。
 */
export const encodeScopeSegment = (segment: string): string => encodeURIComponent(segment);

/**
 * 稀疏边状态映射：key 由 `encodeEdgeStateKey` 编码为
 * `${enc(source)}|${enc(sourceHandle)}|${enc(target)}|${enc(targetHandle)}`。
 */
export const SparseEdgeStateMapSchema = z.record(
  z.string(),
  strictEnum(['active', 'skipped'], {
    reason: '工作流断点稀疏边状态强校验，损坏断点不得静默误激活分支'
  })
);
export type SparseEdgeStateMap = z.infer<typeof SparseEdgeStateMapSchema>;

/** 单个暂停节点的精确恢复状态。 */
export const PausedNodeCursorSchema = z.object({
  /**
   * 显式区分暂停发生时机，消除 paymentPause 与容器续跑语义碰撞：
   * - 'pre_execute'：节点执行前暂停（如欠费暂停）→ 恢复时以全新节点进入
   * - 'mid_node'：节点内部暂停（交互叶子或容器）→ 恢复时消费子作用域状态或用户答案
   */
  entryMode: strictEnum(['pre_execute', 'mid_node'], {
    reason: '工作流暂停断点进入模式强校验，防止误恢复执行时机'
  }),
  /** 该暂停节点消费前的精确入边状态（统一生产与调试恢复）。 */
  consumedIncomingEdges: SparseEdgeStateMapSchema,
  /** 该节点的持久化响应记录 ID（用于恢复后增量关联同一节点详情）。 */
  nodeResponseId: z.string().optional()
});
export type PausedNodeCursor = z.infer<typeof PausedNodeCursorSchema>;

/** 单层 DAG 作用域游标：按 pausedNodes[nodeId] 归属保存，局部 carryover 无需反解析边键。 */
export const DagCursorSchema = z.object({
  pausedNodes: z.record(z.string(), PausedNodeCursorSchema),
  edgeStates: SparseEdgeStateMapSchema,
  /** 合并既有已恢复输出与本轮 executedNodeIds 新产出的增量输出表。 */
  nodeOutputs: z.array(NodeOutputItemSchema),
  skipNodeQueue: z.array(
    z.object({
      id: z.string(),
      skippedNodeIdList: z.array(z.string())
    })
  )
});
export type DagCursor = z.infer<typeof DagCursorSchema>;

/** 任意作用域节点的通用断点载荷：容器私有状态存于不透明字典 nodeState，由各容器本地 Zod Schema 校验。 */
export const ScopeCheckpointSchema = z.object({
  dag: DagCursorSchema.optional(),
  nodeState: z.record(z.string(), z.unknown()).optional()
});
export type ScopeCheckpoint = z.infer<typeof ScopeCheckpointSchema>;

/** 服务端轻量中断描述项（不包含任何嵌套运行态，所有运行态均扁平存于 scopes[scopePath]）。 */
export const PendingInterruptEntrySchema = z.object({
  interruptId: z.string().min(1),
  /** 产生该中断的精确作用域路径（如 "root/loop1/body/app2/child/select3" 或 "root"）。 */
  scopePath: z.string().min(1),
  continuationMode: InteractiveContinuationModeSchema,
  /** 0 = paymentPause（始终最先服务，支持同层多节点合并），1 = 业务交互节点。 */
  priority: z.union([z.literal(0), z.literal(1)]),
  /** 拥有该中断的根图入口节点 ID；priority=0 且根层多节点欠费时恢复将派发全部 pre_execute 节点。 */
  rootEntryNodeId: z.string().min(1),
  sourceNodeId: z.string().min(1),
  parentToolCallId: z.string().optional(),
  prompt: InteractivePromptPayloadSchema
});
export type PendingInterruptEntry = z.infer<typeof PendingInterruptEntrySchema>;

/** 画布单步调试（debug.ts）无状态往返使用的内联断点载荷。 */
export const DebugCheckpointSchema = z.object({
  scopes: z.record(z.string(), ScopeCheckpointSchema),
  pendingInterrupts: z.array(PendingInterruptEntrySchema),
  /** 调试模式下本步需要继续执行的嵌套入口节点 ID 列表。 */
  debugResumeNodeIds: z.array(z.string()).optional()
});
export type DebugCheckpoint = z.infer<typeof DebugCheckpointSchema>;
