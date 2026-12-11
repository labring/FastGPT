import type {
  ChatCompletionMessageParam,
  ChatCompletionMessageToolCall,
  ChatCompletionTool,
  ChatCompletionToolMessageContentPart
} from '@fastgpt/global/core/ai/llm/type';
import type {
  AIChatItemValueItemType,
  ChatHistoryItemResType,
  SubAgentToolRefType
} from '@fastgpt/global/core/chat/type';
import type { ChatNodeUsageType } from '@fastgpt/global/support/wallet/bill/type';
import type {
  AgentLoopInteractiveToolExecuteParams,
  AgentLoopToolExecutionResult
} from '../../../../../ai/llm/agentLoop/interface';
import type { AgentLoopCoreSystemToolInfo } from './toolInfo';
import type { NodeSummary } from '../../../../types/runtime';

export type AgentLoopCoreUserToolInfo<TRaw = unknown> = {
  type: 'user';
  name: string;
  avatar?: string;
  rawData: TRaw;
};

export type AgentLoopCoreToolInfo<TRaw = unknown> =
  | AgentLoopCoreUserToolInfo<TRaw>
  | AgentLoopCoreSystemToolInfo;

export type AgentLoopCoreToolExecuteParams = {
  call: ChatCompletionMessageToolCall;
  messages: ChatCompletionMessageParam[];
};

export type AgentLoopCoreToolRunResult<TChildrenResponse = unknown> = {
  response: string;
  assistantMessages?: ChatCompletionMessageParam[];
  assistantResponses?: AIChatItemValueItemType[];
  usages?: ChatNodeUsageType[];
  interactive?: TChildrenResponse;
  stop?: boolean;
  errorMessage?: string;
  nodeResponse?: ChatHistoryItemResType;
  nodeSummary?: NodeSummary;
  subAgentRef?: SubAgentToolRefType;
  formatModelResponse?: (finalText: string) => string;
  /** 待父层内容审核的完整候选文本（仅 agentLoopCore 内部消费，缺省回退至 `response`）。 */
  moderationText?: string;
  /** 父层审核收口单点句柄（`true` 落库、`false` 放弃并释放占用，仅 agentLoopCore 内部消费）。 */
  settleAfterModeration?: (shouldCommit: boolean) => Promise<{
    response: string;
    errorMessage?: string;
    nodeResponse?: Omit<ChatHistoryItemResType, 'runningTime' | 'id' | 'nodeId'>;
  } | void>;
  /** 写入 LLM tool message 的结构化 content（text / image_url parts）。 */
  content?: ChatCompletionToolMessageContentPart[];
};

export type AgentLoopCoreToolProvider<TRawTool = unknown, TChildrenResponse = unknown> = {
  buildRuntimeTools: () => ChatCompletionTool[];
  getToolInfo: (name: string) => AgentLoopCoreToolInfo<TRawTool> | undefined;
  executeTool: (
    params: AgentLoopCoreToolExecuteParams
  ) => Promise<AgentLoopCoreToolRunResult<TChildrenResponse>>;
  executeInteractiveTool?: (
    params: AgentLoopInteractiveToolExecuteParams
  ) => Promise<AgentLoopCoreToolRunResult<TChildrenResponse>>;
};

/**
 * 将 workflow 侧工具执行结果补齐为 agent-loop runtime 需要的严格结构。
 *
 * 两个节点的工具 provider 可以返回更贴近 workflow 的可选字段；进入 agent-loop
 * 前统一归一化，避免每个外壳重复填空数组和默认 stop 值。
 */
export const normalizeAgentLoopCoreToolRunResult = <TChildrenResponse = unknown>({
  response,
  assistantMessages = [],
  assistantResponses,
  usages = [],
  interactive,
  stop = false,
  errorMessage,
  nodeResponse,
  subAgentRef,
  formatModelResponse,
  content
}: AgentLoopCoreToolRunResult<TChildrenResponse>): AgentLoopToolExecutionResult<TChildrenResponse> => {
  return {
    response,
    assistantMessages,
    assistantResponses,
    usages,
    interactive,
    stop,
    errorMessage,
    metadata: nodeResponse,
    ...(subAgentRef ? { subAgentRef } : {}),
    ...(formatModelResponse ? { formatModelResponse } : {}),
    content
  };
};
