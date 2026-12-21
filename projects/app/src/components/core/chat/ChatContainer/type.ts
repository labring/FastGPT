import type { StreamResponseType } from '@/web/common/api/fetch';
import type { ChatCompletionMessageParam } from '@fastgpt/global/core/ai/llm/type';
import type {
  ChatHistoryItemResType,
  ToolModuleResponseItemType,
  SandboxStatusItemType,
  SkillModuleResponseItemType
} from '@fastgpt/global/core/chat/type';
import type { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import type { WorkflowToolDeltaType } from '@fastgpt/global/core/workflow/runtime/sse';
import type { ClientInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import type { WorkflowInterruptAnswerItem } from '@fastgpt/global/core/workflow/checkpoint/type';
import type { ChatAgentConfigFormDataType } from '@fastgpt/global/core/ai/auxiliaryGeneration/type';
import type { AuxiliaryGenerationEventEnum } from '@fastgpt/global/core/ai/auxiliaryGeneration/constants';
import type { AgentPlanType } from '@fastgpt/global/core/ai/agent/type';
import type { WorkflowBuilderVersion } from '@fastgpt/global/core/workflow/builder/type';
import type { ChatAgentBuilderVersion } from '@fastgpt/global/core/ai/auxiliaryGeneration/chatAgentBuilderVersion';

type BaseGeneratingMessageProps = {
  responseValueId?: string;

  text?: string;
  reasoningText?: string;
  name?: string;
  status?: 'running' | 'finish';
  interactive?: ClientInteractiveCard;
  variables?: Record<string, any>;
  nodeResponse?: ChatHistoryItemResType;
  durationSeconds?: number;
  title?: string;

  // Agent
  plan?: AgentPlanType;

  // Sandbox
  sandboxStatus?: SandboxStatusItemType;
  skill?: SkillModuleResponseItemType;
  workflowBuilderVersion?: WorkflowBuilderVersion;

  formData?: ChatAgentConfigFormDataType;
  chatAgentBuilderVersion?: ChatAgentBuilderVersion;
};

type SpecialStreamEvent =
  | SseResponseEventEnum.toolCall
  | SseResponseEventEnum.toolParams
  | SseResponseEventEnum.toolResponse
  | SseResponseEventEnum.subAgentEvent
  | SseResponseEventEnum.streamReset;

export type SubAgentStreamMessage = {
  toolCallPath: string[];
  message: generatingMessageProps;
};

export type generatingMessageProps =
  | (BaseGeneratingMessageProps & {
      event: SseResponseEventEnum.toolCall;
      tool?: ToolModuleResponseItemType;
      displayOnly?: boolean;
      subAgent?: never;
    })
  | (BaseGeneratingMessageProps & {
      event: SseResponseEventEnum.toolParams | SseResponseEventEnum.toolResponse;
      tool?: WorkflowToolDeltaType;
      displayOnly?: never;
      subAgent?: never;
    })
  | (BaseGeneratingMessageProps & {
      event: SseResponseEventEnum.subAgentEvent;
      subAgent?: SubAgentStreamMessage;
      tool?: never;
      displayOnly?: never;
    })
  | (BaseGeneratingMessageProps & {
      event: SseResponseEventEnum.streamReset;
      epoch?: number;
      reason?: 'shutdown' | 'stall';
      tool?: never;
      displayOnly?: never;
      subAgent?: never;
    })
  | (BaseGeneratingMessageProps & {
      event: Exclude<SseResponseEventEnum | AuxiliaryGenerationEventEnum, SpecialStreamEvent>;
      tool?: never;
      displayOnly?: never;
      subAgent?: never;
    });

export type StartChatFnProps = {
  messages: ChatCompletionMessageParam[];
  responseChatItemId?: string;
  interactive?: ClientInteractiveCard;
  interruptId?: string;
  interruptAnswers?: WorkflowInterruptAnswerItem[];
  controller: AbortController;
  variables: Record<string, any>;
  generatingMessage: (e: generatingMessageProps) => void;
};

export type onStartChatType = (e: StartChatFnProps) => Promise<
  StreamResponseType & {
    isNewChat?: boolean;
  }
>;
