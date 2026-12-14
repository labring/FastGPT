import {
  createDefaultInstanceConfig,
  getTestInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import { ChatCompletionRequestMessageRoleEnum } from '@fastgpt/global/core/ai/constants';
import type { ChatCompletionMessageParam } from '@fastgpt/global/core/ai/llm/type';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import {
  getWorkflowContext,
  isInsideToolCall
} from '@fastgpt/service/core/workflow/dispatch/context';
import { SANDBOX_SHELL_TOOL_NAME } from '@fastgpt/global/core/ai/sandbox/tools';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { AgentUsageModuleName } from '@fastgpt/service/core/ai/llm/agentLoop/interface';
import { createToolSchema } from '@fastgpt/service/core/workflow/dispatch/ai/toolcall/hooks/useToolCatalog';
import { runToolCall as runToolCallWithoutContext } from '@fastgpt/service/core/workflow/dispatch/ai/toolcall/toolCall';
import {
  runWithTestWorkflowContext as runWithContext,
  runTestWorkflowDispatch,
  captureTestWorkflowContext,
  getCapturedTestWorkflowContext
} from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';
import {
  createNodeSummary,
  createWorkflowRuntimeSummary
} from '@fastgpt/service/core/workflow/dispatch/utils/summary';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { dispatchWorkflowReadFilesMock, getSandboxToolInfoMock, runAgentLoopMock, runWorkflowMock } =
  vi.hoisted(() => ({
    dispatchWorkflowReadFilesMock: vi.fn(),
    getSandboxToolInfoMock: vi.fn(),
    runAgentLoopMock: vi.fn(),
    runWorkflowMock: vi.fn()
  }));

vi.mock('@fastgpt/service/core/ai/sandbox/application/toolCall', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@fastgpt/service/core/ai/sandbox/application/toolCall')>();

  return { ...original, getSandboxToolInfo: getSandboxToolInfoMock };
});

vi.mock('@fastgpt/service/core/ai/llm/agentLoop/interface', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@fastgpt/service/core/ai/llm/agentLoop/interface')>();

  return {
    ...original,
    runAgentLoop: runAgentLoopMock
  };
});

vi.mock('@fastgpt/service/core/workflow/dispatch', () => ({
  runWorkflow: (props: object) => runWorkflowMock(captureTestWorkflowContext(props))
}));

vi.mock('@fastgpt/service/core/workflow/dispatch/ai/readFiles', () => ({
  dispatchWorkflowReadFiles: dispatchWorkflowReadFilesMock
}));

const createProps = (overrides = {}) =>
  ({
    requestOrigin: 'https://fastgpt.example.com',
    runtimeNodes: [],
    runtimeNodesMap: new Map(),
    runtimeEdges: [],
    stream: false,
    retainDatasetCite: true,
    externalProvider: {},
    workflowStreamResponse: vi.fn(),
    usagePush: vi.fn(),
    nodeSummary: createNodeSummary(),
    node: {
      nodeId: 'toolcall_node',
      flowNodeType: FlowNodeTypeEnum.toolCall
    },
    runningAppInfo: {
      id: 'app_1',
      teamId: 'team_1',
      tmbId: 'tmb_1',
      name: 'App'
    },
    runningUserInfo: {
      username: 'user',
      teamName: 'team',
      memberName: 'member',
      contact: '',
      teamId: 'team_1',
      tmbId: 'tmb_1'
    },
    uid: 'user_1',
    chatId: 'chat_1',
    chatConfig: {},
    params: {
      temperature: 0,
      maxToken: 1000,
      aiChatVision: false,
      aiChatTopP: 0.7,
      aiChatStopSign: '<END>',
      aiChatResponseFormat: 'json_schema',
      aiChatJsonSchema: '{"name":"tool_call","schema":{"type":"object"}}',
      aiChatReasoning: true,
      aiChatReasoningEffort: 'none',
      isResponseAnswerText: true,
      useAgentSandbox: false
    },
    messages: [
      {
        role: ChatCompletionRequestMessageRoleEnum.User,
        content: 'hello'
      }
    ],
    toolNodes: [],
    toolModel: {
      modelId: '68ad85a7463006c963799a44',
      model: 'gpt-4',
      name: 'GPT-4',
      config: {}
    },
    currentInputFiles: [],
    ...overrides
  }) as any;

