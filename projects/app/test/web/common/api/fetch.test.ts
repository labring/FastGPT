import { AuxiliaryGenerationEventEnum } from '@fastgpt/global/core/ai/auxiliaryGeneration/constants';
import { WorkflowBuilderChatBodySchema } from '@fastgpt/global/openapi/core/workflow/builder/api';
import { WorkflowDocumentSchema } from '@fastgpt/global/core/workflow/type/document';
import { getWorkflowChecksum } from '@fastgpt/workflow-core/domain/checksum';
import fixture from '@fastgpt/workflow-core/test/fixtures/basic-static/workflow.json';
import { describe, expect, it, vi } from 'vitest';

import {
  activateStreamResumeController,
  buildStreamResumeUrl,
  createResumeReadyNotifier,
  buildStreamFetchBody,
  createStreamFetchError,
  getStreamReasoningQueueConsumeCount,
  getStreamTypingQueueConsumeCount,
  handleEventSourceData,
  isTransientSseHttpStatus,
  shouldSendStreamResetHeader,
  shouldSendStreamResumeHeader,
  streamFetch,
  streamResumeFetch
} from '@/web/common/api/fetch';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import {
  SseResponseEventEnum,
  StreamResumePhaseEnum
} from '@fastgpt/global/core/workflow/runtime/constants';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { workflowSseEvent } from '@fastgpt/global/core/workflow/runtime/sse';

describe('handleEventSourceData', () => {
  it('passes a generated configuration archive reference through normal and replayed events', () => {
    const chatAgentBuilderVersion = {
      s3Key: 'chat/helper/config.json',
      expiresAt: '2099-01-01T00:00:00.000Z'
    };
    const payload = { systemPrompt: 'Generated prompt', chatAgentBuilderVersion };
    const onmessage = vi.fn();
    handleEventSourceData({
      event: AuxiliaryGenerationEventEnum.chatAgentConfig,
      data: JSON.stringify(payload),
      enqueue: vi.fn(),
      onmessage,
      onerror: vi.fn()
    });
    expect(onmessage).toHaveBeenCalledExactlyOnceWith({
      event: AuxiliaryGenerationEventEnum.chatAgentConfig,
      formData: { systemPrompt: payload.systemPrompt },
      chatAgentBuilderVersion
    });
  });

  it('preserves candidate metadata without changing ordinary answer events in the same stream', () => {
    const version = {
      versionNo: 1,
      name: 'Version 1',
      filename: 'version-1.json',
      checksum: `sha256:${'a'.repeat(64)}`,
      generatedAt: '2026-10-20T00:00:00.000Z',
      expiresAt: '2026-10-20T01:00:00.000Z'
    };
    const enqueue = vi.fn();
    const onmessage = vi.fn();
    const onerror = vi.fn();
    for (const message of [
      workflowSseEvent.answerDelta('a'),
      workflowSseEvent.workflowBuilderVersion(version),
      workflowSseEvent.answerDelta('b'),
      workflowSseEvent.done(SseResponseEventEnum.answer)
    ]) {
      handleEventSourceData({
        event: message.event!,
        data: typeof message.data === 'string' ? message.data : JSON.stringify(message.data),
        enqueue,
        onmessage,
        onerror
      });
    }
    expect(onmessage).toHaveBeenCalledExactlyOnceWith({
      event: SseResponseEventEnum.workflowBuilderVersion,
      responseValueId: undefined,
      workflowBuilderVersion: version
    });
    expect(enqueue.mock.calls.map(([event]) => event.text)).toEqual(['a', 'b']);
    expect(onerror).not.toHaveBeenCalled();
  });

  it('should enqueue reasoning before answer text for the typing effect', () => {
    const enqueue = vi.fn();
    const onmessage = vi.fn();

    handleEventSourceData({
      event: SseResponseEventEnum.answer,
      data: JSON.stringify({
        choices: [{ delta: { reasoning_content: 'thinking', content: 'ab' } }]
      }),
      enqueue,
      onmessage,
      onerror: vi.fn()
    });

    expect(enqueue).toHaveBeenCalledTimes(3);
    expect(enqueue).toHaveBeenNthCalledWith(1, {
      event: SseResponseEventEnum.answer,
      responseValueId: undefined,
      reasoningText: 'thinking'
    });
    expect(enqueue).toHaveBeenNthCalledWith(2, {
      event: SseResponseEventEnum.answer,
      responseValueId: undefined,
      text: 'a'
    });
    expect(enqueue).toHaveBeenNthCalledWith(3, {
      event: SseResponseEventEnum.answer,
      responseValueId: undefined,
      text: 'b'
    });
    expect(onmessage).not.toHaveBeenCalled();
  });

  it('should skip empty reasoning queue items', () => {
    const enqueue = vi.fn();

    handleEventSourceData({
      event: SseResponseEventEnum.answer,
      data: JSON.stringify({ choices: [{ delta: { content: 'a' } }] }),
      enqueue,
      onmessage: vi.fn(),
      onerror: vi.fn()
    });

    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith({
      event: SseResponseEventEnum.answer,
      responseValueId: undefined,
      text: 'a'
    });
  });

  it('should dispatch tool params immediately without entering the typing queue', () => {
    const enqueue = vi.fn();
    const onmessage = vi.fn();

    handleEventSourceData({
      event: SseResponseEventEnum.toolParams,
      data: JSON.stringify({ responseValueId: 'value-1', id: 'tool-1', params: '{"q":1}' }),
      enqueue,
      onmessage,
      onerror: vi.fn()
    });

    expect(enqueue).not.toHaveBeenCalled();
    expect(onmessage).toHaveBeenCalledWith({
      event: SseResponseEventEnum.toolParams,
      responseValueId: 'value-1',
      id: 'tool-1',
      params: '{"q":1}'
    });
  });

  it('should preserve a structured SSE business error', () => {
    const onerror = vi.fn();
    const error = {
      code: 504001,
      statusText: 'chatIsGenerating',
      message: 'Chat is generating'
    };

    handleEventSourceData({
      event: SseResponseEventEnum.error,
      data: JSON.stringify(error),
      enqueue: vi.fn(),
      onmessage: vi.fn(),
      onerror
    });

    expect(onerror).toHaveBeenCalledWith(error);
  });
});

