import { getNanoid } from '@fastgpt/global/common/string/tools';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { textAdaptGptResponse } from '@fastgpt/global/core/workflow/runtime/utils';
import { WorkflowContext } from '../../../../context';
import type { AgentLoopCoreEventStream, CreateAgentLoopCoreEventStreamParams } from './type';

/**
 * 创建 agent-loop 到 workflow SSE 的共享流式适配器。
 *
 * 这里只负责前端实时事件，不维护 assistantResponses 或 nodeResponses。
 * 工具响应透传模型实际消费的完整结果，与聊天记录一致，不再按展示长度裁剪。
 * ToolCall 与 Workflow Agent 都通过 streamAnswer 控制正文、工具和计划的可见流；
 * streamReasoning 独立控制思考过程，交互与节点运行状态仍由上层驱动。
 */
export const createAgentLoopCoreEventStream = ({
  workflowStreamResponse,
  streamAnswer = true,
  streamReasoning = true,
  getToolInfo
}: CreateAgentLoopCoreEventStreamParams): AgentLoopCoreEventStream => {
  // response id 只用于流式 UI 识别 value 边界，不写入最终聊天记录。
  const responseIdPrefix = `answer-${getNanoid(8)}`;
  let responseIdIndex = 0;
  let activeResponseId: string | undefined;

  // 兜底流 ID 仅在历史/无 planId 计划出现时确保同实例隔离。
  const fallbackPlanStreamId = `plan-${getNanoid(8)}`;

  const startNewAnswerBlock = () => {
    activeResponseId = `${responseIdPrefix}-${++responseIdIndex}`;
  };

  const streamReasoningText = (text: string) => {
    if (!streamReasoning) return;
    workflowStreamResponse?.({
      ...(activeResponseId ? { id: activeResponseId } : {}),
      event: SseResponseEventEnum.answer,
      data: textAdaptGptResponse({
        reasoning_content: text
      })
    });
  };

  const streamAnswerText = (text: string) => {
    if (!streamAnswer) return;
    workflowStreamResponse?.({
      ...(activeResponseId ? { id: activeResponseId } : {}),
      event: SseResponseEventEnum.answer,
      data: textAdaptGptResponse({
        text
      })
    });
  };

  const streamToolCall: AgentLoopCoreEventStream['streamToolCall'] = (call, options) => {
    if (!streamAnswer) return;

    const toolInfo = getToolInfo(call.function.name);
    if (!toolInfo) return;

    workflowStreamResponse?.({
      id: call.id,
      event: SseResponseEventEnum.toolCall,
      data: {
        tool: {
          id: call.id,
          toolName: toolInfo.name,
          toolAvatar: toolInfo.avatar || '',
          functionName: call.function.name,
          params: options?.hideDetails ? '' : (call.function.arguments ?? ''),
          ...(options?.hideDetails ? { hideDetails: true } : {})
        },
        ...(WorkflowContext.getStore()?.runtimeControl.isToolCall ? { displayOnly: true } : {})
      }
    });
  };

  const streamToolParams: AgentLoopCoreEventStream['streamToolParams'] = ({
    callId,
    argsDelta
  }) => {
    if (!streamAnswer) return;

    workflowStreamResponse?.({
      id: callId,
      event: SseResponseEventEnum.toolParams,
      data: {
        tool: {
          id: callId,
          toolName: '',
          toolAvatar: '',
          params: argsDelta
        }
      }
    });
  };

  const streamToolResponse: AgentLoopCoreEventStream['streamToolResponse'] = ({
    toolCallId,
    response
  }) => {
    if (!streamAnswer) return;

    workflowStreamResponse?.({
      id: toolCallId,
      event: SseResponseEventEnum.toolResponse,
      data: {
        tool: {
          id: toolCallId,
          toolName: '',
          toolAvatar: '',
          params: '',
          response: response ?? ''
        }
      }
    });
  };

  const streamPlan: AgentLoopCoreEventStream['streamPlan'] = (plan) => {
    if (!streamAnswer) return;

    workflowStreamResponse?.({
      id: plan.planId || fallbackPlanStreamId,
      event: SseResponseEventEnum.plan,
      data: {
        plan
      }
    });
  };

  const streamFlowNodeStatus: AgentLoopCoreEventStream['streamFlowNodeStatus'] = ({
    status,
    name
  }) => {
    workflowStreamResponse?.({
      event: SseResponseEventEnum.flowNodeStatus,
      data: {
        status,
        name
      }
    });
  };

  return {
    startNewAnswerBlock,
    streamReasoning: streamReasoningText,
    streamAnswer: streamAnswerText,
    streamToolCall,
    streamToolParams,
    streamToolResponse,
    streamPlan,
    streamFlowNodeStatus
  };
};