const runToolCall: typeof runToolCallWithoutContext = (props) =>
  runWithContext(
    {
      checkIsStopping: () => false,
      mcpClientMemory: {},
      fileContext: {
        limits: { maxFileAmount: 20, maxBytesPerFile: 1024 }
      } as any
    },
    () => runTestWorkflowDispatch(props, { dispatch: runToolCallWithoutContext })
  );

const createLoopResult = ({
  usages = [
    {
      moduleName: AgentUsageModuleName.agentCall,
      inputTokens: 10,
      outputTokens: 5,
      totalPoints: 1
    }
  ]
} = {}) => ({
  status: 'done' as const,
  usages,
  usage: {
    inputTokens: 10,
    outputTokens: 5,
    llmTotalPoints: 1
  },
  completeMessages: [
    {
      role: ChatCompletionRequestMessageRoleEnum.User,
      content: 'hello'
    },
    {
      role: ChatCompletionRequestMessageRoleEnum.Assistant,
      content: 'answer'
    }
  ],
  assistantMessages: [
    {
      role: ChatCompletionRequestMessageRoleEnum.Assistant,
      content: 'answer'
    }
  ],
  finishReason: 'stop',
  error: undefined,
  requestIds: ['req_main']
});

describe('createToolSchema', () => {
  it('uses node intro as the function description', () => {
    const tool = createToolSchema({
      nodeId: 'search',
      name: 'Search',
      intro: 'Search data',
      flowNodeType: FlowNodeTypeEnum.tool,
      inputs: []
    });

    expect(tool).toMatchObject({
      type: 'function',
      function: {
        name: 'search',
        description: 'Search: Search data'
      }
    });
  });
});

