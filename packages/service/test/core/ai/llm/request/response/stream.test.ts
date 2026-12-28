import { describe, expect, it, vi } from 'vitest';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { CompletionUsage } from 'openai/resources';
import type { ChatCompletionTool, CompletionFinishReason } from '@fastgpt/global/core/ai/llm/type';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import {
  createStreamResponse,
  type LLMStreamChunk,
  type LLMStreamResponse
} from '@fastgpt/service/core/ai/llm/request/response/stream';
import { createAgentLoopCoreEventStream } from '@fastgpt/service/core/workflow/dispatch/ai/agentLoopCore/adapter/eventStream/createEventStream';

type StreamParams = Parameters<typeof createStreamResponse>[0];
type Delta = NonNullable<NonNullable<LLMStreamChunk['choices']>[number]['delta']>;
type Chunk = LLMStreamChunk;

const usage: CompletionUsage = { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 };
const tool = (name: string): ChatCompletionTool => ({
  type: 'function',
  function: { name, parameters: { type: 'object' } }
});
const createBody = (overrides: Partial<StreamParams['body']> = {}): StreamParams['body'] => ({
  model: {
    modelId: '68ad85a7463006c963799a64',
    type: ModelTypeEnum.llm,
    scope: ModelScopeEnum.system,
    provider: 'openai',
    model: 'gpt-4o',
    name: 'GPT-4o',
    config: { maxContext: 128000, maxResponse: 4096, quoteMaxToken: 60000, reasoning: false }
  },
  messages: [],
  stream: true,
  ...overrides
});
const chunk = (delta: Delta = {}, finishReason: CompletionFinishReason = null): Chunk => ({
  choices: [{ delta, finish_reason: finishReason }]
});

/** 只模拟上游异步传输和关闭句柄；正文、工具协议、usage 和错误均交给真实解析器处理。 */
const createStream = (
  chunks: Chunk[],
  { error, withController = true }: { error?: unknown; withController?: boolean } = {}
) => {
  const controller = new AbortController();
  const abort = vi.spyOn(controller, 'abort');
  async function* generate(): AsyncGenerator<LLMStreamChunk, void, unknown> {
    for (const part of chunks) yield part;
    if (error !== undefined) throw error;
  }
  const response: LLMStreamResponse = Object.assign(
    generate(),
    withController ? { controller } : {}
  );
  return { response, abort };
};
const createCallbacks = () => ({
  onStreaming: vi.fn<NonNullable<StreamParams['onStreaming']>>(),
  onReasoning: vi.fn<NonNullable<StreamParams['onReasoning']>>(),
  onToolCall: vi.fn<NonNullable<StreamParams['onToolCall']>>(),
  onToolParam: vi.fn<NonNullable<StreamParams['onToolParam']>>()
});
const textOf = (callback: ReturnType<typeof createCallbacks>['onStreaming']) =>
  callback.mock.calls.map(([event]) => event.text).join('');

