import {
  ChatCompletionRequestMessageRoleEnum,
  ModelTypeEnum
} from '@fastgpt/global/core/ai/constants';
import { ChatFileTypeEnum } from '@fastgpt/global/core/chat/constants';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import type { countGptMessagesTokens } from '@fastgpt/service/common/string/tiktoken/index';
import type { AgentPlanType } from '@fastgpt/global/core/ai/agent/type';
import type { ChatCompletionTool } from '@fastgpt/global/core/ai/llm/type';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mockCreateLLMResponseQueue, text, toolCall } from './_mocks/llmQueue';

const {
  createLLMResponseMock,
  compressRequestMessagesMock,
  compressToolResponseMock,
  countGptMessagesTokensMock
} = vi.hoisted(() => ({
  createLLMResponseMock: vi.fn(),
  compressRequestMessagesMock: vi.fn(),
  compressToolResponseMock: vi.fn(),
  countGptMessagesTokensMock: vi.fn<typeof countGptMessagesTokens>(async () => 100)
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
  countGptMessagesTokens: countGptMessagesTokensMock
}));

vi.mock('@fastgpt/service/support/wallet/usage/utils', () => ({
  formatModelChars2Points: vi.fn(() => ({
    totalPoints: 1
  }))
}));

import { runAgentLoop } from '@fastgpt/service/core/ai/llm/agentLoop/provider/fastAgent/loop/base';

const modelData = {
  modelId: '68ad85a7463006c963799a05',
  type: ModelTypeEnum.llm,
  provider: 'openai',
  model: 'gpt-4',
  name: 'GPT-4',
  isActive: true,
  scope: 'system' as const,
  config: {
    maxContext: 128000,
    maxResponse: 4096,
    quoteMaxToken: 60000,
    functionCall: true,
    toolChoice: true,
    reasoning: false
  }
} as LLMModelDataType;

const searchTool: ChatCompletionTool = {
  type: 'function',
  function: {
    name: 'search',
    description: 'Search test data',
    parameters: {
      type: 'object',
      properties: {
        q: {
          type: 'string'
        }
      },
      required: ['q']
    }
  }
};

const calculatorTool: ChatCompletionTool = {
  type: 'function',
  function: {
    name: 'calculator',
    description: 'Calculate test data',
    parameters: {
      type: 'object',
      properties: {}
    }
  }
};

