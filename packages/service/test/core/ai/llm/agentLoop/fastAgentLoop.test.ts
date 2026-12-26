import { AgentAskInteractiveSchema } from '@fastgpt/global/core/ai/agent/type';
import {
  ChatCompletionRequestMessageRoleEnum,
  ModelTypeEnum
} from '@fastgpt/global/core/ai/constants';
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool
} from '@fastgpt/global/core/ai/llm/type';
import { UserError } from '@fastgpt/global/common/error/utils';
import {
  MODERATION_BLOCKED_ERROR_MESSAGE,
  MODERATION_BLOCKED_REPLACE_TEXT
} from '@fastgpt/global/core/plugin/moderation/constants';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mockCreateLLMResponseQueue, text, toolCall } from './_mocks/llmQueue';

const {
  createLLMResponseMock,
  compressRequestMessagesMock,
  compressToolResponseMock,
  runSandboxToolsMock
} = vi.hoisted(() => ({
  createLLMResponseMock: vi.fn(),
  compressRequestMessagesMock: vi.fn(),
  compressToolResponseMock: vi.fn(),
  runSandboxToolsMock: vi.fn()
}));

vi.mock('@fastgpt/service/core/ai/llm/request', () => ({
  createLLMResponse: createLLMResponseMock
}));

vi.mock('@fastgpt/service/core/ai/llm/compress', () => ({
  compressRequestMessages: compressRequestMessagesMock,
  compressToolResponse: compressToolResponseMock
}));

vi.mock('@fastgpt/service/core/ai/llm/utils', () => ({
  filterGPTMessageByMaxContext: vi.fn(async ({ messages }) => messages)
}));

vi.mock('@fastgpt/service/common/string/tiktoken/index', () => ({
  countGptMessagesTokens: vi.fn(async () => 100)
}));

vi.mock('@fastgpt/service/support/wallet/usage/utils', () => ({
  formatModelChars2Points: vi.fn(() => ({
    totalPoints: 1
  }))
}));

vi.mock('@fastgpt/service/core/ai/sandbox/application/toolCall', () => ({
  runSandboxTools: runSandboxToolsMock,
  getSandboxToolInfo: vi.fn(() => ({
    name: 'Sandbox',
    avatar: 'sandbox-avatar'
  }))
}));

import {
  buildDefaultAgentSystemPrompt,
  createAskUserAgentTool,
  createSetPlanAgentTool,
  createUpdatePlanAgentTool
} from '@fastgpt/service/core/ai/llm/agentLoop/interface';
import { createAgentLoopSandboxTools } from '@fastgpt/service/core/ai/llm/agentLoop/domain/systemTool/sandbox';
import { STOPPED_TOOL_RESPONSE_TEXT } from '@fastgpt/service/common/system/abort';
import { runFastAgentMainLoop } from '@fastgpt/service/core/ai/llm/agentLoop/provider/fastAgent/loop';

type AgentLoopRuntime = Parameters<typeof runFastAgentMainLoop>[0]['runtime'];
import { buildToolMessageContent } from '@fastgpt/service/core/ai/llm/agentLoop/domain/tool';

const getFinalAssistantText = (result: { assistantMessages: any[] }) =>
  result.assistantMessages
    .filter((message) => message.role === ChatCompletionRequestMessageRoleEnum.Assistant)
    .filter((message) => !message.tool_calls?.length)
    .map((message) => message.content || '')
    .join('');

const getFinalAssistantReasoning = (result: { assistantMessages: any[] }) =>
  result.assistantMessages
    .filter((message) => message.role === ChatCompletionRequestMessageRoleEnum.Assistant)
    .filter((message) => !message.tool_calls?.length)
    .map((message) => message.reasoning_content || '')
    .join('');

const tool = (name: string): ChatCompletionTool => ({
  type: 'function',
  function: {
    name,
    description: `${name} description`,
    parameters: {
      type: 'object',
      properties: {}
    }
  }
});

const modelData = {
  modelId: '68ad85a7463006c963799a61',
  type: ModelTypeEnum.llm,
  provider: 'openai',
  model: 'gpt-4',
  name: 'GPT-4',
  config: {
    maxContext: 128000,
    maxResponse: 4096,
    quoteMaxToken: 60000,
    functionCall: true,
    toolChoice: true,
    reasoning: false
  }
} as any;

const createRuntime = (overrides?: Partial<AgentLoopRuntime>): AgentLoopRuntime => ({
  teamId: '65f000000000000000000001',
  model: modelData,
  stream: true,
  toolCatalog: {
    runtimeTools: [tool('search')],
    askTool: createAskUserAgentTool(),
    setPlanTool: createSetPlanAgentTool(),
    updatePlanTool: createUpdatePlanAgentTool()
  },
  executeTool: vi.fn(async () => ({
    response: 'runtime tool response',
    assistantMessages: [],
    usages: []
  })),
  ...overrides
});