describe('getStreamTypingQueueConsumeCount', () => {
  it('should keep the typing pace while the response is streaming', () => {
    expect(getStreamTypingQueueConsumeCount({ queueLength: 100, finished: false })).toBe(1);
  });

  it('should consume the whole remaining queue after the stream closes', () => {
    expect(getStreamTypingQueueConsumeCount({ queueLength: 100, finished: true })).toBe(100);
  });

  it('should not consume an empty queue', () => {
    expect(getStreamTypingQueueConsumeCount({ queueLength: 0, finished: true })).toBe(0);
  });
});

describe('getStreamReasoningQueueConsumeCount', () => {
  it('should consume the reasoning prefix when answer text arrives', () => {
    expect(
      getStreamReasoningQueueConsumeCount([
        { event: SseResponseEventEnum.answer, reasoningText: 'one' },
        { event: SseResponseEventEnum.answer, reasoningText: 'two' },
        { event: SseResponseEventEnum.answer, text: 'answer' }
      ])
    ).toBe(2);
  });

  it('should preserve answer text already at the queue head', () => {
    expect(
      getStreamReasoningQueueConsumeCount([
        { event: SseResponseEventEnum.answer, text: 'answer' },
        { event: SseResponseEventEnum.answer, reasoningText: 'late reasoning' }
      ])
    ).toBe(0);
  });
});

