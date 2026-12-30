import type { InvokeSessionType } from '../../../../support/invoke/type';
import { workflowScheduleMessages } from '../schedule/messages';
import { AsyncLocalStorage } from 'async_hooks';
import type { MCPClient } from '../../../app/mcp';
import type { WorkflowFileContext, WorkflowFileInput } from './file';
import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type { ChatItemMiniType, UserChatItemValueItemType } from '@fastgpt/global/core/chat/type';
import type { WorkflowResourceContext } from '@fastgpt/global/core/workflow/runtime/type';
import type { WorkflowVariableStateLike } from './variables';
import type { WorkflowNodeResponseContext } from './nodeResponse';
import type { WorkflowMemoryContext } from './memory';
import type { WorkflowCheckpointContext } from '../../checkpoint/type';
import type { WorkflowStepMemoContext } from '../../memo/context';
import type { WorkflowResponseType } from '@fastgpt/global/core/workflow/runtime/sse';
import {
  createStopChildSchedulerTracker,
  isStopRequested,
  type StopChildSchedulerTracker
} from '../../../../common/system/abort';
import { prepareDerivedWorkflowFileContext } from './file';
import {
  createWorkflowLeafConcurrencyLimiter,
  DEFAULT_WORKFLOW_MAX_CONCURRENCY,
  type WorkflowLeafConcurrencyLimiter
} from './concurrency';

/** 工作流调用栈帧（不可变数组元素，用于环路检测、深度控制与 Tool 边界判定）。 */
export type WorkflowCallFrame = {
  kind: 'root' | 'workflow' | 'tool' | 'container';
  /** 仅跨 App 跳转填 appId；同 App 容器（loopRun/parallelRun/toolCall）省略，防误报环路。 */
  appId?: string;
};

/** 请求级共享执行预算（getChildContext 保持同一对象引用，跨并行/嵌套子流程实时扣减）。 */
export type WorkflowExecutionBudget = {
  /** 总执行步数预算（默认取 getWorkflowMaxRunTimes()）：WorkflowQueue 每次实际派发扣 1、跳过免费，AgentLoop 每轮扣 1。 */
  remainingSteps: number;
  /** 信号、派发与轮次独立限流，所有子队列共享。 */
  remainingOperations?: number;
  exhausted?: string;
  /** 请求级共享叶子并发限制器，跨根图/并行/循环/子应用/Agent 约束同时执行的叶子任务总数。 */
  leafConcurrency?: WorkflowLeafConcurrencyLimiter;
};

/**
 * 当前 workflow 层的运行控制状态，不属于节点业务入参。
 * 仅由不可变调用栈 `callStack` 与请求级共享预算 `budget` 两个原语驱动；子层通过 `getChildContext` 浅拷贝外层字段并共享 `budget` 引用。
 */
export type WorkflowRuntimeControl = {
  mode: 'test' | 'chat' | 'debug';
  /** 不可变跨层调用栈；进入子应用、插件、容器或工具时通过 `pushWorkflowCallFrame` 生成新数组。 */
  callStack: readonly WorkflowCallFrame[];
  /** 请求级共享执行预算对象（子上下文共享同一引用，避免浅拷贝导致扇出额度膨胀）。 */
  budget: WorkflowExecutionBudget;
  /** 子 Agent 流式事件路由路径（如 ['call_B'] 或 ['call_B', 'call_C']）。 */
  toolCallPath?: readonly string[];
  /** 当前根请求是否允许持久化子 Agent 明细（由 persistToDb !== false && !isSkipSaveChatId 在根入口一次性确定）。 */
  persistSubagent?: boolean;
  /** 持久化轮次开启父 chats 事务写锁守卫，供内联子 Agent 落库与并发批删互斥。 */
  guardParentChat?: boolean;
  /** 可选覆盖叶子节点停止宽限期（毫秒），缺省统一为 1000ms，不按层级递减。 */
  leafStopGraceMs?: number;
};

