import { SubAgentToolRefSchema } from '@fastgpt/global/core/chat/type';
import type { AgentLoopEvent } from '../../../../../../ai/llm/agentLoop/interface';
import type { AgentLoopCoreEventStream } from './type';

export type CreateAgentLoopCoreEventDispatcherParams = {
  eventStream: AgentLoopCoreEventStream;
  shouldStreamTool?: (name: string) => boolean;
};

/**
 * 创建 agent-loop event 的 workflow 侧共享分发器。
 *
 * 这里只做 SSE 事件路由，由 eventStream 处理实时推送。
 * assistantResponses/nodeResponses 等持久化 collector 仍由调用方按需要单独挂载。
 */
export const createAgentLoopCoreEventDispatcher = ({
  eventStream,
  shouldStreamTool = () => true
}: CreateAgentLoopCoreEventDispatcherParams) => {
  const pendingToolCallMap = new Map<
    string,
    Extract<AgentLoopEvent, { type: 'tool_call' }>['call']
  >();
  const completedToolCallIds = new Set<string>();
  const announcedActivityIds = new Set<string>();

  const emitEvent = (event: AgentLoopEvent) => {
    switch (event.type) {
      case 'reasoning_delta':
        eventStream.streamReasoning(event.text);
        return;
      case 'answer_delta':
        eventStream.streamAnswer(event.text);
        return;
      case 'llm_request_start':
        // 每轮模型请求都需要独立的流式响应边界，避免经隐藏工具或 plan 工具后思考/正文粘连。
        eventStream.startNewAnswerBlock();
        eventStream.streamFlowNodeStatus({
          status: 'running',
          name: event.modelName
        });
        return;
      case 'tool_call': {
        const functionName = event.call.function.name;
        if (!shouldStreamTool(functionName)) return;
        pendingToolCallMap.set(event.call.id, event.call);
        eventStream.streamToolCall(event.call);
        return;
      }
      case 'tool_params': {
        const call = pendingToolCallMap.get(event.callId);
        if (!call || !shouldStreamTool(call.function.name)) return;
        eventStream.streamToolParams({
          callId: event.callId,
          argsDelta: event.argsDelta
        });
        return;
      }
      case 'tool_activity': {
        if (!shouldStreamTool(event.toolName)) return;
        if (!announcedActivityIds.has(event.callId)) {
          announcedActivityIds.add(event.callId);
          eventStream.streamToolCall(
            {
              id: event.callId,
              type: 'function',
              function: { name: event.toolName, arguments: '' }
            },
            { hideDetails: true }
          );
        }
        if (event.status === 'done' && !completedToolCallIds.has(event.callId)) {
          completedToolCallIds.add(event.callId);
          // 空响应只作为完成信号，沿用现有 SSE 协议，不暴露实际执行结果。
          eventStream.streamToolResponse({ toolCallId: event.callId, response: '' });
        }
        return;
      }
      case 'tool_run_end': {
        if (event.hideInUI) return;
        if (completedToolCallIds.has(event.call.id)) return;
        completedToolCallIds.add(event.call.id);

        const functionName = event.call.function.name;
        // 失败结果同样是模型已消费的 toolResponse，必须实时推送给客户端。
        if (shouldStreamTool(functionName)) {
          // 交互续跑会在新轮次直接结束上一轮工具；先补齐调用信息，与持久化 collector 的行为一致。
          if (!pendingToolCallMap.has(event.call.id) && !announcedActivityIds.has(event.call.id)) {
            eventStream.streamToolCall(event.call);
          }
          const parsedSubAgentRef =
            event.subAgentRef !== undefined
              ? SubAgentToolRefSchema.safeParse(event.subAgentRef)
              : undefined;
          const subAgentRef = parsedSubAgentRef?.success ? parsedSubAgentRef.data : undefined;
          eventStream.streamToolResponse({
            toolCallId: event.call.id,
            response: event.response,
            ...(subAgentRef ? { subAgentRef } : {})
          });
        }
        return;
      }
      case 'plan_operation':
        if (event.success) {
          eventStream.streamPlan(event.plan);
        }
        return;
      case 'llm_request_end':
      case 'after_message_compress':
      case 'tool_interactive':
        return;
    }
  };

  return {
    emitEvent
  };
};