describe('runAgentLoop with mocked createLLMResponse', () => {
  it('appends a tool continuation after all paired tool results in the original context', async () => {
    const onUserMessage = vi.fn();
    const first = toolCall({ id: 'search-1', name: 'search', args: { q: 'original requirement' } });
    const second = toolCall({ id: 'calculate-1', name: 'calculator' });
    mockCreateLLMResponseQueue(createLLMResponseMock, [
      { ...first, toolCalls: [...first.toolCalls!, ...second.toolCalls!] },
      ({ body }) => {
        expect(body.messages.map((message) => message.role)).toEqual([
          'user',
          'assistant',
          'tool',
          'tool',
          'user'
        ]);
        expect(body.messages[0].content).toBe('original requirement');
        expect(body.messages.at(-1)).toMatchObject({
          role: 'user',
          content: 'Review the draft.',
          hideInUI: true
        });
        return text({ content: 'Reviewed.' });
      }
    ]);
    const result = await runAgentLoop({
      teamId: 'team-1',
      maxRunAgentTimes: 5,
      body: {
        model: modelData,
        messages: [{ role: 'user', content: 'original requirement' }],
        tools: [searchTool, calculatorTool]
      },
      isAborted: () => false,
      onRunTool: async ({ call }) => ({
        response: 'tool result',
        assistantMessages: [],
        usages: [],
        ...(call.id === 'search-1' && { continuationMessage: 'Review the draft.' })
      }),
      onRunInteractiveTool: vi.fn(),
      onUserMessage
    });
    expect(result.error).toBeUndefined();
    expect(onUserMessage).toHaveBeenCalledExactlyOnceWith({
      content: 'Review the draft.',
      source: 'server'
    });
  });

  it.each(['stop', 'pause', 'abort'] as const)(
    'does not append a tool continuation after %s',
    async (exit) => {
      let aborted = false;
      const onUserMessage = vi.fn();
      mockCreateLLMResponseQueue(createLLMResponseMock, [
        toolCall({ name: 'search', args: { q: 'test' } })
      ]);
      const result = await runAgentLoop({
        teamId: 'team-1',
        maxRunAgentTimes: 5,
        body: {
          model: modelData,
          messages: [{ role: 'user', content: 'test' }],
          tools: [searchTool]
        },
        isAborted: () => aborted,
        onRunTool: async () => {
          aborted = exit === 'abort';
          return {
            response: 'stopped',
            assistantMessages: [],
            usages: [],
            continuationMessage: 'Do not send.',
            ...(exit === 'stop' && { stop: true }),
            ...(exit === 'pause' && { interactive: { pending: true } })
          };
        },
        onRunInteractiveTool: vi.fn(),
        onUserMessage
      });
      expect(createLLMResponseMock).toHaveBeenCalledTimes(1);
      expect(onUserMessage).not.toHaveBeenCalled();
      expect(result.completeMessages).not.toContainEqual(
        expect.objectContaining({ content: 'Do not send.' })
      );
    }
  );

  beforeEach(() => {
    vi.clearAllMocks();
    countGptMessagesTokensMock.mockResolvedValue(100);
    compressRequestMessagesMock.mockImplementation(async ({ messages }) => ({
      messages
    }));
    compressToolResponseMock.mockImplementation(async ({ response }) => ({
      compressed: response
    }));
  });

  it('returns after a direct text response', async () => {
    const streamed: string[] = [];
    const onLLMRequestEnd = vi.fn();

    mockCreateLLMResponseQueue(createLLMResponseMock, [
      text({ requestId: 'req_direct', content: 'direct answer', reasoning: 'thinking' })
    ]);

    const result = await runAgentLoop({
      teamId: 'team-1',
      maxRunAgentTimes: 5,
      body: {
        model: modelData,
        stream: true,
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: 'hello'
          }
        ],
        tools: []
      },
      isAborted: () => false,
      onRunTool: vi.fn(),
      onRunInteractiveTool: vi.fn(),
      onLLMRequestEnd,
      onStreaming: ({ text }) => streamed.push(text)
    });

    expect(createLLMResponseMock).toHaveBeenCalledTimes(1);
    expect(result.requestIds).toEqual(['req_direct']);
    expect(result.finish_reason).toBe('stop');
    expect(result.assistantMessages).toEqual([
      {
        role: 'assistant',
        content: 'direct answer',
        reasoning_content: 'thinking'
      }
    ]);
    expect(streamed).toEqual(['direct answer']);
    expect(onLLMRequestEnd).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: 'req_direct',
        finishReason: 'stop',
        usage: {
          inputTokens: 100,
          outputTokens: 30,
          totalPoints: 1
        }
      })
    );
    expect(result.inputTokens).toBe(100);
    expect(result.outputTokens).toBe(30);
    expect(result.llmTotalPoints).toBe(1);
  });

  it('reads the current active plan when checking context compression', async () => {
    const activePlan = {
      planId: 'plan_current',
      name: 'Current plan',
      steps: [
        {
          id: 'step_current',
          name: 'Current step',
          status: 'in_progress'
        }
      ]
    } satisfies AgentPlanType;
    const getActivePlan = vi.fn(() => activePlan);
    mockCreateLLMResponseQueue(createLLMResponseMock, [
      text({ requestId: 'req_direct', content: 'direct answer' })
    ]);

    await runAgentLoop({
      teamId: 'team-1',
      maxRunAgentTimes: 5,
      body: {
        model: modelData,
        stream: true,
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: 'hello'
          }
        ],
        tools: []
      },
      getActivePlan,
      isAborted: () => false,
      onRunTool: vi.fn(),
      onRunInteractiveTool: vi.fn()
    });

    expect(getActivePlan).toHaveBeenCalledTimes(1);
    expect(compressRequestMessagesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        activePlan
      })
    );
  });

  it('returns context checkpoint generated during request message compression', async () => {
    const contextCheckpoint = '<context_checkpoint>compressed history</context_checkpoint>';
    const compressedUsage = {
      moduleName: 'account_usage:compress_llm_messages',
      modelId: '507f1f77bcf86cd799439011',
      totalPoints: 0,
      inputTokens: 40,
      outputTokens: 10
    };
    const onAfterCompressContext = vi.fn();

    compressRequestMessagesMock.mockImplementation(async ({ messages }) => ({
      messages: [
        {
          role: ChatCompletionRequestMessageRoleEnum.User,
          content: contextCheckpoint,
          hideInUI: true
        },
        ...messages
      ],
      usage: compressedUsage,
      requestIds: ['req_compress'],
      contextCheckpoint
    }));
    mockCreateLLMResponseQueue(createLLMResponseMock, [
      text({ requestId: 'req_direct', content: 'direct answer' })
    ]);

    const result = await runAgentLoop({
      teamId: 'team-1',
      maxRunAgentTimes: 5,
      body: {
        model: modelData,
        stream: true,
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: 'hello'
          }
        ],
        tools: []
      },
      isAborted: () => false,
      onRunTool: vi.fn(),
      onRunInteractiveTool: vi.fn(),
      onAfterCompressContext
    });

    expect(result.contextCheckpoint).toEqual(contextCheckpoint);
    expect(onAfterCompressContext).toHaveBeenCalledWith(
      expect.objectContaining({
        usage: compressedUsage,
        requestIds: ['req_compress'],
        contextCheckpoint
      })
    );
  });

  it('applies local context checkpoint compression even without usage', async () => {
    const contextCheckpoint = '<context_checkpoint>local structured history</context_checkpoint>';
    const onLLMRequestEnd = vi.fn();
    const onAfterCompressContext = vi.fn();

    compressRequestMessagesMock.mockImplementation(async () => ({
      messages: [
        {
          role: ChatCompletionRequestMessageRoleEnum.User,
          content: contextCheckpoint,
          hideInUI: true
        }
      ],
      requestIds: [],
      contextCheckpoint
    }));
    mockCreateLLMResponseQueue(createLLMResponseMock, [
      text({ requestId: 'req_direct', content: 'direct answer' })
    ]);

    const result = await runAgentLoop({
      teamId: 'team-1',
      maxRunAgentTimes: 5,
      body: {
        model: modelData,
        stream: true,
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: 'hello'
          }
        ],
        tools: []
      },
      onLLMRequestEnd,
      isAborted: () => false,
      onRunTool: vi.fn(),
      onRunInteractiveTool: vi.fn(),
      onAfterCompressContext
    });

    expect(result.contextCheckpoint).toEqual(contextCheckpoint);
    expect(createLLMResponseMock.mock.calls[0][0].body.messages[0]).toEqual({
      role: ChatCompletionRequestMessageRoleEnum.User,
      content: contextCheckpoint,
      hideInUI: true
    });
    expect(onAfterCompressContext).toHaveBeenCalledWith(
      expect.objectContaining({
        usage: undefined,
        requestIds: [],
        contextCheckpoint
      })
    );
    expect(onLLMRequestEnd).toHaveBeenCalledTimes(1);
    expect(onLLMRequestEnd).toHaveBeenCalledWith(
      expect.objectContaining({ usage: expect.any(Object) })
    );
  });

  it('reuses request message tokens and counts only appended messages between turns', async () => {
    countGptMessagesTokensMock
      .mockResolvedValueOnce(11)
      .mockResolvedValueOnce(17)
      .mockResolvedValue(100);
    compressRequestMessagesMock.mockImplementation(async ({ messages, messageTokens }) => ({
      messages,
      messageTokens: messageTokens ?? 1000
    }));
    const onRunTool = vi.fn(async () => ({
      response: 'search result',
      assistantMessages: [],
      usages: []
    }));

    mockCreateLLMResponseQueue(createLLMResponseMock, [
      toolCall({
        id: 'call_search',
        name: 'search',
        args: {
          q: 'FastGPT'
        }
      }),
      text({ requestId: 'req_final', content: 'final answer' })
    ]);

    await runAgentLoop({
      teamId: 'team-1',
      maxRunAgentTimes: 5,
      body: {
        model: modelData,
        stream: true,
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: 'search FastGPT'
          }
        ],
        tools: [searchTool]
      },
      isAborted: () => false,
      onRunTool,
      onRunInteractiveTool: vi.fn()
    });

    expect(compressRequestMessagesMock).toHaveBeenCalledTimes(2);
    expect(compressRequestMessagesMock.mock.calls[0][0].messageTokens).toBeUndefined();
    expect(compressRequestMessagesMock.mock.calls[0][0].tools).toEqual([searchTool]);
    expect(compressRequestMessagesMock.mock.calls[1][0].messageTokens).toBe(1028);
    expect(compressRequestMessagesMock.mock.calls[1][0].tools).toEqual([searchTool]);
    expect(countGptMessagesTokensMock.mock.calls[0][0].messages).toEqual([
      expect.objectContaining({
        role: ChatCompletionRequestMessageRoleEnum.Assistant
      })
    ]);
    expect(countGptMessagesTokensMock.mock.calls[1][0].messages).toEqual([
      expect.objectContaining({
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        content: 'search result'
      })
    ]);
  });

  it('executes a tool call and feeds the tool response into the next LLM request', async () => {
    const onRunTool = vi.fn(async () => ({
      response: 'search result',
      assistantMessages: [],
      usages: []
    }));

    mockCreateLLMResponseQueue(createLLMResponseMock, [
      toolCall({
        id: 'call_search',
        name: 'search',
        args: {
          q: 'FastGPT'
        }
      }),
      text({ requestId: 'req_final', content: 'final answer' })
    ]);

    const result = await runAgentLoop({
      teamId: 'team-1',
      maxRunAgentTimes: 5,
      body: {
        model: modelData,
        stream: true,
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: 'search FastGPT'
          }
        ],
        tools: [searchTool]
      },
      isAborted: () => false,
      onRunTool,
      onRunInteractiveTool: vi.fn()
    });

    expect(createLLMResponseMock).toHaveBeenCalledTimes(2);
    expect(onRunTool).toHaveBeenCalledWith({
      assistantMessage: {
        role: 'assistant',
        tool_calls: [
          {
            id: 'call_search',
            type: 'function',
            function: {
              name: 'search',
              arguments: '{"q":"FastGPT"}'
            }
          }
        ]
      },
      call: {
        id: 'call_search',
        type: 'function',
        function: {
          name: 'search',
          arguments: '{"q":"FastGPT"}'
        }
      },
      messages: [
        {
          role: 'user',
          content: 'search FastGPT'
        }
      ]
    });

    const secondLLMCall = createLLMResponseMock.mock.calls[1][0];
    expect(createLLMResponseMock.mock.calls[0][0].fileContext).toBeDefined();
    expect(secondLLMCall.fileContext).toBe(createLLMResponseMock.mock.calls[0][0].fileContext);
    expect(secondLLMCall.body.messages).toContainEqual({
      role: 'tool',
      tool_call_id: 'call_search',
      content: 'search result'
    });
    expect(result.requestIds).toEqual(['req_call_search', 'req_final']);
    expect(result.assistantMessages.at(-1)).toEqual({
      role: 'assistant',
      content: 'final answer'
    });
  });

  describe('consecutive tool batches', () => {
    const batch = (round: number, names = ['search']) => ({
      requestId: `req_${round}`,
      finishReason: 'tool_calls' as const,
      toolCalls: names.map((name, index) => ({
        id: `call_${round}_${index}`,
        type: 'function' as const,
        function: { name, arguments: '{}' }
      })),
      inputTokens: 100,
      outputTokens: 20
    });
    const repeated = (names?: string[]) => Array.from({ length: 5 }, (_, i) => batch(i, names));
    const final = text({ content: 'final answer' });
    const setup = () => ({
      teamId: 'team-1',
      maxRunAgentTimes: 10,
      body: {
        model: modelData,
        messages: [{ role: 'user' as const, content: 'search' }],
        tools: [searchTool, calculatorTool]
      },
      isAborted: () => false,
      onRunTool: vi.fn(async () => ({ response: 'result', assistantMessages: [], usages: [] })),
      onRunInteractiveTool: vi.fn(),
      onUserMessage: vi.fn(),
      onToolRunEnd: vi.fn(),
      onToolRunStart: vi.fn()
    });

    it.each([false, true])(
      'keeps tools enabled with one hidden instruction, overflow retry=%s',
      async (retry) => {
        const options = setup();
        if (retry) {
          // 强制压缩会替换整段历史，不保留末尾隐藏消息。
          compressRequestMessagesMock.mockImplementation(async ({ messages, force }) =>
            force
              ? { messages: [{ role: 'user', content: 'checkpoint', hideInUI: true }] }
              : { messages }
          );
        }
        const overflow = {
          requestId: 'overflow',
          finishReason: 'error' as const,
          error: new Error('prompt is too long: 12000 tokens > 8192 maximum')
        };
        mockCreateLLMResponseQueue(createLLMResponseMock, [
          ...repeated(),
          ...(retry ? [overflow] : []),
          final
        ]);
        const result = await runAgentLoop(options);
        expect(result.error).toBeUndefined();
        expect(options.onRunTool).toHaveBeenCalledTimes(5);
        expect(options.onUserMessage).toHaveBeenCalledExactlyOnceWith({
          source: 'server',
          content: expect.stringContaining('Do not repeat')
        });
        const attempts = createLLMResponseMock.mock.calls.slice(5);
        expect(attempts).toHaveLength(retry ? 2 : 1);
        for (const [{ body }] of attempts) {
          expect(body).toMatchObject({
            tool_choice: 'auto',
            tools: options.body.tools,
            parallel_tool_calls: true
          });
          expect(
            body.messages.filter(
              (message: { content?: unknown }) =>
                message.content === options.onUserMessage.mock.calls[0][0].content
            )
          ).toEqual([expect.objectContaining({ role: 'user', hideInUI: true })]);
        }
        if (retry) expect(attempts[1][0].body.messages[0].content).toBe('checkpoint');
        expect(result.assistantMessages.slice(-3)).toEqual([
          { role: 'tool', tool_call_id: 'call_4_0', content: 'result' },
          { role: 'user', hideInUI: true, content: options.onUserMessage.mock.calls[0][0].content },
          { role: 'assistant', content: 'final answer' }
        ]);
      }
    );

    it.each([true, false])(
      'blocks the whole repeated batch before dispatch, native=%s',
      async (native) => {
        const options = setup();
        const names = ['search', 'calculator'];
        const completionPolicy = vi.fn();
        mockCreateLLMResponseQueue(createLLMResponseMock, [
          ...repeated(names),
          { ...batch(5, names), answerText: native ? 'still trying' : '' },
          final
        ]);
        const result = await runAgentLoop({
          ...options,
          lang: 'zh-CN',
          completionPolicy,
          batchToolSize: 2,
          body: {
            ...options.body,
            model: { ...modelData, config: { ...modelData.config, toolChoice: native } }
          }
        });
        expect(options.onRunTool).toHaveBeenCalledTimes(10);
        expect(options.onToolRunStart).toHaveBeenCalledTimes(10);
        expect(options.onToolRunEnd).toHaveBeenCalledTimes(12);
        expect(completionPolicy).not.toHaveBeenCalled();
        expect(result.error).toEqual(
          expect.objectContaining({ message: expect.stringContaining('已停止重复调用') })
        );
        expect(result.requestIds).toHaveLength(6);
        expect(result).toMatchObject({
          inputTokens: 600,
          outputTokens: 120,
          llmTotalPoints: 6,
          finish_reason: 'tool_calls'
        });
        const skipped = names.map((_, i) => ({
          role: 'tool',
          tool_call_id: `call_5_${i}`,
          content: result.error.message
        }));
        expect(result.assistantMessages.slice(-2)).toEqual(skipped);
        expect(result.completeMessages.slice(-2)).toEqual(skipped);
        for (const [event] of options.onToolRunEnd.mock.calls.slice(-2)) {
          expect(event).toMatchObject({ response: result.error.message, seconds: 0, usages: [] });
        }
      }
    );

    it('preserves dynamic visibility and moderation when skipping repeated calls', async () => {
      const options = setup();
      const calls = Array.from({ length: 6 }, (_, i) => {
        const item = batch(i, ['search', 'calculator']);
        return { ...item, blockedToolCalls: { [item.toolCalls[1].id]: 'moderation' as const } };
      });
      mockCreateLLMResponseQueue(createLLMResponseMock, calls);
      const result = await runAgentLoop({
        ...options,
        onRunTool: async () => ({
          response: 'internal',
          internalOnly: true,
          hideInUI: true,
          assistantMessages: [],
          usages: []
        })
      });
      const ends = options.onToolRunEnd.mock.calls.map(([event]) => event);
      expect(ends.at(-2)).toMatchObject({
        internalOnly: true,
        hideInUI: true,
        response: result.error.message
      });
      expect(ends.at(-1).response).toBe(ends[1].response);
      expect(ends.at(-1).response).not.toBe(result.error.message);
    });

    it.each(['new arguments', 'reordered batch', 'corrected empty arguments'])(
      'allows %s after the warning',
      async (change) => {
        const options = setup();
        const names = ['search', 'calculator'];
        const first = repeated(names).map((item) => ({
          ...item,
          ...(change === 'corrected empty arguments' && {
            blockedToolCalls: { [item.toolCalls[0].id]: 'invalid_args' as const }
          })
        }));
        const next = batch(5, change === 'reordered batch' ? [...names].reverse() : names);
        if (change === 'new arguments') next.toolCalls[0].function.arguments = '{"q":"new"}';
        mockCreateLLMResponseQueue(createLLMResponseMock, [...first, next, final]);
        const result = await runAgentLoop(options);
        expect(result.error).toBeUndefined();
        expect(options.onUserMessage).toHaveBeenCalledTimes(1);
        expect(options.onRunTool).toHaveBeenCalledTimes(
          change === 'corrected empty arguments' ? 7 : 12
        );
        expect(result.assistantMessages.at(-1)).toEqual({
          role: 'assistant',
          content: 'final answer'
        });
      }
    );

    it.each(['step', 'round', 'pause', 'stop', 'cancel'])(
      'does not prompt after a fifth-round %s exit',
      async (exit) => {
        const options = setup();
        mockCreateLLMResponseQueue(createLLMResponseMock, repeated());
        let steps = 0;
        let cancelled = false;
        await runAgentLoop({
          ...options,
          maxRunAgentTimes: exit === 'round' ? 5 : 10,
          consumeStep: () => exit !== 'step' || ++steps <= 5,
          isAborted: () => cancelled,
          onRunTool: async ({ call }) => {
            const last = call.id === 'call_4_0';
            cancelled = last && exit === 'cancel';
            return {
              response: 'result',
              assistantMessages: [],
              usages: [],
              stop: last && exit === 'stop',
              ...(last && exit === 'pause' && { interactive: { pending: true } })
            };
          }
        });
        expect(createLLMResponseMock).toHaveBeenCalledTimes(5);
        expect(options.onToolRunEnd).toHaveBeenCalledTimes(5);
        expect(options.onUserMessage).not.toHaveBeenCalled();
      }
    );

    it.each(['tool', 'order', 'answer', 'pagination'])(
      'breaks the streak on a change in %s',
      async (change) => {
        const options = setup();
        const calls = Array.from({ length: 9 }, (_, i) => {
          const names = change === 'order' ? ['search', 'calculator'] : ['search'];
          if (i === 4 && change === 'order') names.reverse();
          if (i === 4 && change === 'tool') names[0] = 'calculator';
          if (change === 'pagination')
            return toolCall({
              id: 'page_' + i,
              name: 'read_tool_output',
              args: { spillId: 'sp_123456', startLine: 10 + i, lineCount: 50 }
            });
          return {
            ...batch(i, names),
            answerText: i === 4 && change === 'answer' ? 'progress' : ''
          };
        });
        mockCreateLLMResponseQueue(createLLMResponseMock, [...calls, final]);
        const result = await runAgentLoop(options);
        expect(result.error).toBeUndefined();
        expect(createLLMResponseMock).toHaveBeenCalledTimes(10);
        expect(options.onUserMessage).not.toHaveBeenCalled();
      }
    );
  });

  it('keeps child nodeResponseId only inside interactive when a tool call pauses', async () => {
    const onRunTool = vi.fn(async () => ({
      response: 'waiting for user selection',
      assistantMessages: [],
      usages: [],
      interactive: {
        type: 'userSelect',
        nodeResponseId: 'child_select_response',
        entryNodeIds: ['select_node'],
        memoryEdges: [],
        nodeOutputs: [],
        params: {
          description: 'Choose one',
          userSelectOptions: []
        }
      }
    }));

    mockCreateLLMResponseQueue(createLLMResponseMock, [
      toolCall({
        id: 'call_search',
        name: 'search',
        args: {
          q: 'FastGPT'
        }
      }),
      text({ requestId: 'req_should_not_be_used', content: 'unused' })
    ]);

    const result = await runAgentLoop({
      teamId: 'team-1',
      maxRunAgentTimes: 5,
      body: {
        model: modelData,
        stream: true,
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: 'search FastGPT'
          }
        ],
        tools: [searchTool]
      },
      isAborted: () => false,
      onRunTool,
      onRunInteractiveTool: vi.fn()
    });

    expect(createLLMResponseMock).toHaveBeenCalledTimes(1);
    expect(result.pause).toEqual(
      expect.objectContaining({
        interactive: expect.objectContaining({
          nodeResponseId: 'child_select_response'
        }),
        toolCallId: 'call_search'
      })
    );
    expect(result.pause).not.toEqual(
      expect.objectContaining({
        nodeResponseId: expect.anything()
      })
    );
  });

  it('feeds the compressed tool response into the next LLM request', async () => {
    compressToolResponseMock.mockImplementation(async ({ response }) => ({
      compressed: `compressed:${response}`
    }));
    const onRunTool = vi.fn(async () => ({
      response: 'large search result',
      assistantMessages: [],
      usages: []
    }));

    mockCreateLLMResponseQueue(createLLMResponseMock, [
      toolCall({
        id: 'call_search',
        name: 'search',
        args: {
          q: 'FastGPT'
        }
      }),
      text({ requestId: 'req_final', content: 'final answer' })
    ]);

    const result = await runAgentLoop({
      teamId: 'team-1',
      maxRunAgentTimes: 5,
      body: {
        model: modelData,
        stream: true,
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: 'search FastGPT'
          }
        ],
        tools: [searchTool]
      },
      isAborted: () => false,
      onRunTool,
      onRunInteractiveTool: vi.fn()
    });

    expect(createLLMResponseMock.mock.calls[1][0].body.messages).toContainEqual({
      role: 'tool',
      tool_call_id: 'call_search',
      content: 'compressed:large search result'
    });
    expect(result.assistantMessages).toContainEqual({
      role: 'tool',
      tool_call_id: 'call_search',
      content: 'compressed:large search result'
    });
  });

  it('normalizes empty tool response to none before feeding the next LLM request', async () => {
    const onRunTool = vi.fn(async () => ({
      response: '',
      assistantMessages: [],
      usages: []
    }));

    mockCreateLLMResponseQueue(createLLMResponseMock, [
      toolCall({
        id: 'call_search',
        name: 'search',
        args: {
          q: 'FastGPT'
        }
      }),
      text({ requestId: 'req_final', content: 'final answer' })
    ]);

    const result = await runAgentLoop({
      teamId: 'team-1',
      maxRunAgentTimes: 5,
      body: {
        model: modelData,
        stream: true,
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: 'search FastGPT'
          }
        ],
        tools: [searchTool]
      },
      isAborted: () => false,
      onRunTool,
      onRunInteractiveTool: vi.fn()
    });

    expect(createLLMResponseMock.mock.calls[1][0].body.messages).toContainEqual({
      role: 'tool',
      tool_call_id: 'call_search',
      content: 'none'
    });
    expect(result.assistantMessages).toContainEqual({
      role: 'tool',
      tool_call_id: 'call_search',
      content: 'none'
    });
  });

  it('normalizes empty compressed tool response to none', async () => {
    compressToolResponseMock.mockImplementation(async () => ({
      compressed: ''
    }));
    const onRunTool = vi.fn(async () => ({
      response: 'raw response',
      assistantMessages: [],
      usages: []
    }));

    mockCreateLLMResponseQueue(createLLMResponseMock, [
      toolCall({
        id: 'call_search',
        name: 'search',
        args: {
          q: 'FastGPT'
        }
      }),
      text({ requestId: 'req_final', content: 'final answer' })
    ]);

    const result = await runAgentLoop({
      teamId: 'team-1',
      maxRunAgentTimes: 5,
      body: {
        model: modelData,
        stream: true,
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: 'search FastGPT'
          }
        ],
        tools: [searchTool]
      },
      isAborted: () => false,
      onRunTool,
      onRunInteractiveTool: vi.fn()
    });

    expect(createLLMResponseMock.mock.calls[1][0].body.messages).toContainEqual({
      role: 'tool',
      tool_call_id: 'call_search',
      content: 'none'
    });
    expect(result.assistantMessages).toContainEqual({
      role: 'tool',
      tool_call_id: 'call_search',
      content: 'none'
    });
  });

  it('passes reasoning effort into context and tool response compression', async () => {
    compressRequestMessagesMock.mockImplementation(async ({ messages }) => ({
      messages
    }));
    compressToolResponseMock.mockImplementation(async ({ response }) => ({
      compressed: response
    }));
    const onRunTool = vi.fn(async () => ({
      response: 'tool result',
      assistantMessages: [],
      usages: []
    }));

    mockCreateLLMResponseQueue(createLLMResponseMock, [
      toolCall({
        id: 'call_search',
        name: 'search',
        args: {
          q: 'FastGPT'
        }
      }),
      text({ requestId: 'req_final', content: 'final answer' })
    ]);

    await runAgentLoop({
      teamId: 'team-1',
      maxRunAgentTimes: 5,
      body: {
        model: modelData,
        reasoning_effort: 'high',
        stream: true,
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: 'search FastGPT'
          }
        ],
        tools: [searchTool]
      },
      isAborted: () => false,
      onRunTool,
      onRunInteractiveTool: vi.fn()
    });

    expect(compressRequestMessagesMock.mock.calls[0][0].reasoningEffort).toBe('high');
    expect(compressToolResponseMock.mock.calls[0][0].reasoningEffort).toBe('high');
  });

  it.each(
    [false, true].flatMap((previousSuccess) =>
      [false, true].map((usedUserOpenAIKey) => ({ previousSuccess, usedUserOpenAIKey }))
    )
  )(
    'counts errored request usage: previousSuccess=$previousSuccess, userKey=$usedUserOpenAIKey',
    async ({ previousSuccess, usedUserOpenAIKey }) => {
      const error = new Error(
        'LLM tool call error: no valid tool calls matched the requested tools.'
      );
      const onLLMRequestEnd = vi.fn();
      const onRunTool = vi.fn(async () => ({
        response: 'search result',
        assistantMessages: [],
        usages: []
      }));
      mockCreateLLMResponseQueue(createLLMResponseMock, [
        ...(previousSuccess
          ? [{ ...toolCall({ id: 'search', name: 'search' }), usedUserOpenAIKey }]
          : []),
        {
          requestId: 'req_error',
          finishReason: 'tool_calls',
          error,
          inputTokens: 40,
          outputTokens: 8,
          usedUserOpenAIKey
        }
      ]);

      const result = await runAgentLoop({
        maxRunAgentTimes: 5,
        body: {
          model: modelData,
          stream: true,
          messages: [{ role: 'user', content: 'search' }],
          tools: [searchTool]
        },
        teamId: 'team_1',
        isAborted: () => false,
        onRunTool,
        onRunInteractiveTool: vi.fn(),
        onLLMRequestEnd
      });

      const requestCount = previousSuccess ? 2 : 1;
      expect(createLLMResponseMock).toHaveBeenCalledTimes(requestCount);
      expect(onRunTool).toHaveBeenCalledTimes(previousSuccess ? 1 : 0);
      expect(result.error).toBe(error);
      expect(result.finish_reason).toBe('tool_calls');
      expect(result.requestIds).toEqual(
        previousSuccess ? ['req_search', 'req_error'] : ['req_error']
      );
      expect(result.inputTokens).toBe(previousSuccess ? 140 : 40);
      expect(result.outputTokens).toBe(previousSuccess ? 28 : 8);
      expect(result.llmTotalPoints).toBe(usedUserOpenAIKey ? 0 : requestCount);

      // 返回汇总与逐次用量事件一致，错误轮只计一次；用户 key 保留 token，积分为零。
      expect(onLLMRequestEnd).toHaveBeenCalledTimes(requestCount);
      expect(onLLMRequestEnd).toHaveBeenLastCalledWith(
        expect.objectContaining({ requestId: 'req_error', finishReason: 'tool_calls', error })
      );
      const usages = onLLMRequestEnd.mock.calls.map(([event]) => event.usage);
      expect(usages.reduce((sum, usage) => sum + usage.inputTokens, 0)).toBe(result.inputTokens);
      expect(usages.reduce((sum, usage) => sum + usage.outputTokens, 0)).toBe(result.outputTokens);
      expect(usages.reduce((sum, usage) => sum + usage.totalPoints, 0)).toBe(result.llmTotalPoints);
    }
  );

  it.each([true, false])(
    'feeds back all truncated tool calls and lets the model recover: nativeToolChoice=%s',
    async (nativeToolChoice) => {
      const onRunTool = vi.fn(async () => ({
        response: 'Search completed.',
        assistantMessages: [],
        usages: []
      }));
      const onRunInteractiveTool = vi.fn();
      const onToolRunStart = vi.fn();
      const onToolRunEnd = vi.fn();
      const onLLMRequestEnd = vi.fn();
      const truncated = toolCall({ name: 'search', args: '{"q":"incomplete' });
      const parallel = toolCall({ name: 'calculator' });
      const calls = [...truncated.toolCalls!, ...parallel.toolCalls!];
      const recovered = toolCall({ id: 'recovered', name: 'search', args: { q: 'short query' } });
      mockCreateLLMResponseQueue(createLLMResponseMock, [
        {
          ...truncated,
          finishReason: 'length',
          toolCalls: calls,
          blockedToolCalls: Object.fromEntries(calls.map((c) => [c.id, 'length' as const]))
        },
        ({ body }) => {
          // 下一轮请求前，整批工具只收到未执行说明；原始参数不能到达执行器。
          expect(onRunTool).not.toHaveBeenCalled();
          expect(onToolRunStart).not.toHaveBeenCalled();
          expect(compressToolResponseMock).not.toHaveBeenCalled();
          expect(body.messages.slice(1)).toEqual([
            { role: 'assistant', tool_calls: calls },
            ...calls.map((call) => ({
              role: 'tool',
              tool_call_id: call.id,
              content: expect.stringContaining('Tool not executed:')
            }))
          ]);
          expect(onToolRunEnd).toHaveBeenCalledTimes(2);
          for (const call of calls) {
            expect(onToolRunEnd).toHaveBeenCalledWith(
              expect.objectContaining({
                call,
                response: expect.stringContaining('Retry with shorter, complete arguments'),
                errorMessage: expect.stringContaining('Tool not executed:'),
                seconds: 0,
                usages: []
              })
            );
          }
          return recovered;
        },
        text({ requestId: 'req_final', content: 'Done.' })
      ]);

      const result = await runAgentLoop({
        maxRunAgentTimes: 5,
        batchToolSize: 2,
        teamId: 'team_1',
        body: {
          model: {
            ...modelData,
            config: { ...modelData.config, toolChoice: nativeToolChoice }
          },
          messages: [{ role: 'user', content: 'search and calculate' }],
          tools: [searchTool, calculatorTool]
        },
        isAborted: () => false,
        onRunTool,
        onRunInteractiveTool,
        onToolRunStart,
        onToolRunEnd,
        onLLMRequestEnd
      });

      expect(onRunTool).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ call: recovered.toolCalls![0] })
      );
      expect(onRunInteractiveTool).not.toHaveBeenCalled();
      expect(createLLMResponseMock).toHaveBeenCalledTimes(3);
      expect(result.error).toBeUndefined();
      expect(result.finish_reason).toBe('stop');
      expect(result.inputTokens).toBe(300);
      expect(result.outputTokens).toBe(70);
      expect(result.llmTotalPoints).toBe(3);
      expect(result.requestIds).toEqual(['req_search', 'req_recovered', 'req_final']);
      expect(result.assistantMessages.at(-1)).toEqual({ role: 'assistant', content: 'Done.' });
      expect(onLLMRequestEnd).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          error: undefined,
          requestId: 'req_search',
          finishReason: 'length',
          usage: { inputTokens: 100, outputTokens: 20, totalPoints: 1 }
        })
      );
    }
  );

  it('preserves provider errors on a length-limited tool response', async () => {
    const error = new Error('Provider failed');
    const onRunTool = vi.fn();
    const onToolRunEnd = vi.fn();
    mockCreateLLMResponseQueue(createLLMResponseMock, [
      { ...toolCall({ name: 'search' }), finishReason: 'length', error }
    ]);
    const result = await runAgentLoop({
      teamId: 'team_1',
      maxRunAgentTimes: 5,
      body: {
        model: modelData,
        messages: [{ role: 'user', content: 'search' }],
        tools: [searchTool]
      },
      isAborted: () => false,
      onRunTool,
      onRunInteractiveTool: vi.fn(),
      onToolRunEnd
    });

    expect(result.error).toBe(error);
    expect(result.finish_reason).toBe('length');
    expect(createLLMResponseMock).toHaveBeenCalledTimes(1);
    expect(onRunTool).not.toHaveBeenCalled();
    expect(onToolRunEnd).not.toHaveBeenCalled();
    expect(result.assistantMessages).toEqual([]);
    expect(result.inputTokens).toBe(100);
    expect(result.outputTokens).toBe(20);
    expect(result.llmTotalPoints).toBe(1);
  });

  it('preserves a text-only answer stopped at the output limit', async () => {
    mockCreateLLMResponseQueue(createLLMResponseMock, [
      { ...text({ content: 'Partial answer' }), finishReason: 'length' }
    ]);
    const onRunTool = vi.fn();
    const result = await runAgentLoop({
      teamId: 'team_1',
      maxRunAgentTimes: 5,
      body: {
        model: modelData,
        messages: [{ role: 'user', content: 'answer' }],
        tools: []
      },
      isAborted: () => false,
      onRunTool,
      onRunInteractiveTool: vi.fn()
    });

    expect(result.error).toBeUndefined();
    expect(result.finish_reason).toBe('length');
    expect(result.assistantMessages).toEqual([
      expect.objectContaining({ content: 'Partial answer' })
    ]);
    expect(onRunTool).not.toHaveBeenCalled();
  });

  it('keeps requestId and usage when LLM returns empty tool_calls finish', async () => {
    const onLLMRequestEnd = vi.fn();

    mockCreateLLMResponseQueue(createLLMResponseMock, [
      {
        requestId: 'req_empty_tool_calls',
        finishReason: 'tool_calls',
        responseEmptyTip: 'chat:LLM_model_response_empty',
        inputTokens: 5396,
        outputTokens: 38
      }
    ]);

    const result = await runAgentLoop({
      teamId: 'team-1',
      maxRunAgentTimes: 5,
      body: {
        model: modelData,
        stream: true,
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: 'call a tool'
          }
        ],
        tools: [searchTool]
      },
      isAborted: () => false,
      onRunTool: vi.fn(),
      onRunInteractiveTool: vi.fn(),
      onLLMRequestEnd
    });

    expect(result.error).toBe('chat:LLM_model_response_empty');
    expect(result.finish_reason).toBe('tool_calls');
    expect(result.requestIds).toEqual(['req_empty_tool_calls']);
    expect(result.inputTokens).toBe(5396);
    expect(result.outputTokens).toBe(38);
    expect(result.assistantMessages).toEqual([]);
    expect(result.completeMessages).toEqual([
      {
        role: ChatCompletionRequestMessageRoleEnum.User,
        content: 'call a tool'
      }
    ]);
    expect(onLLMRequestEnd).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: 'req_empty_tool_calls',
        finishReason: 'tool_calls',
        error: 'chat:LLM_model_response_empty',
        usage: {
          inputTokens: 5396,
          outputTokens: 38,
          totalPoints: 1
        }
      })
    );
  });

  it('emits tool response compression request ids and running time', async () => {
    vi.useFakeTimers();
    const onToolRunEnd = vi.fn();
    compressToolResponseMock.mockImplementation(async ({ response }) => {
      await vi.advanceTimersByTimeAsync(1234);
      return {
        compressed: `compressed:${response}`,
        usage: {
          moduleName: 'account_usage:tool_response_compress',
          modelId: '507f1f77bcf86cd799439011',
          totalPoints: 0.2,
          inputTokens: 40,
          outputTokens: 10
        },
        requestIds: ['req_tool_chunk_1', 'req_tool_chunk_2']
      };
    });
    const onRunTool = vi.fn(async () => ({
      response: 'large search result',
      assistantMessages: [],
      usages: []
    }));

    mockCreateLLMResponseQueue(createLLMResponseMock, [
      toolCall({
        id: 'call_search',
        name: 'search',
        args: {
          q: 'FastGPT'
        }
      }),
      text({ requestId: 'req_final', content: 'final answer' })
    ]);

    try {
      await runAgentLoop({
        teamId: 'team-1',
        maxRunAgentTimes: 5,
        body: {
          model: modelData,
          stream: true,
          messages: [
            {
              role: ChatCompletionRequestMessageRoleEnum.User,
              content: 'search FastGPT'
            }
          ],
          tools: [searchTool]
        },
        isAborted: () => false,
        onRunTool,
        onRunInteractiveTool: vi.fn(),
        onToolRunEnd
      });
    } finally {
      vi.useRealTimers();
    }

    expect(onToolRunEnd).toHaveBeenCalledWith(
      expect.objectContaining({
        response: 'compressed:large search result',
        seconds: 1.23,
        toolResponseCompress: expect.objectContaining({
          requestIds: ['req_tool_chunk_1', 'req_tool_chunk_2'],
          seconds: 1.23
        })
      })
    );
    expect(onToolRunEnd.mock.calls[0]?.[0]).not.toHaveProperty('rawResponse');
  });

  it('forwards tool call events from createLLMResponse without replaying final tool calls', async () => {
    const onToolCall = vi.fn();
    const weatherCall = {
      id: 'call_weather',
      type: 'function' as const,
      function: {
        name: 'weather',
        arguments: '{"city":"Beijing"}'
      }
    };
    const timeCall = {
      id: 'call_time',
      type: 'function' as const,
      function: {
        name: 'time',
        arguments: '{}'
      }
    };

    mockCreateLLMResponseQueue(createLLMResponseMock, [
      {
        requestId: 'req_parallel_tools',
        finishReason: 'tool_calls',
        toolCalls: [weatherCall, timeCall],
        inputTokens: 100,
        outputTokens: 20
      },
      text({ requestId: 'req_final', content: 'final answer' })
    ]);

    await runAgentLoop({
      teamId: 'team-1',
      maxRunAgentTimes: 5,
      body: {
        model: modelData,
        stream: true,
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: 'call tools'
          }
        ],
        tools: [searchTool]
      },
      isAborted: () => false,
      onRunTool: vi.fn(async ({ call }) => ({
        response: `${call.id} result`,
        assistantMessages: [],
        usages: []
      })),
      onRunInteractiveTool: vi.fn(),
      onToolCall
    });

    expect(onToolCall).toHaveBeenCalledTimes(2);
    expect(onToolCall).toHaveBeenNthCalledWith(1, { call: weatherCall });
    expect(onToolCall).toHaveBeenNthCalledWith(2, { call: timeCall });
  });

  it('runs tools in batches and appends tool messages in model tool call order', async () => {
    const slowCall = {
      id: 'call_slow',
      type: 'function' as const,
      function: {
        name: 'search',
        arguments: '{"q":"slow"}'
      }
    };
    const fastCall = {
      id: 'call_fast',
      type: 'function' as const,
      function: {
        name: 'search',
        arguments: '{"q":"fast"}'
      }
    };

    mockCreateLLMResponseQueue(createLLMResponseMock, [
      {
        requestId: 'req_parallel_tools',
        finishReason: 'tool_calls',
        toolCalls: [slowCall, fastCall],
        inputTokens: 100,
        outputTokens: 20
      },
      text({ requestId: 'req_final', content: 'final answer' })
    ]);

    const result = await runAgentLoop({
      teamId: 'team-1',
      maxRunAgentTimes: 5,
      batchToolSize: 2,
      body: {
        model: modelData,
        stream: true,
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: 'call tools'
          }
        ],
        tools: [searchTool]
      },
      isAborted: () => false,
      onRunTool: vi.fn(async ({ call }) => {
        await new Promise((resolve) => setTimeout(resolve, call.id === 'call_slow' ? 20 : 0));

        return {
          response: `${call.id} result`,
          assistantMessages: [],
          usages: []
        };
      }),
      onRunInteractiveTool: vi.fn()
    });

    expect(result.completeMessages.filter((message) => message.role === 'tool')).toEqual([
      {
        role: 'tool',
        tool_call_id: 'call_slow',
        content: 'call_slow result'
      },
      {
        role: 'tool',
        tool_call_id: 'call_fast',
        content: 'call_fast result'
      }
    ]);
  });

  it('stops the loop when a tool handler returns stop=true', async () => {
    const onRunTool = vi.fn(async () => ({
      response: 'handled and stop',
      assistantMessages: [],
      usages: [],
      stop: true
    }));

    mockCreateLLMResponseQueue(createLLMResponseMock, [
      toolCall({
        id: 'call_search',
        name: 'search',
        args: {
          q: 'FastGPT'
        }
      }),
      text({ requestId: 'req_should_not_be_used', content: 'unused' })
    ]);

    const result = await runAgentLoop({
      teamId: 'team-1',
      maxRunAgentTimes: 5,
      body: {
        model: modelData,
        stream: true,
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: 'search FastGPT'
          }
        ],
        tools: [searchTool]
      },
      isAborted: () => false,
      onRunTool,
      onRunInteractiveTool: vi.fn()
    });

    expect(createLLMResponseMock).toHaveBeenCalledTimes(1);
    expect(result.requestIds).toEqual(['req_call_search']);
    expect(result.assistantMessages).toContainEqual({
      role: 'tool',
      tool_call_id: 'call_search',
      content: 'handled and stop'
    });
  });

  it('treats tool handler exceptions as tool responses and continues', async () => {
    const onToolRunEnd = vi.fn();

    mockCreateLLMResponseQueue(createLLMResponseMock, [
      toolCall({
        id: 'call_search',
        name: 'search',
        args: {
          q: 'FastGPT'
        }
      }),
      text({ requestId: 'req_final', content: 'final answer' })
    ]);

    const result = await runAgentLoop({
      teamId: 'team-1',
      maxRunAgentTimes: 5,
      body: {
        model: modelData,
        stream: true,
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: 'search FastGPT'
          }
        ],
        tools: [searchTool]
      },
      isAborted: () => false,
      onRunTool: vi.fn(async () => {
        throw new Error('network failed');
      }),
      onRunInteractiveTool: vi.fn(),
      onToolRunEnd
    });

    expect(createLLMResponseMock).toHaveBeenCalledTimes(2);
    expect(onToolRunEnd).toHaveBeenCalledWith(
      expect.objectContaining({
        call: expect.objectContaining({ id: 'call_search' }),
        response: 'Tool error: network failed',
        errorMessage: 'Tool error: network failed'
      })
    );
    expect(createLLMResponseMock.mock.calls[1][0].body.messages).toContainEqual({
      role: 'tool',
      tool_call_id: 'call_search',
      content: 'Tool error: network failed'
    });
    expect(result.assistantMessages).toContainEqual({
      role: 'tool',
      tool_call_id: 'call_search',
      content: 'Tool error: network failed'
    });
  });

  it('forwards outbound attachedMediaUrls from createLLMResponse to onRunTool', async () => {
    const attachedMediaUrls = new Map([
      ['https://files.example.com/photo.png', ChatFileTypeEnum.image]
    ] as const);
    const onRunTool = vi.fn(async () => ({
      response: 'ok',
      assistantMessages: [],
      usages: []
    }));
    mockCreateLLMResponseQueue(createLLMResponseMock, [
      {
        ...toolCall({
          id: 'call_read',
          name: 'search',
          args: { q: 'photo' }
        }),
        attachedMediaUrls
      },
      text({ requestId: 'req_final', content: 'done' })
    ]);

    await runAgentLoop({
      teamId: 'team-1',
      maxRunAgentTimes: 3,
      body: {
        model: modelData,
        stream: true,
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: 'Check https://files.example.com/photo.png'
          }
        ],
        tools: [searchTool]
      },
      isAborted: () => false,
      onRunTool,
      onRunInteractiveTool: vi.fn()
    });

    expect(onRunTool).toHaveBeenCalledWith(
      expect.objectContaining({
        attachedMediaUrls
      })
    );
  });

  it('aborts with budget error when consumeStep returns false and reports error when maxRunAgentTimes is reached', async () => {
    const consumeStep = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
    mockCreateLLMResponseQueue(createLLMResponseMock, [
      toolCall({ id: 'call_1', name: 'search', args: { q: 'a' } }),
      text({ requestId: 'req_never', content: 'never' })
    ]);
    const budgetRes = await runAgentLoop({
      teamId: 'team-1',
      maxRunAgentTimes: 5,
      consumeStep,
      body: {
        model: modelData,
        stream: true,
        messages: [{ role: ChatCompletionRequestMessageRoleEnum.User, content: 'go' }],
        tools: [searchTool]
      },
      isAborted: () => false,
      onRunTool: vi.fn(async () => ({ response: 'ok', assistantMessages: [], usages: [] })),
      onRunInteractiveTool: vi.fn()
    });
    expect(createLLMResponseMock).toHaveBeenCalledTimes(1);
    expect(budgetRes.error?.message).toBe('common:api_error.workflow_step_limit');

    createLLMResponseMock.mockClear();
    mockCreateLLMResponseQueue(createLLMResponseMock, [
      toolCall({ id: 'call_max_1', name: 'search', args: { q: '1' } })
    ]);
    const maxRunRes = await runAgentLoop({
      teamId: 'team-1',
      maxRunAgentTimes: 1,
      body: {
        model: modelData,
        stream: true,
        messages: [{ role: ChatCompletionRequestMessageRoleEnum.User, content: 'loop' }],
        tools: [searchTool]
      },
      isAborted: () => false,
      onRunTool: vi.fn(async () => ({ response: 'ok', assistantMessages: [], usages: [] })),
      onRunInteractiveTool: vi.fn()
    });
    expect(maxRunRes.error?.message).toBe('Agent loop reached max run times: 1');
  });

  it('applies formatModelResponse after compressToolResponse while keeping onToolRunEnd response pure', async () => {
    compressToolResponseMock.mockImplementationOnce(async ({ response }) => ({
      compressed: `compressed:${response}`
    }));
    const onToolRunEnd = vi.fn();
    mockCreateLLMResponseQueue(createLLMResponseMock, [
      toolCall({ id: 'call_sub', name: 'search', args: { q: 'x' } }),
      text({ requestId: 'req_done', content: 'done' })
    ]);

    const result = await runAgentLoop({
      teamId: 'team-1',
      maxRunAgentTimes: 5,
      body: {
        model: modelData,
        stream: true,
        messages: [{ role: ChatCompletionRequestMessageRoleEnum.User, content: 'delegate' }],
        tools: [searchTool]
      },
      isAborted: () => false,
      onRunTool: vi.fn(async () => ({
        response: 'raw answer',
        assistantMessages: [],
        usages: [],
        formatModelResponse: (finalText: string) => `<wrapped>${finalText}</wrapped>`
      })),
      onRunInteractiveTool: vi.fn(),
      onToolRunEnd
    });

    expect(onToolRunEnd).toHaveBeenCalledWith(
      expect.objectContaining({
        response: 'compressed:raw answer',
        content: 'compressed:raw answer'
      })
    );
    expect(createLLMResponseMock.mock.calls[1][0].body.messages).toContainEqual({
      role: 'tool',
      tool_call_id: 'call_sub',
      content: '<wrapped>compressed:raw answer</wrapped>'
    });
    expect(result.assistantMessages).toContainEqual({
      role: 'tool',
      tool_call_id: 'call_sub',
      content: '<wrapped>compressed:raw answer</wrapped>'
    });
  });
});