describe('createStreamFetchError', () => {
  it('preserves only validated active-round metadata for a generation conflict', () => {
    expect(
      createStreamFetchError({
        error: {
          statusText: 'chatIsGenerating',
          data: { responseChatItemId: 'active-A', extra: 'ignored' }
        },
        fallbackMessage: 'Fallback',
        responseText: ''
      })
    ).toMatchObject({
      statusText: 'chatIsGenerating',
      data: { responseChatItemId: 'active-A' }
    });
    expect(
      createStreamFetchError({
        error: { statusText: 'other', data: { responseChatItemId: 'active-A' } },
        fallbackMessage: 'Fallback',
        responseText: ''
      })
    ).not.toHaveProperty('data');
    expect(
      createStreamFetchError({
        error: { statusText: 'chatIsGenerating', data: { responseChatItemId: '' } },
        fallbackMessage: 'Fallback',
        responseText: ''
      })
    ).not.toHaveProperty('data');
  });

  it('preserves business error metadata from an HTTP response', () => {
    expect(
      createStreamFetchError({
        error: {
          response: {
            data: {
              message: 'Chat is generating',
              statusText: 'chatIsGenerating',
              code: 504001
            }
          }
        },
        fallbackMessage: 'Fallback',
        responseText: ''
      })
    ).toEqual({
      message: 'Chat is generating',
      responseText: '',
      statusText: 'chatIsGenerating',
      code: 504001
    });
  });

  it('omits invalid optional metadata', () => {
    expect(
      createStreamFetchError({
        error: 'Network error',
        fallbackMessage: 'Fallback',
        responseText: 'partial'
      })
    ).toEqual({
      message: 'Network error',
      responseText: 'partial'
    });
  });

  it('falls back safely when the error only contains a numeric code', () => {
    expect(
      createStreamFetchError({
        error: { code: 500 },
        fallbackMessage: 'Fallback',
        responseText: ''
      })
    ).toEqual({
      message: 'Fallback',
      responseText: '',
      code: 500
    });
  });
});

describe('createResumeReadyNotifier', () => {
  it('notifies only once after the resume stream enters the live phase', () => {
    const onResumeReady = vi.fn();
    const notifyResumeReady = createResumeReadyNotifier(onResumeReady);

    notifyResumeReady(StreamResumePhaseEnum.catchup);
    expect(onResumeReady).not.toHaveBeenCalled();

    notifyResumeReady(StreamResumePhaseEnum.live);
    notifyResumeReady(StreamResumePhaseEnum.live);
    expect(onResumeReady).toHaveBeenCalledTimes(1);
  });
});

describe('shouldSendStreamResumeHeader', () => {
  it('enables resume only for the exact 7 supported Web stream endpoints', () => {
    for (const url of [
      '/api/v2/chat/completions',
      '/api/proApi/core/chat/chatHome',
      '/api/core/chat/chatTest',
      '/api/proApi/core/chat/chatAgentHelper/completions',
      '/api/proApi/core/workflow/builder/chat',
      '/api/core/ai/skill/debugChat',
      '/api/proApi/core/ai/skill/debugChat'
    ]) {
      expect(shouldSendStreamResumeHeader(url), url).toBe(true);
    }

    for (const url of [
      '/api/v1/chat/completions',
      '/api/core/ai/optimizePrompt',
      '/api/core/chat/resume'
    ]) {
      expect(shouldSendStreamResumeHeader(url), url).toBe(false);
    }
  });
});

describe('buildStreamResumeUrl', () => {
  it.each([
    { name: 'App', chatTarget: { appId: 'app-1' }, expected: { appId: 'app-1' } },
    {
      name: 'Workflow Builder',
      chatTarget: { appId: 'app-1', sourceType: ChatSourceTypeEnum.workflowBuilder as const },
      expected: { appId: 'app-1', sourceType: ChatSourceTypeEnum.workflowBuilder }
    },
    {
      name: 'Agent Helper',
      chatTarget: { appId: 'app-1', sourceType: ChatSourceTypeEnum.chatAgentHelper as const },
      expected: { appId: 'app-1', sourceType: ChatSourceTypeEnum.chatAgentHelper }
    },
    { name: 'Skill', chatTarget: { skillId: 'skill-1' }, expected: { skillId: 'skill-1' } },
    {
      name: 'share link',
      chatTarget: { outLinkAuthData: { shareId: 'share-1', outLinkUid: 'user-1' } },
      expected: { outLinkAuthData: JSON.stringify({ shareId: 'share-1', outLinkUid: 'user-1' }) }
    }
  ])('preserves the $name chat target', ({ chatTarget, expected }) => {
    const url = new URL(
      buildStreamResumeUrl({ chatId: 'chat-1', chatTarget }),
      'https://example.com'
    );

    expect(url.pathname).toBe('/api/core/chat/resume');
    expect(Object.fromEntries(url.searchParams)).toEqual({ chatId: 'chat-1', ...expected });
  });
});

