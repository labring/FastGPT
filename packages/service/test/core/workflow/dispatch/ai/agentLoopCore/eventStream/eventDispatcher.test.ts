import { describe, expect, it, vi } from 'vitest';
import {
  createAgentLoopCoreEventDispatcher,
  createAgentLoopCoreEventStream
} from '@fastgpt/service/core/workflow/dispatch/ai/agentLoopCore/adapter/eventStream';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';

const createCall = ({
  id = 'call_search',
  name = 'search',
  args = '{"q":"FastGPT"}'
}: {
  id?: string;
  name?: string;
  args?: string;
} = {}) =>
  ({
    id,
    type: 'function',
    function: {
      name,
      arguments: args
    }
  }) as any;

describe('createAgentLoopCoreEventDispatcher', () => {
  it.each([true, false])(
    'announces a resumed tool before its result while respecting visibility %s',
    (visible) => {
      const workflowStreamResponse = vi.fn();
      const dispatcher = createAgentLoopCoreEventDispatcher({
        eventStream: createAgentLoopCoreEventStream({
          workflowStreamResponse,
          getToolInfo: () => ({ name: 'Plan preview', avatar: 'preview-avatar' })
        }),
        shouldStreamTool: () => visible
      });
      const call = createCall({ id: 'resumed-preview', name: 'workflow_builder_present_preview' });
      const event = {
        type: 'tool_run_end' as const,
        call,
        response: 'confirmed',
        seconds: 0
      };
      dispatcher.emitEvent(event);
      dispatcher.emitEvent(event);

      const events = workflowStreamResponse.mock.calls.map(([event]) => event);
      expect(events.map((event) => event.event)).toEqual(
        visible ? [SseResponseEventEnum.toolCall, SseResponseEventEnum.toolResponse] : []
      );
      if (visible) {
        expect(events[0].data.tool).toEqual({
          id: call.id,
          toolName: 'Plan preview',
          toolAvatar: 'preview-avatar',
          functionName: call.function.name,
          params: call.function.arguments
        });
        expect(events[1].data.tool.response).toBe('confirmed');
      }
    }
  );

  it('streams internal tool activity once', () => {
    const workflowStreamResponse = vi.fn();
    const dispatcher = createAgentLoopCoreEventDispatcher({
      eventStream: createAgentLoopCoreEventStream({
        workflowStreamResponse,
        getToolInfo: () => ({ name: 'Read file', avatar: 'file-avatar' })
      })
    });

    for (const status of ['running', 'running', 'done', 'done'] as const) {
      dispatcher.emitEvent({
        type: 'tool_activity',
        callId: 'skill-reference',
        toolName: 'sandbox_read_file',
        status
      });
    }

    expect(workflowStreamResponse.mock.calls.map(([event]) => event)).toEqual([
      {
        id: 'skill-reference',
        event: SseResponseEventEnum.toolCall,
        data: {
          tool: {
            id: 'skill-reference',
            toolName: 'Read file',
            toolAvatar: 'file-avatar',
            functionName: 'sandbox_read_file',
            params: '',
            hideDetails: true
          }
        }
      },
      {
        id: 'skill-reference',
        event: SseResponseEventEnum.toolResponse,
        data: {
          tool: {
            id: 'skill-reference',
            toolName: '',
            toolAvatar: '',
            params: '',
            response: ''
          }
        }
      }
    ]);
  });

  it('routes model and tool events to the stream without streaming compression events', () => {
    const workflowStreamResponse = vi.fn();
    const eventStream = createAgentLoopCoreEventStream({
      workflowStreamResponse,
      streamAnswer: true,
      streamReasoning: true,
      getToolInfo: () => ({
        name: 'Search',
        avatar: 'tool-avatar'
      })
    });
    const dispatcher = createAgentLoopCoreEventDispatcher({ eventStream });
    const call = createCall();

    dispatcher.emitEvent({
      type: 'reasoning_delta',
      text: 'reason'
    });
    dispatcher.emitEvent({
      type: 'answer_delta',
      text: 'answer'
    });
    dispatcher.emitEvent({
      type: 'llm_request_start',
      requestIndex: 1,
      modelName: 'GPT-4'
    });
    dispatcher.emitEvent({
      type: 'after_message_compress',
      modelName: 'GPT-4',
      usages: [
        {
          moduleName: 'account_usage:compress_llm_messages',
          totalPoints: 0.2
        }
      ],
      requestIds: ['req_compress'],
      seconds: 0.12
    });
    dispatcher.emitEvent({
      type: 'tool_call',
      call
    });
    dispatcher.emitEvent({
      type: 'tool_params',
      callId: call.id,
      argsDelta: '"q"'
    });
    dispatcher.emitEvent({
      type: 'tool_run_end',
      call,
      response: 'tool response',
      seconds: 0.3
    });
    dispatcher.emitEvent({
      type: 'tool_run_end',
      call,
      response: 'duplicate response',
      seconds: 0.4
    });

    expect(workflowStreamResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        event: SseResponseEventEnum.answer
      })
    );
    expect(workflowStreamResponse).toHaveBeenCalledWith({
      event: SseResponseEventEnum.flowNodeStatus,
      data: {
        status: 'running',
        name: 'GPT-4'
      }
    });
    expect(
      workflowStreamResponse.mock.calls.filter(
        ([event]) => event.event === SseResponseEventEnum.toolResponse
      )
    ).toHaveLength(1);
    expect(
      workflowStreamResponse.mock.calls.filter(
        ([event]) => event.event === SseResponseEventEnum.toolCall
      )
    ).toHaveLength(1);
    expect(workflowStreamResponse).toHaveBeenCalledWith({
      id: call.id,
      event: SseResponseEventEnum.toolCall,
      data: {
        tool: {
          id: call.id,
          toolName: 'Search',
          toolAvatar: 'tool-avatar',
          functionName: 'search',
          params: '{"q":"FastGPT"}'
        }
      }
    });
    expect(workflowStreamResponse).toHaveBeenCalledWith({
      id: call.id,
      event: SseResponseEventEnum.toolParams,
      data: {
        tool: {
          id: call.id,
          toolName: '',
          toolAvatar: '',
          params: '"q"'
        }
      }
    });
    expect(workflowStreamResponse).toHaveBeenCalledWith({
      id: call.id,
      event: SseResponseEventEnum.toolResponse,
      data: {
        tool: {
          id: call.id,
          toolName: '',
          toolAvatar: '',
          params: '',
          response: 'tool response'
        }
      }
    });
    expect(workflowStreamResponse).toHaveBeenCalledTimes(6);
  });

  it('can hide selected tool stream events', () => {
    const workflowStreamResponse = vi.fn();
    const eventStream = createAgentLoopCoreEventStream({
      workflowStreamResponse,
      getToolInfo: () => ({
        name: 'Search'
      })
    });
    const dispatcher = createAgentLoopCoreEventDispatcher({
      eventStream,
      shouldStreamTool: (name) => name !== 'hidden_tool'
    });
    const call = createCall({
      name: 'hidden_tool'
    });

    dispatcher.emitEvent({
      type: 'tool_call',
      call
    });
    dispatcher.emitEvent({
      type: 'tool_params',
      callId: call.id,
      argsDelta: '{}'
    });
    dispatcher.emitEvent({
      type: 'tool_run_end',
      call,
      response: 'hidden response',
      seconds: 0.1
    });

    expect(workflowStreamResponse).not.toHaveBeenCalled();
  });

  it('streams failed tool responses so the client can render them immediately', () => {
    const workflowStreamResponse = vi.fn();
    const eventStream = createAgentLoopCoreEventStream({
      workflowStreamResponse,
      getToolInfo: () => ({ name: 'Search' })
    });
    const dispatcher = createAgentLoopCoreEventDispatcher({ eventStream });
    const call = createCall({ id: 'call_failed' });

    dispatcher.emitEvent({
      type: 'tool_run_end',
      call,
      response: 'upstream unavailable',
      errorMessage: 'upstream unavailable',
      seconds: 0.1
    });

    expect(workflowStreamResponse).toHaveBeenCalledWith({
      id: call.id,
      event: SseResponseEventEnum.toolResponse,
      data: {
        tool: {
          id: call.id,
          toolName: '',
          toolAvatar: '',
          params: '',
          response: 'upstream unavailable'
        }
      }
    });
  });

  it('isolates SSE answer ids by llm_request_start across child responses and plan-only turns', () => {
    const workflowStreamResponse = vi.fn();
    const dispatcher = createAgentLoopCoreEventDispatcher({
      eventStream: createAgentLoopCoreEventStream({
        workflowStreamResponse,
        getToolInfo: () => ({ name: 'Search' })
      })
    });

    dispatcher.emitEvent({ type: 'llm_request_start', requestIndex: 0, modelName: 'GPT-4' });
    dispatcher.emitEvent({ type: 'reasoning_delta', text: 'first thinking' });
    dispatcher.emitEvent({ type: 'answer_delta', text: 'first answer' });
    dispatcher.emitEvent({
      type: 'tool_run_end',
      call: createCall({ id: 'call_child' }),
      response: 'child result',
      seconds: 0.1,
      assistantResponses: [{ text: { content: 'child answer' } }]
    });
    dispatcher.emitEvent({ type: 'answer_delta', text: 'same request tail' });

    // 空请求与 plan_operation 不产生空白 answer 块
    dispatcher.emitEvent({ type: 'llm_request_start', requestIndex: 1, modelName: 'GPT-4' });
    dispatcher.emitEvent({
      type: 'plan_operation',
      operation: 'update_steps',
      success: true,
      message: 'plan updated',
      plan: {
        planId: 'plan_1',
        name: 'Plan',
        steps: [{ id: 'step_1', name: 'Step', status: 'in_progress' }]
      }
    });

    dispatcher.emitEvent({ type: 'llm_request_start', requestIndex: 2, modelName: 'GPT-4' });
    dispatcher.emitEvent({ type: 'reasoning_delta', text: 'second thinking' });
    dispatcher.emitEvent({ type: 'answer_delta', text: 'second answer' });

    const ids = workflowStreamResponse.mock.calls
      .map(([e]) => e)
      .filter((e) => e.event === SseResponseEventEnum.answer)
      .map((e) => e.id as string);

    expect(ids).toEqual([ids[0], ids[0], ids[0], ids[3], ids[3]]);
    expect(ids[0]).toMatch(/^answer-/);
    expect(ids[3]).toMatch(/^answer-/);
    expect(ids[3]).not.toBe(ids[0]);
  });

  it('streams a complete plan only for successful plan operations', () => {
    const workflowStreamResponse = vi.fn();
    const eventStream = createAgentLoopCoreEventStream({
      workflowStreamResponse,
      getToolInfo: () => ({ name: 'Search' })
    });
    const dispatcher = createAgentLoopCoreEventDispatcher({ eventStream });
    const plan = {
      planId: 'plan_1',
      name: 'Implementation plan',
      description: null,
      steps: [{ id: 'step_1', name: 'Implement event merge', status: 'in_progress' as const }]
    };

    dispatcher.emitEvent({
      type: 'plan_operation',
      operation: 'set_plan',
      success: true,
      message: 'plan created',
      plan
    });
    dispatcher.emitEvent({
      type: 'plan_operation',
      operation: 'update_steps',
      success: false,
      message: 'plan update failed'
    });

    expect(workflowStreamResponse).toHaveBeenCalledTimes(1);
    expect(workflowStreamResponse).toHaveBeenCalledWith({
      id: 'plan_1',
      event: SseResponseEventEnum.plan,
      data: { plan }
    });
  });
});
