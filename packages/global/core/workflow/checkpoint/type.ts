import z from 'zod';
import { strictEnum } from '../../../common/zod/enum';
import { NodeOutputItemSchema } from '../runtime/type';
import { InteractivePromptPayloadSchema } from '../template/system/interactive/type';

/**
 * 稀疏边状态映射：key 由 `encodeEdgeStateKey` 编码为
 * `${enc(source)}|${enc(sourceHandle)}|${enc(target)}|${enc(targetHandle)}`。
 */
export const SparseEdgeStateMapSchema = z.record(
  z.string(),
  strictEnum(['active', 'skipped'], {
    reason: 'Persisted workflow checkpoint DAG edge execution state'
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
    reason: 'Persisted workflow checkpoint paused node resume mode'
  }),
  /** 该暂停节点消费前的精确入边状态（统一生产与调试恢复）。 */
  consumedIncomingEdges: SparseEdgeStateMapSchema,
  /** 该节点的持久化响应记录 ID（用于恢复后增量关联同一节点详情）。 */
  nodeResponseId: z.string().optional()
});
export type PausedNodeCursor = z.infer<typeof PausedNodeCursorSchema>;

/** 仅序列化活跃轮次。边以稳定键标识，避免画布连线重排改变断点含义。 */
export const ScheduleCursorSchema = z.object({
  graph: z.string(),
  entries: z.array(z.string()),
  frames: z.array(
    z.object({
      path: z.array(z.string()),
      round: z.number().int().positive(),
      done: z.array(z.string()),
      /** 只交给下轮激活回边的直接消费者，不能作为本轮产出发布。 */
      feedbackOutputs: z.array(NodeOutputItemSchema).optional(),
      signals: z.array(
        z.tuple([
          z.string(),
          strictEnum(['active', 'skipped', 'failed'], {
            reason: 'Persisted workflow scheduling signal'
          })
        ])
      )
    })
  )
});
export type ScheduleCursor = z.infer<typeof ScheduleCursorSchema>;

/** 单层 DAG 作用域游标：按 pausedNodes[nodeId] 归属保存，局部 carryover 无需反解析边键。 */
export const DagCursorSchema = z.object({
  schedule: ScheduleCursorSchema.optional(),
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

/** 单个交互中断的结构化答卷载荷（文本选择值或表单键值对对象）。 */
export const WorkflowInterruptAnswerPayloadSchema = z.union([
  z.string(),
  z.record(z.string(), z.unknown())
]);
export type WorkflowInterruptAnswerPayload = z.infer<typeof WorkflowInterruptAnswerPayloadSchema>;

/** 面向多中断并发提交与跨进程传输的单条答卷契约。 */
export const WorkflowInterruptAnswerItemSchema = z.object({
  interruptId: z.string().min(1).meta({
    example: 'int_abc123',
    description: '待响应的交互中断 ID'
  }),
  payload: WorkflowInterruptAnswerPayloadSchema.optional().meta({
    example: { name: 'Alice' },
    description: '交互答卷载荷（文本选择值或表单键值对对象；paymentPause 等继续类交互可省略）'
  })
});
export type WorkflowInterruptAnswerItem = z.infer<typeof WorkflowInterruptAnswerItemSchema>;

/** 服务端轻量中断描述项（不包含任何嵌套运行态，所有运行态均扁平存于 scopes[scopePath]）。 */
export const PendingInterruptEntrySchema = z.object({
  interruptId: z.string().min(1),
  /** 产生该中断的精确作用域路径（如 "root/loop1/body/app2/child/select3" 或 "root"）。 */
  scopePath: z.string().min(1),
  /** 0 = paymentPause（始终最先服务，支持同层多节点合并），1 = 业务交互节点。 */
  priority: z.union([z.literal(0), z.literal(1)]),
  /** 拥有该中断的根图入口节点 ID；priority=0 且根层多节点欠费时恢复将派发全部 pre_execute 节点。 */
  rootEntryNodeId: z.string().min(1),
  sourceNodeId: z.string().min(1),
  /** 产生该中断的来源节点名称（供前端多卡 Tab 与定位胶囊标识归属分支）。 */
  nodeName: z.string().optional(),
  parentToolCallId: z.string().optional(),
  /** 产生直调交互（agentAsk / workflowBuilderPreview）的模型响应分组 ID，用于并行同 toolCallId 分支精确归属。 */
  parentModelResponseId: z.string().optional(),
  prompt: InteractivePromptPayloadSchema
});
export type PendingInterruptEntry = z.infer<typeof PendingInterruptEntrySchema>;

/** 画布单步调试（debug.ts）无状态往返使用的内联断点载荷。 */
export const DebugCheckpointSchema = z.object({
  schedule: ScheduleCursorSchema.optional(),
  scopes: z.record(z.string(), ScopeCheckpointSchema),
  pendingInterrupts: z.array(PendingInterruptEntrySchema),
  /** 调试模式下本步需要继续执行的嵌套入口节点 ID 列表。 */
  debugResumeNodeIds: z.array(z.string()).optional()
});
export type DebugCheckpoint = z.infer<typeof DebugCheckpointSchema>;

/** 编辑器草稿调试会话（chatTest）热通道已关闭时，拒绝在服务端用已发布版冷恢复，通知客户端回退草稿续跑。 */
export const CHAT_TEST_DRAFT_RESUME_REQUIRED_ERROR = 'chat_test_draft_resume_required';