/** 创建根工作流运行控制状态（含初始 root 栈帧与请求级共享预算）。 */
export const createWorkflowRuntimeControl = ({
  mode,
  appId,
  maxRunTimes,
  maxLeafConcurrency = DEFAULT_WORKFLOW_MAX_CONCURRENCY,
  persistSubagent,
  guardParentChat,
  leafStopGraceMs
}: {
  mode: WorkflowRuntimeControl['mode'];
  appId?: string;
  maxRunTimes: number;
  maxLeafConcurrency?: number;
  persistSubagent?: boolean;
  guardParentChat?: boolean;
  leafStopGraceMs?: number;
}): WorkflowRuntimeControl => ({
  mode,
  callStack: [{ kind: 'root', ...(appId ? { appId } : {}) }],
  budget: {
    remainingSteps: maxRunTimes,
    leafConcurrency: createWorkflowLeafConcurrencyLimiter(maxLeafConcurrency)
  },
  ...(persistSubagent !== undefined ? { persistSubagent } : {}),
  ...(guardParentChat !== undefined ? { guardParentChat } : {}),
  ...(leafStopGraceMs !== undefined ? { leafStopGraceMs } : {})
});

/** 获取请求级共享叶子并发限制器；兼容手工构造 bare budget 的调用方并原地挂回共享引用。 */
export const getWorkflowLeafConcurrencyLimiter = (
  control: WorkflowRuntimeControl
): WorkflowLeafConcurrencyLimiter => {
  control.budget.leafConcurrency ??= createWorkflowLeafConcurrencyLimiter(
    DEFAULT_WORKFLOW_MAX_CONCURRENCY
  );
  return control.budget.leafConcurrency;
};

/** 判断当前执行是否位于根工作流层（未进入子工作流、容器或工具栈帧）。 */
export const isRootWorkflow = (control: WorkflowRuntimeControl): boolean =>
  control.callStack.length === 1 && control.callStack[0]?.kind === 'root';

/** 返回当前工作流调用栈深度（根工作流为 1，每跨一层子流程/容器/工具加 1）。 */
export const getWorkflowDepth = (control: WorkflowRuntimeControl): number =>
  control.callStack.length;

/** 判断当前执行是否处于 Tool 模式调用链路内（含嵌套子流程）。 */
export const isInsideToolCall = (control: WorkflowRuntimeControl): boolean =>
  control.callStack.some((frame) => frame.kind === 'tool');

/** 检测目标 appId 是否已在当前调用栈中，阻断直接或间接递归环路（A→A、A→B→A）。 */
export const hasAppCycle = (control: WorkflowRuntimeControl, appId: string): boolean =>
  Boolean(appId && control.callStack.some((frame) => frame.appId === appId));

/** 以不可变方式压入新的调用栈帧。 */
export const pushWorkflowCallFrame = (
  control: WorkflowRuntimeControl,
  frame: WorkflowCallFrame
): readonly WorkflowCallFrame[] => [...control.callStack, frame];

/** 从请求级共享预算原子比较并扣减执行步数；余额不足本次成本时保留原余额并返回 false。 */
export const consumeWorkflowBudgetStep = (control: WorkflowRuntimeControl, cost = 1): boolean => {
  if (control.budget.remainingSteps < cost) {
    // 队列、Agent 与工具共用一次请求的终止原因。正好用完仍可正常完成。
    control.budget.exhausted ??= workflowScheduleMessages.stepLimit;
    return false;
  }
  control.budget.remainingSteps = +(control.budget.remainingSteps - cost).toFixed(4);
  return true;
};

/** 根入口确定的会话身份与轮次锚点；任意嵌套子流程继承该身份，用于沙盒容器定位与子 Agent 落库归属。 */
export type WorkflowSandboxContext = Readonly<{
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  teamId: string;
  userId: string;
  chatId: string;
  responseChatItemId?: string;
}>;

/** 当前节点执行的只读身份锚点（即使节点因整节点有状态循环清空 `stepMemoContext`，内部子工具仍可据此派生确定性 ID 与判别代次）。 */
export type WorkflowStepExecutionIdentity = Readonly<{
  runId: string;
  epoch: number;
  memoKey: string;
}>;