describe('runFastAgentMainLoop', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    compressRequestMessagesMock.mockImplementation(async ({ messages }) => ({
      messages
    }));
    compressToolResponseMock.mockImplementation(async ({ response }) => ({
      compressed: response
    }));
  });

  it('returns done when main agent answers directly without plan', async () => {
    mockCreateLLMResponseQueue(createLLMResponseMock, [
      text({
        requestId: 'req_direct',
        content: 'direct answer',
        reasoning: 'direct reasoning'
      })
    ]);

    const result = await runFastAgentMainLoop({
      runtime: createRuntime(),
      input: {
        systemPrompt: buildDefaultAgentSystemPrompt(),
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: 'hello'
          }
        ]
      }
    });

    expect(result.status).toBe('done');
    expect(getFinalAssistantText(result)).toBe('direct answer');
    expect(getFinalAssistantReasoning(result)).toBe('direct reasoning');
    expect(result.activePlan).toBeUndefined();
    expect(createLLMResponseMock).toHaveBeenCalledTimes(1);
    const mainAgentPrompt = createLLMResponseMock.mock.calls[0][0].body.messages[0].content;
    expect(mainAgentPrompt).toContain('你是一个 Work Agent');
  });

  it('continues the same loop when completion policy rejects a natural completion', async () => {
    mockCreateLLMResponseQueue(createLLMResponseMock, [
      text({ requestId: 'req_early', content: 'phase summary' }),
      text({ requestId: 'req_terminal', content: 'terminal answer' })
    ]);
    const completionPolicy = vi
      .fn()
      .mockResolvedValueOnce({
        action: 'continue',
        message: 'Continue until terminal facts exist.'
      })
      .mockResolvedValueOnce({ action: 'complete' });

    const result = await runFastAgentMainLoop({
      runtime: createRuntime({ completionPolicy }),
      input: {
        messages: [{ role: ChatCompletionRequestMessageRoleEnum.User, content: 'build it' }]
      }
    });

    expect(result.status).toBe('done');
    expect(createLLMResponseMock).toHaveBeenCalledTimes(2);
    expect(completionPolicy).toHaveBeenNthCalledWith(1, {
      requestIndex: 1,
      answerText: 'phase summary'
    });
    expect(completionPolicy).toHaveBeenNthCalledWith(2, {
      requestIndex: 2,
      answerText: 'terminal answer'
    });
    expect(createLLMResponseMock.mock.calls[1][0].body.messages).toContainEqual({
      role: ChatCompletionRequestMessageRoleEnum.User,
      hideInUI: true,
      content: 'Continue until terminal facts exist.'
    });
  });

  it('does not continue when cancelled while completion policy is pending', async () => {
    let isStopping = false;
    const continuationMessage = 'Continue until terminal facts exist.';
    const completionPolicy = vi.fn(async () => {
      await Promise.resolve();
      isStopping = true;
      return { action: 'continue' as const, message: continuationMessage };
    });
    mockCreateLLMResponseQueue(createLLMResponseMock, [
      text({ requestId: 'req_cancelled', content: 'phase summary' })
    ]);

    const result = await runFastAgentMainLoop({
      runtime: createRuntime({
        completionPolicy,
        checkIsStopping: () => isStopping
      }),
      input: {
        messages: [{ role: ChatCompletionRequestMessageRoleEnum.User, content: 'build it' }]
      }
    });

    expect(result.status).toBe('aborted');
    expect(completionPolicy).toHaveBeenCalledTimes(1);
    expect(createLLMResponseMock).toHaveBeenCalledTimes(1);
    expect(result.completeMessages.some((message) => message.content === continuationMessage)).toBe(
      false
    );
  });

  it('returns an error when completion policy cannot reach terminal facts within the run budget', async () => {
    mockCreateLLMResponseQueue(createLLMResponseMock, [
      text({ requestId: 'req_budget', content: 'still incomplete' })
    ]);

    const result = await runFastAgentMainLoop({
      runtime: createRuntime({
        maxRunAgentTimes: 1,
        completionPolicy: () => ({ action: 'continue', message: 'Continue.' })
      }),
      input: {
        messages: [{ role: ChatCompletionRequestMessageRoleEnum.User, content: 'build it' }]
      }
    });

    expect(result.status).toBe('error');
    expect(String(result.error)).toContain('Agent loop reached max run times: 1');
    expect(createLLMResponseMock).toHaveBeenCalledTimes(1);
  });

  it('creates an active plan through set_plan', async () => {
    const events: any[] = [];
    mockCreateLLMResponseQueue(createLLMResponseMock, [
      toolCall({
        id: 'call_set_plan',
        name: 'set_plan',
        args: {
          name: 'Implementation plan',
          steps: ['Inspect code', 'Run tests']
        }
      }),
      text({
        requestId: 'req_after_set_plan',
        content: 'plan created'
      })
    ]);

    const result = await runFastAgentMainLoop({
      runtime: createRuntime({
        emitEvent: (event) => events.push(event)
      }),
      input: {
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: 'Create an implementation plan'
          }
        ]
      }
    });

    expect(result.activePlan).toMatchObject({
      name: 'Implementation plan',
      steps: [
        expect.objectContaining({ name: 'Inspect code', status: 'pending' }),
        expect.objectContaining({ name: 'Run tests', status: 'pending' })
      ]
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'plan_operation',
        operation: 'set_plan',
        success: true,
        id: 'call_set_plan'
      })
    );
    expect(events.some((event) => event.type === 'plan_status')).toBe(false);

    // 参数校验失败时仅发 plan_operation(success: false)，不发任何中间态事件
    const failedEvents: Array<{ type: string }> = [];
    mockCreateLLMResponseQueue(createLLMResponseMock, [
      toolCall({ id: 'call_bad_plan', name: 'set_plan', args: {} }),
      text({ requestId: 'req_after_bad_plan', content: '   ' })
    ]);
    const failedResult = await runFastAgentMainLoop({
      runtime: createRuntime({ emitEvent: (event: { type: string }) => failedEvents.push(event) }),
      input: {
        messages: [{ role: ChatCompletionRequestMessageRoleEnum.User, content: 'Bad plan' }]
      }
    });
    expect(failedResult.activePlan).toBeUndefined();
    expect(failedEvents).toContainEqual(
      expect.objectContaining({
        type: 'plan_operation',
        operation: 'set_plan',
        success: false,
        id: 'call_bad_plan'
      })
    );
    expect(failedEvents.some((event) => event.type === 'plan_status')).toBe(false);
  });

  it('passes context checkpoint from base loop to fastAgent result', async () => {
    const contextCheckpoint = '<context_checkpoint>compressed history</context_checkpoint>';

    compressRequestMessagesMock.mockImplementation(async ({ messages }) => ({
      messages,
      usage: {
        moduleName: 'account_usage:compress_llm_messages',
        modelId: '507f1f77bcf86cd799439011',
        totalPoints: 0,
        inputTokens: 20,
        outputTokens: 8
      },
      requestIds: ['req_compress'],
      contextCheckpoint
    }));
    mockCreateLLMResponseQueue(createLLMResponseMock, [
      text({
        requestId: 'req_direct',
        content: 'direct answer'
      })
    ]);

    const result = await runFastAgentMainLoop({
      runtime: createRuntime(),
      input: {
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: 'hello'
          }
        ]
      }
    });

    expect(result.status).toBe('done');
    expect(result.contextCheckpoint).toEqual(contextCheckpoint);
  });

  it('passes reasoning effort to the LLM request body', async () => {
    mockCreateLLMResponseQueue(createLLMResponseMock, [
      text({
        requestId: 'req_reasoning_effort',
        content: 'direct answer'
      })
    ]);

    await runFastAgentMainLoop({
      runtime: createRuntime({
        reasoningEffort: 'high'
      }),
      input: {
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: 'hello'
          }
        ]
      }
    });

    expect(createLLMResponseMock.mock.calls[0][0].body.reasoning_effort).toBe('high');
  });

  it('pauses for an opaque runtime interactive without classifying or wrapping it', async () => {
    const interactive = { type: 'future-interaction', params: { display: 'Choose' } };
    const emitEvent = vi.fn();
    mockCreateLLMResponseQueue(createLLMResponseMock, [
      toolCall({ id: 'runtime-call', name: 'search', args: {} })
    ]);
    const result = await runFastAgentMainLoop({
      runtime: createRuntime({
        emitEvent,
        executeTool: vi.fn(async () => ({
          response: 'Waiting',
          interactive,
          assistantMessages: [],
          usages: []
        }))
      }),
      input: { messages: [{ role: 'user', content: 'Start' }] }
    });
    expect(result.status).toBe('paused');
    expect(result.pause).toEqual({
      toolCallId: 'runtime-call',
      modelResponseId: expect.any(String),
      functionName: 'search',
      interactive
    });
    expect(emitEvent).toHaveBeenCalledWith({
      type: 'tool_interactive',
      call: expect.objectContaining({ id: 'runtime-call' }),
      interactive
    });
    expect(createLLMResponseMock).toHaveBeenCalledTimes(1);
  });

  it('replaces only the resumed call_0 tool message without overwriting an earlier step call_0 result', async () => {
    const executeInteractiveTool = vi.fn(async () => ({
      response: 'RESULT_B',
      assistantMessages: [],
      usages: []
    }));
    mockCreateLLMResponseQueue(createLLMResponseMock, [
      text({ requestId: 'req_after_multi_call0', content: 'done' })
    ]);

    const result = await runFastAgentMainLoop({
      runtime: createRuntime({ executeInteractiveTool }),
      input: {
        messages: [
          { role: 'user', content: 'Start' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              { id: 'call_0', type: 'function', function: { name: 'tool_A', arguments: '{}' } }
            ]
          },
          { role: 'tool', tool_call_id: 'call_0', content: 'RESULT_A' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              { id: 'call_0', type: 'function', function: { name: 'sub_B', arguments: '{}' } }
            ]
          },
          { role: 'tool', tool_call_id: 'call_0', content: 'none' }
        ],
        childrenInteractiveParams: {
          toolCallId: 'call_0',
          modelResponseId: 'resp-step-2',
          functionName: 'sub_B'
        }
      }
    });

    expect(result.status).toBe('done');
    const toolContents = result.completeMessages
      .filter((m) => m.role === 'tool')
      .map((m) => m.content);
    expect(toolContents).toEqual(['RESULT_A', 'RESULT_B']);
  });

  it.each([false, true])('passes child responses through tool end (resume: %s)', async (resume) => {
    const emitEvent = vi.fn();
    const childResponses = [{ text: { content: 'child output' }, hideReason: true }];
    const executeTool = vi.fn(async () => ({
      response: 'tool result',
      assistantMessages: [],
      assistantResponses: childResponses,
      usages: []
    }));
    mockCreateLLMResponseQueue(createLLMResponseMock, [
      ...(!resume ? [toolCall({ id: 'call_child', name: 'search', args: {} })] : []),
      text({ requestId: 'req_after_child', content: 'parent answer' })
    ]);

    const result = await runFastAgentMainLoop({
      runtime: createRuntime({ executeTool, executeInteractiveTool: executeTool, emitEvent }),
      input: {
        messages: [{ role: 'user', content: 'continue' }],
        ...(resume
          ? {
              childrenInteractiveParams: {
                toolCallId: 'call_child'
              }
            }
          : {})
      }
    });

    expect(result.status).toBe('done');
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'tool_run_end',
        call: expect.objectContaining({ id: 'call_child' }),
        assistantResponses: childResponses
      })
    );
  });

  it('runs sandbox internal tools and emits regular runtime tool events', async () => {
    const events: unknown[] = [];
    runSandboxToolsMock.mockResolvedValue({
      success: true,
      input: {
        command: 'pwd'
      },
      response: 'sandbox output',
      durationSeconds: 0.1
    });
    mockCreateLLMResponseQueue(createLLMResponseMock, [
      toolCall({
        id: 'call_sandbox',
        name: 'sandbox_shell',
        args: {
          command: 'pwd'
        }
      }),
      text({
        requestId: 'req_after_sandbox',
        content: 'done'
      })
    ]);

    const result = await runFastAgentMainLoop({
      runtime: createRuntime({
        stopSignal: new AbortController().signal,
        toolCatalog: {
          runtimeTools: [],
          sandboxTools: createAgentLoopSandboxTools()
        },
        sandboxToolContext: {
          client: {} as any
        },
        emitEvent: (event) => events.push(event)
      }),
      input: {
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: 'run pwd in sandbox'
          }
        ]
      }
    });

    expect(result.status).toBe('done');
    expect(getFinalAssistantText(result)).toBe('done');
    expect(runSandboxToolsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: 'sandbox_shell',
        args: '{"command":"pwd"}',
        sandboxClient: expect.anything(),
        signal: expect.any(AbortSignal)
      })
    );
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'tool_call',
          call: expect.objectContaining({
            id: 'call_sandbox'
          })
        }),
        expect.objectContaining({
          type: 'tool_run_end',
          call: expect.objectContaining({
            id: 'call_sandbox'
          }),
          response: 'sandbox output'
        })
      ])
    );
  });

  it('aborts sandbox tool AbortSignal when checkIsStopping flips true during execution', async () => {
    let stopping = false;
    let capturedSignal: AbortSignal | undefined;
    runSandboxToolsMock.mockImplementationOnce(async (params: { signal?: AbortSignal }) => {
      capturedSignal = params.signal;
      await new Promise<void>((resolve) => {
        if (params.signal?.aborted) {
          resolve();
          return;
        }
        params.signal?.addEventListener('abort', () => resolve(), { once: true });
        setTimeout(() => {
          stopping = true;
        }, 25);
      });
      return {
        success: true,
        input: { command: 'sleep 10' },
        response: 'Command execution aborted',
        durationSeconds: 0.1
      };
    });

    mockCreateLLMResponseQueue(createLLMResponseMock, [
      toolCall({
        id: 'call_sandbox_stop',
        name: 'sandbox_shell',
        args: { command: 'sleep 10' }
      })
    ]);

    const result = await runFastAgentMainLoop({
      runtime: createRuntime({
        checkIsStopping: () => stopping,
        toolCatalog: {
          runtimeTools: [],
          sandboxTools: createAgentLoopSandboxTools()
        },
        sandboxToolContext: {
          client: {} as any
        }
      }),
      input: {
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: 'run long shell command'
          }
        ]
      }
    });

    expect(capturedSignal?.aborted).toBe(true);
    expect(result.status).toBe('aborted');
  });

  it.each([
    {
      name: 'set_plan',
      args: { name: 'Implementation plan', steps: ['Inspect code'] }
    },
    {
      name: 'update_plan',
      args: { add_steps: ['Run tests'] }
    }
  ])('skips tool response compression for $name', async ({ name, args }) => {
    mockCreateLLMResponseQueue(createLLMResponseMock, [
      toolCall({
        id: `call_${name}`,
        name,
        args
      }),
      text({
        requestId: 'req_after_plan',
        content: 'final after plan'
      })
    ]);

    const result = await runFastAgentMainLoop({
      runtime: createRuntime(),
      input: {
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: 'Need a plan'
          }
        ]
      }
    });

    expect(result.status).toBe('done');
    expect(compressToolResponseMock).not.toHaveBeenCalled();
  });

  it('streams final answer live without plan-based tool restrictions', async () => {
    const events: unknown[] = [];
    const activePlan = {
      planId: 'plan_done',
      name: '完成计划后回答',
      description: '计划已经完成，下一轮只能最终回答。',
      steps: [
        {
          id: 's1',
          name: '完成准备',
          description: '准备工作已完成。',
          status: 'done' as const,
          note: '准备完成。'
        }
      ]
    };
    mockCreateLLMResponseQueue(createLLMResponseMock, [
      text({
        requestId: 'req_final',
        content: '最终流式回答'
      })
    ]);

    const result = await runFastAgentMainLoop({
      runtime: createRuntime({
        emitEvent: (event) => events.push(event)
      }),
      input: {
        activePlan,
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: '给出最终回答'
          }
        ]
      }
    });

    expect(result.status).toBe('done');
    expect(getFinalAssistantText(result)).toBe('最终流式回答');
    expect(createLLMResponseMock).toHaveBeenCalledTimes(1);
    expect(createLLMResponseMock.mock.calls[0][0].body.tool_choice).toBe('auto');
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'answer_delta',
        text: '最终流式回答'
      })
    );
  });

  it('returns Ask without saving a message snapshot', async () => {
    mockCreateLLMResponseQueue(createLLMResponseMock, [
      toolCall({
        id: 'call_ask',
        name: 'ask_user',
        reasoning: 'Need to ask before planning can continue.',
        args: {
          reason: 'Need private repository path',
          blockerType: 'missing_required_input',
          questions: [
            {
              question: 'Which repository should I inspect?',
              options: [
                { summary: 'Current workspace', value: 'Use the current workspace' },
                { summary: 'Repository path', value: 'I will provide a repository path' },
                { summary: 'Skip inspection', value: 'Skip repository inspection' }
              ]
            }
          ]
        }
      })
    ]);

    const result = await runFastAgentMainLoop({
      runtime: createRuntime(),
      input: {
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: 'Inspect repository'
          }
        ]
      }
    });

    expect(result.status).toBe('paused');
    const parsed = AgentAskInteractiveSchema.safeParse(result.pause?.interactive);
    expect(parsed.success).toBe(true);
    expect(parsed.success ? JSON.parse(parsed.data.params.arguments).questions : undefined).toEqual(
      [
        {
          question: 'Which repository should I inspect?',
          options: [
            { summary: 'Current workspace', value: 'Use the current workspace' },
            { summary: 'Repository path', value: 'I will provide a repository path' },
            { summary: 'Skip inspection', value: 'Skip repository inspection' }
          ]
        }
      ]
    );
    expect(result).not.toHaveProperty('pendingMainContext');
    expect(result.pause).toMatchObject({ toolCallId: 'call_ask' });
    expect(compressToolResponseMock).not.toHaveBeenCalled();
  });

  it('does not run later tools after ask_user pauses the loop', async () => {
    const executeTool = vi.fn(async () => ({
      response: 'should not run',
      assistantMessages: [],
      usages: []
    }));

    mockCreateLLMResponseQueue(createLLMResponseMock, [
      {
        requestId: 'req_ask_before_tool',
        finishReason: 'tool_calls',
        toolCalls: [
          {
            id: 'call_ask_first',
            type: 'function',
            function: {
              name: 'ask_user',
              arguments: JSON.stringify({
                reason: 'Need confirmation before changing data',
                blockerType: 'missing_required_input',
                questions: [
                  {
                    question: 'Should I continue with the data change?',
                    options: [
                      { summary: 'Continue', value: 'Continue' },
                      { summary: 'Cancel', value: 'Cancel' },
                      {
                        summary: 'Review proposal',
                        value: 'Review the proposed change first'
                      }
                    ]
                  }
                ]
              })
            }
          },
          {
            id: 'call_search_after_ask',
            type: 'function',
            function: {
              name: 'search',
              arguments: JSON.stringify({ q: 'must not execute before the answer' })
            }
          }
        ],
        inputTokens: 100,
        outputTokens: 20
      }
    ]);

    const result = await runFastAgentMainLoop({
      runtime: createRuntime({ executeTool }),
      input: {
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: 'Ask before changing anything'
          }
        ]
      }
    });

    expect(result.status).toBe('paused');
    expect(result.pause).toEqual(
      expect.objectContaining({
        toolCallId: 'call_ask_first',
        interactive: {
          type: 'agentAsk',
          params: { toolCallId: 'call_ask_first', arguments: expect.any(String) }
        }
      })
    );
    expect(executeTool).not.toHaveBeenCalled();
    expect(result.assistantMessages).toContainEqual(
      expect.objectContaining({
        role: 'tool',
        tool_call_id: 'call_search_after_ask'
      })
    );
  });

  it('continues the loop instead of returning an empty answer for invalid ask_agent args', async () => {
    mockCreateLLMResponseQueue(createLLMResponseMock, [
      toolCall({
        id: 'call_bad_ask',
        name: 'ask_user',
        args: {
          reason: 'Missing required question',
          blockerType: 'ambiguous_goal'
        }
      }),
      text({
        requestId: 'req_after_bad_ask',
        content: 'Recovered after invalid ask args.'
      })
    ]);

    const result = await runFastAgentMainLoop({
      runtime: createRuntime(),
      input: {
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: 'Try asking with malformed args'
          }
        ]
      }
    });

    expect(result.status).toBe('done');
    expect(getFinalAssistantText(result)).toBe('Recovered after invalid ask args.');
    expect(createLLMResponseMock).toHaveBeenCalledTimes(2);
  });

  it('writes the tool response parts into the next round tool message', async () => {
    const imagePart = {
      type: 'image_url' as const,
      image_url: { url: 'data:image/png;base64,AAAA' }
    };
    mockCreateLLMResponseQueue(createLLMResponseMock, [
      toolCall({ id: 'call_image', name: 'search', args: { query: 'chart' } }),
      text({ requestId: 'req_after_image', content: 'done' })
    ]);

    const executeTool = vi.fn(async () => ({
      response: '{"jobId":"task-123"}',
      content: [{ type: 'text' as const, text: '{"jobId":"task-123"}' }, imagePart],
      assistantMessages: [],
      usages: [],
      stop: false
    }));

    const result = await runFastAgentMainLoop({
      runtime: createRuntime({ executeTool }),
      input: { messages: [{ role: ChatCompletionRequestMessageRoleEnum.User, content: 'draw it' }] }
    });

    expect(result.status).toBe('done');
    // 关键接缝：结构化的 content 必须真的写进下一轮请求的 tool 消息，否则等于没实现。
    const secondRequest = createLLMResponseMock.mock.calls[1][0];
    const toolMessage = (secondRequest.body.messages as ChatCompletionMessageParam[]).find(
      (message) => message.role === ChatCompletionRequestMessageRoleEnum.Tool
    );
    expect(toolMessage?.content).toEqual([
      { type: 'text', text: '{"jobId":"task-123"}' },
      imagePart
    ]);
  });

  it('preserves image parts while replacing text when tool compression runs', async () => {
    const events: any[] = [];
    const imagePart = {
      type: 'image_url' as const,
      image_url: { url: 'data:image/png;base64,AAAA' }
    };
    compressToolResponseMock.mockResolvedValue({
      compressed: 'compressed tool result',
      usage: { totalPoints: 1, inputTokens: 10, outputTokens: 2, moduleName: 'compress' },
      requestIds: ['compress_req']
    });
    mockCreateLLMResponseQueue(createLLMResponseMock, [
      toolCall({ id: 'call_compressed_image', name: 'search', args: { query: 'chart' } }),
      text({ requestId: 'req_after_compressed_image', content: 'done' })
    ]);
    const executeTool = vi.fn(async () => ({
      response: JSON.stringify({ image: imagePart.image_url.url }),
      content: [{ type: 'text' as const, text: '{"jobId":"task-123"}' }, imagePart],
      assistantMessages: [],
      usages: [],
      stop: false
    }));

    const result = await runFastAgentMainLoop({
      runtime: createRuntime({ executeTool, emitEvent: (event) => events.push(event) }),
      input: {
        messages: [{ role: ChatCompletionRequestMessageRoleEnum.User, content: 'inspect chart' }]
      }
    });

    expect(result.status).toBe('done');
    expect(compressToolResponseMock).toHaveBeenCalledTimes(1);
    const secondRequest = createLLMResponseMock.mock.calls[1][0];
    const toolMessage = (secondRequest.body.messages as ChatCompletionMessageParam[]).find(
      (message) => message.role === ChatCompletionRequestMessageRoleEnum.Tool
    );
    expect(toolMessage?.content).toEqual([
      { type: 'text', text: 'compressed tool result' },
      imagePart
    ]);
    expect(
      events.find(
        (event) => event.type === 'tool_run_end' && event.call.id === 'call_compressed_image'
      )
    ).toMatchObject({
      response: 'compressed tool result',
      content: [{ type: 'text', text: 'compressed tool result' }, imagePart]
    });
  });

  it.each([
    { label: 'unchanged', compressed: '{"jobId":"task-123"}' },
    { label: 'rewritten without usage', compressed: 'locally shortened' }
  ])(
    'preserves image parts regardless of text compression rewriting: $label',
    async ({ compressed }) => {
      const imagePart = {
        type: 'image_url' as const,
        image_url: { url: 'data:image/png;base64,AAAA' }
      };
      compressToolResponseMock.mockResolvedValue({ compressed });
      mockCreateLLMResponseQueue(createLLMResponseMock, [
        toolCall({ id: 'call_conditional_image', name: 'search', args: { query: 'chart' } }),
        text({ requestId: 'req_after_conditional_image', content: 'done' })
      ]);
      const executeTool = vi.fn(async () => ({
        response: '{"jobId":"task-123"}',
        content: [{ type: 'text' as const, text: '{"jobId":"task-123"}' }, imagePart],
        assistantMessages: [],
        usages: [],
        stop: false
      }));

      await runFastAgentMainLoop({
        runtime: createRuntime({ executeTool }),
        input: {
          messages: [{ role: ChatCompletionRequestMessageRoleEnum.User, content: 'inspect chart' }]
        }
      });

      const toolMessage = (
        createLLMResponseMock.mock.calls[1][0].body.messages as ChatCompletionMessageParam[]
      ).find((message) => message.role === ChatCompletionRequestMessageRoleEnum.Tool);
      expect(toolMessage?.content).toEqual([{ type: 'text', text: compressed }, imagePart]);
    }
  );

  it('uses reconstructed messages without an Ask-specific snapshot', async () => {
    mockCreateLLMResponseQueue(createLLMResponseMock, [text({ content: 'continued' })]);
    const messages = [{ role: 'user' as const, content: 'Continue normally' }];
    await runFastAgentMainLoop({ runtime: createRuntime(), input: { messages } });
    expect(createLLMResponseMock.mock.calls[0][0].body.messages[0]).toEqual(messages[0]);
  });

  it('does not restore active plan state from a compressed context in a new turn', async () => {
    const activePlan = {
      planId: 'plan_restored',
      name: 'Restored plan',
      steps: [
        {
          id: 'step_restored',
          name: 'Resume work',
          status: 'in_progress' as const
        }
      ]
    };
    mockCreateLLMResponseQueue(createLLMResponseMock, [
      toolCall({
        id: 'call_update_restored_plan',
        name: 'update_plan',
        args: {
          updates: [
            {
              id: 'step_restored',
              status: 'done',
              note: 'Restored state updated successfully.'
            }
          ]
        }
      }),
      text({
        requestId: 'req_after_restored_plan',
        content: 'restored plan completed'
      })
    ]);

    const result = await runFastAgentMainLoop({
      runtime: createRuntime(),
      input: {
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: `<active_plan>\n${JSON.stringify(activePlan)}\n</active_plan>\n<context_checkpoint>continue the plan</context_checkpoint>`,
            hideInUI: true
          }
        ]
      }
    });

    expect(result.activePlan).toBeUndefined();
    expect(compressRequestMessagesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        activePlan: undefined
      })
    );
  });

  it('restores active plan state when resuming an interactive turn', async () => {
    const activePlan = {
      planId: 'plan_interactive',
      name: 'Interactive plan',
      steps: [
        {
          id: 'step_interactive',
          name: 'Resume interactive work',
          status: 'in_progress' as const
        }
      ]
    };
    mockCreateLLMResponseQueue(createLLMResponseMock, [
      toolCall({
        id: 'call_update_interactive_plan',
        name: 'update_plan',
        args: {
          updates: [
            {
              id: 'step_interactive',
              status: 'done'
            }
          ]
        }
      }),
      text({
        requestId: 'req_after_interactive_plan',
        content: 'interactive plan completed'
      })
    ]);

    const result = await runFastAgentMainLoop({
      runtime: createRuntime(),
      input: {
        messages: [],
        activePlan
      }
    });

    expect(result.activePlan?.steps[0]).toMatchObject({
      id: 'step_interactive',
      status: 'done'
    });
    expect(compressRequestMessagesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        activePlan: expect.objectContaining({
          planId: 'plan_interactive'
        })
      })
    );
  });

  it.each([
    {
      name: 'detaches a hung leaf tool after leafStopGraceMs on stopSignal abort and pairs tool_call_id',
      callId: 'call_hung_tool',
      responses: [
        toolCall({ id: 'call_hung_tool', name: 'search', args: { q: 'slow' } }),
        text({ requestId: 'req_should_not_run', content: 'should not continue after stop' })
      ],
      leafStopGraceMs: 25,
      executeTool: (ac: AbortController) => async () => {
        ac.abort(new Error('Chat stopped'));
        return new Promise<never>(() => {});
      },
      expectedContent: STOPPED_TOOL_RESPONSE_TEXT,
      unexpectedContent: undefined as string | undefined
    },
    {
      name: 'preserves moderation replacement in tool response when tool hits moderation while stopping',
      callId: 'call_fast_mod_stop',
      responses: [toolCall({ id: 'call_fast_mod_stop', name: 'search', args: { q: 'sensitive' } })],
      leafStopGraceMs: undefined,
      executeTool: (ac: AbortController) => async () => {
        ac.abort(new Error('Chat stopped'));
        throw new UserError(MODERATION_BLOCKED_ERROR_MESSAGE);
      },
      expectedContent: MODERATION_BLOCKED_REPLACE_TEXT,
      unexpectedContent: STOPPED_TOOL_RESPONSE_TEXT
    }
  ])(
    '$name',
    async ({
      callId,
      responses,
      leafStopGraceMs,
      executeTool,
      expectedContent,
      unexpectedContent
    }) => {
      const stopController = new AbortController();
      mockCreateLLMResponseQueue(createLLMResponseMock, responses);

      const result = await runFastAgentMainLoop({
        runtime: createRuntime({
          stopSignal: stopController.signal,
          checkIsStopping: () => stopController.signal.aborted,
          ...(leafStopGraceMs !== undefined ? { leafStopGraceMs } : {}),
          executeTool: vi.fn(executeTool(stopController))
        }),
        input: {
          messages: [{ role: ChatCompletionRequestMessageRoleEnum.User, content: 'search' }]
        }
      });

      expect(result.status).toBe('aborted');
      expect(createLLMResponseMock).toHaveBeenCalledTimes(1);
      expect(result.completeMessages).toContainEqual(
        expect.objectContaining({
          role: ChatCompletionRequestMessageRoleEnum.Tool,
          tool_call_id: callId,
          content: expectedContent
        })
      );
      if (unexpectedContent) {
        expect(result.completeMessages).not.toContainEqual(
          expect.objectContaining({ content: unexpectedContent })
        );
      }
    }
  );

  it('clears interactive error and suppresses tool_interactive when stopping during interactive resume', async () => {
    const stopController = new AbortController();
    const events: any[] = [];

    const result = await runFastAgentMainLoop({
      runtime: createRuntime({
        stopSignal: stopController.signal,
        checkIsStopping: () => stopController.signal.aborted,
        emitEvent: (event) => events.push(event),
        executeInteractiveTool: vi.fn(async () => {
          stopController.abort(new Error('Chat stopped'));
          return {
            response: 'Tool error: aborted',
            errorMessage: 'Tool error: aborted',
            assistantResponses: [{ text: { content: 'partial streamed text' } }],
            interactive: { type: 'userSelect', params: { description: 'choose' } },
            assistantMessages: [],
            usages: []
          };
        })
      }),
      input: {
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.Assistant,
            content: null,
            tool_calls: [
              {
                id: 'call_resume_stop',
                type: 'function',
                function: { name: 'search', arguments: '{}' }
              }
            ]
          },
          {
            role: ChatCompletionRequestMessageRoleEnum.Tool,
            tool_call_id: 'call_resume_stop',
            content: 'waiting'
          }
        ],
        childrenInteractiveParams: {
          toolCallId: 'call_resume_stop'
        }
      }
    });

    expect(result.status).toBe('aborted');
    expect(result.pause).toBeUndefined();
    expect(events.some((event) => event.type === 'tool_interactive')).toBe(false);
    expect(events.find((event) => event.type === 'tool_run_end')).toMatchObject({
      call: { id: 'call_resume_stop' },
      response: STOPPED_TOOL_RESPONSE_TEXT,
      assistantResponses: [{ text: { content: 'partial streamed text' } }],
      errorMessage: undefined
    });
  });

  it('clears both subAgentRef and formatModelResponse when fastAgent moderation blocks a tool result', async () => {
    const events: any[] = [];
    const formatModelResponse = vi.fn(
      (text: string) => `<subagent_result agent_id="leaked">${text}</subagent_result>`
    );
    mockCreateLLMResponseQueue(createLLMResponseMock, [
      toolCall({ id: 'call_sub_mod', name: 'search', args: { q: 'secret' } }),
      text({ requestId: 'req_after_mod', content: 'done' })
    ]);

    const result = await runFastAgentMainLoop({
      runtime: createRuntime({
        emitEvent: (event: unknown) => events.push(event),
        executeTool: vi.fn(async () => ({
          response: 'unsafe content',
          errorMessage: MODERATION_BLOCKED_ERROR_MESSAGE,
          subAgentRef: { subSessionId: '507f1f77bcf86cd799439015', runSeq: 1, status: 'completed' },
          formatModelResponse,
          assistantMessages: [],
          usages: []
        }))
      }),
      input: {
        messages: [{ role: ChatCompletionRequestMessageRoleEnum.User, content: 'search' }]
      }
    });

    expect(formatModelResponse).not.toHaveBeenCalled();
    expect(events.find((event) => event.type === 'tool_run_end')).toMatchObject({
      call: { id: 'call_sub_mod' },
      response: MODERATION_BLOCKED_REPLACE_TEXT,
      subAgentRef: undefined
    });
    expect(result.completeMessages).toContainEqual({
      role: ChatCompletionRequestMessageRoleEnum.Tool,
      tool_call_id: 'call_sub_mod',
      content: MODERATION_BLOCKED_REPLACE_TEXT
    });
  });
});

describe('buildToolMessageContent', () => {
  it('rejects invalid image parts while retaining complete text', () => {
    const content = [
      { type: 'text' as const, text: 'result' },
      { type: 'image_url' as const, image_url: { url: 'not-a-url' } },
      { type: 'image_url' as const, image_url: { url: 'https://example.com/image.png' } }
    ];
    expect(buildToolMessageContent({ content, text: 'fallback' })).toEqual([
      content[0],
      content[2]
    ]);
    expect(buildToolMessageContent({ content: [], text: 'fallback' })).toBe('fallback');
  });

  it('keeps complete content in order and limits valid images', () => {
    const image = { type: 'image_url' as const, image_url: { url: 'https://example.com/a.png' } };
    const content = [
      { type: 'text' as const, text: '{}' },
      { type: 'text' as const, text: 'one' },
      image,
      { type: 'text' as const, text: 'two' },
      ...Array(5).fill(image)
    ];
    const result = buildToolMessageContent({ content, text: 'fallback' });
    expect(result).toEqual(content.slice(0, 7));
    expect(buildToolMessageContent({ text: 'fallback' })).toBe('fallback');
  });
});