describe('createStreamResponse', () => {
  const nativeBody = createBody({ tools: [tool('search')] });
  const promptBody = createBody({ tools: [tool('search')], toolCallMode: 'prompt' });
  const modes = [
    { mode: 'text', body: createBody(), prefix: '' },
    { mode: 'toolChoice', body: nativeBody, prefix: '' },
    { mode: 'prompt', body: promptBody, prefix: '0: ' }
  ];

  it.each([
    { label: 'no tools', tools: undefined },
    { label: 'an empty tool list', tools: [] },
    { label: 'native tools', tools: [tool('search')] }
  ])('should separate reasoning, text and usage with $label', async ({ tools }) => {
    const callbacks = createCallbacks();
    const { response } = createStream([
      chunk({ reasoning_content: 'Thinking...' }),
      chunk({ content: ' Hello' }),
      chunk({ content: ' world' }, 'stop'),
      { choices: [], usage }
    ]);
    const result = await createStreamResponse({
      body: createBody({ tools }),
      response,
      ...callbacks
    });

    expect(result).toMatchObject({
      answerText: ' Hello world',
      reasoningText: 'Thinking...',
      finish_reason: 'stop',
      usage,
      error: undefined
    });
    expect(callbacks.onStreaming.mock.calls).toEqual([[{ text: ' Hello' }], [{ text: ' world' }]]);
    expect(callbacks.onReasoning).toHaveBeenCalledExactlyOnceWith({ text: 'Thinking...' });
    expect(callbacks.onToolCall).not.toHaveBeenCalled();
  });

  it('should stream leading newline and full-width indentation verbatim after reasoning', async () => {
    const callbacks = createCallbacks();
    const { response } = createStream([
      chunk({ reasoning_content: '思考中' }),
      chunk({ content: '\n' }),
      chunk({ content: '\u3000\u3000' }),
      chunk({ content: '第一段' }),
      chunk({ content: '\n\n\u3000\u3000第二段' }, 'stop')
    ]);
    const result = await createStreamResponse({
      body: createBody(),
      response,
      ...callbacks
    });

    expect(result.answerText).toBe('\n\u3000\u3000第一段\n\n\u3000\u3000第二段');
    expect(callbacks.onStreaming.mock.calls).toEqual([
      [{ text: '\n' }],
      [{ text: '\u3000\u3000' }],
      [{ text: '第一段' }],
      [{ text: '\n\n\u3000\u3000第二段' }]
    ]);
  });

  it.each([true, false])('should respect model reasoning=%s for think tags', async (reasoning) => {
    const body = createBody();
    body.model.config.reasoning = reasoning;
    const callbacks = createCallbacks();
    const { response } = createStream([
      chunk({ content: '<think>' }),
      chunk({ content: 'thinking' }),
      chunk({ content: '</think>' }),
      chunk({ content: ' answer' }, 'stop')
    ]);
    const result = await createStreamResponse({ body, response, ...callbacks });
    const answer = reasoning ? ' answer' : '<think>thinking</think> answer';

    expect(result.answerText).toBe(answer);
    expect(result.reasoningText).toBe(reasoning ? 'thinking' : '');
    expect(textOf(callbacks.onStreaming)).toBe(answer);
    expect(textOf(callbacks.onReasoning)).toBe(result.reasoningText);
  });

  it.each(modes)(
    'should handle an empty $mode stream without synthetic output',
    async ({ body }) => {
      const callbacks = createCallbacks();
      const { response } = createStream([]);
      const result = await createStreamResponse({ body, response, ...callbacks });

      expect(result).toMatchObject({
        answerText: '',
        reasoningText: '',
        finish_reason: null,
        error: undefined
      });
      for (const callback of Object.values(callbacks)) expect(callback).not.toHaveBeenCalled();
      expect(result.toolCalls ?? []).toEqual([]);
    }
  );

  it.each(modes)('should allow omitted callbacks in $mode', async ({ body, prefix }) => {
    const { response } = createStream([
      chunk({ reasoning_content: 'thinking' }),
      chunk({ content: `${prefix}hello` }),
      chunk({ content: ' world' }, 'stop')
    ]);
    const result = await createStreamResponse({ body, response });
    expect(result).toMatchObject({
      answerText: 'hello world',
      reasoningText: 'thinking',
      finish_reason: 'stop'
    });
  });

  it.each(modes)('should filter citation-only deltas in $mode', async ({ body, prefix }) => {
    const callbacks = createCallbacks();
    const { response } = createStream([
      chunk({ content: `${prefix}visible`, reasoning_content: 'thinking[012345' }),
      chunk({
        content: '[0123456789abcdef01234567](CITE)',
        reasoning_content: '6789abcdef01234567](CITE)'
      }),
      chunk({}, 'stop')
    ]);
    const result = await createStreamResponse({
      body: { ...body, retainDatasetCite: false },
      response,
      ...callbacks
    });
    expect(textOf(callbacks.onStreaming)).toBe('visible');
    expect(result.answerText).toContain('visible');
    expect(textOf(callbacks.onReasoning)).toBe('thinking');
    expect(result.reasoningText).toBe('thinking');
    expect(result.finish_reason).toBe('stop');
  });

  describe('native tool calls', () => {
    it.each([
      ['functions.search', 'search', '', '{}'],
      ['search', 'search', ' \t', '{}'],
      ['functions_search', 'functions_search', '{}', '{}'],
      ['functions', 'functions', '{}', '{}'],
      ['search', 'search', '{"q":', '{"q":']
    ])(
      'should preserve %s as %s and arguments %j as %j',
      async (rawName, name, args, finalArgs) => {
        const callbacks = createCallbacks();
        const { response } = createStream([
          chunk(
            {
              tool_calls: [{ index: 0, id: 'call_1', function: { name: rawName, arguments: args } }]
            },
            'tool_calls'
          )
        ]);
        const result = await createStreamResponse({
          body: createBody({ tools: [tool(name)] }),
          response,
          ...callbacks
        });

        expect(callbacks.onToolCall).toHaveBeenCalledExactlyOnceWith({
          call: { id: 'call_1', type: 'function', function: { name, arguments: args } }
        });
        expect(callbacks.onToolParam).not.toHaveBeenCalled();
        expect(result.toolCalls).toEqual([
          { id: 'call_1', type: 'function', function: { name, arguments: finalArgs } }
        ]);
        expect(result.finish_reason).toBe('tool_calls');
      }
    );

    it('should isolate interleaved calls and buffer arguments until a complete name arrives', async () => {
      const callbacks = createCallbacks();
      const workflowStreamResponse = vi.fn();
      const eventStream = createAgentLoopCoreEventStream({
        workflowStreamResponse,
        getToolInfo: (name) => (['tool_a', 'tool_b'].includes(name) ? { name } : undefined)
      });
      callbacks.onToolCall.mockImplementation(({ call }) => eventStream.streamToolCall(call));
      callbacks.onToolParam.mockImplementation(({ call, argsDelta }) =>
        eventStream.streamToolParams({ callId: call.id, argsDelta })
      );
      const { response } = createStream([
        chunk({
          tool_calls: [
            { index: 1, id: 'call_b', function: { arguments: '{"b"' } },
            { index: 0, function: { arguments: '{"a"' } }
          ]
        }),
        chunk({
          tool_calls: [{ index: 0, id: 'call_a', function: { name: 'tool_a', arguments: ':1' } }]
        }),
        chunk({
          tool_calls: [{ index: 1, function: { name: 'functions.tool_b', arguments: ':2' } }]
        }),
        chunk(
          {
            tool_calls: [
              { index: 1, function: { arguments: '}' } },
              { index: 0, function: { arguments: '}' } }
            ]
          },
          'tool_calls'
        )
      ]);
      const result = await createStreamResponse({
        body: createBody({ tools: [tool('tool_a'), tool('tool_b')], toolCallMode: 'toolChoice' }),
        response,
        ...callbacks
      });

      expect(callbacks.onToolCall.mock.calls.map(([{ call }]) => call.function.name)).toEqual([
        'tool_a',
        'tool_b'
      ]);
      expect(callbacks.onToolParam.mock.calls.map(([{ call }]) => call.function.name)).toEqual([
        'tool_b',
        'tool_a'
      ]);
      // 真实适配器按初始参数建卡片，再追加增量；同一块参数不能通过两个事件重复下发。
      expect(
        workflowStreamResponse.mock.calls.map(([event]) => [
          event.event,
          event.id,
          event.data.tool.params
        ])
      ).toEqual([
        [SseResponseEventEnum.toolCall, 'call_a', '{"a":1'],
        [SseResponseEventEnum.toolCall, 'call_b', '{"b":2'],
        [SseResponseEventEnum.toolParams, 'call_b', '}'],
        [SseResponseEventEnum.toolParams, 'call_a', '}']
      ]);
      expect(result.toolCalls).toEqual([
        { id: 'call_a', type: 'function', function: { name: 'tool_a', arguments: '{"a":1}' } },
        { id: 'call_b', type: 'function', function: { name: 'tool_b', arguments: '{"b":2}' } }
      ]);
    });

    it('should ignore repeated complete names and keep prefix-related tools distinct', async () => {
      const callbacks = createCallbacks();
      const { response } = createStream([
        chunk({
          tool_calls: [
            { index: 0, id: 'call_1', function: { name: 'get_file', arguments: '{"id":' } }
          ]
        }),
        chunk({
          tool_calls: [
            { index: 0, id: '', function: { name: 'functions.get_file', arguments: '1' } }
          ]
        }),
        chunk(
          { tool_calls: [{ index: 0, id: null, function: { name: 'get_file', arguments: '}' } }] },
          'tool_calls'
        )
      ]);
      const result = await createStreamResponse({
        body: createBody({ tools: [tool('get_file'), tool('get_file_content')] }),
        response,
        ...callbacks
      });

      expect(result.error).toBeUndefined();
      expect(result.toolCalls).toEqual([
        { id: 'call_1', type: 'function', function: { name: 'get_file', arguments: '{"id":1}' } }
      ]);
      expect(callbacks.onToolCall).toHaveBeenCalledTimes(1);
      expect(callbacks.onToolParam.mock.calls.map(([event]) => event.argsDelta)).toEqual([
        '1',
        '}'
      ]);
    });

    it.each([false, true])(
      'should keep event and final ids stable when an id arrives after start=%s',
      async (afterStart) => {
        const callbacks = createCallbacks();
        const { response } = createStream([
          chunk({
            tool_calls: [
              { index: 0, function: { ...(afterStart && { name: 'search' }), arguments: '{"q":' } }
            ]
          }),
          chunk({
            tool_calls: [{ index: 0, id: 'real_id', function: { name: 'search', arguments: '1' } }]
          }),
          chunk({ tool_calls: [{ index: 0, function: { arguments: '}' } }] }, 'tool_calls')
        ]);
        const result = await createStreamResponse({ body: nativeBody, response, ...callbacks });
        const startedId = callbacks.onToolCall.mock.calls[0][0].call.id;
        expect(startedId).toEqual(
          afterStart ? expect.stringMatching(/^[a-zA-Z0-9]{6}$/) : 'real_id'
        );
        expect(callbacks.onToolCall).toHaveBeenCalledTimes(1);
        expect(
          callbacks.onToolParam.mock.calls.every(([event]) => event.call.id === startedId)
        ).toBe(true);
        expect(result.toolCalls).toEqual([
          { id: startedId, type: 'function', function: { name: 'search', arguments: '{"q":1}' } }
        ]);
      }
    );

    it('should route parallel calls without index by stable upstream ids', async () => {
      const callbacks = createCallbacks();
      const { response } = createStream([
        chunk({ tool_calls: [{ id: 'a', function: { name: 'tool_a', arguments: '{"a":' } }] }),
        chunk({ tool_calls: [{ id: 'b', function: { name: 'tool_b', arguments: '{"b":' } }] }),
        chunk(
          {
            tool_calls: [
              { id: 'b', function: { arguments: '2}' } },
              { id: 'a', function: { arguments: '1}' } }
            ]
          },
          'tool_calls'
        )
      ]);
      const result = await createStreamResponse({
        body: createBody({ tools: [tool('tool_a'), tool('tool_b')] }),
        response,
        ...callbacks
      });
      expect(result.error).toBeUndefined();
      expect(result.toolCalls).toEqual([
        { id: 'a', type: 'function', function: { name: 'tool_a', arguments: '{"a":1}' } },
        { id: 'b', type: 'function', function: { name: 'tool_b', arguments: '{"b":2}' } }
      ]);
      expect(
        callbacks.onToolParam.mock.calls.map(([event]) => [event.call.id, event.argsDelta])
      ).toEqual([
        ['b', '2}'],
        ['a', '1}']
      ]);
    });

    it('should keep the started event id when a late upstream id has a conflicting tool name', async () => {
      const callbacks = createCallbacks();
      const { response } = createStream([
        chunk({ tool_calls: [{ index: 0, function: { name: 'search', arguments: '{"q":' } }] }),
        chunk({ tool_calls: [{ index: 0, id: 'real_id', function: { arguments: '1' } }] }),
        chunk(
          {
            tool_calls: [{ index: 0, id: 'real_id', function: { name: 'other', arguments: '}' } }]
          },
          'tool_calls'
        )
      ]);
      const result = await createStreamResponse({ body: nativeBody, response, ...callbacks });
      const startedId = callbacks.onToolCall.mock.calls[0][0].call.id;
      expect(callbacks.onToolCall).toHaveBeenCalledTimes(1);
      expect(callbacks.onToolParam.mock.calls[0][0].call.id).toBe(startedId);
      expect(result.toolCalls).toEqual([]);
      expect(result.error.cause).toMatchObject({ id: 'real_id', function: { name: 'other' } });
    });

    it.each([
      {
        label: 'changed name',
        calls: [{ index: 0, id: 'a', function: { name: 'search', arguments: '{' } }],
        conflict: { index: 0, function: { name: 'search_content', arguments: '}' } },
        message: 'tool name changed'
      },
      {
        label: 'name fragments',
        calls: [{ index: 0, id: 'a', function: { name: 'sea' } }],
        conflict: { index: 0, function: { name: 'rch' } },
        message: 'tool name changed'
      }
    ])(
      'should reject $label without further tool events and still read usage',
      async ({ calls, conflict, message }) => {
        const callbacks = createCallbacks();
        const { response } = createStream([
          chunk({ tool_calls: calls }),
          chunk({ tool_calls: [conflict] }),
          chunk(
            {
              tool_calls: [{ index: 0, function: { arguments: 'discarded' } }],
              content: 'partial answer'
            },
            'tool_calls'
          ),
          { choices: [], usage }
        ]);
        const result = await createStreamResponse({
          body: createBody({ tools: [tool('search'), tool('search_content')] }),
          response,
          ...callbacks
        });
        expect(result).toMatchObject({
          finish_reason: 'tool_calls',
          toolCalls: [],
          answerText: 'partial answer',
          usage
        });
        expect(result.error).toBeInstanceOf(Error);
        expect(result.error).toMatchObject({
          message: expect.stringContaining(message),
          cause: conflict
        });
        expect(callbacks.onToolParam).not.toHaveBeenCalled();
        expect(callbacks.onToolCall).toHaveBeenCalledTimes(
          calls.filter((call) => call.function?.name === 'search').length
        );
      }
    );

    it.each([
      {
        label: 'the same index with different ids',
        first: { index: 0, id: 'a' },
        second: { index: 0, id: 'b' }
      },
      {
        label: 'the same id with different indexes',
        first: { index: 0, id: 'a' },
        second: { index: 1, id: 'a' }
      },
      {
        label: 'an indexed call followed by an unindexed call with the same id',
        first: { index: 0, id: 'a' },
        second: { id: 'a' }
      },
      {
        label: 'an unindexed call followed by an indexed call with the same id',
        first: { id: 'a' },
        second: { index: 0, id: 'a' }
      },
      {
        label: 'an anonymous call followed by an id without an index',
        first: {},
        second: { id: 'a' }
      }
    ])('should keep $label separate', async ({ first, second }) => {
      const callbacks = createCallbacks();
      const { response } = createStream([
        chunk({
          tool_calls: [{ ...first, function: { name: 'search', arguments: '{"first":1}' } }]
        }),
        chunk(
          {
            tool_calls: [
              { ...second, function: { name: 'search_content', arguments: '{"second":2}' } }
            ]
          },
          'tool_calls'
        )
      ]);
      const result = await createStreamResponse({
        body: createBody({ tools: [tool('search'), tool('search_content')] }),
        response,
        ...callbacks
      });

      expect(result.error).toBeUndefined();
      expect(result.toolCalls).toHaveLength(2);
      expect(result.toolCalls?.map((call) => call.function)).toEqual(
        expect.arrayContaining([
          { name: 'search', arguments: '{"first":1}' },
          { name: 'search_content', arguments: '{"second":2}' }
        ])
      );
      expect(callbacks.onToolCall).toHaveBeenCalledTimes(2);
      expect(callbacks.onToolParam).not.toHaveBeenCalled();
    });

    it('should route id-less deltas to the latest call sharing the same index', async () => {
      const callbacks = createCallbacks();
      const { response } = createStream([
        chunk({
          tool_calls: [{ index: 0, id: 'a', function: { name: 'search', arguments: '{"q":' } }]
        }),
        chunk({ tool_calls: [{ index: 0, function: { arguments: '1}' } }] }),
        chunk({
          tool_calls: [
            { index: 0, id: 'b', function: { name: 'search_content', arguments: '{"u":' } }
          ]
        }),
        chunk({ tool_calls: [{ index: 0, function: { arguments: '2}' } }] }, 'tool_calls')
      ]);
      const result = await createStreamResponse({
        body: createBody({ tools: [tool('search'), tool('search_content')] }),
        response,
        ...callbacks
      });

      expect(result.error).toBeUndefined();
      expect(result.toolCalls).toEqual([
        { id: 'a', type: 'function', function: { name: 'search', arguments: '{"q":1}' } },
        { id: 'b', type: 'function', function: { name: 'search_content', arguments: '{"u":2}' } }
      ]);
      expect(
        callbacks.onToolParam.mock.calls.map(([event]) => [event.call.id, event.argsDelta])
      ).toEqual([
        ['a', '1}'],
        ['b', '2}']
      ]);
    });

    it('should ignore empty frames and unknown, incomplete or missing tool names', async () => {
      const callbacks = createCallbacks();
      const { response } = createStream([
        {},
        { choices: [] },
        { choices: [{}] },
        chunk({ tool_calls: [] }),
        chunk({
          tool_calls: [
            { index: 0, function: { name: 'missing_tool', arguments: '{}' } },
            { index: 1, function: { name: 'sea', arguments: '{}' } },
            { index: 2, function: { name: '', arguments: '{}' } },
            { index: 3 }
          ]
        }),
        chunk({}, 'stop')
      ]);
      const result = await createStreamResponse({ body: nativeBody, response, ...callbacks });
      expect(result).toMatchObject({
        toolCalls: [],
        answerText: '',
        error: undefined,
        finish_reason: 'stop'
      });
      expect(callbacks.onToolCall).not.toHaveBeenCalled();
      expect(callbacks.onToolParam).not.toHaveBeenCalled();
    });

    it.each([
      { label: 'unknown tool', name: 'missing_tool' },
      { label: 'incomplete tool name', name: 'sea' },
      { label: 'prefix without a tool name', name: 'functions.' },
      { label: 'no tool deltas', name: undefined }
    ])('should retain tool_calls ending with $label for entry validation', async ({ name }) => {
      const callbacks = createCallbacks();
      const { response } = createStream([
        chunk({ reasoning_content: 'thinking', content: 'partial answer' }),
        chunk(
          {
            tool_calls:
              name === undefined
                ? []
                : [
                    {
                      index: 0,
                      id: 'call_invalid',
                      type: 'function',
                      function: { name, arguments: '{"q":1}' }
                    }
                  ]
          },
          'tool_calls'
        ),
        { choices: [], usage }
      ]);
      const result = await createStreamResponse({ body: nativeBody, response, ...callbacks });

      expect(result).toMatchObject({
        finish_reason: 'tool_calls',
        toolCalls: [],
        usage,
        answerText: 'partial answer',
        reasoningText: 'thinking'
      });
      expect(result.error).toBeUndefined();
      expect(callbacks.onToolCall).not.toHaveBeenCalled();
      expect(callbacks.onToolParam).not.toHaveBeenCalled();
    });

    it('should keep valid calls when tool_calls also contains an unknown tool', async () => {
      const callbacks = createCallbacks();
      const { response } = createStream([
        chunk(
          {
            tool_calls: [
              { index: 0, id: 'call_invalid', function: { name: 'missing_tool', arguments: '{}' } },
              { index: 1, id: 'call_valid', function: { name: 'search', arguments: '{}' } }
            ]
          },
          'tool_calls'
        )
      ]);
      const result = await createStreamResponse({ body: nativeBody, response, ...callbacks });
      const call = {
        id: 'call_valid',
        type: 'function',
        function: { name: 'search', arguments: '{}' }
      };
      expect(result).toMatchObject({
        finish_reason: 'tool_calls',
        error: undefined,
        toolCalls: [call]
      });
      expect(callbacks.onToolCall).toHaveBeenCalledExactlyOnceWith({ call });
    });

    it.each(
      [
        { kind: 'Error instance', error: new Error('upstream disconnected') },
        { kind: 'API object', error: { message: 'upstream disconnected', code: 'provider_error' } },
        { kind: 'API string', error: 'upstream disconnected' }
      ].flatMap((scenario) => [false, true].map((conflict) => ({ ...scenario, conflict })))
    )(
      'should preserve $kind after invalid tools with protocol conflict=$conflict',
      async ({ error, conflict }) => {
        const { response } = createStream(
          [
            chunk({
              content: 'partial answer',
              tool_calls: [{ index: 0, function: { name: 'unknown', arguments: '{}' } }]
            }),
            ...(conflict
              ? [chunk({ tool_calls: [{ index: 0, function: { name: 'conflicting_name' } }] })]
              : []),
            chunk({}, 'tool_calls'),
            { choices: [], usage }
          ],
          { error }
        );
        const result = await createStreamResponse({ body: nativeBody, response });

        expect(result.error).toBe(error);
        expect(result.toolCalls).toEqual([]);
        expect(result.answerText).toBe('partial answer');
        expect(result.usage).toEqual(usage);
      }
    );

    it.each([
      { index: undefined, id: undefined },
      { index: null, id: '' }
    ])(
      'should not guess anonymous argument ownership for index=$index and id=$id',
      async ({ index, id }) => {
        const callbacks = createCallbacks();
        const { response } = createStream([
          chunk({ tool_calls: [{ index, id, function: { arguments: '{"q":' } }] }),
          chunk({ tool_calls: [{ index, id, function: { name: 'search', arguments: '{}' } }] }),
          chunk({ tool_calls: [{ index, id, function: { arguments: '1}' } }] }, 'tool_calls')
        ]);
        const result = await createStreamResponse({ body: nativeBody, response, ...callbacks });
        expect(result.toolCalls).toEqual([
          {
            id: expect.any(String),
            type: 'function',
            function: { name: 'search', arguments: '{}' }
          }
        ]);
        expect(result.toolCalls?.[0].id).toHaveLength(6);
        expect(callbacks.onToolCall).toHaveBeenCalledExactlyOnceWith({
          call: result.toolCalls?.[0]
        });
        expect(callbacks.onToolParam).not.toHaveBeenCalled();
      }
    );
  });

  describe('prompt tool protocol', () => {
    it.each([
      { label: 'split ASCII prefix', parts: ['0', ':', ' hello', ' world'], callbacks: true },
      { label: 'split full-width prefix', parts: ['0', '：', ' hello', ' world'], callbacks: true },
      {
        label: 'bulleted example prefix',
        parts: ['-', ' ', '0', ':', ' hello', ' world'],
        callbacks: true
      },
      { label: 'missing prefix', parts: ['hello', ' world'], callbacks: true },
      { label: 'missing prefix without callbacks', parts: ['hello', ' world'], callbacks: false }
    ])('should stream an answer with $label', async ({ parts, callbacks: observe }) => {
      const callbacks = createCallbacks();
      const { response } = createStream([
        ...parts.map((content) => chunk({ content })),
        chunk({}, 'stop')
      ]);
      const result = await createStreamResponse({
        body: promptBody,
        response,
        ...(observe ? callbacks : {})
      });
      expect(result).toMatchObject({
        answerText: 'hello world',
        toolCalls: undefined,
        finish_reason: 'stop'
      });
      if (observe) expect(textOf(callbacks.onStreaming)).toBe('hello world');
    });

    it.each([
      {
        label: 'ASCII prefix followed by 1: timestamp chunk',
        parts: ['0: ', '11:30', ' 开会'],
        expected: '11:30 开会'
      },
      {
        label: 'ASCII prefix split inside 1: timestamp',
        parts: ['0: 11', ':30', ' 开会'],
        expected: '11:30 开会'
      },
      {
        label: 'bulleted ASCII prefix followed by 1: timestamp chunk',
        parts: ['- 0: ', '11:30', ' 开会'],
        expected: '11:30 开会'
      },
      {
        label: 'full-width prefix followed by ASCII 20:00 chunk',
        parts: ['0： ', '20:00', ' 开会'],
        expected: '20:00 开会'
      },
      {
        label: 'full-width prefix split inside ASCII 20:00',
        parts: ['0： ', '20', ':00', ' 开会'],
        expected: '20:00 开会'
      },
      {
        label: 'full-width prefix with both 11:30 and 20:00 in body',
        parts: ['0： ', '11:30 开始，', '20:00 结束'],
        expected: '11:30 开始，20:00 结束'
      }
    ])(
      'should keep declared 0:/0： answer intact when body contains colons ($label)',
      async ({ parts, expected }) => {
        const callbacks = createCallbacks();
        const { response } = createStream([
          ...parts.map((content) => chunk({ content })),
          chunk({}, 'stop')
        ]);
        const result = await createStreamResponse({
          body: promptBody,
          response,
          ...callbacks
        });

        expect(result).toMatchObject({
          answerText: expected,
          toolCalls: undefined,
          finish_reason: 'stop'
        });
        expect(textOf(callbacks.onStreaming)).toBe(expected);
        expect(callbacks.onToolCall).not.toHaveBeenCalled();
      }
    );

    it.each([
      { prefix: '1:', callbacks: true },
      { prefix: '1：', callbacks: false }
    ])(
      'should suppress $prefix protocol text and emit the complete tool call',
      async ({ prefix, callbacks: observe }) => {
        const callbacks = createCallbacks();
        const { response } = createStream([
          chunk({ content: prefix }),
          chunk({ content: '{"name":"search","arguments":{"q":"fastgpt"}}' }),
          chunk({}, 'stop')
        ]);
        const result = await createStreamResponse({
          body: promptBody,
          response,
          ...(observe ? callbacks : {})
        });
        expect(result.toolCalls).toEqual([
          {
            id: expect.any(String),
            type: 'function',
            function: { name: 'search', arguments: '{"q":"fastgpt"}' }
          }
        ]);
        expect(result.answerText).toBe('');
        expect(callbacks.onStreaming).not.toHaveBeenCalled();
        if (observe)
          expect(callbacks.onToolCall).toHaveBeenCalledExactlyOnceWith({
            call: result.toolCalls?.[0]
          });
      }
    );

    it.each([
      {
        label: 'reasoning_content with separator newlines',
        chunks: [
          chunk({ reasoning_content: '思考中' }),
          chunk({ content: '\n\n' }),
          chunk({ content: '1' }),
          chunk({ content: ':' }),
          chunk({ content: '{"name":"search","arguments":{"q":"fastgpt"}}' }),
          chunk({}, 'stop')
        ]
      },
      {
        label: 'think tag with separator newlines',
        chunks: [
          chunk({ content: '<think>' }),
          chunk({ content: '思考中' }),
          chunk({ content: '</think>\n\n' }),
          chunk({ content: '1' }),
          chunk({ content: '：' }),
          chunk({ content: '{"name":"search","arguments":{"q":"fastgpt"}}' }),
          chunk({}, 'stop')
        ]
      },
      {
        label: 'bulleted prompt example prefix after reasoning',
        chunks: [
          chunk({ reasoning_content: '思考中' }),
          chunk({ content: '\n' }),
          chunk({ content: '-' }),
          chunk({ content: ' ' }),
          chunk({ content: '1' }),
          chunk({ content: ':' }),
          chunk({ content: ' {"name":"search","arguments":{"q":"fastgpt"}}' }),
          chunk({}, 'stop')
        ]
      }
    ])(
      'should suppress split tool protocol after $label without streaming answer text',
      async ({ chunks }) => {
        const callbacks = createCallbacks();
        const body = createBody({
          tools: [tool('search')],
          toolCallMode: 'prompt'
        });
        body.model.config.reasoning = true;
        const { response } = createStream(chunks);

        const result = await createStreamResponse({
          body,
          response,
          ...callbacks
        });

        expect(result.reasoningText).toBe('思考中');
        expect(result.answerText).toBe('');
        expect(result.toolCalls).toEqual([
          {
            id: expect.any(String),
            type: 'function',
            function: { name: 'search', arguments: '{"q":"fastgpt"}' }
          }
        ]);
        expect(callbacks.onStreaming).not.toHaveBeenCalled();
        expect(callbacks.onToolCall).toHaveBeenCalledExactlyOnceWith({
          call: result.toolCalls?.[0]
        });
      }
    );

    it.each([
      {
        label: '1: in the first chunk',
        parts: ['The meeting starts at 11:30', ' today'],
        streamed: ['The meeting starts at 11:30', ' today']
      },
      {
        label: '1: in a later chunk',
        parts: ['The meeting ', 'starts at 11', ':30 today'],
        streamed: ['The meeting ', 'starts at 11', ':30 today']
      },
      {
        label: '1: inside a JSON object that has a name',
        parts: ['{"name":"周会",', '"time":"11:30"}'],
        streamed: ['{"name":"周会",', '"time":"11:30"}']
      },
      {
        label: '1: right after the header window',
        parts: ['Open 1', '1:30 today'],
        streamed: ['Open 11:30 today']
      }
    ])(
      'should stream an unprefixed answer once when the body contains $label',
      async ({ parts, streamed }) => {
        const callbacks = createCallbacks();
        const { response } = createStream([
          ...parts.map((content) => chunk({ content })),
          chunk({}, 'stop')
        ]);
        const result = await createStreamResponse({ body: promptBody, response, ...callbacks });

        expect(result.answerText).toBe(parts.join(''));
        expect(result.toolCalls).toBeUndefined();
        expect(callbacks.onStreaming.mock.calls.map(([event]) => event.text)).toEqual(streamed);
      }
    );

    it.each([true, false])(
      'should return malformed protocol as a visible error with callbacks=%s',
      async (observe) => {
        const callbacks = createCallbacks();
        const { response } = createStream([chunk({ content: '1: {invalid' }, 'stop')]);
        const result = await createStreamResponse({
          body: promptBody,
          response,
          ...(observe ? callbacks : {})
        });
        expect(result.answerText).toBe('Tool call error: 1: {invalid');
        expect(result.toolCalls).toBeUndefined();
        if (observe)
          expect(callbacks.onStreaming).toHaveBeenCalledExactlyOnceWith({
            text: result.answerText
          });
      }
    );
  });

  describe('stream lifecycle', () => {
    it.each(modes)(
      'should retain parsed output and usage when a consumer callback throws in $mode',
      async ({ body, prefix }) => {
        const error = new Error('consumer callback failed');
        const callbacks = createCallbacks();
        callbacks.onStreaming.mockImplementation(() => {
          throw error;
        });
        const { response } = createStream([
          { ...chunk({ content: `${prefix}hello` }), usage },
          chunk({ content: 'must not be read' }, 'stop')
        ]);
        const result = await createStreamResponse({ body, response, ...callbacks });

        expect(result.error).toBe(error);
        expect(result.answerText).toBe('hello');
        expect(result.usage).toEqual(usage);
        expect(callbacks.onStreaming).toHaveBeenCalledExactlyOnceWith({ text: 'hello' });
      }
    );

    it.each(['abort', 'error'] as const)(
      'should retain unfinished tool arguments on %s without synthesizing parameters',
      async (termination) => {
        const callbacks = createCallbacks();
        let stopping = false;
        callbacks.onToolCall.mockImplementation(() => {
          stopping = true;
        });
        const call = {
          id: 'call_1',
          type: 'function' as const,
          function: { name: 'search', arguments: '{"q":' }
        };
        const error = new Error('upstream disconnected during tool arguments');
        const { response, abort } = createStream(
          [{ ...chunk({ tool_calls: [{ index: 0, ...call }] }), usage }, chunk({})],
          { error }
        );
        const result = await createStreamResponse({
          body: nativeBody,
          response,
          isAborted: termination === 'abort' ? () => stopping : undefined,
          ...callbacks
        });

        expect(result.toolCalls).toEqual([call]);
        expect(result.usage).toEqual(usage);
        expect(result.finish_reason).toBe(termination === 'abort' ? 'close' : null);
        expect(result.error).toBe(termination === 'abort' ? undefined : error);
        expect(abort).toHaveBeenCalledTimes(termination === 'abort' ? 1 : 0);
        expect(callbacks.onToolCall).toHaveBeenCalledExactlyOnceWith({ call });
        expect(callbacks.onToolParam).not.toHaveBeenCalled();
      }
    );

    it('should mark finish_reason as close when abort lands right before EOF', async () => {
      const callbacks = createCallbacks();
      let stopping = false;
      callbacks.onToolCall.mockImplementation(() => {
        stopping = true;
      });
      const { response, abort } = createStream([
        {
          ...chunk({
            tool_calls: [
              { index: 0, id: 'call_1', function: { name: 'search', arguments: '{"q":' } }
            ]
          }),
          usage
        }
      ]);
      const result = await createStreamResponse({
        body: nativeBody,
        response,
        isAborted: () => stopping,
        ...callbacks
      });

      expect(result.toolCalls).toEqual([
        { id: 'call_1', type: 'function', function: { name: 'search', arguments: '{"q":' } }
      ]);
      expect(result.finish_reason).toBe('close');
      expect(result.usage).toEqual(usage);
      expect(abort).toHaveBeenCalledTimes(1);
      expect(callbacks.onToolCall).toHaveBeenCalledTimes(1);
      expect(callbacks.onToolParam).not.toHaveBeenCalled();
    });

    it.each(
      modes.flatMap((mode) => [
        { ...mode, stage: 'before the first chunk', withController: false, stopImmediately: true },
        { ...mode, stage: 'after partial output', withController: true, stopImmediately: false }
      ])
    )(
      'should close $mode $stage without an error',
      async ({ body, prefix, withController, stopImmediately }) => {
        const callbacks = createCallbacks();
        let stopping = stopImmediately;
        callbacks.onStreaming.mockImplementation(() => {
          stopping = true;
        });
        const { response, abort } = createStream(
          [
            chunk({ content: `${prefix}hello` }),
            chunk({ content: 'discarded' }),
            chunk({}, 'stop')
          ],
          { withController, error: new Error('must not read past cancellation') }
        );
        const result = await createStreamResponse({
          body,
          response,
          isAborted: () => stopping,
          ...callbacks
        });

        expect(result).toMatchObject({
          answerText: stopImmediately ? '' : 'hello',
          finish_reason: 'close',
          error: undefined
        });
        expect(abort).toHaveBeenCalledTimes(withController ? 1 : 0);
        expect(callbacks.onStreaming.mock.calls).toEqual(
          stopImmediately ? [] : [[{ text: 'hello' }]]
        );
      }
    );

    describe('settles parser buffers on every stream end', () => {
      const withReasoning = (body: StreamParams['body']): StreamParams['body'] => ({
        ...body,
        model: { ...body.model, config: { ...body.model.config, reasoning: true } }
      });
      const endings = [
        { ending: 'finish_reason', finishReason: 'stop' },
        { ending: 'EOF without finish_reason', finishReason: null },
        { ending: 'isAborted stop', finishReason: 'close' },
        { ending: 'AbortSignal while waiting for the next chunk', finishReason: 'close' }
      ] as const;
      const run = async (
        body: StreamParams['body'],
        first: Chunk | Chunk[],
        ending: (typeof endings)[number]['ending'],
        bodyOverrides: Partial<StreamParams['body']> = {}
      ) => {
        const callbacks = createCallbacks();
        const abortController = new AbortController();
        let stopping = false;
        async function* generate(): AsyncGenerator<LLMStreamChunk, void, unknown> {
          for (const part of [first].flat()) yield part;
          if (ending === 'finish_reason') yield chunk({}, 'stop');
          if (ending === 'isAborted stop') {
            stopping = true;
            yield chunk({ content: 'must not be read' }, 'stop');
          }
          if (ending === 'AbortSignal while waiting for the next chunk') {
            abortController.abort(new Error('Chat stopped'));
            throw new Error('request aborted');
          }
        }
        const result = await createStreamResponse({
          body: withReasoning({ ...body, ...bodyOverrides }),
          response: generate(),
          isAborted: () => stopping,
          signal: abortController.signal,
          ...callbacks
        });
        return { result, callbacks };
      };

      it.each(modes.flatMap((mode) => endings.map((end) => ({ ...mode, ...end }))))(
        'should deliver a trailing "<" of reasoning in $mode on $ending',
        async ({ body, ending, finishReason }) => {
          const { result, callbacks } = await run(body, chunk({ content: '<think>a<' }), ending);

          expect(result).toMatchObject({
            reasoningText: 'a<',
            answerText: '',
            finish_reason: finishReason,
            error: undefined
          });
          expect(textOf(callbacks.onReasoning)).toBe('a<');
          expect(callbacks.onStreaming).not.toHaveBeenCalled();
        }
      );

      it.each(modes.flatMap((mode) => endings.map((end) => ({ ...mode, ...end }))))(
        'should deliver an answer shorter than <think> in $mode on $ending',
        async ({ body, prefix, ending, finishReason }) => {
          const { result, callbacks } = await run(body, chunk({ content: `${prefix}OK` }), ending);

          expect(result).toMatchObject({
            reasoningText: '',
            answerText: 'OK',
            finish_reason: finishReason,
            error: undefined
          });
          expect(textOf(callbacks.onStreaming)).toBe('OK');
        }
      );

      it.each(
        modes.flatMap((mode) =>
          endings.flatMap((end) =>
            (
              [
                {
                  split: 'split before link',
                  chunks: [
                    chunk({ content: `${mode.prefix}Read the ` }),
                    chunk({ content: '[docs](https://example.com)' })
                  ]
                },
                {
                  split: 'prefix and link in one chunk',
                  chunks: [chunk({ content: `${mode.prefix}Read the [docs](https://example.com)` })]
                },
                {
                  split: 'split right after opening bracket',
                  chunks: [
                    chunk({ content: `${mode.prefix}Read the [` }),
                    chunk({ content: 'docs](https://example.com)' })
                  ]
                }
              ] as const
            ).map((variant) => ({ ...mode, ...end, ...variant }))
          )
        )
      )(
        'should deliver a plain Markdown link once ($split) in $mode on $ending',
        async ({ body, chunks, ending, finishReason }) => {
          const { result, callbacks } = await run(body, [...chunks], ending, {
            retainDatasetCite: false
          });

          expect(result).toMatchObject({
            answerText: 'Read the [docs](https://example.com)',
            finish_reason: finishReason,
            error: undefined
          });
          expect(textOf(callbacks.onStreaming)).toBe('Read the [docs](https://example.com)');
        }
      );

      it.each(
        modes.flatMap((mode) =>
          endings.flatMap((end) =>
            (
              [
                {
                  split: 'split before cite',
                  chunks: [
                    chunk({ content: `${mode.prefix}Read the ` }),
                    chunk({ content: '[0123456789abcdef01234567](CITE)' })
                  ],
                  expectedStream: 'Read the '
                },
                {
                  split: 'prefix and cite in one chunk',
                  chunks: [
                    chunk({
                      content: `${mode.prefix}Read the [0123456789abcdef01234567](CITE) end`
                    })
                  ],
                  expectedStream: 'Read the  end'
                },
                {
                  split: 'mixed Chinese brackets before split cite',
                  chunks: [
                    chunk({ content: `${mode.prefix}【资料】[` }),
                    chunk({ content: '0123456789abcdef01234567](C' }),
                    chunk({ content: 'ITE) end' })
                  ],
                  expectedStream: '【资料】 end'
                }
              ] as const
            ).map((variant) => ({ ...mode, ...end, ...variant }))
          )
        )
      )(
        'should still filter a dataset cite ($split) in $mode on $ending',
        async ({ body, chunks, expectedStream, ending, finishReason }) => {
          const { result, callbacks } = await run(body, [...chunks], ending, {
            retainDatasetCite: false
          });

          expect(result).toMatchObject({ finish_reason: finishReason, error: undefined });
          expect(textOf(callbacks.onStreaming)).toBe(expectedStream);
        }
      );

      it.each([
        {
          label: 'split before 1: tool call',
          chunks: [
            chunk({ content: 'Pre ' }),
            chunk({ content: '1: {"name":"search","arguments":{"q":"fastgpt"}}' })
          ]
        },
        {
          label: 'single chunk 1: tool call',
          chunks: [chunk({ content: 'Pre 1: {"name":"search","arguments":{"q":"fastgpt"}}' })]
        }
      ])(
        'should keep prompt tool call out of streaming text when short prefix arrives first ($label)',
        async ({ chunks }) => {
          const promptMode = modes.find((m) => m.mode === 'prompt')!;
          const { result, callbacks } = await run(promptMode.body, chunks, 'finish_reason');

          expect(callbacks.onStreaming).not.toHaveBeenCalled();
          expect(callbacks.onToolCall).toHaveBeenCalledTimes(1);
          expect(result).toMatchObject({
            answerText: '',
            finish_reason: 'stop',
            error: undefined
          });
          expect(result.toolCalls).toHaveLength(1);
        }
      );

      it.each([
        {
          label: 'split before 0: answer',
          chunks: [chunk({ content: 'Pre ' }), chunk({ content: '0: hello' })]
        },
        {
          label: 'single chunk 0: answer',
          chunks: [chunk({ content: 'Pre 0: hello' })]
        }
      ])('should strip short prefix before 0: answer consistently ($label)', async ({ chunks }) => {
        const promptMode = modes.find((m) => m.mode === 'prompt')!;
        const { result, callbacks } = await run(promptMode.body, chunks, 'finish_reason');

        expect(textOf(callbacks.onStreaming)).toBe('hello');
        expect(result).toMatchObject({
          answerText: 'hello',
          finish_reason: 'stop',
          error: undefined
        });
        expect(result.toolCalls).toBeUndefined();
      });

      it('should report close when the stop signal flips inside the end-of-stream callback', async () => {
        const callbacks = createCallbacks();
        let stopping = false;
        callbacks.onReasoning.mockImplementation(({ text }) => {
          if (text === '<') stopping = true;
        });
        const { response } = createStream([chunk({ content: '<think>a<' })]);
        const result = await createStreamResponse({
          body: withReasoning(createBody()),
          response,
          isAborted: () => stopping,
          ...callbacks
        });

        expect(result).toMatchObject({ reasoningText: 'a<', finish_reason: 'close' });
        expect(textOf(callbacks.onReasoning)).toBe('a<');
      });

      it('should keep the settled tail in the result without more callbacks after an error', async () => {
        const callbacks = createCallbacks();
        const error = new Error('upstream disconnected');
        const { response } = createStream([chunk({ content: '<think>a<' })], { error });
        const result = await createStreamResponse({
          body: withReasoning(createBody()),
          response,
          ...callbacks
        });

        expect(result.error).toBe(error);
        expect(result.reasoningText).toBe('a<');
        expect(textOf(callbacks.onReasoning)).toBe('a');
      });
    });

    it('preserves reasoning and partial text when AbortSignal aborts mid-stream', async () => {
      const callbacks = createCallbacks();
      const abortController = new AbortController();
      callbacks.onStreaming.mockImplementation(({ text }) => {
        if (text === 'hello') {
          abortController.abort(new Error('Chat stopped'));
        }
      });
      const { response, abort } = createStream(
        [
          chunk({ reasoning_content: 'step 1' }),
          chunk({ content: 'hello' }),
          chunk({ content: ' world' }),
          chunk({}, 'stop')
        ],
        { withController: true, error: new Error('must not read past signal abort') }
      );

      const result = await createStreamResponse({
        body: createBody(),
        response,
        signal: abortController.signal,
        ...callbacks
      });

      expect(result).toMatchObject({
        reasoningText: 'step 1',
        answerText: 'hello',
        finish_reason: 'close',
        error: undefined
      });
      expect(abort).toHaveBeenCalledTimes(1);
    });

    it.each(
      modes.flatMap((mode) => [
        { ...mode, wrapped: false },
        { ...mode, wrapped: true }
      ])
    )(
      'should preserve partial $mode output and usage on wrapped=$wrapped upstream errors',
      async ({ body, prefix, wrapped }) => {
        const callbacks = createCallbacks();
        const error = new Error('upstream disconnected');
        const { response, abort } = createStream(
          [
            chunk({ reasoning_content: 'thinking' }),
            chunk({ content: `${prefix}hello` }),
            { choices: [], usage }
          ],
          { error: wrapped ? { error } : error }
        );
        const result = await createStreamResponse({ body, response, ...callbacks });

        expect(result).toMatchObject({
          answerText: 'hello',
          reasoningText: 'thinking',
          usage,
          finish_reason: null
        });
        expect(result.error).toBe(error);
        expect(textOf(callbacks.onStreaming)).toBe('hello');
        expect(abort).not.toHaveBeenCalled();
      }
    );

    it('strips split, first-chunk, and unclosed <video>/<audio> media citation tags in prompt tool mode when retainDatasetCite is false', async () => {
      const promptBody = createBody({
        tools: [tool('search')],
        toolCallMode: 'prompt',
        retainDatasetCite: false
      });

      // 1) 首片即为 <video data-cite-ids="..."> 且跨片拆分标签名、属性与结束标签
      const splitCallbacks = createCallbacks();
      const splitStream = createStream([
        chunk({ content: '0:<vi' }),
        chunk({ content: 'deo data-cite-ids="680000000000000000000001">' }),
        chunk({ content: '</vid' }),
        chunk({ content: 'eo>\n结论如下' }),
        chunk({}, 'stop')
      ]);
      const splitResult = await createStreamResponse({
        body: promptBody,
        response: splitStream.response,
        ...splitCallbacks
      });
      expect(splitResult.error).toBeUndefined();
      expect(textOf(splitCallbacks.onStreaming)).toBe('结论如下');
      expect(textOf(splitCallbacks.onStreaming)).not.toContain('data-cite-ids');
      expect(textOf(splitCallbacks.onStreaming)).not.toContain('680000000000000000000001');

      // 2) 正文中段出现跨片 <audio data-cite-ids=...> 且流在中途未闭合时结束
      const truncatedCallbacks = createCallbacks();
      const truncatedStream = createStream([
        chunk({ content: '0:前文说明\n<au' }),
        chunk({ content: 'dio data-cite-ids="680000000000000000000002' })
      ]);
      const truncatedResult = await createStreamResponse({
        body: promptBody,
        response: truncatedStream.response,
        ...truncatedCallbacks
      });
      expect(truncatedResult.error).toBeUndefined();
      expect(textOf(truncatedCallbacks.onStreaming)).toBe('前文说明\n');
      expect(textOf(truncatedCallbacks.onStreaming)).not.toContain('data-cite-ids');
      expect(textOf(truncatedCallbacks.onStreaming)).not.toContain('680000000000000000000002');
    });
  });
});
