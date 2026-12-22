import type { ChatCompletionCreateParams } from 'openai/resources';
import type { ChatCompletionMessageToolCall } from '@fastgpt/global/core/ai/llm/type';
import type { localeType } from '@fastgpt/global/common/i18n/type';
import type { OpenaiAccountType } from '@fastgpt/global/support/user/team/type';
import type { FileClassificationContext } from '../../../../../common/file/classification';
import type { CreateLLMResponseProps } from '../../request';
import type { AgentLoopEvent } from './event';
import type { AgentLoopInteractiveToolExecuteParams } from './interactive';
import type {
  AgentLoopSystemTools,
  AgentLoopToolCatalog,
  AgentLoopToolExecuteParams,
  AgentLoopToolExecutionResult
} from './tool';
import type { AgentLoopUsage } from './usage';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import type { StopChildSchedulerTracker } from '../../../../../common/system/abort';

export type AgentLoopLLMParams = {
  model: LLMModelDataType;
  reasoningEffort?: CreateLLMResponseProps['body']['reasoning_effort'];
  userKey?: OpenaiAccountType;
  stream?: boolean;
  temperature?: number;
  maxTokens?: number;
  topP?: number;
  stop?: string;
  responseFormat?: CreateLLMResponseProps<ChatCompletionCreateParams>['body']['response_format'];
  useVision?: boolean;
  useAudio?: boolean;
  useVideo?: boolean;
  extractFiles?: boolean;
};

export type AgentLoopResponseParams = {
  retainDatasetCite?: boolean;
};

export type AgentLoopCompletionDecision =
  | { action: 'complete' }
  | { action: 'continue'; message: string };

/**
 * 在模型自然结束且没有工具调用时，决定是否接受本次结束。
 * answerText 是本次结束时模型给出的最终正文，供业务层做语义完成检查；
 * 业务层不得据此做关键词匹配，交付、取消等客观状态仍以自身工具事实为准。
 */
export type AgentLoopCompletionPolicy = (context: {
  requestIndex: number;
  answerText: string;
}) => AgentLoopCompletionDecision | Promise<AgentLoopCompletionDecision>;

export type AgentLoopLeafConcurrencyResult<T> =
  | { status: 'completed'; value: T }
  | { status: 'aborted' };

/** 请求级叶子并发约束回调契约（单一来源，供 AgentLoop、Provider 与 Workflow 注入共用）。 */
export type AgentLoopLeafConcurrencyRunner = <T>(params: {
  task: () => Promise<T>;
  childTracker?: StopChildSchedulerTracker;
}) => Promise<AgentLoopLeafConcurrencyResult<T>>;

export type AgentLoopRuntime<TChildrenResponse = unknown> = {
  teamId: string;
  llmParams: AgentLoopLLMParams;
  fileContext?: FileClassificationContext;
  responseParams?: AgentLoopResponseParams;
  lang?: localeType;
  systemTools?: AgentLoopSystemTools;
  maxRunAgentTimes?: number;
  /** 每轮 LLM 请求前扣减外层共享执行预算；返回 false 时以预算耗尽错误终止循环。 */
  consumeStep?: () => boolean;
  completionPolicy?: AgentLoopCompletionPolicy;
  /** 真正压缩时读取业务恢复入口，结果随 checkpoint 固化。 */
  getCheckpointContext?: () => Promise<string>;
  checkIsStopping?: () => boolean;
  stopSignal?: AbortSignal;
  /** 可选覆盖叶子步骤停止宽限期（毫秒），缺省统一为 1000ms。 */
  leafStopGraceMs?: number;
  /** 进入/退出外层节点的子调度器计数，使外层 WorkflowQueue 动态识别 Agent 为非叶子。 */
  enterChildScheduler?: () => () => void;
  /** 为单次工具调用绑定独立子调度器追踪作用域，以区分叶子工具与子工作流工具。 */
  runInToolSchedulerScope?: <T>(
    fn: (childTracker: StopChildSchedulerTracker) => Promise<T>
  ) => Promise<T>;
  /** 请求级叶子并发约束：LLM 与叶子工具执行前占用名额，进入子调度器时提前归还避免死锁。 */
  runWithLeafConcurrency?: AgentLoopLeafConcurrencyRunner;
  toolCatalog: AgentLoopToolCatalog;
  executeTool: (
    params: AgentLoopToolExecuteParams
  ) => Promise<AgentLoopToolExecutionResult<TChildrenResponse>>;
  executeInteractiveTool?: (
    params: AgentLoopInteractiveToolExecuteParams
  ) => Promise<AgentLoopToolExecutionResult<TChildrenResponse>>;
  /** 由顶层应用可见性策略注入，供快照外置与 L2 归档继承原工具的隐藏/内部可见性。 */
  getToolVisibility?: (
    call: ChatCompletionMessageToolCall
  ) => { internalOnly?: boolean; hideInUI?: boolean } | undefined;
  usagePush?: (usages: AgentLoopUsage[]) => void;
  emitEvent?: (event: AgentLoopEvent) => void;
  /** 可信服务端持久化事件，不受对外展示裁剪影响。 */
  recordEvent?: (event: AgentLoopEvent) => void;
};