describe('activateStreamResumeController', () => {
  it('keeps different chat resume requests independent', () => {
    const targets = [
      { chatId: 'chat-1', chatTarget: { appId: 'app-1' } },
      { chatId: 'chat-2', chatTarget: { appId: 'app-1' } },
      { chatId: 'chat-1', chatTarget: { appId: 'app-2' } },
      {
        chatId: 'chat-1',
        chatTarget: { appId: 'app-1', sourceType: ChatSourceTypeEnum.workflowBuilder as const }
      },
      {
        chatId: 'chat-1',
        chatTarget: { appId: 'app-1', sourceType: ChatSourceTypeEnum.chatAgentHelper as const }
      }
    ];
    const controllers = targets.map(() => new AbortController());
    const cleanups = targets.map((target, index) =>
      activateStreamResumeController(buildStreamResumeUrl(target), controllers[index])
    );

    controllers.forEach((controller) => expect(controller.signal.aborted).toBe(false));
    cleanups.forEach((cleanup) => cleanup());
  });

  it('replaces only the same chat and keeps newer requests registered after stale cleanup', () => {
    const key = buildStreamResumeUrl({ chatId: 'chat-1', chatTarget: { appId: 'app-1' } });
    const previousController = new AbortController();
    const activeController = new AbortController();
    const nextController = new AbortController();
    const deactivatePrevious = activateStreamResumeController(key, previousController);
    const deactivateActive = activateStreamResumeController(key, activeController);

    expect(previousController.signal.aborted).toBe(true);
    expect(previousController.signal.reason).toBe('replace');
    activateStreamResumeController(key, activeController);
    expect(activeController.signal.aborted).toBe(false);

    deactivatePrevious();
    const deactivateNext = activateStreamResumeController(key, nextController);
    expect(activeController.signal.aborted).toBe(true);
    expect(nextController.signal.aborted).toBe(false);

    deactivateActive();
    deactivateNext();
  });
});

describe('buildStreamFetchBody', () => {
  it('accepts the shared chat transport body and strips extra runtime fields', async () => {
    const appId = '67f4c91c79a4d61b1f116b2a';
    const document = WorkflowDocumentSchema.parse(structuredClone(fixture));
    document.app.appId = appId;
    const requestBody = {
      appId,
      chatId: 'workflow-builder-chat',
      messages: [{ role: 'user' as const, content: 'Add an AI node' }],
      workflowContext: {
        document,
        checksum: await getWorkflowChecksum(document)
      }
    };

    const builderBody = buildStreamFetchBody({ data: requestBody });
    expect(builderBody).toMatchObject({
      ...requestBody,
      variables: { cTime: expect.any(String) },
      detail: true,
      stream: true,
      retainDatasetCite: true
    });
    expect(WorkflowBuilderChatBodySchema.parse(builderBody)).toEqual(requestBody);

    expect(buildStreamFetchBody({ data: { variables: { input: 'value' } } })).toMatchObject({
      variables: { input: 'value', cTime: expect.any(String) },
      detail: true,
      stream: true,
      retainDatasetCite: true
    });
  });
});

