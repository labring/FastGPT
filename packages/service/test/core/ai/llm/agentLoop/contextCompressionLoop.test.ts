import {
  ChatCompletionRequestMessageRoleEnum,
  ModelTypeEnum
} from '@fastgpt/global/core/ai/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool
} from '@fastgpt/global/core/ai/llm/type';
import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mockCreateLLMResponseQueue, text } from './_mocks/llmQueue';

const { createLLMResponseMock, compressRequestMessagesMock } = vi.hoisted(() => ({
  createLLMResponseMock: vi.fn(),
  compressRequestMessagesMock: vi.fn()
}));

vi.mock('@fastgpt/service/common/string/tiktoken/index', () => {
  const estimateTextTokens = (text: string) => Math.ceil((text?.length ?? 0) / 3);
  return {
    countPromptTokens: vi.fn(async (text = '') => estimateTextTokens(String(text))),
    countGptMessagesTokens: vi.fn(
      async ({ messages = [], tools = [] }: { messages?: unknown[]; tools?: unknown[] }) =>
        estimateTextTokens(JSON.stringify(messages) + JSON.stringify(tools))
    )
  };
});

vi.mock('@fastgpt/service/core/ai/llm/request', () => ({
  createLLMResponse: createLLMResponseMock
}));

vi.mock('@fastgpt/service/core/ai/llm/compress', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/core/ai/llm/compress')>();
  return {
    ...actual,
    compressRequestMessages: compressRequestMessagesMock
  };
});

vi.mock('@fastgpt/service/support/wallet/usage/utils', () => ({
  formatModelChars2Points: vi.fn(() => ({
    totalPoints: 1
  }))
}));

import { runFastAgentLoop } from '@fastgpt/service/core/ai/llm/agentLoop/provider/fastAgent';
import type { AgentLoopEvent } from '@fastgpt/service/core/ai/llm/agentLoop/domain/event';
import { createInMemoryToolOutputSpillStore } from '@fastgpt/service/core/ai/llm/agentLoop/domain/systemTool/toolOutput/store';
import { createAgentLoopCoreAssistantEventCollector } from '@fastgpt/service/core/workflow/dispatch/ai/agentLoopCore/adapter/assistantResponses/eventCollector';
import { createAgentLoopCoreNodeResponseEventCollector } from '@fastgpt/service/core/workflow/dispatch/ai/agentLoopCore/adapter/nodeResponse/eventCollector';

const tightModel = {
  modelId: '68ad85a7463006c963799a05',
  type: ModelTypeEnum.llm,
  provider: 'openai',
  model: 'gpt-4o-mini',
  name: 'GPT-4o-mini',
  isActive: true,
  scope: 'system' as const,
  config: {
    maxContext: 8192,
    maxResponse: 1024,
    quoteMaxToken: 4000,
    functionCall: true,
    toolChoice: true,
    reasoning: false
  }
} as LLMModelDataType;

const searchTool: ChatCompletionTool = {
  type: 'function',
  function: {
    name: 'search',
    description: 'Search',
    parameters: { type: 'object', properties: {} }
  }
};

