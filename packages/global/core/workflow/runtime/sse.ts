import type {
  ChatHistoryItemResType,
  SandboxStatusItemType,
  SkillModuleResponseItemType,
  ToolModuleResponseItemType
} from '../../chat/type';
import type { AgentPlanType } from '../../ai/agent/type';
import type { ClientInteractiveCard } from '../template/system/interactive/type';
import type { WorkflowBuilderVersion } from '../builder/type';
import { SseResponseEventEnum } from './constants';
import { textAdaptGptResponse } from './utils';

export type WorkflowAnswerChunk = ReturnType<typeof textAdaptGptResponse>;

export type WorkflowToolDeltaType = Pick<ToolModuleResponseItemType, 'id'> &
  Partial<Omit<ToolModuleResponseItemType, 'id'>>;

export const SUB_AGENT_INNER_SSE_EVENT_SET: ReadonlySet<SseResponseEventEnum> = new Set([
  SseResponseEventEnum.answer,
  SseResponseEventEnum.fastAnswer,
  SseResponseEventEnum.toolCall,
  SseResponseEventEnum.toolParams,
  SseResponseEventEnum.toolResponse,
  SseResponseEventEnum.plan,
  SseResponseEventEnum.skillCall
]);

export type SubAgentInnerSsePayloadMap = {
  [SseResponseEventEnum.answer]: WorkflowAnswerChunk;
  [SseResponseEventEnum.fastAnswer]: WorkflowAnswerChunk;
  [SseResponseEventEnum.toolCall]: { tool: ToolModuleResponseItemType };
  [SseResponseEventEnum.toolParams]: { tool: WorkflowToolDeltaType };
  [SseResponseEventEnum.toolResponse]: { tool: WorkflowToolDeltaType };
  [SseResponseEventEnum.plan]: { plan: AgentPlanType };
  [SseResponseEventEnum.skillCall]: { skill: SkillModuleResponseItemType };
};

export type SubAgentInnerSseEventEnum = keyof SubAgentInnerSsePayloadMap;

export type SubAgentSseEventPayload<
  E extends SubAgentInnerSseEventEnum = SubAgentInnerSseEventEnum
> = {
  toolCallPath: string[];
  event: E;
  responseValueId?: string;
  data: SubAgentInnerSsePayloadMap[E];
};

export type WorkflowSsePayloadMap = Omit<
  SubAgentInnerSsePayloadMap,
  SseResponseEventEnum.toolCall
> & {
  [SseResponseEventEnum.toolCall]: {
    tool: ToolModuleResponseItemType;
    displayOnly?: boolean;
  };
  [SseResponseEventEnum.flowNodeStatus]: {
    status: 'running';
    name: string;
  };
  [SseResponseEventEnum.error]: Record<string, any>;
  [SseResponseEventEnum.workflowDuration]: { durationSeconds: number };
  [SseResponseEventEnum.chatTitle]: { title: string };
  [SseResponseEventEnum.flowNodeResponse]: ChatHistoryItemResType;
  [SseResponseEventEnum.flowResponses]: Record<string, any>;
  [SseResponseEventEnum.updateVariables]: Record<string, any>;
  [SseResponseEventEnum.interactive]: { interactive: ClientInteractiveCard };
  [SseResponseEventEnum.sandboxStatus]: SandboxStatusItemType;
  [SseResponseEventEnum.workflowBuilderVersion]: { version: WorkflowBuilderVersion };
  [SseResponseEventEnum.subAgentEvent]: SubAgentSseEventPayload;
  [SseResponseEventEnum.streamReset]: {
    epoch: number;
    reason?: 'shutdown' | 'stall';
  };
};

export type WorkflowTypedSseEvent<
  Event extends keyof WorkflowSsePayloadMap = keyof WorkflowSsePayloadMap
> = {
  id?: string;
  event: Event;
  data: WorkflowSsePayloadMap[Event];
};

export type WorkflowRawSseEvent = {
  id?: string;
  event?: SseResponseEventEnum;
  data: string;
};

export type WorkflowResponseItemType = WorkflowTypedSseEvent | WorkflowRawSseEvent;
export type WorkflowResponseType = (event: WorkflowResponseItemType) => void;

type AnswerEventParams = {
  text?: string | null;
  reasoningContent?: string | null;
  finishReason?: null | 'stop';
  event?: SseResponseEventEnum.answer | SseResponseEventEnum.fastAnswer;
  id?: string;
};

