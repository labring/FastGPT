import { describe, expect, it, vi } from 'vitest';
import type { AgentPlanType } from '@fastgpt/global/core/ai/agent/type';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { createAgentLoopCoreEventStream } from '@fastgpt/service/core/workflow/dispatch/ai/agentLoopCore/adapter/eventStream';
import {
  createTestRuntimeControl,
  createTestWorkflowFileContext,
  runWithTestWorkflowContext
} from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';

const createPlan = (planId: string): AgentPlanType => ({
  planId,
  name: `Plan ${planId}`,
  steps: [{ id: `s_${planId}`, name: 'Step', status: 'in_progress' }]
});

const createCall = (overrides: Record<string, any> = {}) =>
  ({
    id: 'call_search',
    type: 'function',
    function: {
      name: 'search',
      arguments: '{"q":"FastGPT"}'
    },
    ...overrides
  }) as any;

describe('createAgentLoopCoreEventStream', () => {
  it('streams answer, reasoning, tool and plan workflow SSE events', () => {
    const workflowStreamResponse = vi.fn();
    const stream = createAgentLoopCoreEventStream({
      workflowStreamResponse,
      streamAnswer: true,
      streamReasoning: true,
      getToolInfo: () => ({
        name: 'Search',
        avatar: 'tool-avatar'
      })
    });

    stream.streamReasoning('reasoning');
    stream.streamAnswer('answer');
    stream.streamToolCall(createCall());
    stream.streamToolParams({
      callId: 'call_search',
      argsDelta: '"q"'
    });
    stream.streamToolResponse({
      toolCallId: 'call_search',
      response: 'tool response'
    });
    const plan1 = createPlan('plan_1');
    stream.streamPlan(plan1);
    stream.streamFlowNodeStatus({
      status: 'running',
      name: 'GPT-4'
    });

    expect(workflowStreamResponse).toHaveBeenCalledTimes(7);
    expect(workflowStreamResponse).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        event: SseResponseEventEnum.answer,
        data: expect.objectContaining({
          choices: [
            expect.objectContaining({
              delta: expect.objectContaining({
                reasoning_content: 'reasoning'
              })
            })
          ]
        })
      })
    );
    expect(workflowStreamResponse).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        event: SseResponseEventEnum.answer,
        data: expect.objectContaining({
          choices: [
            expect.objectContaining({
              delta: expect.objectContaining({
                content: 'answer'
              })
            })
          ]
        })
      })
    );
    expect(workflowStreamResponse).toHaveBeenNthCalledWith(3, {
      id: 'call_search',
      event: SseResponseEventEnum.toolCall,
      data: {
        tool: {
          id: 'call_search',
          toolName: 'Search',
          toolAvatar: 'tool-avatar',
          functionName: 'search',
          params: '{"q":"FastGPT"}'
        }
      }
    });
    expect(workflowStreamResponse).toHaveBeenNthCalledWith(4, {
      id: 'call_search',
      event: SseResponseEventEnum.toolParams,
      data: {
        tool: {
          id: 'call_search',
          toolName: '',
          toolAvatar: '',
          params: '"q"'
        }
      }
    });
    expect(workflowStreamResponse).toHaveBeenNthCalledWith(5, {
      id: 'call_search',
      event: SseResponseEventEnum.toolResponse,
      data: {
        tool: {
          id: 'call_search',
          toolName: '',
          toolAvatar: '',
          params: '',
          response: 'tool response'
        }
      }
    });
    expect(workflowStreamResponse).toHaveBeenNthCalledWith(6, {
      id: 'plan_1',
      event: SseResponseEventEnum.plan,
      data: {
        plan: plan1
      }
    });
    expect(workflowStreamResponse).toHaveBeenNthCalledWith(7, {
      event: SseResponseEventEnum.flowNodeStatus,
      data: {
        status: 'running',
        name: 'GPT-4'
      }
    });
  });

  it('respects disabled stream channels', () => {
    const workflowStreamResponse = vi.fn();
    const disabled = createAgentLoopCoreEventStream({
      workflowStreamResponse,
      streamAnswer: false,
      streamReasoning: false,
      getToolInfo: () => ({
        name: 'Search'
      })
    });

    disabled.streamReasoning('reasoning');
    disabled.streamAnswer('answer');
    disabled.streamToolCall(createCall());
    disabled.streamToolParams({
      callId: 'call_search',
      argsDelta: '{}'
    });
    disabled.streamToolResponse({
      toolCallId: 'call_search',
      response: 'response'
    });
    disabled.streamPlan(createPlan('plan_1'));

    expect(workflowStreamResponse).not.toHaveBeenCalled();
  });

  it('streams complete tool responses beyond 10000 characters', () => {
    const workflowStreamResponse = vi.fn();
    const response = `${'a'.repeat(6000)}important middle content${'z'.repeat(6000)}`;
    const stream = createAgentLoopCoreEventStream({
      workflowStreamResponse,
      getToolInfo: () => undefined
    });
    stream.streamToolCall(createCall());
    stream.streamToolResponse({
      toolCallId: 'call_search',
      response
    });

    expect(workflowStreamResponse).toHaveBeenCalledTimes(1);
    expect(workflowStreamResponse.mock.calls[0][0].data.tool.response).toBe(response);
  });

  it('does not infer displayOnly from ALS isToolCall and forwards subAgentRef on toolResponse', async () => {
    const workflowStreamResponse = vi.fn();
    const stream = createAgentLoopCoreEventStream({
      workflowStreamResponse,
      getToolInfo: () => ({ name: 'SubAgent', avatar: '' })
    });

    const subAgentRef = {
      subSessionId: '68ad85a7463006c963799a05',
      runSeq: 1,
      status: 'completed' as const
    };

    await runWithTestWorkflowContext(
      {
        checkIsStopping: () => false,
        mcpClientMemory: {},
        fileContext: await createTestWorkflowFileContext(),
        runtimeControl: createTestRuntimeControl({ isToolCall: true })
      },
      () => {
        stream.streamToolCall(createCall());
        stream.streamToolResponse({
          toolCallId: 'call_search',
          response: 'sub result',
          subAgentRef
        });
      }
    );

    expect(workflowStreamResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        event: SseResponseEventEnum.toolCall,
        data: expect.not.objectContaining({ displayOnly: true })
      })
    );
    expect(workflowStreamResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        event: SseResponseEventEnum.toolResponse,
        data: expect.objectContaining({
          tool: expect.objectContaining({
            id: 'call_search',
            response: 'sub result',
            subAgentRef
          })
        })
      })
    );
  });

  it('uses planId as stream id and isolates fallback ids across instances when planId is empty', () => {
    const mk = () => {
      const spy = vi.fn();
      return {
        spy,
        stream: createAgentLoopCoreEventStream({
          workflowStreamResponse: spy,
          getToolInfo: () => undefined
        })
      };
    };
    const a = mk();
    const b = mk();

    a.stream.streamPlan(createPlan('plan_1'));
    a.stream.streamPlan(createPlan('plan_2'));
    a.stream.streamPlan(createPlan(''));
    b.stream.streamPlan(createPlan(''));

    expect(a.spy.mock.calls.map(([e]) => e.id)).toEqual([
      'plan_1',
      'plan_2',
      expect.stringMatching(/^plan-/)
    ]);
    const fallbackA = a.spy.mock.calls[2][0].id;
    const fallbackB = b.spy.mock.calls[0][0].id;
    expect(fallbackB).toMatch(/^plan-/);
    expect(fallbackA).not.toBe(fallbackB);
  });
});
