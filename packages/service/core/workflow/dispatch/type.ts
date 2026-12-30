import type { UserError } from '@fastgpt/global/common/error/utils';
import type { ScheduleCursor } from '@fastgpt/global/core/workflow/checkpoint/type';
import type {
  AIChatItemValueItemType,
  ChatHistoryItemResType,
  ToolRunResponseItemType
} from '@fastgpt/global/core/chat/type';
import type { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';
import type { ClientInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import { type RuntimeEdgeItemType } from '@fastgpt/global/core/workflow/type/edge';
import type { ChatNodeUsageType } from '@fastgpt/global/support/wallet/bill/type';
import type { WorkflowRuntimeSummaryFields } from '../types/summary';
import type { ModuleDispatchProps, WorkflowDispatchProps } from '../types/runtime';
import type {
  AnsweringInterruptInput,
  WorkflowCheckpointContext,
  WorkflowSuspendResult
} from '../checkpoint/type';
import type { WorkflowHotInterruptController } from '../interrupt/hotChannel';

/** 已由入口或父工作流准备好上下文后，交给运行内核和调度队列的参数。 */
export type RunWorkflowProps = WorkflowDispatchProps & {
  agentSandboxPrepareActions?: ModuleDispatchProps<unknown>['agentSandboxPrepareActions'];
  /** 仅供运行内核记录协议版本 tracing 属性，不传给节点。 */
  apiVersion?: 'v1' | 'v2';
  runtimeNodes: RuntimeNodeItemType[];
  runtimeEdges: RuntimeEdgeItemType[];
  /** 可选传入当前作用域的断点运行期上下文；未传时由内核自动创建空上下文。 */
  checkpointContext?: WorkflowCheckpointContext;
  /** 可选根工作流热中断控制器（支持运行期即时推卡与原地热唤醒）。 */
  hotInterruptController?: WorkflowHotInterruptController;
  /** 画布单步调试模式下本轮待续跑的交互节点 ID 列表。 */
  debugResumeNodeIds?: string[];
  debugSchedule?: ScheduleCursor;
  concatUsage?: (items: ChatNodeUsageType[]) => void;
};

/**
 * workflow 内部运行期使用的 nodeResponse 摘要。
 *
 * 启用请求级 `WorkflowNodeResponseSink` 后，完整 nodeResponse 会在节点完成时立即发布并
 * 写入 `chat_item_responses`，且不再通过 `runWorkflow` 返回。父 workflow 仍需要少量
 * child 节点信号来继续调度、聚合虚拟节点和处理重试，因此这些字段会在每次节点写库后
 * 由当前 workflow 的 sink scope 统一提取并写入共享 `workflowRuntimeSummary`。当前
 * workflow 的普通响应 token 在这里提取；child workflow token 由 wrapper 从 child summary
 * 显式 push 到 parent nodeSummary，WorkflowQueue 只合并 callback collector 增量。
 *
 * 这个结构只服务于“本次运行过程”，不作为最终详情返回给客户端；详情展示仍从 DB rows
 * 重新拼 `childrenResponses`。`getWorkflowRuntimeSummary` 只读取 child 返回的统一 summary。
 */
export type WorkflowRuntimeSummaryType = WorkflowRuntimeSummaryFields;

export type WorkflowDebugResponse = {
  schedule?: ScheduleCursor;
  scheduleError?: string;
  memoryEdges: RuntimeEdgeItemType[];
  memoryNodes: RuntimeNodeItemType[];
  entryNodeIds: string[]; // Next step entry nodes
  nodeResponses: Record<
    string,
    {
      nodeId: string;
      type: 'skip' | 'run';
      response?: ChatHistoryItemResType;
      interactiveResponse?: ClientInteractiveCard;
    }
  >;
};
export type DispatchFlowResponse = {
  /** 当前调度器主动拒绝执行时可直接展示的错误，不从子节点错误摘要推断。 */
  scheduleError?: UserError;
  flowUsages: ChatNodeUsageType[];
  debugResponse: WorkflowDebugResponse;
  /** 暂停时向客户端展示的队首扁平交互卡片（零引擎运行态字段）。 */
  workflowInteractiveResponse?: ClientInteractiveCard;
  /** 暂停时由服务端持久化到 chat_checkpoints 的完整作用域断点结果。 */
  workflowSuspendResult?: WorkflowSuspendResult;
  /** 本次运行期间通过热唤醒通道即时提交的中断答卷列表（供持久化阶段同步更新卡片状态与文件转正）。 */
  hotAnsweredInterrupts?: AnsweringInterruptInput[];
  /** 本次运行实际创建或复用的用量记录 ID，供调用方落盘至 chat_checkpoints。 */
  usageId?: string;
  [DispatchNodeResponseKeyEnum.toolResponse]: ToolRunResponseItemType;
  [DispatchNodeResponseKeyEnum.assistantResponses]: AIChatItemValueItemType[];
  [DispatchNodeResponseKeyEnum.runTimes]: number;
  [DispatchNodeResponseKeyEnum.memories]?: Record<string, any>;
  [DispatchNodeResponseKeyEnum.customFeedbacks]?: string[];
  [DispatchNodeResponseKeyEnum.newVariables]: Record<string, any>;
  /** 当前 workflow 层的统一运行摘要。 */
  workflowRuntimeSummary: WorkflowRuntimeSummaryType;
  /** 请求内保留的 flat nodeResponses；只有业务入口显式开启 retainInMemory 时才返回。 */
  flatNodeResponses?: ChatHistoryItemResType[];
  /** 本轮工作流是否因主动停止或客户端中断而提前终止。 */
  stopped?: boolean;
  /** 本轮工作流是否因用户主动点击 Stop（Redis/本地停止信号）终止，严格区分于进程级停机信号。 */
  stoppedByUser?: boolean;
  durationSeconds: number;
};