describe('handleEventSourceData subAgentEvent', () => {
  it('routes whitelisted sub-agent inner events through onmessage without enqueueing or char-splitting, and drops forbidden events', () => {
    const onmessage = vi.fn();
    const enqueue = vi.fn();
    const onerror = vi.fn();

    // Answer with reasoning + text must emit both chunks via onmessage without char-splitting
    handleEventSourceData({
      event: SseResponseEventEnum.subAgentEvent,
      data: JSON.stringify({
        toolCallPath: ['call_B', 'call_C'],
        event: SseResponseEventEnum.answer,
        responseValueId: 'ans_sub_1',
        data: { choices: [{ delta: { reasoning_content: 'think', content: 'hello world' } }] }
      }),
      onmessage,
      enqueue,
      onerror,
      splitAnswerTextByCharacter: true
    });

    // Reasoning-only delta must emit only reasoningText (no empty text)
    handleEventSourceData({
      event: SseResponseEventEnum.subAgentEvent,
      data: JSON.stringify({
        toolCallPath: ['call_B'],
        event: SseResponseEventEnum.answer,
        data: { choices: [{ delta: { reasoning_content: 'only reason' } }] }
      }),
      onmessage,
      enqueue,
      onerror
    });

    // Whitelisted toolCall inside subAgentEvent
    handleEventSourceData({
      event: SseResponseEventEnum.subAgentEvent,
      data: JSON.stringify({
        toolCallPath: ['call_B'],
        event: SseResponseEventEnum.toolCall,
        data: {
          tool: {
            id: 'inner_t1',
            toolName: 'Search',
            toolAvatar: '',
            functionName: 'search',
            params: '{}'
          }
        }
      }),
      onmessage,
      enqueue,
      onerror
    });

    // Forbidden inner events and empty paths must be dropped silently
    for (const ignored of [
      {
        toolCallPath: ['call_B'],
        event: SseResponseEventEnum.error,
        data: { message: 'must not leak' }
      },
      {
        toolCallPath: ['call_B'],
        event: SseResponseEventEnum.flowNodeStatus,
        data: { status: 'running', name: 'Node' }
      },
      {
        toolCallPath: [],
        event: SseResponseEventEnum.answer,
        data: { choices: [{ delta: { content: 'orphan' } }] }
      }
    ]) {
      handleEventSourceData({
        event: SseResponseEventEnum.subAgentEvent,
        data: JSON.stringify(ignored),
        onmessage,
        enqueue,
        onerror
      });
    }

    expect(enqueue).not.toHaveBeenCalled();
    expect(onerror).not.toHaveBeenCalled();
    expect(onmessage.mock.calls.map(([arg]) => arg)).toEqual([
      {
        event: SseResponseEventEnum.subAgentEvent,
        subAgent: {
          toolCallPath: ['call_B', 'call_C'],
          message: {
            responseValueId: 'ans_sub_1',
            event: SseResponseEventEnum.answer,
            reasoningText: 'think'
          }
        }
      },
      {
        event: SseResponseEventEnum.subAgentEvent,
        subAgent: {
          toolCallPath: ['call_B', 'call_C'],
          message: {
            responseValueId: 'ans_sub_1',
            event: SseResponseEventEnum.answer,
            text: 'hello world'
          }
        }
      },
      {
        event: SseResponseEventEnum.subAgentEvent,
        subAgent: {
          toolCallPath: ['call_B'],
          message: {
            responseValueId: undefined,
            event: SseResponseEventEnum.answer,
            reasoningText: 'only reason'
          }
        }
      },
      {
        event: SseResponseEventEnum.subAgentEvent,
        subAgent: {
          toolCallPath: ['call_B'],
          message: {
            responseValueId: undefined,
            event: SseResponseEventEnum.toolCall,
            tool: {
              id: 'inner_t1',
              toolName: 'Search',
              toolAvatar: '',
              functionName: 'search',
              params: '{}'
            }
          }
        }
      }
    ]);
  });

  it('forwards valid streamReset control frames immediately without entering typing queue and ignores invalid epochs', () => {
    const enqueue = vi.fn();
    const onmessage = vi.fn();
    const onerror = vi.fn();

    handleEventSourceData({
      event: SseResponseEventEnum.streamReset,
      data: JSON.stringify({ epoch: 2, reason: 'stall' }),
      enqueue,
      onmessage,
      onerror
    });
    handleEventSourceData({
      event: SseResponseEventEnum.streamReset,
      data: JSON.stringify({ epoch: 0, reason: 'invalid' }),
      enqueue,
      onmessage,
      onerror
    });

    expect(enqueue).not.toHaveBeenCalled();
    expect(onerror).not.toHaveBeenCalled();
    expect(onmessage).toHaveBeenCalledExactlyOnceWith({
      event: SseResponseEventEnum.streamReset,
      epoch: 2,
      reason: 'stall'
    });
  });
});

