import { createAgentLoopCoreToolRuntime } from '@fastgpt/service/core/workflow/dispatch/ai/agentLoopCore/application/runtime/toolRuntime';
import { createAgentLoopCoreWorkflowToolRunner } from '@fastgpt/service/core/workflow/dispatch/ai/agentLoopCore/application/runtime/workflowToolRunner';
import { createAgentLoopCoreAssistantEventCollector } from '@fastgpt/service/core/workflow/dispatch/ai/agentLoopCore/adapter/assistantResponses/eventCollector';
import { createAgentLoopCoreEventStream } from '@fastgpt/service/core/workflow/dispatch/ai/agentLoopCore/adapter/eventStream/createEventStream';
import { createAgentLoopCoreEventDispatcher } from '@fastgpt/service/core/workflow/dispatch/ai/agentLoopCore/adapter/eventStream/eventDispatcher';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { describe, expect, it, vi } from 'vitest';
import * as modelInput from '@fastgpt/service/core/plugin/moderation/modelInput';
import { MODERATION_BLOCKED_REPLACE_TEXT } from '@fastgpt/global/core/plugin/moderation/constants';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import { chats2GPTMessages } from '@fastgpt/global/core/chat/adapt';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { ChatCompletionMessageToolCall } from '@fastgpt/global/core/ai/llm/type';
import { STOPPED_TOOL_RESPONSE_TEXT } from '@fastgpt/service/common/system/abort';
import {
  createTestWorkflowFileContext,
  runWithTestWorkflowContext
} from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';

const createCall = (overrides: Record<string, any> = {}) =>
  ({
    id: 'call_search',
    type: 'function',
    function: {
      name: 'search',
      arguments: '{}'
    },
    ...overrides
  }) as any;