type WorkflowContextData = {
  /** 本层运行控制；派生 Context 时浅拷贝外层结构，共享同一请求级 `budget` 引用。 */
  runtimeControl: WorkflowRuntimeControl;
  /** 本次运行的停止检查；子工作流继承同一个请求级控制能力。 */
  checkIsStopping: () => boolean;
  /** 请求级主动停止信号；子工作流与长耗时工具共享同一 AbortSignal。 */
  stopSignal?: AbortSignal;
  /** 当前运行节点的子调度器追踪器；子工作流或 AgentLoop 进入时递增，以动态区分容器与叶子。 */
  childSchedulerTracker?: StopChildSchedulerTracker;
  mcpClientMemory: Record<string, MCPClient>;
  /** 当前运行的事件输出；子流程可继承、过滤或显式禁用，不能回退到根 writer。 */
  workflowStreamResponse?: WorkflowResponseType;
  fileContext: WorkflowFileContext;
  /** 当前流程的变量能力；子 App 独立构建，容器分支克隆后按原有规则回写。 */
  variableContext: WorkflowVariableStateLike;
  /** 本层记忆；普通节点共享，子运行显式 fork 后注入，按原有规则归集增量。 */
  memoryContext: WorkflowMemoryContext;
  /** 本次流程已初始化的响应 Scope；无输出时也必须提供 summary-only Context。 */
  nodeResponseSink: WorkflowNodeResponseContext;
  /** 当前作用域的扁平断点运行期上下文（严禁携带数据库事务句柄）。 */
  checkpointContext?: WorkflowCheckpointContext;
  /** 阶段二节点级备忘上下文（按嵌套作用域独立派生）。 */
  stepMemoContext?: WorkflowStepMemoContext;
  /** 当前节点的只读执行身份（随 `nodeContext` 注入；`agent`/`toolCall` 清空 `stepMemoContext` 后仍保留，供子 Agent 派生确定性会话 ID）。 */
  stepExecutionIdentity?: WorkflowStepExecutionIdentity;
  /** 当前叶子节点的确定性外部 HTTP 幂等键（严禁跨 `getChildContext` 自动继承到子流程或 Agent 子工具）。 */
  nodeIdempotencyKey?: string;
  resourceContext?: WorkflowResourceContext;
  evaluationUsage?: InvokeSessionType['evaluation'];
  parentCharge?: InvokeSessionType['parentCharge'];
  sandboxContext?: WorkflowSandboxContext;
};

type WorkflowContextOverrides = Omit<Partial<WorkflowContextData>, 'runtimeControl'> & {
  runtimeControl?: Partial<WorkflowRuntimeControl>;
};

type ContextType = WorkflowContextData & {
  /** 只构建新 Context：控制状态外层浅拷贝、共享请求级预算，其余未覆盖能力共享引用，不激活作用域。 */
  getChildContext: (overrides?: WorkflowContextOverrides) => ContextType;
};

export const WorkflowContext = new AsyncLocalStorage<ContextType>();

/** 构建完整运行 Context，保留入口对象身份；每一级派生均基于方法的实际接收者。 */
const createWorkflowContext = (value: WorkflowContextData): ContextType => {
  if (!value.fileContext) throw new Error('Workflow file context is unavailable');
  if (!value.variableContext) throw new Error('Workflow variable context is unavailable');
  if (!value.memoryContext) throw new Error('Workflow memory context is unavailable');
  if (typeof value.checkIsStopping !== 'function') {
    throw new Error('Workflow stop checker is unavailable');
  }
  if (
    !value.nodeResponseSink?.workflowRuntimeSummary ||
    typeof value.nodeResponseSink.getChildContext !== 'function'
  ) {
    throw new Error('Workflow node response context is unavailable');
  }
  if (!value.runtimeControl) throw new Error('Workflow runtime control is unavailable');
  return Object.assign(value, {
    getChildContext(this: ContextType, overrides: WorkflowContextOverrides = {}): ContextType {
      if ('runtimeControl' in overrides && !overrides.runtimeControl) {
        throw new Error('Workflow runtime control is unavailable');
      }
      // 控制状态外层浅拷贝以隔离 mode/callStack/toolCallPath；budget 保持同一请求级引用以实时共享限额；
      // 叶子幂等键绝不跨子作用域继承，防止 Agent 内部多轮 HTTP 工具调用误共用外层节点键。
      return createWorkflowContext({
        ...this,
        ...overrides,
        nodeIdempotencyKey: overrides.nodeIdempotencyKey,
        runtimeControl: { ...this.runtimeControl, ...overrides.runtimeControl }
      });
    }
  });
};

