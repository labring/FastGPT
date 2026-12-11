import type { AgentPlanType } from '@fastgpt/global/core/ai/agent/type';
import type { SubAgentToolRefType } from '@fastgpt/global/core/chat/type';
import type { ChatCompletionMessageToolCall } from '@fastgpt/global/core/ai/llm/type';
import type { WorkflowResponseType } from '@fastgpt/global/core/workflow/runtime/sse';
import type { AgentLoopCoreToolDisplayInfo } from '../../domain/toolInfo';

export type CreateAgentLoopCoreEventStreamParams = {
  workflowStreamResponse?: WorkflowResponseType;
  streamAnswer?: boolean;
  streamReasoning?: boolean;
  getToolInfo: (name: string) => AgentLoopCoreToolDisplayInfo | undefined;
};

export type AgentLoopCoreEventStream = {
  /** 标记后续 assistant 思考过程与正文开始新的展示块。 */
  startNewAnswerBlock: () => void;
  streamReasoning: (text: string) => void;
  streamAnswer: (text: string) => void;
  streamToolCall: (
    call: ChatCompletionMessageToolCall,
    options?: { hideDetails?: boolean }
  ) => void;
  streamToolParams: (args: { callId: string; argsDelta: string }) => void;
  streamToolResponse: (args: {
    toolCallId: string;
    response?: string;
    subAgentRef?: SubAgentToolRefType;
  }) => void;
  streamPlan: (plan: AgentPlanType) => void;
  streamFlowNodeStatus: (args: { status: 'running'; name: string }) => void;
};