const answerEvent = ({
  text,
  reasoningContent,
  finishReason,
  event = SseResponseEventEnum.answer,
  id
}: AnswerEventParams): WorkflowTypedSseEvent<
  SseResponseEventEnum.answer | SseResponseEventEnum.fastAnswer
> => ({
  ...(id && { id }),
  event,
  data: textAdaptGptResponse({
    text,
    reasoning_content: reasoningContent,
    finish_reason: finishReason
  })
});

export const workflowSseEvent = {
  /**
   * 输出标准答案文本增量，对应主回答气泡的逐字追加内容。
   */
  answerDelta(text: string, id?: string): WorkflowTypedSseEvent<SseResponseEventEnum.answer> {
    return answerEvent({ text, id }) as WorkflowTypedSseEvent<SseResponseEventEnum.answer>;
  },

  /**
   * 输出快速回答文本增量，用于 workflow 正式执行结果之外的即时提示内容。
   */
  fastAnswerDelta(
    text: string,
    id?: string
  ): WorkflowTypedSseEvent<SseResponseEventEnum.fastAnswer> {
    return answerEvent({
      text,
      id,
      event: SseResponseEventEnum.fastAnswer
    }) as WorkflowTypedSseEvent<SseResponseEventEnum.fastAnswer>;
  },

  /**
   * 输出模型思考内容增量，复用 answer 事件承载 reasoning_content。
   */
  reasoningDelta(text: string, id?: string): WorkflowTypedSseEvent<SseResponseEventEnum.answer> {
    return answerEvent({
      reasoningContent: text,
      id
    }) as WorkflowTypedSseEvent<SseResponseEventEnum.answer>;
  },

  /**
   * 输出回答结束标记，通知前端当前 answer 或 fastAnswer 文本流已经停止。
   */
  answerStop(
    event:
      | SseResponseEventEnum.answer
      | SseResponseEventEnum.fastAnswer = SseResponseEventEnum.answer
  ): WorkflowTypedSseEvent<SseResponseEventEnum.answer | SseResponseEventEnum.fastAnswer> {
    return answerEvent({
      text: null,
      finishReason: 'stop',
      event
    });
  },

  /**
   * 输出 SSE 完成标记，data 固定为 [DONE] 以兼容现有前端和 OpenAI 风格流。
   */
  done(event?: SseResponseEventEnum): WorkflowRawSseEvent {
    return {
      event,
      data: '[DONE]'
    };
  },

  /**
   * 输出已经序列化好的底层事件，用于动态事件名或必须保持旧 wire 格式的兼容场景。
   */
  raw({ event, data, id }: WorkflowRawSseEvent): WorkflowRawSseEvent {
    return {
      ...(id && { id }),
      event,
      data
    };
  },

  /** 输出已生成、等待用户确认应用的 Workflow Builder 版本元数据。 */
  workflowBuilderVersion(
    version: WorkflowBuilderVersion
  ): WorkflowTypedSseEvent<SseResponseEventEnum.workflowBuilderVersion> {
    return {
      event: SseResponseEventEnum.workflowBuilderVersion,
      data: { version }
    };
  },

  /**
   * 输出工作流节点运行状态，前端据此展示当前正在执行的节点名称。
   */
  flowNodeStatus(name: string): WorkflowTypedSseEvent<SseResponseEventEnum.flowNodeStatus> {
    return {
      event: SseResponseEventEnum.flowNodeStatus,
      data: {
        status: 'running',
        name
      }
    };
  },

  /**
   * 输出单个节点响应结果，承载最终会进入 chat history 的节点级响应数据。
   */
  flowNodeResponse(
    nodeResponse: ChatHistoryItemResType
  ): WorkflowTypedSseEvent<SseResponseEventEnum.flowNodeResponse> {
    return {
      event: SseResponseEventEnum.flowNodeResponse,
      data: nodeResponse
    };
  },

  /**
   * 输出工具调用开始事件，需要包含完整工具展示信息用于初始化工具运行卡片。
   */
  toolCall(tool: ToolModuleResponseItemType): WorkflowTypedSseEvent<SseResponseEventEnum.toolCall> {
    return {
      id: tool.id,
      event: SseResponseEventEnum.toolCall,
      data: { tool }
    };
  },

  /**
   * 输出工具参数增量，只要求携带工具 id 和本次变化字段，前端按 id 合并。
   */
  toolParams(tool: WorkflowToolDeltaType): WorkflowTypedSseEvent<SseResponseEventEnum.toolParams> {
    return {
      id: tool.id,
      event: SseResponseEventEnum.toolParams,
      data: { tool }
    };
  },

  /**
   * 输出工具响应增量，只要求携带工具 id 和本次响应片段，前端按 id 合并。
   */
  toolResponse(
    tool: WorkflowToolDeltaType
  ): WorkflowTypedSseEvent<SseResponseEventEnum.toolResponse> {
    return {
      id: tool.id,
      event: SseResponseEventEnum.toolResponse,
      data: { tool }
    };
  },

  /**
   * 输出完整 workflow 响应集合，通常用于请求结束前同步最终节点响应列表。
   */
  flowResponses(
    data: Record<string, any>
  ): WorkflowTypedSseEvent<SseResponseEventEnum.flowResponses> {
    return {
      event: SseResponseEventEnum.flowResponses,
      data
    };
  },

  /**
   * 输出变量更新结果，前端据此刷新 workflow 运行后产生的变量值。
   */
  updateVariables(
    variables: Record<string, any>
  ): WorkflowTypedSseEvent<SseResponseEventEnum.updateVariables> {
    return {
      event: SseResponseEventEnum.updateVariables,
      data: variables
    };
  },

  /**
   * 输出交互节点配置，前端据此渲染需要用户继续操作的交互表单。
   */
  interactive(
    interactive: ClientInteractiveCard
  ): WorkflowTypedSseEvent<SseResponseEventEnum.interactive> {
    return {
      event: SseResponseEventEnum.interactive,
      data: { interactive }
    };
  },

  /**
   * 输出工作流总耗时，供前端或调试界面展示本轮执行时长。
   */
  workflowDuration(
    durationSeconds: number
  ): WorkflowTypedSseEvent<SseResponseEventEnum.workflowDuration> {
    return {
      event: SseResponseEventEnum.workflowDuration,
      data: { durationSeconds }
    };
  },

  /**
   * 输出 Agent 计划内容，前端优先按 planId、否则按 stream id 匹配并就地更新同一条计划展示。
   */
  plan(plan: AgentPlanType, id?: string): WorkflowTypedSseEvent<SseResponseEventEnum.plan> {
    return {
      ...(id && { id }),
      event: SseResponseEventEnum.plan,
      data: { plan }
    };
  },

  /**
   * 输出沙箱执行状态，前端据此展示代码沙箱的运行阶段和结果。
   */
  sandboxStatus(
    sandboxStatus: SandboxStatusItemType
  ): WorkflowTypedSseEvent<SseResponseEventEnum.sandboxStatus> {
    return {
      event: SseResponseEventEnum.sandboxStatus,
      data: sandboxStatus
    };
  },

  /**
   * 输出技能调用信息，用于在聊天响应中展示 skill 的执行过程。
   */
  skillCall(
    skill: SkillModuleResponseItemType
  ): WorkflowTypedSseEvent<SseResponseEventEnum.skillCall> {
    return {
      event: SseResponseEventEnum.skillCall,
      data: { skill }
    };
  },

  /**
   * 输出自动生成的聊天标题，前端收到后更新当前会话标题。
   */
  chatTitle(title: string): WorkflowTypedSseEvent<SseResponseEventEnum.chatTitle> {
    return {
      event: SseResponseEventEnum.chatTitle,
      data: { title }
    };
  },

  /**
   * 输出嵌套子 Agent 的单信封实时事件，仅承载白名单子事件，不干扰主气泡与旧客户端。
   */
  subAgentEvent<E extends SubAgentInnerSseEventEnum>(
    payload: SubAgentSseEventPayload<E>
  ): WorkflowTypedSseEvent<SseResponseEventEnum.subAgentEvent> {
    return {
      event: SseResponseEventEnum.subAgentEvent,
      data: payload
    };
  },

  /**
   * 输出代次续跑流重置控制事件，通知支持重置的 Web 客户端清空当前气泡缓冲并接收新代次重放与续流。
   */
  streamReset(payload: {
    epoch: number;
    reason?: 'shutdown' | 'stall';
  }): WorkflowTypedSseEvent<SseResponseEventEnum.streamReset> {
    return {
      event: SseResponseEventEnum.streamReset,
      data: payload
    };
  },

  /**
   * 输出 workflow 业务错误对象；已序列化错误字符串应使用 raw 保持原格式。
   */
  error(data: Record<string, any>): WorkflowTypedSseEvent<SseResponseEventEnum.error> {
    return {
      event: SseResponseEventEnum.error,
      data
    };
  }
};