describe('runToolCall compression node responses', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    global.systemInstanceConfig = createDefaultInstanceConfig();
    getSandboxToolInfoMock.mockImplementation((name: string) => {
      if (name !== SANDBOX_SHELL_TOOL_NAME) return undefined;

      return {
        name: 'Run shell',
        avatar: 'sandbox-avatar'
      };
    });
    runWorkflowMock.mockResolvedValue({
      toolResponse: {
        result: 'search result'
      },
      assistantResponses: [],
      flowUsages: [],
      flatNodeResponses: [
        {
          id: 'search',
          nodeId: 'search',
          moduleType: FlowNodeTypeEnum.tool,
          moduleName: 'Search'
        }
      ],
      workflowRuntimeSummary: { hasToolStop: false, runningTime: 0 },
      workflowInteractiveResponse: undefined
    });
  });

  afterEach(() => {
    global.systemInstanceConfig = createDefaultInstanceConfig();
  });

  it('从 WorkflowContext 向通用 AgentLoop 传入同一个停止检查', async () => {
    let stopping = false;
    const checkIsStopping = () => stopping;
    const props = createProps();
    runAgentLoopMock.mockResolvedValue(createLoopResult());

    await runWithContext(
      {
        checkIsStopping,
        mcpClientMemory: {},
        fileContext: { limits: { maxFileAmount: 20, maxBytesPerFile: 1024 } } as any
      },
      () => runToolCallWithoutContext(props)
    );

    const runtime = runAgentLoopMock.mock.calls[0][0].runtime;
    expect(runtime.checkIsStopping).toBe(checkIsStopping);
    expect(runtime.checkIsStopping()).toBe(false);
    stopping = true;
    expect(runtime.checkIsStopping()).toBe(true);
    expect(props).not.toHaveProperty('checkIsStopping');
  });

  it.each([true, false])(
    'filters inherited tools from the attached runtime (dataset: %s)',
    async (hasDataset) => {
      runAgentLoopMock.mockResolvedValue(createLoopResult());
      const names = [
        'weather_node',
        'dataset_search',
        'read_files',
        'update_plan',
        'sandbox_shell',
        'other_node'
      ];
      const calls = names.map((name) => ({
        id: name,
        type: 'function' as const,
        function: { name, arguments: '{}' }
      }));
      const history: ChatCompletionMessageParam[] = [
        { role: 'assistant', tool_calls: calls },
        ...calls.map(({ id }) => ({ role: 'tool' as const, tool_call_id: id, content: id })),
        { role: 'user', content: 'Continue' }
      ];

      const toolNodes = [
        { nodeId: 'weather_node', flowNodeType: FlowNodeTypeEnum.pluginModule },
        ...(hasDataset
          ? [{ nodeId: 'dataset_node', flowNodeType: FlowNodeTypeEnum.datasetSearchNode }]
          : [])
      ].map((node) => ({ ...node, name: node.nodeId, inputs: [] }));
      await runToolCall(createProps({ messages: history, toolNodes }));

      const [{ input, runtime }] = runAgentLoopMock.mock.calls[0];
      const allowed = ['weather_node', ...(hasDataset ? ['dataset_search'] : []), 'read_files'];
      expect(runtime.systemTools.datasetSearch?.enabled ?? false).toBe(hasDataset);
      expect(input.messages).toMatchObject([
        { role: 'assistant', tool_calls: calls.filter(({ id }) => allowed.includes(id)) },
        ...allowed.map((id) => ({ role: 'tool', tool_call_id: id })),
        { role: 'user', content: 'Continue' }
      ]);
    }
  );

  it('passes the extracted system prompt separately from conversation messages', async () => {
    runAgentLoopMock.mockResolvedValue(createLoopResult());

    await runToolCall(
      createProps({
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.System,
            content: 'custom system prompt'
          },
          {
            role: ChatCompletionRequestMessageRoleEnum.System,
            content: [{ type: 'text', text: 'array system prompt' }]
          },
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: 'hello'
          }
        ]
      })
    );

    expect(runAgentLoopMock.mock.calls[0][0].input).toEqual(
      expect.objectContaining({
        systemPrompt: 'custom system prompt\n\narray system prompt',
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: 'hello'
          }
        ]
      })
    );
  });

  it('persists original child responses through tool_run_end', async () => {
    runAgentLoopMock.mockImplementation(async (options) => {
      const call = {
        id: 'call_child',
        type: 'function' as const,
        function: { name: 'nested_search', arguments: '{"query":"FastGPT"}' }
      };
      options.runtime.emitEvent({ type: 'tool_call', call });
      options.runtime.emitEvent({
        type: 'tool_run_end',
        call,
        response: 'child result',
        seconds: 0.1,
        assistantResponses: [
          { text: { content: 'child answer' } },
          {
            id: 'call_child_nested',
            tools: [
              {
                id: 'call_child_nested',
                toolName: 'Nested search',
                toolAvatar: '',
                functionName: 'nested_search',
                params: '{}',
                response: 'nested result'
              }
            ]
          }
        ]
      });
      return createLoopResult({ usages: [] });
    });

    const result = await runToolCall(createProps());

    expect(result.assistantResponses).toEqual([
      expect.objectContaining({
        tools: [expect.objectContaining({ id: 'call_child', response: 'child result' })]
      }),
      expect.objectContaining({ text: { content: 'child answer' } }),
      expect.objectContaining({
        tools: [expect.objectContaining({ id: 'call_child_nested', response: 'nested result' })]
      })
    ]);
  });

  it('does not synthesize tool cards from assistant messages', async () => {
    runAgentLoopMock.mockImplementation(async (options) => {
      options.runtime.emitEvent({
        type: 'llm_request_end',
        requestIndex: 0,
        modelName: 'GPT-4',
        requestId: 'req_main',
        finishReason: 'stop',
        answerText: 'before child workflowfinal answer',
        seconds: 0.1
      });
      return {
        ...createLoopResult({ usages: [] }),
        assistantMessages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.Tool,
            tool_call_id: 'call_child',
            content: 'child result'
          }
        ]
      };
    });

    const result = await runToolCall(createProps());

    expect(result.assistantResponses).toEqual([
      expect.objectContaining({
        text: { content: 'before child workflowfinal answer' }
      })
    ]);
    expect(result.assistantResponses).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          tools: [expect.objectContaining({ id: 'call_child', toolName: '' })]
        })
      ])
    );
  });

  it('streams child workflow output and persists its direct and nested tool messages', async () => {
    const workflowStreamResponse = vi.fn();
    const childAssistantResponses = [
      { text: { content: 'direct child answer' } },
      {
        tools: [
          {
            id: 'call_nested',
            toolName: 'Nested search',
            toolAvatar: 'nested-avatar',
            functionName: 'nested_search',
            params: '{"q":"nested"}',
            response: 'nested result'
          }
        ]
      }
    ];

    runWorkflowMock.mockImplementation(async () => {
      const { workflowStreamResponse } = getWorkflowContext();
      workflowStreamResponse?.({ event: SseResponseEventEnum.answer, data: 'child answer delta' });
      return {
        toolResponse: { result: 'child tool result' },
        assistantResponses: childAssistantResponses,
        flowUsages: [],
        flatNodeResponses: [],
        workflowRuntimeSummary: { hasToolStop: false, runningTime: 0 },
        workflowInteractiveResponse: undefined
      };
    });
    runAgentLoopMock.mockImplementation(async (options) => {
      const call = {
        id: 'call_child',
        type: 'function',
        function: { name: 'search', arguments: '{"q":"FastGPT"}' }
      };
      const childResult = await options.runtime.executeTool({ call, messages: [] });
      options.runtime.emitEvent({
        type: 'tool_run_end',
        call,
        response: childResult.response,
        seconds: 0.1,
        assistantMessages: childResult.assistantMessages,
        assistantResponses: childResult.assistantResponses
      });

      return {
        ...createLoopResult({ usages: [] }),
        assistantMessages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.Assistant,
            content: '',
            tool_calls: [call]
          },
          {
            role: ChatCompletionRequestMessageRoleEnum.Tool,
            tool_call_id: call.id,
            content: childResult.response
          },
          ...childResult.assistantMessages
        ]
      };
    });

    const result = await runToolCall(
      createProps({
        stream: true,
        workflowStreamResponse,
        toolNodes: [
          {
            nodeId: 'search',
            name: 'Search',
            flowNodeType: FlowNodeTypeEnum.tool,
            inputs: []
          }
        ]
      })
    );

    expect(runWorkflowMock).toHaveBeenCalledWith(
      expect.objectContaining({
        stream: true
      })
    );
    expect(
      isInsideToolCall(
        getCapturedTestWorkflowContext(runWorkflowMock.mock.calls[0][0]).runtimeControl
      )
    ).toBe(true);
    expect(workflowStreamResponse).toHaveBeenCalledWith({
      event: 'answer',
      data: 'child answer delta'
    });
    expect(workflowStreamResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'call_child',
        event: 'toolResponse'
      })
    );
    expect(result.assistantResponses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: { content: 'direct child answer' } }),
        expect.objectContaining({
          tools: [expect.objectContaining({ id: 'call_nested', response: 'nested result' })]
        })
      ])
    );
  });

  it('keeps partial responses when a child workflow pauses', async () => {
    const childInterrupts = [
      {
        interruptId: 'int_search',
        scopePath: 'root/toolcall_node/call_child',
        rootEntryNodeId: 'toolcall_node',
        sourceNodeId: 'search',
        priority: 1 as const,
        prompt: {
          type: 'userSelect' as const,
          params: { description: 'Choose', userSelectOptions: [] }
        },
        parentToolCallId: 'call_child'
      }
    ];
    runAgentLoopMock.mockImplementationOnce(async (options) => {
      const call = {
        id: 'call_child',
        type: 'function' as const,
        function: { name: 'search', arguments: '{"q":"FastGPT"}' }
      };
      options.runtime.emitEvent({
        type: 'llm_request_end',
        requestIndex: 0,
        modelName: 'GPT-4',
        requestId: 'req_main',
        finishReason: 'tool_calls',
        answerText: 'before pause',
        toolCalls: [call],
        seconds: 0.1
      });
      options.runtime.emitEvent({ type: 'tool_call', call });
      options.runtime.emitEvent({
        type: 'tool_run_end',
        call,
        response: 'partial child output',
        seconds: 0.1,
        assistantResponses: []
      });
      return {
        ...createLoopResult({ usages: [] }),
        status: 'paused',
        pause: {
          toolCallId: 'call_child',
          interactive: childInterrupts
        }
      };
    });

    const result = await runToolCall(createProps());

    expect(result.pausedToolCallId).toBe('call_child');
    expect(result.toolWorkflowPendingInterrupts).toEqual(childInterrupts);
    expect(result.assistantResponses).toEqual([
      expect.objectContaining({
        text: { content: 'before pause' },
        tools: [expect.objectContaining({ id: 'call_child', response: 'partial child output' })]
      })
    ]);
  });

  it('preserves the order of multiple tool responses from events', async () => {
    runAgentLoopMock.mockImplementationOnce(async (options) => {
      for (const [id, name, response] of [
        ['call_first', 'first_tool', 'first result'],
        ['call_second', 'second_tool', 'second result']
      ] as const) {
        const call = { id, type: 'function' as const, function: { name, arguments: '{}' } };
        options.runtime.emitEvent({ type: 'tool_call', call });
        options.runtime.emitEvent({
          type: 'tool_run_end',
          call,
          response,
          seconds: 0.1
        });
      }
      return createLoopResult({ usages: [] });
    });

    const result = await runToolCall(createProps());
    const tools = result.assistantResponses.flatMap((response) => response.tools ?? []);

    expect(tools.map((tool) => ({ id: tool.id, response: tool.response }))).toEqual([
      { id: 'call_first', response: 'first result' },
      { id: 'call_second', response: 'second result' }
    ]);
  });

  it.each(['unprocessed', 'locally simplified', 'LLM compressed'])(
    'uses the complete %s tool result for chat persistence and SSE',
    async (processing) => {
      const response = `${processing}:${'a'.repeat(6000)}important middle content${'z'.repeat(6000)}`;
      const call = {
        id: 'call_search',
        type: 'function' as const,
        function: { name: 'search', arguments: '{}' }
      };
      runAgentLoopMock.mockImplementationOnce(async (options) => {
        options.runtime.emitEvent({ type: 'tool_call', call });
        options.runtime.emitEvent({
          type: 'tool_run_end',
          call,
          response,
          seconds: 0.1,
          ...(processing === 'LLM compressed'
            ? {
                toolResponseCompress: {
                  response,
                  modelName: 'GPT-4',
                  usage: { moduleName: 'account_usage:tool_response_compress', totalPoints: 0.1 },
                  requestIds: ['req_tool_compress'],
                  seconds: 0.1
                }
              }
            : {})
        });
        return createLoopResult({ usages: [] });
      });
      const props = createProps({
        toolNodes: [
          { nodeId: 'search', name: 'Search', flowNodeType: FlowNodeTypeEnum.tool, inputs: [] }
        ]
      });

      const result = await runToolCall(props);

      expect(result.assistantResponses.flatMap((item) => item.tools ?? [])).toEqual([
        expect.objectContaining({ id: call.id, response })
      ]);
      expect(props.workflowStreamResponse).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'toolResponse',
          id: call.id,
          data: { tool: { id: call.id, toolName: '', toolAvatar: '', params: '', response } }
        })
      );
    }
  );

  it('passes ToolCall LLM params and streams only the final compressed tool response', async () => {
    const contextCompressUsage = {
      moduleName: 'account_usage:compress_llm_messages',
      modelId: '507f1f77bcf86cd799439011',
      inputTokens: 20,
      outputTokens: 4,
      totalPoints: 0.2
    };
    const toolResponseCompressUsage = {
      moduleName: 'account_usage:tool_response_compress',
      modelId: '507f1f77bcf86cd799439011',
      inputTokens: 30,
      outputTokens: 6,
      totalPoints: 0.3
    };

    runAgentLoopMock.mockImplementation(async (options) => {
      const call = {
        id: 'call_search',
        type: 'function',
        function: {
          name: 'search',
          arguments: '{}'
        }
      };

      options.runtime.emitEvent({
        type: 'after_message_compress',
        modelName: 'GPT-4',
        usages: [contextCompressUsage],
        requestIds: ['req_context_compress'],
        seconds: 0.12
      });
      options.runtime.usagePush?.([contextCompressUsage]);
      await options.runtime.executeTool({ call, messages: [] });
      options.runtime.emitEvent({
        type: 'tool_run_end',
        call,
        response: 'compressed tool response',
        seconds: 0.56,
        toolResponseCompress: {
          response: 'compressed tool response',
          modelName: 'GPT-4',
          usage: toolResponseCompressUsage,
          requestIds: ['req_tool_response_compress'],
          seconds: 0.34
        }
      });

      return createLoopResult();
    });
    const workflowStreamResponse = vi.fn();

    const result = await runToolCall(
      createProps({
        workflowStreamResponse,
        toolNodes: [
          {
            nodeId: 'search',
            name: 'Search',
            flowNodeType: FlowNodeTypeEnum.tool,
            avatar: 'tool-avatar',
            intro: 'Search data',
            inputs: []
          }
        ]
      })
    );

    expect(result.requestIds).toEqual(['req_main']);
    expect(runAgentLoopMock).toHaveBeenCalledWith(
      expect.objectContaining({
        runtime: expect.objectContaining({
          systemTools: expect.objectContaining({
            plan: { enabled: false },
            ask: { enabled: false }
          }),
          responseParams: {
            retainDatasetCite: true
          },
          llmParams: expect.objectContaining({
            model: expect.objectContaining({
              modelId: '68ad85a7463006c963799a44',
              model: 'gpt-4'
            }),
            maxTokens: 1000,
            temperature: 0,
            topP: 0.7,
            stop: '<END>',
            reasoningEffort: 'none',
            responseFormat: {
              type: 'json_schema',
              json_schema: '{"name":"tool_call","schema":{"type":"object"}}'
            }
          })
        })
      })
    );
    expect(
      workflowStreamResponse.mock.calls.filter(
        ([event]) => event.event === 'toolResponse' && event.id === 'call_search'
      )
    ).toEqual([
      [
        expect.objectContaining({
          id: 'call_search',
          event: 'toolResponse',
          data: {
            tool: {
              id: 'call_search',
              toolName: '',
              toolAvatar: '',
              params: '',
              response: 'compressed tool response'
            }
          }
        })
      ]
    ]);
  });

  it('transfers each child workflow summary when its tool completes', async () => {
    const props = createProps({
      toolNodes: [
        {
          nodeId: 'search',
          name: 'Search',
          flowNodeType: FlowNodeTypeEnum.tool,
          inputs: []
        }
      ]
    });
    runWorkflowMock.mockResolvedValue({
      toolResponse: { result: 'search result' },
      assistantResponses: [],
      flowUsages: [],
      flatNodeResponses: [],
      workflowRuntimeSummary: {
        ...createWorkflowRuntimeSummary(),
        llmInputTokens: 11,
        llmOutputTokens: 7
      },
      runTimes: 2,
      workflowInteractiveResponse: undefined
    });
    runAgentLoopMock.mockImplementation(async (options) => {
      const call = {
        id: 'call_search',
        type: 'function',
        function: { name: 'search', arguments: '{}' }
      };
      await options.runtime.executeTool({ call, messages: [] });
      options.runtime.emitEvent({
        type: 'tool_run_end',
        call,
        response: 'search result',
        seconds: 0.1
      });
      return createLoopResult({ usages: [] });
    });

    const result = await runToolCall(props);

    expect(props.nodeSummary).toMatchObject({
      llmInputTokens: 11,
      llmOutputTokens: 7
    });
    expect(result.toolRunTimes).toBe(2);
  });

  it('preserves user config failures from the normal core error result', async () => {
    runAgentLoopMock.mockResolvedValue({
      ...createLoopResult({ usages: [] }),
      status: 'error',
      error: new UserConfigError('Invalid API key'),
      finishReason: 'error'
    });

    const result = await runToolCall(createProps());

    expect(result.error).toMatchObject({ name: 'UserConfigError' });
  });

  it('does not publish a generic tool wrapper response', async () => {
    const nodeResponseSink = {
      hasOutput: true,
      publish: vi.fn(async (inputs: any[]) => inputs.map((item) => item.response))
    };
    runAgentLoopMock.mockImplementation(async (options) => {
      options.runtime.emitEvent({
        type: 'tool_run_end',
        call: {
          id: 'call_search',
          type: 'function',
          function: {
            name: 'search',
            arguments: '{"query":"FastGPT"}'
          }
        },
        response: 'tool response',
        seconds: 0.1
      });

      return createLoopResult({ usages: [] });
    });

    await runToolCall(
      createProps({
        nodeResponseSink,
        toolNodes: [
          {
            nodeId: 'search',
            name: 'Search',
            flowNodeType: FlowNodeTypeEnum.tool,
            inputs: []
          }
        ]
      })
    );

    expect(nodeResponseSink.publish).not.toHaveBeenCalled();
  });

  it('only includes parent agent-call usage in ToolCall model totals', async () => {
    runAgentLoopMock.mockResolvedValue(
      createLoopResult({
        usages: [
          {
            moduleName: AgentUsageModuleName.agentCall,
            inputTokens: 10,
            outputTokens: 5,
            cacheReadTokens: 6,
            cacheCreationTokens: 2,
            totalPoints: 1
          },
          {
            moduleName: 'child_tool',
            inputTokens: 30,
            outputTokens: 20,
            cacheReadTokens: 10,
            cacheCreationTokens: 4,
            totalPoints: 4
          }
        ]
      })
    );

    const result = await runToolCall(createProps());

    expect(result.toolCallInputTokens).toBe(10);
    expect(result.toolCallOutputTokens).toBe(5);
    expect(result.cacheReadTokens).toBe(6);
    expect(result.cacheCreationTokens).toBe(2);
    expect(result.toolCallTotalPoints).toBe(1);
  });

  it('executes sandbox as an agent-loop system tool', async () => {
    getTestInstanceConfig().subservice.agentSandbox.enabled = true;
    runAgentLoopMock.mockImplementation(async (options) => {
      expect(options.runtime.systemTools).toEqual(
        expect.objectContaining({
          plan: { enabled: false },
          ask: { enabled: false },
          sandbox: expect.objectContaining({
            enabled: true
          })
        })
      );
      expect(options.runtime.lang).toBe('zh-CN');
      expect(options.runtime.systemTools.sandbox).not.toHaveProperty('lang');
      expect(
        options.runtime.toolCatalog.runtimeTools.map((tool: any) => tool.function.name)
      ).toEqual([]);

      options.runtime.emitEvent({
        type: 'tool_run_end',
        call: {
          id: 'call_sandbox',
          type: 'function',
          function: {
            name: SANDBOX_SHELL_TOOL_NAME,
            arguments: '{"command":"pwd"}'
          }
        },
        response: 'sandbox output',
        usages: [],
        seconds: 0.5
      });

      return createLoopResult();
    });

    const result = await runToolCall(
      createProps({
        params: {
          ...createProps().params,
          useAgentSandbox: true
        },
        lang: 'zh-CN',
        sandboxClient: {} as any
      })
    );

    // 内置工具不运行工作流，不消耗队列预算。
    expect(result.toolRunTimes).toBe(0);
  });

  it('passes known and dynamically generated URLs directly to read_files', async () => {
    dispatchWorkflowReadFilesMock.mockResolvedValue({
      response: JSON.stringify([
        {
          name: 'known.pdf',
          content: 'known content'
        },
        {
          name: 'https://files/missing.pdf',
          content: '',
          error: 'Load file error'
        }
      ]),
      usages: [],
      nodeResponse: {
        moduleType: FlowNodeTypeEnum.readFiles,
        moduleName: 'File parse',
        readFiles: [
          { name: 'known.pdf', url: 'https://files/known.pdf' },
          { name: 'https://files/missing.pdf', url: 'https://files/missing.pdf' }
        ]
      }
    });
    runAgentLoopMock.mockImplementation(async (options) => {
      expect(options.runtime.systemTools.readFile).toEqual(
        expect.objectContaining({
          enabled: true
        })
      );
      const call = {
        id: 'call_read',
        type: 'function',
        function: {
          name: 'read_files',
          arguments: '{"urls":["https://files/known.pdf","https://files/missing.pdf"]}'
        }
      };
      const fileResult = await options.runtime.systemTools.readFile.execute({
        call,
        messages: []
      });
      expect(JSON.parse(fileResult.response)).toEqual([
        {
          name: 'known.pdf',
          content: 'known content'
        },
        {
          name: 'https://files/missing.pdf',
          content: '',
          error: 'Load file error'
        }
      ]);
      options.runtime.emitEvent({
        type: 'tool_run_end',
        call,
        response: fileResult.response,
        usages: fileResult.usages,
        seconds: 0.1,
        metadata: fileResult.metadata
      });

      return createLoopResult();
    });

    const result = await runToolCall(createProps());

    expect(dispatchWorkflowReadFilesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        files: [{ url: 'https://files/known.pdf' }, { url: 'https://files/missing.pdf' }]
      })
    );
    expect(result.toolRunTimes).toBe(0);
  });

  it('executes dataset search as an agent-loop system tool', async () => {
    runWorkflowMock.mockResolvedValueOnce({
      toolResponse: 'dataset ok',
      assistantResponses: [],
      flowUsages: [
        {
          moduleName: 'Dataset search',
          totalPoints: 2
        }
      ],
      flatNodeResponses: [
        {
          id: 'dataset_node',
          nodeId: 'dataset_node',
          moduleType: FlowNodeTypeEnum.datasetSearchNode,
          moduleName: 'Dataset search'
        }
      ],
      workflowRuntimeSummary: { hasToolStop: false, runningTime: 0 },
      workflowInteractiveResponse: undefined
    });
    runAgentLoopMock.mockImplementation(async (options) => {
      expect(
        options.runtime.toolCatalog.runtimeTools.map((tool: any) => tool.function.name)
      ).toEqual([]);
      expect(options.runtime.systemTools.datasetSearch).toEqual(
        expect.objectContaining({
          enabled: true,
          currentInputFiles: ['https://files/image.png']
        })
      );

      const call = {
        id: 'call_dataset_search',
        type: 'function',
        function: {
          name: 'dataset_search',
          arguments: JSON.stringify({
            query: ['red shoes']
          })
        }
      };
      const datasetResult = await options.runtime.systemTools.datasetSearch.execute({
        call,
        messages: []
      });
      options.runtime.emitEvent({
        type: 'tool_run_end',
        call,
        response: datasetResult.response,
        usages: datasetResult.usages,
        seconds: 0.2,
        metadata: datasetResult.metadata
      });

      return createLoopResult();
    });

    const runtimeNodes = [
      {
        nodeId: 'dataset_node',
        flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
        inputs: [
          {
            key: NodeInputKeyEnum.datasetSearchInput,
            value: []
          },
          {
            key: NodeInputKeyEnum.userChatInput,
            value: 'legacy'
          }
        ]
      }
    ];
    const runtimeEdges = [
      {
        target: 'dataset_node'
      }
    ];

    await runToolCall(
      createProps({
        runtimeNodes,
        runtimeEdges,
        params: {
          ...createProps().params,
          fileUrlList: ['https://files/image.png']
        },
        toolNodes: [
          {
            nodeId: 'dataset_node',
            name: 'Dataset search',
            flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
            avatar: 'dataset-avatar',
            inputs: []
          }
        ]
      })
    );

    const workflowCall = runWorkflowMock.mock.calls[0][0];
    expect(workflowCall.runtimeNodes[0]).toEqual(
      expect.objectContaining({
        nodeId: 'dataset_node',
        isEntry: true,
        inputs: expect.arrayContaining([
          {
            key: NodeInputKeyEnum.datasetSearchInput,
            selectedType: FlowNodeInputTypeEnum.textarea,
            value: ['red shoes']
          },
          {
            key: NodeInputKeyEnum.userChatInput,
            selectedType: FlowNodeInputTypeEnum.textarea,
            value: ''
          }
        ])
      })
    );
    expect(workflowCall.runtimeEdges[0]).toEqual({
      target: 'dataset_node',
      status: 'active'
    });
    expect(workflowCall).not.toHaveProperty('isToolCall');
    expect(isInsideToolCall(getCapturedTestWorkflowContext(workflowCall).runtimeControl)).toBe(
      true
    );
    expect(workflowCall.runtimeNodes).not.toBe(runtimeNodes);
    expect(workflowCall.runtimeEdges).not.toBe(runtimeEdges);
    expect(runtimeNodes[0]).not.toHaveProperty('isEntry');
    expect(runtimeEdges[0]).toEqual({ target: 'dataset_node' });
  });
});
