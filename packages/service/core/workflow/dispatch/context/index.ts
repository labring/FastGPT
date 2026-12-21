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
 * 队列统一扣减本层预算；节点执行时捕获快照，子流程从该快照派生，避免并发串状态。
 */
export type WorkflowRuntimeControl = {
  mode: 'test' | 'chat' | 'debug';
  maxRunTimes: number;
  budget?: WorkflowExecutionBudget;
  /** runWorkflow 进入时递增，完成、失败或深度拒绝后恢复。 */
  workflowDispatchDeep: number;
  isToolCall: boolean;
  /** 可选覆盖叶子节点停止宽限期（毫秒），缺省统一为 1000ms，不按层级递减。 */
  leafStopGraceMs?: number;
};

/** 每次请求独立创建执行预算，子调度器沿用同一引用。 */
export const createWorkflowRuntimeControl = ({
  mode,
  maxRunTimes,
  maxLeafConcurrency = DEFAULT_WORKFLOW_MAX_CONCURRENCY,
  leafStopGraceMs
}: {
  mode: WorkflowRuntimeControl['mode'];
  maxRunTimes: number;
  maxLeafConcurrency?: number;
  leafStopGraceMs?: number;
}): WorkflowRuntimeControl => ({
  mode,
  maxRunTimes,
  workflowDispatchDeep: 0,
  isToolCall: false,
  budget: {
    remainingSteps: maxRunTimes,
    leafConcurrency: createWorkflowLeafConcurrencyLimiter(maxLeafConcurrency)
  },
  ...(leafStopGraceMs !== undefined ? { leafStopGraceMs } : {})
});

/** 首次派发前初始化，子流程复制控制状态时共享同一份预算。 */
export const getWorkflowBudget = (control: WorkflowRuntimeControl): WorkflowExecutionBudget =>
  (control.budget ??= { remainingSteps: control.maxRunTimes });

/** 兼容 4.18 手工构造的运行上下文，首次获取时挂回共享预算。 */
export const getWorkflowLeafConcurrencyLimiter = (
  control: WorkflowRuntimeControl
): WorkflowLeafConcurrencyLimiter => {
  const budget = getWorkflowBudget(control);
  return (budget.leafConcurrency ??= createWorkflowLeafConcurrencyLimiter());
};

/** 从请求级共享预算原子比较并扣减执行步数；余额不足本次成本时保留原余额并返回 false。 */
export const consumeWorkflowBudgetStep = (control: WorkflowRuntimeControl, cost = 1): boolean => {
  const budget = getWorkflowBudget(control);
  if (budget.remainingSteps < cost) {
    // 队列、Agent 与工具共用一次请求的终止原因。正好用完仍可正常完成。
    budget.exhausted ??= workflowScheduleMessages.stepLimit;
    return false;
  }
  budget.remainingSteps = +(budget.remainingSteps - cost).toFixed(4);
  return true;
};

/** 根入口确定的沙盒归属；子流程继承该身份，资源鉴权仍使用自身 runningAppInfo。 */
export type WorkflowSandboxContext = Readonly<{
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  teamId: string;
  userId: string;
  chatId: string;
}>;

type WorkflowContextData = {
  /** 本层运行控制；派生 Context 时复制，不能与父层共享可变预算和深度。 */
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
  resourceContext?: WorkflowResourceContext;
  sandboxContext?: WorkflowSandboxContext;
};

type WorkflowContextOverrides = Omit<Partial<WorkflowContextData>, 'runtimeControl'> & {
  runtimeControl?: Partial<WorkflowRuntimeControl>;
};

type ContextType = WorkflowContextData & {
  /** 只构建新 Context：控制状态独立复制，其余未覆盖能力共享引用，不激活作用域。 */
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
      // 控制状态属于本层执行：共享预算，复制深度和标记；变量等能力仍由调用方决定是否克隆。
      return createWorkflowContext({
        ...this,
        ...overrides,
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