/** 注入完整运行上下文；无文件也必须传入空文件 Context，禁止带缺失依赖启动节点。 */
export const runWithContext = <T>(value: WorkflowContextData, fn: (ctx: ContextType) => T): T => {
  const context = createWorkflowContext(value);
  return WorkflowContext.run(context, () => fn(context));
};

/** 获取节点运行必需的完整上下文；统一检查作用域及文件限额已初始化，保留合法的零额度。 */
export const getWorkflowContext = (): ContextType => {
  const context = WorkflowContext.getStore();
  if (!context) throw new Error('Workflow context is unavailable');
  if (context.fileContext?.limits.maxFileAmount === undefined) {
    throw new Error('Workflow file context is unavailable');
  }
  if (typeof context.checkIsStopping !== 'function') {
    throw new Error('Workflow stop checker is unavailable');
  }
  if (!context.variableContext) throw new Error('Workflow variable context is unavailable');
  if (!context.memoryContext) throw new Error('Workflow memory context is unavailable');
  if (
    !context.nodeResponseSink?.workflowRuntimeSummary ||
    typeof context.nodeResponseSink.getChildContext !== 'function'
  ) {
    throw new Error('Workflow node response context is unavailable');
  }
  if (!context.runtimeControl) throw new Error('Workflow runtime control is unavailable');
  return context;
};

// 简化 context 导出
export const getWorkflowFileContext = () => WorkflowContext.getStore()?.fileContext;
export const getWorkflowResourceContext = () => WorkflowContext.getStore()?.resourceContext;
export const getWorkflowCheckpointContext = () => WorkflowContext.getStore()?.checkpointContext;

/** 统一判断当前（或指定）工作流作用域是否已触发主动停止。 */
export const isWorkflowStopping = (context = WorkflowContext.getStore()): boolean =>
  isStopRequested({
    stopSignal: context?.stopSignal,
    checkIsStopping: context?.checkIsStopping
  });

/** 为 Agent / ToolCall 单次工具调用创建独立的子调度器追踪作用域，供动态叶子 1s 兜底识别子工作流。 */
export const createWorkflowToolSchedulerScope =
  (workflowContext: ContextType) =>
  async <T>(fn: (childTracker: StopChildSchedulerTracker) => Promise<T>): Promise<T> => {
    const toolTracker = createStopChildSchedulerTracker();
    const toolScopeContext = workflowContext.getChildContext({
      childSchedulerTracker: toolTracker
    });
    return runWithContext(toolScopeContext, () => fn(toolTracker));
  };

/** 读取根沙盒身份；独立运行节点时才使用当前应用身份兜底，不依赖工作流记忆。 */
export const getWorkflowSandboxContext = (
  fallback: WorkflowSandboxContext
): WorkflowSandboxContext => WorkflowContext.getStore()?.sandboxContext ?? fallback;

/** 准备 Child 文件输入后仅编排引用覆盖与作用域激活；文件准入策略集中在 file.ts。 */
export const runWithDerivedWorkflowFileContext = async <T>({
  query,
  histories,
  files,
  resourceContext,
  fn
}: {
  query?: UserChatItemValueItemType[];
  histories?: ChatItemMiniType[];
  files: WorkflowFileInput[];
  resourceContext?: WorkflowResourceContext;
  fn: (
    scope: Omit<Awaited<ReturnType<typeof prepareDerivedWorkflowFileContext>>, 'fileContext'>
  ) => Promise<T>;
}): Promise<T> => {
  const parent = getWorkflowContext();
  const { fileContext, ...inputs } = await prepareDerivedWorkflowFileContext({
    parent: parent.fileContext,
    query,
    histories,
    files
  });
  const child = parent.getChildContext({
    fileContext,
    resourceContext: resourceContext ?? parent.resourceContext
  });
  return runWithContext(child, () => fn(inputs));
};