describe('Context Compression Loop (L2 Prune, L3 Tail, L4 Silent Overflow Recovery)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    createLLMResponseMock.mockReset();
    compressRequestMessagesMock.mockReset();
    compressRequestMessagesMock.mockImplementation(async ({ messages }) => ({
      messages
    }));
  });

  it('L2 prune brings tokens below threshold, skips L3, emits no fake LLM compression node card, and records contextPrunedToolCalls', async () => {
    const spillStore = createInMemoryToolOutputSpillStore();
    const events: AgentLoopEvent[] = [];
    const assistantCollector = createAgentLoopCoreAssistantEventCollector();
    const nodeResponses: ChatHistoryItemResType[] = [];
    const nodeCollector = createAgentLoopCoreNodeResponseEventCollector({
      node: { nodeId: 'agent-1', flowNodeType: FlowNodeTypeEnum.agent },
      nodeResponses,
      getToolInfo: (name) => ({ name })
    });

    const hugeOldToolOutput = JSON.stringify({
      logs: Array.from({ length: 120 }, (_, i) => `old log entry ${i} `.repeat(15))
    });

    mockCreateLLMResponseQueue(createLLMResponseMock, [
      ({ body }) => {
        const oldToolMsg = body.messages.find(
          (m) =>
            m.role === ChatCompletionRequestMessageRoleEnum.Tool && m.tool_call_id === 'call_old_1'
        );
        expect(String(oldToolMsg?.content)).toContain('[Tool output pruned to save context.');
        expect(String(oldToolMsg?.content)).toContain('spillId=sp_');
        return text({ requestId: 'req_after_l2', content: 'Answered after L2 prune.' });
      }
    ]);

    const historyMessages: ChatCompletionMessageParam[] = [
      { role: ChatCompletionRequestMessageRoleEnum.User, content: 'turn 1 question' },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'turn 1 old reasoning that should be stripped',
        tool_calls: [
          { id: 'call_old_1', type: 'function', function: { name: 'search', arguments: '{}' } }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_old_1',
        content: hugeOldToolOutput
      },
      { role: ChatCompletionRequestMessageRoleEnum.Assistant, content: 'turn 1 answer' },
      { role: ChatCompletionRequestMessageRoleEnum.User, content: 'turn 2 question' },
      { role: ChatCompletionRequestMessageRoleEnum.Assistant, content: 'turn 2 answer' },
      { role: ChatCompletionRequestMessageRoleEnum.User, content: 'turn 3 current question' }
    ];

    const result = await runFastAgentLoop({
      input: { messages: historyMessages },
      runtime: {
        teamId: 'team-1',
        llmParams: { model: tightModel, stream: false },
        systemTools: {
          toolOutputSpill: { enabled: true, store: spillStore }
        },
        toolCatalog: { runtimeTools: [searchTool] },
        executeTool: vi.fn(),
        emitEvent: (event) => {
          events.push(event);
          assistantCollector.emitEvent(event);
          nodeCollector.emitEvent(event);
        }
      }
    });

    expect(result.status).toBe('done');
    // L2 dropped effective tokens below effectiveInputLimit -> L3 must be skipped completely!
    expect(compressRequestMessagesMock).not.toHaveBeenCalled();
    expect(events.some((e) => e.type === 'after_context_prune')).toBe(true);
    expect(events.some((e) => e.type === 'after_message_compress')).toBe(false);
    // Node response must NOT contain a fake 0-token context compression card.
    expect(nodeResponses.some((n) => n.id.includes('compress'))).toBe(false);
    // Assistant responses persist lightweight hidden contextPrunedToolCalls for cross-turn replay.
    const pruneRecord = assistantCollector.assistantResponses.find((v) => v.contextPrunedToolCalls);
    expect(pruneRecord).toMatchObject({
      hideInUI: true,
      contextPrunedToolCalls: {
        't:1:call_old_1#0': expect.stringContaining('spillId=sp_')
      }
    });
  });

  it('L4 silently recovers once on real pre-stream context overflow reusing the same responseId', async () => {
    const events: AgentLoopEvent[] = [];
    const assistantCollector = createAgentLoopCoreAssistantEventCollector();

    compressRequestMessagesMock.mockImplementation(async ({ messages, force }) => {
      if (!force) return { messages };
      const checkpoint = '<context_checkpoint>Recovered summary</context_checkpoint>';
      const tail: ChatCompletionMessageParam[] = [
        { role: ChatCompletionRequestMessageRoleEnum.User, content: 'current request' }
      ];
      return {
        messages: [
          { role: ChatCompletionRequestMessageRoleEnum.User, content: checkpoint, hideInUI: true },
          ...tail
        ],
        messageTokens: 300,
        requestIds: ['req_l4_compress'],
        contextCheckpoint: checkpoint,
        contextCheckpointTail: tail
      };
    });

    createLLMResponseMock
      .mockResolvedValueOnce({
        requestId: 'req_overflow_fail',
        isStreamResponse: false,
        answerText: '',
        reasoningText: '',
        toolCalls: [],
        finish_reason: 'error',
        error: new Error('prompt is too long: 12000 tokens > 8192 maximum'),
        usage: { inputTokens: 0, outputTokens: 0, usedUserOpenAIKey: false },
        requestMessages: [],
        completeMessages: []
      })
      .mockResolvedValueOnce({
        requestId: 'req_overflow_recovered',
        isStreamResponse: false,
        answerText: 'Silently recovered answer!',
        reasoningText: '',
        toolCalls: [],
        finish_reason: 'stop',
        assistantMessage: {
          role: ChatCompletionRequestMessageRoleEnum.Assistant,
          content: 'Silently recovered answer!'
        },
        usage: { inputTokens: 320, outputTokens: 20, usedUserOpenAIKey: false },
        requestMessages: [],
        completeMessages: []
      });

    const result = await runFastAgentLoop({
      input: {
        messages: [{ role: ChatCompletionRequestMessageRoleEnum.User, content: 'current request' }]
      },
      runtime: {
        teamId: 'team-1',
        llmParams: { model: tightModel, stream: false },
        toolCatalog: { runtimeTools: [] },
        executeTool: vi.fn(),
        emitEvent: (event) => {
          events.push(event);
          assistantCollector.emitEvent(event);
        }
      }
    });

    expect(result.status).toBe('done');
    expect(createLLMResponseMock).toHaveBeenCalledTimes(2);
    // Single llm_request_start + single llm_request_end with identical responseId -> zero duplicate bubble / error flash!
    const starts = events.filter((e) => e.type === 'llm_request_start');
    const ends = events.filter((e) => e.type === 'llm_request_end');
    expect(starts).toHaveLength(1);
    expect(ends).toHaveLength(1);
    expect(starts[0].responseId).toBe(ends[0].responseId);
    expect(ends[0].error).toBeUndefined();
    expect(result.contextCheckpoint).toBe(
      '<context_checkpoint>Recovered summary</context_checkpoint>'
    );
    expect(result.contextCheckpointTail).toEqual([
      { role: ChatCompletionRequestMessageRoleEnum.User, content: 'current request' }
    ]);
    expect(assistantCollector.assistantResponses).toContainEqual(
      expect.objectContaining({
        contextCheckpoint: '<context_checkpoint>Recovered summary</context_checkpoint>',
        contextCheckpointTail: [
          { role: ChatCompletionRequestMessageRoleEnum.User, content: 'current request' }
        ],
        hideInUI: true
      })
    );
  });

  it('L4 does NOT retry on HTTP 429 rate-limit errors or after partial streaming output', async () => {
    createLLMResponseMock.mockResolvedValueOnce({
      requestId: 'req_429',
      isStreamResponse: false,
      answerText: '',
      reasoningText: '',
      toolCalls: [],
      finish_reason: 'error',
      error: Object.assign(new Error('Rate limit reached for tokens per min (TPM)'), {
        status: 429
      }),
      usage: { inputTokens: 0, outputTokens: 0, usedUserOpenAIKey: false },
      requestMessages: [],
      completeMessages: []
    });

    const rateLimitedResult = await runFastAgentLoop({
      input: {
        messages: [{ role: ChatCompletionRequestMessageRoleEnum.User, content: 'hello' }]
      },
      runtime: {
        teamId: 'team-1',
        llmParams: { model: tightModel, stream: false },
        toolCatalog: { runtimeTools: [] },
        executeTool: vi.fn()
      }
    });

    expect(rateLimitedResult.status).toBe('error');
    expect(createLLMResponseMock).toHaveBeenCalledTimes(1);

    // Partial output already streamed before error -> must NOT silently retry.
    createLLMResponseMock.mockImplementationOnce(async ({ onStreaming }) => {
      onStreaming?.({ text: 'partial output ' });
      return {
        requestId: 'req_partial',
        isStreamResponse: true,
        answerText: 'partial output ',
        reasoningText: '',
        toolCalls: [],
        finish_reason: 'error',
        error: new Error('prompt is too long'),
        usage: { inputTokens: 100, outputTokens: 5, usedUserOpenAIKey: false },
        requestMessages: [],
        completeMessages: []
      };
    });

    const partialResult = await runFastAgentLoop({
      input: {
        messages: [{ role: ChatCompletionRequestMessageRoleEnum.User, content: 'hello' }]
      },
      runtime: {
        teamId: 'team-1',
        llmParams: { model: tightModel, stream: true },
        toolCatalog: { runtimeTools: [] },
        executeTool: vi.fn()
      }
    });

    expect(partialResult.status).toBe('error');
    expect(createLLMResponseMock).toHaveBeenCalledTimes(2);
  });

  it('preserves completed-turn reasoning_content for reasoning models carrying tools (DeepSeek spec) and strips when tools are absent', async () => {
    const reasoningModel = {
      ...tightModel,
      config: {
        ...tightModel.config,
        reasoning: true
      }
    };
    const historyMessages: ChatCompletionMessageParam[] = [
      { role: ChatCompletionRequestMessageRoleEnum.User, content: 'turn 1 question' },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'turn 1 chain of thought',
        tool_calls: [
          {
            id: 'call_hist_1',
            type: 'function' as const,
            function: { name: 'lookup_weather', arguments: '{"city":"Hangzhou"}' }
          }
        ]
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Tool,
        tool_call_id: 'call_hist_1',
        content: 'Sunny 22C'
      },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        reasoning_content: 'turn 1 final thought',
        content: 'Hangzhou is sunny.'
      },
      { role: ChatCompletionRequestMessageRoleEnum.User, content: 'turn 2 question' }
    ];

    const capturedWithTools: any[] = [];
    createLLMResponseMock.mockImplementationOnce(async (args: any) => {
      capturedWithTools.push(args.body.messages);
      return {
        answerText: 'done with tools',
        reasoningText: '',
        finish_reason: 'stop',
        requestId: 'req-ds-1',
        usage: { inputTokens: 100, outputTokens: 20, usedUserOpenAIKey: true },
        requestMessages: [],
        completeMessages: []
      };
    });

    await runFastAgentLoop({
      input: { messages: historyMessages },
      runtime: {
        teamId: 'team-1',
        llmParams: { model: reasoningModel, stream: false },
        toolCatalog: {
          runtimeTools: [
            {
              type: 'function',
              function: {
                name: 'lookup_weather',
                description: 'Lookup weather',
                parameters: { type: 'object', properties: {} }
              }
            }
          ]
        },
        executeTool: vi.fn()
      }
    });

    expect(capturedWithTools[0][1].reasoning_content).toBe('turn 1 chain of thought');
    expect(capturedWithTools[0][3].reasoning_content).toBe('turn 1 final thought');

    const capturedWithoutTools: any[] = [];
    createLLMResponseMock.mockImplementationOnce(async (args: any) => {
      capturedWithoutTools.push(args.body.messages);
      return {
        answerText: 'done without tools',
        reasoningText: '',
        finish_reason: 'stop',
        requestId: 'req-ds-2',
        usage: { inputTokens: 80, outputTokens: 15, usedUserOpenAIKey: true },
        requestMessages: [],
        completeMessages: []
      };
    });

    await runFastAgentLoop({
      input: { messages: historyMessages },
      runtime: {
        teamId: 'team-1',
        llmParams: { model: reasoningModel, stream: false },
        toolCatalog: { runtimeTools: [] },
        executeTool: vi.fn()
      }
    });

    expect(capturedWithoutTools[0][1].reasoning_content).toBeUndefined();
    expect(capturedWithoutTools[0][3].reasoning_content).toBeUndefined();
  });

  it('bills L4 failed overflow attempt only from upstream rawUsage (never local fallback) and keeps billing, node details, and result usages aligned across retry and cancel', async () => {
    const createCollector = () => {
      const nodeResponses: ChatHistoryItemResType[] = [];
      const collector = createAgentLoopCoreNodeResponseEventCollector({
        node: { nodeId: 'agent_node', flowNodeType: FlowNodeTypeEnum.agent },
        nodeResponses,
        getToolInfo: (name) => ({ name, avatar: '' })
      });
      return { nodeResponses, collector };
    };

    // Case 1: Failed overflow attempt has NO upstream rawUsage (only createLLMResponse local fallback usage)
    // -> must NOT bill fallback estimate; both attempts are recorded, only the retry is charged.
    {
      const events: AgentLoopEvent[] = [];
      const pushedUsages: Array<{
        inputTokens?: number;
        outputTokens?: number;
        cacheReadTokens?: number;
        cacheCreationTokens?: number;
        totalPoints: number;
      }> = [];
      const { nodeResponses, collector } = createCollector();

      compressRequestMessagesMock.mockImplementationOnce(async ({ force }) => {
        if (!force) return { messages: [] };
        const checkpoint = '<context_checkpoint>L4 unbilled fallback</context_checkpoint>';
        const tail: ChatCompletionMessageParam[] = [
          { role: ChatCompletionRequestMessageRoleEnum.User, content: 'overflow request' }
        ];
        return {
          messages: [
            {
              role: ChatCompletionRequestMessageRoleEnum.User,
              content: checkpoint,
              hideInUI: true
            },
            ...tail
          ],
          messageTokens: 100,
          requestIds: ['req_l4_compress_fallback'],
          contextCheckpoint: checkpoint,
          contextCheckpointTail: tail
        };
      });

      createLLMResponseMock
        .mockResolvedValueOnce({
          requestId: 'req_overflow_no_raw_usage',
          isStreamResponse: true,
          answerText: '',
          reasoningText: '',
          toolCalls: [],
          finish_reason: 'error',
          error: new Error('prompt is too long: 12000 tokens > 8192 maximum'),
          // Local fallback estimate from createLLMResponse when upstream omitted usage:
          usage: { inputTokens: 100, outputTokens: 100, usedUserOpenAIKey: false },
          rawUsage: { prompt_tokens: 0, completion_tokens: 0 },
          requestMessages: [],
          completeMessages: []
        })
        .mockResolvedValueOnce({
          requestId: 'req_overflow_retry_ok',
          isStreamResponse: true,
          answerText: 'Recovered without billing fallback',
          reasoningText: '',
          toolCalls: [],
          finish_reason: 'stop',
          assistantMessage: {
            role: ChatCompletionRequestMessageRoleEnum.Assistant,
            content: 'Recovered without billing fallback'
          },
          usage: { inputTokens: 17, outputTokens: 4, usedUserOpenAIKey: false },
          rawUsage: { prompt_tokens: 17, completion_tokens: 4 },
          requestMessages: [],
          completeMessages: []
        });

      const result = await runFastAgentLoop({
        input: {
          messages: [
            { role: ChatCompletionRequestMessageRoleEnum.User, content: 'overflow request' }
          ]
        },
        runtime: {
          teamId: 'team-1',
          llmParams: { model: tightModel, stream: true },
          toolCatalog: { runtimeTools: [] },
          executeTool: vi.fn(),
          usagePush: (usages) => pushedUsages.push(...usages),
          emitEvent: (event) => {
            events.push(event);
            collector.emitEvent(event);
          }
        }
      });

      expect(result.status).toBe('done');
      const expectedOnlyRetry = { inputTokens: 17, outputTokens: 4, totalPoints: 1 };
      expect(pushedUsages).toMatchObject([
        { inputTokens: 100, outputTokens: 100, totalPoints: 0 },
        expectedOnlyRetry
      ]);
      expect(result.usages[0]).toMatchObject(expectedOnlyRetry);
      const agentNodeDetail = nodeResponses.find((item) =>
        item.llmRequestIds?.includes('req_overflow_retry_ok')
      );
      expect(agentNodeDetail).toMatchObject(expectedOnlyRetry);
    }

    // Case 2: Failed overflow attempt reports real upstream rawUsage (with cache tokens) + retry succeeds
    // -> team billing, node running details, and result.usages all sum both independently priced requests.
    {
      const events: AgentLoopEvent[] = [];
      const pushedUsages: Array<{
        inputTokens?: number;
        outputTokens?: number;
        cacheReadTokens?: number;
        cacheCreationTokens?: number;
        totalPoints: number;
      }> = [];
      const { nodeResponses, collector } = createCollector();

      compressRequestMessagesMock.mockImplementationOnce(async ({ force }) => {
        if (!force) return { messages: [] };
        const checkpoint = '<context_checkpoint>L4 billed recovery</context_checkpoint>';
        const tail: ChatCompletionMessageParam[] = [
          { role: ChatCompletionRequestMessageRoleEnum.User, content: 'overflow request' }
        ];
        return {
          messages: [
            {
              role: ChatCompletionRequestMessageRoleEnum.User,
              content: checkpoint,
              hideInUI: true
            },
            ...tail
          ],
          messageTokens: 200,
          requestIds: ['req_l4_compress_bill'],
          contextCheckpoint: checkpoint,
          contextCheckpointTail: tail
        };
      });

      createLLMResponseMock
        .mockResolvedValueOnce({
          requestId: 'req_overflow_billed_fail',
          isStreamResponse: false,
          answerText: '',
          reasoningText: '',
          toolCalls: [],
          finish_reason: 'error',
          error: new Error('prompt is too long: 12000 tokens > 8192 maximum'),
          usage: {
            inputTokens: 1200,
            outputTokens: 0,
            cacheReadTokens: 200,
            cacheCreationTokens: 50,
            usedUserOpenAIKey: false
          },
          rawUsage: {
            prompt_tokens: 1200,
            completion_tokens: 0,
            cache_read_tokens: 200,
            cache_write_tokens: 50
          },
          requestMessages: [],
          completeMessages: []
        })
        .mockResolvedValueOnce({
          requestId: 'req_overflow_billed_ok',
          isStreamResponse: false,
          answerText: 'Recovered after billed overflow',
          reasoningText: '',
          toolCalls: [],
          finish_reason: 'stop',
          assistantMessage: {
            role: ChatCompletionRequestMessageRoleEnum.Assistant,
            content: 'Recovered after billed overflow'
          },
          usage: {
            inputTokens: 320,
            outputTokens: 25,
            cacheReadTokens: 100,
            cacheCreationTokens: 0,
            usedUserOpenAIKey: false
          },
          rawUsage: {
            prompt_tokens: 320,
            completion_tokens: 25,
            cache_read_tokens: 100,
            cache_write_tokens: 0
          },
          requestMessages: [],
          completeMessages: []
        });

      const result = await runFastAgentLoop({
        input: {
          messages: [
            { role: ChatCompletionRequestMessageRoleEnum.User, content: 'overflow request' }
          ]
        },
        runtime: {
          teamId: 'team-1',
          llmParams: { model: tightModel, stream: false },
          toolCatalog: { runtimeTools: [] },
          executeTool: vi.fn(),
          usagePush: (usages) => pushedUsages.push(...usages),
          emitEvent: (event) => {
            events.push(event);
            collector.emitEvent(event);
          }
        }
      });

      expect(result.status).toBe('done');
      const expectedCombined = {
        inputTokens: 1520,
        outputTokens: 25,
        cacheReadTokens: 300,
        cacheCreationTokens: 50,
        totalPoints: 2
      };
      expect(pushedUsages).toMatchObject([
        { inputTokens: 1200, outputTokens: 0, totalPoints: 1 },
        { inputTokens: 320, outputTokens: 25, totalPoints: 1 }
      ]);
      expect(result.usages[0]).toMatchObject(expectedCombined);
      const agentNodeDetail = nodeResponses.find((item) =>
        item.llmRequestIds?.includes('req_overflow_billed_ok')
      );
      expect(agentNodeDetail).toMatchObject(expectedCombined);
    }

    // Case 3: Failed overflow attempt reports real upstream rawUsage (17 in / 4 out), then user aborts
    // during forced compression -> same responseId closes via onLLMRequestEnd so billing, node detail,
    // and result.usages all record 17 in / 4 out exactly once.
    {
      const abortController = new AbortController();
      const events: AgentLoopEvent[] = [];
      const pushedUsages: Array<{
        inputTokens?: number;
        outputTokens?: number;
        totalPoints: number;
      }> = [];
      const { nodeResponses, collector } = createCollector();

      compressRequestMessagesMock.mockImplementation(async ({ messages, force, signal }) => {
        if (!force) return { messages };
        abortController.abort();
        await new Promise((resolve) => {
          if (signal?.aborted) {
            setTimeout(resolve, 20);
          } else {
            signal?.addEventListener('abort', () => setTimeout(resolve, 20), { once: true });
          }
        });
        return { messages };
      });

      createLLMResponseMock.mockResolvedValueOnce({
        requestId: 'req_overflow_cancel_billed',
        isStreamResponse: true,
        answerText: '',
        reasoningText: '',
        toolCalls: [],
        finish_reason: 'error',
        error: new Error('prompt is too long: 12000 tokens > 8192 maximum'),
        usage: { inputTokens: 17, outputTokens: 4, usedUserOpenAIKey: false },
        rawUsage: { prompt_tokens: 17, completion_tokens: 4 },
        requestMessages: [],
        completeMessages: []
      });

      const result = await runFastAgentLoop({
        input: {
          messages: [{ role: ChatCompletionRequestMessageRoleEnum.User, content: 'cancel mid-l4' }]
        },
        runtime: {
          teamId: 'team-1',
          llmParams: { model: tightModel, stream: true },
          toolCatalog: { runtimeTools: [] },
          stopSignal: abortController.signal,
          leafStopGraceMs: 5,
          executeTool: vi.fn(),
          usagePush: (usages) => pushedUsages.push(...usages),
          emitEvent: (event) => {
            events.push(event);
            collector.emitEvent(event);
          }
        }
      });

      const starts = events.filter((e) => e.type === 'llm_request_start');
      const ends = events.filter((e) => e.type === 'llm_request_end');
      expect(starts).toHaveLength(1);
      expect(ends).toHaveLength(1);
      expect(ends[0].responseId).toBe(starts[0].responseId);
      expect(ends[0].finishReason).toBe('close');

      const expectedFailedOnly = { inputTokens: 17, outputTokens: 4, totalPoints: 1 };
      expect(pushedUsages).toHaveLength(1);
      expect(pushedUsages[0]).toMatchObject(expectedFailedOnly);
      expect(result.usages[0]).toMatchObject(expectedFailedOnly);
      expect(nodeResponses).toHaveLength(1);
      expect(nodeResponses[0]).toMatchObject({
        ...expectedFailedOnly,
        llmRequestIds: ['req_overflow_cancel_billed'],
        finishReason: 'close'
      });
    }
  });

  it('strips completed-turn reasoning_content for reasoning models when toolChoice is false, while preserving it when toolChoice is true', async () => {
    const historyWithReasoning: ChatCompletionMessageParam[] = [
      { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Turn 1 question' },
      {
        role: ChatCompletionRequestMessageRoleEnum.Assistant,
        content: 'Turn 1 answer',
        reasoning_content: 'Completed turn 1 reasoning that should only be kept with native tools'
      },
      { role: ChatCompletionRequestMessageRoleEnum.User, content: 'Turn 2 follow-up' }
    ];

    // 1. reasoning=true + toolChoice=false (prompt mode does not send native tools array) -> strip completed-turn reasoning
    const promptModeReasoningModel = {
      ...tightModel,
      config: {
        ...tightModel.config,
        reasoning: true,
        toolChoice: false
      }
    } as LLMModelDataType;
    mockCreateLLMResponseQueue(createLLMResponseMock, [text({ content: 'Turn 2 prompt mode' })]);
    await runFastAgentLoop({
      input: { messages: historyWithReasoning },
      runtime: {
        teamId: 'team-1',
        llmParams: { model: promptModeReasoningModel, stream: false },
        toolCatalog: { runtimeTools: [searchTool] },
        executeTool: vi.fn()
      }
    });
    const promptModeSentMessages = createLLMResponseMock.mock.calls[0]?.[0]?.body
      ?.messages as ChatCompletionMessageParam[];
    const promptModeAssistant = promptModeSentMessages.find((m) => m.role === 'assistant');
    expect(promptModeAssistant).toBeDefined();
    expect(promptModeAssistant).not.toHaveProperty('reasoning_content');

    // 2. reasoning=true + toolChoice=true + tools non-empty -> preserve completed-turn reasoning
    createLLMResponseMock.mockClear();
    const nativeToolReasoningModel = {
      ...tightModel,
      config: {
        ...tightModel.config,
        reasoning: true,
        toolChoice: true
      }
    } as LLMModelDataType;
    mockCreateLLMResponseQueue(createLLMResponseMock, [text({ content: 'Turn 2 native mode' })]);
    await runFastAgentLoop({
      input: { messages: historyWithReasoning },
      runtime: {
        teamId: 'team-1',
        llmParams: { model: nativeToolReasoningModel, stream: false },
        toolCatalog: { runtimeTools: [searchTool] },
        executeTool: vi.fn()
      }
    });
    const nativeSentMessages = createLLMResponseMock.mock.calls[0]?.[0]?.body
      ?.messages as ChatCompletionMessageParam[];
    const nativeAssistant = nativeSentMessages.find((m) => m.role === 'assistant');
    expect(nativeAssistant).toMatchObject({
      role: 'assistant',
      reasoning_content: 'Completed turn 1 reasoning that should only be kept with native tools'
    });
  });
});