describe('streamReset opt-in header & transient SSE HTTP status classification', () => {
  it('opts in only Web ChatBox stream endpoints to x-fastgpt-stream-reset and keeps /v1 untouched', () => {
    expect(shouldSendStreamResetHeader('/api/v2/chat/completions')).toBe(true);
    expect(shouldSendStreamResetHeader('/api/proApi/core/chat/chatHome')).toBe(true);
    expect(shouldSendStreamResetHeader('/api/core/chat/chatTest')).toBe(true);
    expect(shouldSendStreamResetHeader('/api/core/ai/skill/debugChat')).toBe(true);
    expect(shouldSendStreamResetHeader('/api/proApi/core/ai/skill/debugChat')).toBe(true);

    expect(shouldSendStreamResetHeader('/api/v1/chat/completions')).toBe(false);
    expect(shouldSendStreamResetHeader('/api/core/ai/optimizePrompt')).toBe(false);
    expect(shouldSendStreamResetHeader('/api/core/chat/resume')).toBe(false);
  });

  it('classifies transient gateway/proxy statuses separately from permanent HTTP errors', () => {
    for (const status of [0, 502, 503, 504]) {
      expect(isTransientSseHttpStatus(status)).toBe(true);
    }
    for (const status of [200, 400, 401, 403, 404, 422, 429, 500]) {
      expect(isTransientSseHttpStatus(status)).toBe(false);
    }
  });

  const stubRelativeRequest = (signals?: AbortSignal[]) => {
    const OrigRequest = globalThis.Request;
    vi.stubGlobal(
      'Request',
      class extends OrigRequest {
        constructor(input: RequestInfo | URL, init?: RequestInit) {
          if (init?.signal) signals?.push(init.signal);
          super(
            typeof input === 'string' && input.startsWith('/') ? `http://localhost${input}` : input,
            init
          );
        }
      }
    );
  };

  const startStream = (
    mode: 'post' | 'get',
    chatId: string,
    {
      onMessage = vi.fn(),
      controller = new AbortController()
    }: {
      onMessage?: Parameters<typeof streamFetch>[0]['onMessage'];
      controller?: AbortController;
    } = {}
  ) =>
    mode === 'post'
      ? streamFetch({
          url: '/api/v2/chat/completions',
          data: { chatId, messages: [] },
          onMessage,
          abortCtrl: controller
        })
      : streamResumeFetch({ chatId, appId: 'app-1', onmessage: onMessage, controller });

  it('disposes @fortaine/fetch-event-source without scheduling background 1s retries on both /resume GET and main POST failures', async () => {
    vi.useFakeTimers();
    stubRelativeRequest();
    vi.stubGlobal('document', { hidden: false });
    vi.stubGlobal('requestAnimationFrame', () => 0);

    try {
      for (const scenario of [
        {
          label: 'GET 502 transient',
          mode: 'get' as const,
          runFetch: async () => new Response('Bad Gateway', { status: 502 }),
          expectedTransport: true,
          expectedStreamOpened: false
        },
        {
          label: 'GET 400 business error',
          mode: 'get' as const,
          runFetch: async () =>
            new Response(JSON.stringify({ message: 'invalid chat' }), {
              status: 400,
              headers: { 'content-type': 'application/json' }
            }),
          expectedTransport: false,
          expectedStreamOpened: false
        },
        {
          label: 'POST 502 transient',
          mode: 'post' as const,
          runFetch: async () => new Response('Bad Gateway', { status: 502 }),
          expectedTransport: true,
          expectedStreamOpened: false
        },
        {
          label: 'POST 400 business error',
          mode: 'post' as const,
          runFetch: async () =>
            new Response(JSON.stringify({ message: 'bad request' }), {
              status: 400,
              headers: { 'content-type': 'application/json' }
            }),
          expectedTransport: false,
          expectedStreamOpened: false
        },
        {
          label: 'POST network error',
          mode: 'post' as const,
          runFetch: async () => {
            throw new TypeError('Failed to fetch');
          },
          expectedTransport: true,
          expectedStreamOpened: false
        },
        ...(['post', 'get'] as const).flatMap((mode) => [
          {
            label: `${mode.toUpperCase()} unexpected disconnect after open (flushes 34-char typing queue)`,
            mode,
            runFetch: async () =>
              new Response(
                `${mode === 'get' ? 'event: resumePhase\ndata: live\n\n' : ''}event: answer\ndata: {"choices":[{"delta":{"content":"Partial answer before disconnect!!"}}]}\n\n`,
                {
                  status: 200,
                  headers: { 'content-type': 'text/event-stream' }
                }
              ),
            expectedTransport: true,
            expectedStreamOpened: true,
            expectedMessage: i18nT('common:api_error.network_error'),
            expectedResponseText: 'Partial answer before disconnect!!'
          },
          {
            label: `${mode.toUpperCase()} empty text/plain error fallback`,
            mode,
            runFetch: async () =>
              new Response('', { status: 400, headers: { 'content-type': 'text/plain' } }),
            expectedTransport: false,
            expectedStreamOpened: false,
            expectedMessage: i18nT('common:response_processing_error')
          }
        ]),
        {
          label: 'GET resumeUnavailable unexpected EOF triggers transport reconnect',
          mode: 'get' as const,
          runFetch: async () =>
            new Response(
              'event: resumePhase\ndata: catchup\n\nevent: resumeUnavailable\ndata: {"reason":"mirrorUnavailable"}\n\n',
              { status: 200, headers: { 'content-type': 'text/event-stream' } }
            ),
          expectedTransport: true,
          expectedStreamOpened: true,
          expectedMessage: i18nT('common:api_error.network_error')
        }
      ]) {
        const received: string[] = [];
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(scenario.runFetch);
        try {
          const err = await startStream(
            scenario.mode,
            `${scenario.mode === 'get' ? 'chat-no-retry' : 'chat-post'}-${scenario.label}`,
            {
              onMessage: (m) =>
                void (m.event === SseResponseEventEnum.answer && m.text && received.push(m.text))
            }
          ).catch((e) => e);

          expect(Boolean(err?.isTransportError), scenario.label).toBe(scenario.expectedTransport);
          expect(Boolean(err?.streamOpened), scenario.label).toBe(scenario.expectedStreamOpened);
          if ('expectedMessage' in scenario) {
            expect(err?.message, scenario.label).toBe(scenario.expectedMessage);
          }
          if ('expectedResponseText' in scenario) {
            expect([received.join(''), err?.responseText], scenario.label).toEqual([
              scenario.expectedResponseText,
              scenario.expectedResponseText
            ]);
          }
          expect(fetchSpy, scenario.label).toHaveBeenCalledTimes(1);

          // 推进 5 秒确认 @fortaine/fetch-event-source 未挂起 1s 后台死循环重试
          await vi.advanceTimersByTimeAsync(5_000);
          expect(fetchSpy, scenario.label).toHaveBeenCalledTimes(1);
        } finally {
          fetchSpy.mockRestore();
        }
      }

      vi.stubGlobal(
        'requestAnimationFrame',
        (cb: FrameRequestCallback) => (setTimeout(() => cb(0), 0), 1)
      );
      const doneSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(
          new Response(
            'event: resumePhase\ndata: catchup\n\nevent: resumeUnavailable\ndata: {"reason":"mirrorUnavailable"}\n\nevent: done\ndata: [DONE]\n\n',
            { status: 200, headers: { 'content-type': 'text/event-stream' } }
          )
        );
      try {
        const pending = startStream('get', 'chat-unavailable-done');
        await vi.advanceTimersByTimeAsync(50);
        expect(await pending).toMatchObject({
          resumeUnavailable: { reason: 'mirrorUnavailable' }
        });
      } finally {
        doneSpy.mockRestore();
      }
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('ignores duplicate same-epoch and stale lower-epoch streamReset while applying higher-epoch resets on both POST and GET streams', async () => {
    stubRelativeRequest();
    vi.stubGlobal('document', { hidden: false });
    vi.stubGlobal(
      'requestAnimationFrame',
      (cb: FrameRequestCallback) => (setTimeout(() => cb(0), 0), 1)
    );
    const sseBody =
      'event: answer\ndata: {"choices":[{"delta":{"content":"old"}}]}\n\n' +
      'event: streamReset\ndata: {"epoch":2,"reason":"stall"}\n\n' +
      'event: answer\ndata: {"choices":[{"delta":{"content":"Hello "}}]}\n\n' +
      'event: streamReset\ndata: {"epoch":2,"reason":"stall"}\n\n' +
      'event: streamReset\ndata: {"epoch":1,"reason":"shutdown"}\n\n' +
      'event: answer\ndata: {"choices":[{"delta":{"content":"World"}}]}\n\n' +
      'event: streamReset\ndata: {"epoch":3,"reason":"shutdown"}\n\n' +
      'event: answer\ndata: {"choices":[{"delta":{"content":"Fresh "}}]}\n\n' +
      'event: streamReset\ndata: {"epoch":2,"reason":"stall"}\n\n' +
      'event: answer\ndata: {"choices":[{"delta":{"content":"Answer"}}]}\n\n' +
      'event: answer\ndata: [DONE]\n\n';
    try {
      for (const mode of ['post', 'get'] as const) {
        const fetchSpy = vi
          .spyOn(globalThis, 'fetch')
          .mockResolvedValueOnce(
            new Response(sseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } })
          );
        const received: string[] = [];
        const resetEpochs: number[] = [];
        const onMessage = (msg: { event: string; text?: string; epoch?: number }) => {
          if (msg.event === SseResponseEventEnum.streamReset) {
            if (typeof msg.epoch === 'number') resetEpochs.push(msg.epoch);
            received.length = 0;
          }
          if (msg.event === SseResponseEventEnum.answer && msg.text) received.push(msg.text);
        };
        try {
          const result = await startStream(mode, 'chat-dup-reset', { onMessage });
          expect(resetEpochs, mode).toEqual([2, 3]);
          expect(received.join(''), mode).toBe('Fresh Answer');
          expect(result.responseText, mode).toBe('Fresh Answer');
        } finally {
          fetchSpy.mockRestore();
        }
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('uses an independent 60s connect timeout signal without aborting caller controller and keeps caller stop + post-open streams intact', async () => {
    vi.useFakeTimers();
    const sigs: AbortSignal[] = [];
    stubRelativeRequest(sigs);
    vi.stubGlobal('document', { hidden: false });
    vi.stubGlobal('requestAnimationFrame', () => 0);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const resetHanging = () => {
      sigs.length = 0;
      fetchSpy.mockReset().mockImplementation(() => new Promise<Response>(() => {}));
      return new AbortController();
    };

    try {
      // 1 & 2. POST/GET 60s 建连超时不污染调用方信号（报 isTransportError），调用方主动 abort 仍正常收敛并清定时器
      for (const mode of ['post', 'get'] as const) {
        const caller1 = resetHanging();
        let outcome: unknown;
        const p1 = startStream(mode, `chat-timeout-${mode}`, { controller: caller1 }).then(
          () => {
            outcome = 'resolved';
          },
          (err) => {
            outcome = err;
          }
        );
        await vi.advanceTimersByTimeAsync(59_999);
        expect([outcome, caller1.signal.aborted, sigs.length, sigs[0]?.aborted], mode).toEqual([
          undefined,
          false,
          1,
          false
        ]);
        await vi.advanceTimersByTimeAsync(1);
        await p1;
        expect([caller1.signal.aborted, sigs[0]?.aborted], mode).toEqual([false, true]);
        expect(outcome, mode).toMatchObject({
          message: i18nT('common:api_error.network_error'),
          responseText: '',
          isTransportError: true,
          ...(mode === 'get' ? { isStreamError: false } : {})
        });
        expect(outcome, mode).not.toHaveProperty('streamOpened', true);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(fetchSpy, mode).toHaveBeenCalledTimes(1);

        const caller2 = resetHanging();
        const p2 = startStream(mode, `chat-user-abort-${mode}`, { controller: caller2 });
        await vi.advanceTimersByTimeAsync(1_000);
        expect([sigs.length, sigs[0]?.aborted], mode).toEqual([1, false]);
        caller2.abort('stop');
        const res = await p2;
        expect([caller2.signal.aborted, sigs[0]?.aborted, res.responseText], mode).toEqual([
          true,
          true,
          ''
        ]);
        await vi.advanceTimersByTimeAsync(65_000);
        expect(fetchSpy, mode).toHaveBeenCalledTimes(1);
      }

      // 3. 建连成功后 60s 定时器即清除：静默超过 60s 后收到终态帧仍正常完成
      const enc = new TextEncoder();
      let ctrl: ReadableStreamDefaultController<Uint8Array> | undefined;
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          ctrl = c;
          c.enqueue(enc.encode(': ping\n\n'));
        }
      });
      fetchSpy
        .mockReset()
        .mockResolvedValueOnce(
          new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
        );
      vi.stubGlobal(
        'requestAnimationFrame',
        (cb: FrameRequestCallback) => (setTimeout(() => cb(0), 100), 1)
      );
      const caller = new AbortController();
      const pending = startStream('post', 'chat-idle-after-open', { controller: caller });
      await vi.advanceTimersByTimeAsync(65_000);
      expect(caller.signal.aborted).toBe(false);
      ctrl?.enqueue(
        enc.encode(
          'event: answer\ndata: {"choices":[{"delta":{"content":"alive"}}]}\n\nevent: answer\ndata: [DONE]\n\n'
        )
      );
      ctrl?.close();
      await vi.advanceTimersByTimeAsync(500);
      expect((await pending).responseText).toBe('alive');
    } finally {
      fetchSpy.mockRestore();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});