describe('createAgentLoopCoreToolRuntime', () => {
  it('adapts a core tool provider into agent-loop runtime tool fields', async () => {
    const onToolResult = vi.fn();
    const provider = {
      buildRuntimeTools: () => [
        {
          type: 'function',
          function: {
            name: 'search',
            description: 'Search',
            parameters: {
              type: 'object',
              properties: {}
            }
          }
        }
      ],
      getToolInfo: vi.fn(),
      executeTool: vi.fn().mockResolvedValue({
        response: 'tool result',
        usages: [{ moduleName: 'tool', totalPoints: 1 }],
        stop: true
      })
    };

    const runtime = createAgentLoopCoreToolRuntime({
      toolProvider: provider,
      batchToolSize: 3,
      onToolResult
    });

    expect(runtime.toolCatalog).toEqual({
      runtimeTools: [
        expect.objectContaining({
          function: expect.objectContaining({
            name: 'search'
          })
        })
      ],
      batchToolSize: 3
    });
    await expect(
      runtime.executeTool({
        call: createCall(),
        messages: [{ role: 'user', content: 'hello' }]
      })
    ).resolves.toEqual({
      response: 'tool result',
      assistantMessages: [],
      usages: [{ moduleName: 'tool', totalPoints: 1 }],
      interactive: undefined,
      stop: true,
      errorMessage: undefined,
      metadata: undefined
    });
    expect(provider.executeTool).toHaveBeenCalledWith({
      call: expect.objectContaining({
        id: 'call_search'
      }),
      messages: [{ role: 'user', content: 'hello' }]
    });
    expect(onToolResult).toHaveBeenCalledWith({
      callId: 'call_search',
      result: {
        response: 'tool result',
        usages: [{ moduleName: 'tool', totalPoints: 1 }],
        stop: true
      }
    });
    expect(runtime.executeInteractiveTool).toBeUndefined();
  });

  it('adapts optional interactive tool execution', async () => {
    const onToolResult = vi.fn();
    const provider = {
      buildRuntimeTools: () => [],
      getToolInfo: vi.fn(),
      executeTool: vi.fn(),
      executeInteractiveTool: vi.fn().mockResolvedValue({
        response: 'interactive result',
        usages: [undefined, { moduleName: 'tool', totalPoints: 2 }],
        interactive: {
          type: 'userInput'
        }
      })
    };
    const runtime = createAgentLoopCoreToolRuntime({
      toolProvider: provider as any,
      onToolResult,
      normalizeInteractiveUsages: (usages = []) => usages.filter(Boolean) as any
    });

    await expect(
      runtime.executeInteractiveTool?.({
        call: createCall(),
        toolCallId: 'call_search'
      } as any)
    ).resolves.toEqual({
      response: 'interactive result',
      assistantMessages: [],
      usages: [{ moduleName: 'tool', totalPoints: 2 }],
      interactive: {
        type: 'userInput'
      },
      stop: false,
      errorMessage: undefined,
      metadata: undefined
    });
    expect(onToolResult).toHaveBeenCalledWith({
      callId: 'call_search',
      result: expect.objectContaining({ response: 'interactive result' })
    });
  });
  it.each(['ordinary', 'interactive'])(
    'removes blocked image content for %s results before collection',
    async (entry) => {
      const spy = vi
        .spyOn(modelInput, 'checkToolResultModeration')
        .mockResolvedValue(MODERATION_BLOCKED_REPLACE_TEXT);
      const onToolResult = vi.fn();
      const makeResult = () => ({
        response: 'blocked text',
        subAgentRef: {
          subSessionId: '507f1f77bcf86cd799439015',
          runSeq: 1,
          status: 'completed' as const
        },
        formatModelResponse: (text: string) =>
          `<subagent_result agent_id="507f1f77bcf86cd799439015" status="completed" run_seq="1">\n${text}\n</subagent_result>`,
        content: [
          {
            type: 'image_url',
            image_url: {
              url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aN8AAAAASUVORK5CYII='
            }
          }
        ]
      });
      const runtime = createAgentLoopCoreToolRuntime({
        toolProvider: {
          buildRuntimeTools: () => [],
          getToolInfo: vi.fn(),
          executeTool: vi.fn(async () => makeResult()),
          executeInteractiveTool: vi.fn(async () => makeResult())
        } as any,
        onToolResult
      });
      const result =
        entry === 'ordinary'
          ? await runtime.executeTool({ call: createCall(), messages: [] })
          : await runtime.executeInteractiveTool?.({
              call: createCall(),
              toolCallId: 'call_search'
            } as any);
      expect(result?.response).toBe(MODERATION_BLOCKED_REPLACE_TEXT);
      expect(result?.content).toBeUndefined();
      expect(result?.subAgentRef).toBeUndefined();
      expect(result?.formatModelResponse).toBeUndefined();
      expect(onToolResult.mock.calls[0][0].result.content).toBeUndefined();
      expect(onToolResult.mock.calls[0][0].result.subAgentRef).toBeUndefined();
      expect(onToolResult.mock.calls[0][0].result.formatModelResponse).toBeUndefined();
      spy.mockRestore();
    }
  );

  it('preserves displayOnly partial assistantResponses while recording STOPPED_TOOL_RESPONSE_TEXT in parent tool history on stop', async () => {
    const moderationSpy = vi.spyOn(modelInput, 'checkToolResultModeration');
    const stopController = new AbortController();
    stopController.abort(new Error('Chat stopped'));

    const toolRunner = createAgentLoopCoreWorkflowToolRunner({
      runtimeNodes: [
        {
          nodeId: 'stream-plugin',
          name: 'Streaming Plugin',
          flowNodeType: FlowNodeTypeEnum.tool,
          inputs: [],
          outputs: []
        }
      ],
      runtimeEdges: [],
      getToolInfo: () => ({
        type: 'user',
        name: 'stream_plugin',
        rawData: { nodeId: 'stream-plugin' }
      }),
      runWorkflowTool: vi.fn().mockResolvedValue({
        flowResponses: [],
        flowUsages: [],
        assistantResponses: [{ text: { content: '已输出的部分流式正文' } }],
        toolResponses: undefined
      })
    });

    const runtime = createAgentLoopCoreToolRuntime({
      toolProvider: {
        buildRuntimeTools: () => [],
        getToolInfo: () => undefined,
        executeTool: toolRunner.runTool
      }
    });

    const call: ChatCompletionMessageToolCall = {
      id: 'call_stream_plugin',
      type: 'function',
      function: { name: 'stream_plugin', arguments: '{}' }
    };
    const fileContext = await createTestWorkflowFileContext();
    const toolResult = await runWithTestWorkflowContext(
      {
        checkIsStopping: () => true,
        stopSignal: stopController.signal,
        mcpClientMemory: {},
        fileContext
      },
      () => runtime.executeTool({ call, messages: [] })
    );

    expect(moderationSpy).not.toHaveBeenCalled();
    expect(toolResult.response).toBe(STOPPED_TOOL_RESPONSE_TEXT);
    expect(toolResult.assistantResponses).toEqual([{ text: { content: '已输出的部分流式正文' } }]);

    const collector = createAgentLoopCoreAssistantEventCollector();
    collector.emitEvent({
      type: 'llm_request_end',
      requestId: 'req-1',
      requestIndex: 1,
      modelName: 'Model',
      finishReason: 'tool_calls',
      toolCalls: [call],
      seconds: 0
    });
    collector.emitEvent({
      type: 'tool_run_end',
      call,
      response: toolResult.response,
      content: toolResult.content,
      assistantResponses: toolResult.assistantResponses,
      seconds: 0
    });

    expect(collector.assistantResponses).toContainEqual(
      expect.objectContaining({
        text: { content: '已输出的部分流式正文' },
        displayOnly: true
      })
    );

    const nextTurnMessages = chats2GPTMessages({
      messages: [{ obj: ChatRoleEnum.AI, value: collector.assistantResponses }],
      reserveId: false,
      reserveTool: true
    });
    expect(nextTurnMessages).toContainEqual(
      expect.objectContaining({
        role: 'tool',
        tool_call_id: 'call_stream_plugin',
        content: STOPPED_TOOL_RESPONSE_TEXT
      })
    );
    moderationSpy.mockRestore();
  });

  it('forwards opaque subAgentRef via tool result and validates it on collector and dispatcher boundaries', async () => {
    const streamEvents: any[] = [];
    const subAgentRef = {
      subSessionId: '507f1f77bcf86cd799439015',
      runSeq: 1,
      status: 'completed' as const
    };
    const runtime = createAgentLoopCoreToolRuntime({
      toolProvider: {
        buildRuntimeTools: () => [],
        getToolInfo: () => undefined,
        executeTool: async () => ({ response: 'sub output', subAgentRef })
      }
    });

    const call = createCall({ id: 'call_sub_1' });
    const loopResult = await runtime.executeTool({ call, messages: [] });
    expect(loopResult.subAgentRef).toEqual(subAgentRef);

    const collector = createAgentLoopCoreAssistantEventCollector();
    const dispatcher = createAgentLoopCoreEventDispatcher({
      eventStream: createAgentLoopCoreEventStream({
        workflowStreamResponse: (ev) => streamEvents.push(ev),
        getToolInfo: () => ({ name: 'SubAgent', avatar: '' })
      })
    });
    const endEvent = {
      type: 'tool_run_end' as const,
      call,
      response: 'sub output',
      subAgentRef: loopResult.subAgentRef,
      seconds: 0
    };
    collector.emitEvent(endEvent);
    dispatcher.emitEvent(endEvent);
    // Malformed opaque subAgentRef is ignored safely by SubAgentToolRefSchema.safeParse
    collector.emitEvent({
      type: 'tool_run_end',
      call: createCall({ id: 'call_bad_ref' }),
      response: 'bad',
      subAgentRef: { invalid: true },
      seconds: 0
    });

    expect(collector.assistantResponses[0]?.tools?.[0]?.subAgentRef).toEqual(subAgentRef);
    expect(collector.assistantResponses[0]?.tools?.[1]?.subAgentRef).toBeUndefined();
    expect(streamEvents).toContainEqual(
      expect.objectContaining({
        event: SseResponseEventEnum.toolResponse,
        data: expect.objectContaining({
          tool: expect.objectContaining({ id: 'call_sub_1', subAgentRef })
        })
      })
    );
  });
});
