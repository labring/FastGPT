import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generatedLoaders } from '@fastgpt/web/i18n/resourceLoaders.generated';
import { createServerTranslator } from '@fastgpt/service/common/i18n/server';
import { UserError } from '@fastgpt/global/common/error/utils';
import type { ChatRepository } from '@fastgpt/dal/db/repos/chat/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { createWechatOutlinkAdapter } from '@fastgpt/service/support/outLink/wechat/adapter';
import { ILinkClient } from '@fastgpt/service/support/outLink/wechat/ilinkClient';
import { workflowSseEvent } from '@fastgpt/global/core/workflow/runtime/sse';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  dispatchOutlinkProviderMessage,
  runOutlinkRuntime
} from '@fastgpt/service/support/outLink/runtime/service';
import { resolveAppSandboxUserId } from '@fastgpt/service/core/ai/sandbox/utils/id';
import type {
  OutlinkResponder,
  OutlinkResponseEvent
} from '@fastgpt/service/support/outLink/runtime/type';
import { dispatchWorkFlow } from '@fastgpt/service/core/workflow/dispatch';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { getAppLatestVersion } from '@fastgpt/service/core/app/version/controller';
import type { AppDTO, AppRepository } from '@fastgpt/dal/db/repos/app/repo.type';
import { getChatItems } from '@fastgpt/service/core/chat/controller';
import { rebindChatId } from '@fastgpt/service/core/chat/delete';
import { preChatRound } from '@fastgpt/service/core/chat/utils/prepare';
import { failChatRound, finalizeChatRound } from '@fastgpt/service/core/chat/saveChat';
import { authOutLinkLimit } from '@fastgpt/service/support/outLink/runtime/auth';
import { addOutLinkUsage } from '@fastgpt/service/support/outLink/tools';
import {
  getRunningUserInfoByTmbId,
  getUserIdByTmbId
} from '@fastgpt/service/support/user/team/utils';
import { getWorkflowFileLimits } from '@fastgpt/service/core/workflow/utils/fileLimits';
import { assertCancellation } from '@fastgpt/service/support/user/account/cancellation/guard';
import { assertTeamFrequencyLimit } from '@fastgpt/service/common/api/frequencyLimit';

const mockLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn()
}));

vi.mock('@fastgpt/service/common/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/logger')>();
  return {
    ...actual,
    getLogger: () => mockLogger
  };
});

vi.mock('@fastgpt/service/core/app/version/controller', () => ({
  getAppLatestVersion: vi.fn()
}));
vi.mock('@fastgpt/service/core/chat/controller', () => ({
  getChatItems: vi.fn()
}));
const appRepoOverrides = vi.hoisted<Partial<AppRepository>>(() => ({}));
const chatRepoOverrides = vi.hoisted<Partial<ChatRepository>>(() => ({}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  const withApp = createDalRepoContainerMock({
    actual,
    tokenName: 'AppRepository',
    overrides: appRepoOverrides
  });
  return createDalRepoContainerMock({
    actual: withApp,
    tokenName: 'ChatRepository',
    overrides: chatRepoOverrides
  });
});
vi.mock('@fastgpt/service/core/chat/delete', () => ({
  rebindChatId: vi.fn()
}));
vi.mock('@fastgpt/service/core/chat/utils/prepare', () => ({
  preChatRound: vi.fn()
}));
vi.mock('@fastgpt/service/core/chat/saveChat', () => ({
  finalizeChatRound: vi.fn(),
  failChatRound: vi.fn()
}));
vi.mock('@fastgpt/service/core/workflow/dispatch', () => ({
  dispatchWorkFlow: vi.fn()
}));
vi.mock('@fastgpt/service/core/workflow/utils/fileLimits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/workflow/utils/fileLimits')>()),
  getWorkflowFileLimits: vi.fn()
}));
vi.mock('@fastgpt/service/support/user/team/utils', () => ({
  getRunningUserInfoByTmbId: vi.fn(),
  getUserIdByTmbId: vi.fn()
}));
vi.mock('@fastgpt/service/support/user/account/cancellation/guard', () => ({
  assertCancellation: vi.fn()
}));
vi.mock('@fastgpt/service/support/outLink/runtime/auth', () => ({
  authOutLinkLimit: vi.fn()
}));
vi.mock('@fastgpt/service/common/api/frequencyLimit', () => ({
  LimitTypeEnum: { chat: 'chat' },
  assertTeamFrequencyLimit: vi.fn()
}));
vi.mock('@fastgpt/service/support/outLink/tools', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/support/outLink/tools')>()),
  addOutLinkUsage: vi.fn()
}));
vi.mock('@fastgpt/global/core/workflow/runtime/utils', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@fastgpt/global/core/workflow/runtime/utils')>();
  return {
    ...actual,
    getMaxHistoryLimitFromNodes: vi.fn(() => 10),
    getWorkflowEntryNodeIds: vi.fn(() => ['start']),
    storeEdges2RuntimeEdges: vi.fn(() => [])
  };
});
vi.mock('@fastgpt/global/common/workflow/runtime', () => ({
  storeNodes2RuntimeNodes: vi.fn(() => [{ nodeId: 'runtime-start' }])
}));

const outLinkConfig = {
  _id: 'outlink-id',
  shareId: 'share-id',
  teamId: 'team-id',
  tmbId: 'tmb-id',
  appId: 'app-id',
  name: 'OutLink',
  usagePoints: 0,
  lastTime: new Date('2026-06-14T00:00:00.000Z'),
  type: PublishChannelEnum.feishu,
  showCite: true,
  showRunningStatus: true,
  showSkillReferences: false,
  showFullText: true,
  canDownloadSource: true,
  showWholeResponse: true,
  app: undefined
};
const message = {
  chatId: 'chat-id',
  messageId: 'message-id',
  chatUserId: 'chat-user-id',
  query: [{ text: { content: 'hello outlink' } }]
};
const workflowResult = {
  assistantResponses: [{ text: { content: 'complete answer' } }],
  newVariables: { next: 'value' },
  flowUsages: [{ totalPoints: 3 }],
  durationSeconds: 1.5,
  system_memories: { memory: 'value' },
  workflowRuntimeSummary: {
    citeCollectionIds: [],
    errorCount: 0,
    totalPoints: 3,
    inputTokens: 100,
    outputTokens: 20
  }
};

const createResponder = () => {
  const events: OutlinkResponseEvent[] = [];
  const respond = vi.fn(async (stream: AsyncIterable<OutlinkResponseEvent>) => {
    for await (const event of stream) events.push(event);
  });
  return { events, respond };
};

describe('runOutlinkRuntime', () => {
  afterEach(() => {
    resetDalRepoOverrides(chatRepoOverrides);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    resetDalRepoOverrides(appRepoOverrides);
    resetDalRepoOverrides(chatRepoOverrides);
    chatRepoOverrides.findVariablesBySourceChatId = vi.fn(async () => ({
      _id: 'chat-doc-id',
      variables: { retained: 'value' }
    }));
    const mockApp: AppDTO = {
      _id: 'app-id',
      parentId: null,
      name: 'App',
      teamId: 'app-team-id',
      tmbId: 'app-tmb-id',
      type: AppTypeEnum.simple,
      avatar: undefined,
      intro: '',
      templateId: undefined,
      modules: [],
      edges: [],
      chatConfig: {},
      resourceRefs: {},
      pluginData: undefined,
      scheduledTriggerConfig: undefined,
      publishedVersionId: undefined
    };
    appRepoOverrides.findById = vi.fn(async () => mockApp);
    vi.mocked(getAppLatestVersion).mockResolvedValue({
      nodes: [{ nodeId: 'start', inputs: [], outputs: [] }],
      edges: [],
      chatConfig: { variables: [], fileSelectConfig: { maxFiles: 2 } },
      resources: []
    } as any);
    vi.mocked(getChatItems).mockResolvedValue({ histories: [] } as any);
    vi.mocked(authOutLinkLimit).mockResolvedValue({ uid: message.chatUserId });
    vi.mocked(assertTeamFrequencyLimit).mockResolvedValue({});
    vi.mocked(getWorkflowFileLimits).mockResolvedValue({
      maxFileAmount: 5,
      maxBytesPerFile: 4 * 1024 * 1024
    });
    vi.mocked(getRunningUserInfoByTmbId).mockResolvedValue({
      teamId: 'team-id',
      tmbId: 'tmb-id'
    } as any);
    vi.mocked(getUserIdByTmbId).mockResolvedValue('user-id');
    vi.mocked(assertCancellation).mockResolvedValue(undefined);
    vi.mocked(preChatRound).mockResolvedValue({
      chatId: 'prepared-chat-id',
      responseChatItemId: message.messageId,
      shouldPersistChatRound: true,
      shouldFinalizePreparedRound: true
    });
    vi.mocked(dispatchWorkFlow).mockResolvedValue(workflowResult as any);
    vi.mocked(finalizeChatRound).mockResolvedValue(undefined as any);
    vi.mocked(failChatRound).mockResolvedValue(undefined as any);
    vi.mocked(addOutLinkUsage).mockResolvedValue(undefined as any);
  });

  it('reports uncaught workflow errors instead of a default answer', async () => {
    vi.mocked(dispatchWorkFlow).mockResolvedValue({
      ...workflowResult,
      assistantResponses: [],
      workflowRuntimeSummary: {
        ...workflowResult.workflowRuntimeSummary,
        errorCount: 1,
        errorText: 'model failed'
      }
    } as any);
    const { events, respond } = createResponder();

    await runOutlinkRuntime({ outLinkConfig, message, respond });

    expect(events).toEqual([
      { type: 'start' },
      {
        type: 'error',
        content: 'App run error: model failed'
      }
    ]);
    expect(finalizeChatRound).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowRuntimeSummary: expect.objectContaining({ errorCount: 1 })
      })
    );
  });

  it('reports workflow errors after streaming a partial answer', async () => {
    vi.mocked(dispatchWorkFlow).mockImplementation(async (props) => {
      props.workflowStreamResponse?.(workflowSseEvent.answerDelta('partial'));
      return {
        ...workflowResult,
        assistantResponses: [{ text: { content: 'partial' } }],
        workflowRuntimeSummary: {
          ...workflowResult.workflowRuntimeSummary,
          errorCount: 1,
          errorText: 'model failed'
        }
      } as any;
    });
    const { events, respond } = createResponder();

    await runOutlinkRuntime({ outLinkConfig, message, respond });

    expect(events).toEqual([
      { type: 'start' },
      { type: 'chunk', content: 'partial' },
      {
        type: 'error',
        content: 'App run error: model failed'
      }
    ]);
  });

  it('reports an exception after streaming a partial answer', async () => {
    vi.mocked(dispatchWorkFlow).mockImplementation(async (props) => {
      props.workflowStreamResponse?.(workflowSseEvent.answerDelta('partial'));
      throw new Error('workflow failed');
    });
    const { events, respond } = createResponder();

    await runOutlinkRuntime({ outLinkConfig, message, respond });

    expect(events).toEqual([
      { type: 'start' },
      { type: 'chunk', content: 'partial' },
      {
        type: 'error',
        content: 'App run error: workflow failed'
      }
    ]);
  });

  it('resolves the query after limits and start, then streams the final answer', async () => {
    vi.mocked(dispatchWorkFlow).mockImplementation(async (props) => {
      props.workflowStreamResponse?.(workflowSseEvent.answerDelta('partial '));
      props.workflowStreamResponse?.(workflowSseEvent.fastAnswerDelta('answer'));
      return workflowResult as any;
    });
    const resolvedQuery = [{ text: { content: 'resolved query' } }];
    const resolveQuery = vi.fn().mockResolvedValue(resolvedQuery);
    const startHandled = vi.fn();
    const events: OutlinkResponseEvent[] = [];
    const respond = vi.fn(async (stream: AsyncIterable<OutlinkResponseEvent>) => {
      for await (const event of stream) {
        events.push(event);
        if (event.type === 'start') startHandled();
      }
    });

    await expect(
      runOutlinkRuntime({
        outLinkConfig,
        message: { ...message, resolveQuery },
        respond
      })
    ).resolves.toEqual({ status: 'handled' });

    expect(resolveQuery).toHaveBeenCalledWith({
      maxFileAmount: 2,
      maxBytesPerFile: 4 * 1024 * 1024,
      fileSelectConfig: { maxFiles: 2 }
    });
    expect(vi.mocked(authOutLinkLimit).mock.invocationCallOrder[0]).toBeLessThan(
      startHandled.mock.invocationCallOrder[0]
    );
    expect(startHandled.mock.invocationCallOrder[0]).toBeLessThan(
      resolveQuery.mock.invocationCallOrder[0]
    );
    expect(events).toEqual([
      { type: 'start' },
      { type: 'chunk', content: 'partial ' },
      { type: 'chunk', content: 'answer' },
      { type: 'done', content: 'complete answer' }
    ]);
    expect(finalizeChatRound).toHaveBeenCalledWith(
      expect.objectContaining({
        userContent: expect.objectContaining({ value: resolvedQuery }),
        errorMsg: undefined
      })
    );
  });

  it('does not start the responder for a duplicate message', async () => {
    vi.mocked(getChatItems).mockResolvedValue({
      histories: [{ dataId: message.messageId }]
    } as any);
    const resolveQuery = vi.fn();
    const { respond } = createResponder();

    await expect(
      runOutlinkRuntime({
        outLinkConfig,
        message: { ...message, resolveQuery },
        respond
      })
    ).resolves.toEqual({ status: 'duplicate' });

    expect(respond).not.toHaveBeenCalled();
    expect(resolveQuery).not.toHaveBeenCalled();
    expect(authOutLinkLimit).not.toHaveBeenCalled();
    expect(assertTeamFrequencyLimit).not.toHaveBeenCalled();
  });

  it('does not resolve media when the usage limit rejects the message', async () => {
    const error = new Error('usage limit reached');
    vi.mocked(authOutLinkLimit).mockRejectedValue(error);
    const resolveQuery = vi.fn();
    const { events, respond } = createResponder();

    await runOutlinkRuntime({
      outLinkConfig,
      message: { ...message, resolveQuery },
      respond
    });

    expect(resolveQuery).not.toHaveBeenCalled();
    expect(events).toEqual([{ type: 'error', content: 'App run error: usage limit reached' }]);
  });

  it('rejects before dispatch when the team chat QPM limit is exceeded', async () => {
    vi.mocked(assertTeamFrequencyLimit).mockRejectedValue(new Error('Rate limit exceeded'));
    const resolveQuery = vi.fn();
    const { events, respond } = createResponder();

    await runOutlinkRuntime({
      outLinkConfig,
      message: { ...message, resolveQuery },
      respond
    });

    expect(assertTeamFrequencyLimit).toHaveBeenCalledWith({
      teamId: String(outLinkConfig.teamId),
      type: 'chat'
    });
    expect(resolveQuery).not.toHaveBeenCalled();
    expect(preChatRound).not.toHaveBeenCalled();
    expect(dispatchWorkFlow).not.toHaveBeenCalled();
    expect(events).toEqual([{ type: 'error', content: 'App run error: Rate limit exceeded' }]);
  });

  it('does not resolve media when the responder fails to handle start', async () => {
    const resolveQuery = vi.fn();
    const respond = vi.fn(async (stream: AsyncIterable<OutlinkResponseEvent>) => {
      for await (const event of stream) {
        if (event.type === 'start') throw new Error('start failed');
      }
    });

    await runOutlinkRuntime({
      outLinkConfig,
      message: { ...message, resolveQuery },
      respond
    });

    expect(resolveQuery).not.toHaveBeenCalled();
    expect(preChatRound).not.toHaveBeenCalled();
    expect(dispatchWorkFlow).not.toHaveBeenCalled();
  });

  it('stops delivering workflow chunks after the responder fails', async () => {
    let releaseSecondChunk!: () => void;
    const secondChunk = new Promise<void>((resolve) => {
      releaseSecondChunk = resolve;
    });
    vi.mocked(dispatchWorkFlow).mockImplementation(async (props) => {
      props.workflowStreamResponse?.(workflowSseEvent.answerDelta('first'));
      await secondChunk;
      props.workflowStreamResponse?.(workflowSseEvent.answerDelta('second'));
      return workflowResult as any;
    });
    const events: OutlinkResponseEvent[] = [];
    const respond = vi.fn(async (stream: AsyncIterable<OutlinkResponseEvent>) => {
      for await (const event of stream) {
        events.push(event);
        if (event.type === 'chunk') throw new Error('chunk failed');
      }
    });

    const result = runOutlinkRuntime({ outLinkConfig, message, respond });
    await vi.waitFor(() =>
      expect(events).toEqual([{ type: 'start' }, { type: 'chunk', content: 'first' }])
    );
    releaseSecondChunk();
    await result;

    expect(events).toEqual([{ type: 'start' }, { type: 'chunk', content: 'first' }]);
  });

  it('resets chats when a quoted provider message precedes the command', async () => {
    const { respond, events } = createResponder();

    await runOutlinkRuntime({
      outLinkConfig,
      message: {
        ...message,
        query: [{ text: { content: '<Cite>previous question</Cite>\nReset' } }]
      },
      respond
    });

    expect(rebindChatId).toHaveBeenCalledTimes(1);
    expect(rebindChatId).toHaveBeenCalledWith({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: outLinkConfig.appId,
      oldChatId: message.chatId,
      newChatId: expect.any(String)
    });
    expect(events).toEqual([{ type: 'done', content: expect.stringContaining('reset') }]);
    expect(getChatItems).not.toHaveBeenCalled();
    expect(dispatchWorkFlow).not.toHaveBeenCalled();
  });

  it('stops waiting when the responder exceeds its start timeout', async () => {
    vi.useFakeTimers();
    try {
      const resolveQuery = vi.fn();
      const respond: OutlinkResponder = vi.fn(async () => new Promise<void>(() => {}));
      respond.startTimeoutMs = 1000;

      const result = runOutlinkRuntime({
        outLinkConfig,
        message: { ...message, resolveQuery },
        respond
      });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(1000);

      await expect(result).resolves.toEqual({ status: 'handled' });
      expect(resolveQuery).not.toHaveBeenCalled();
      expect(preChatRound).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('terminates the stream with one error when workflow dispatch fails', async () => {
    const error = new Error('workflow failed');
    vi.mocked(dispatchWorkFlow).mockRejectedValue(error);
    const { events, respond } = createResponder();

    await runOutlinkRuntime({ outLinkConfig, message, respond });

    expect(events).toEqual([
      { type: 'start' },
      { type: 'error', content: 'App run error: workflow failed' }
    ]);
    expect(failChatRound).toHaveBeenCalledWith({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-id',
      chatId: 'prepared-chat-id',
      responseChatItemId: message.messageId,
      error
    });
  });

  it('logs expected UserError runtime failures at info level while keeping unexpected errors as error', async () => {
    const limitError = new UserError('链接超出使用限制');
    vi.mocked(authOutLinkLimit).mockRejectedValueOnce(limitError);

    await expect(
      runOutlinkRuntime({
        outLinkConfig,
        message,
        respond: async () => undefined
      })
    ).resolves.toEqual({ status: 'handled' });

    expect(mockLogger.error).not.toHaveBeenCalled();
    expect(mockLogger.info).toHaveBeenCalledWith(
      'Outlink runtime failed',
      expect.objectContaining({
        shareId: outLinkConfig.shareId,
        chatId: message.chatId,
        messageId: message.messageId,
        error: limitError
      })
    );

    vi.clearAllMocks();
    const systemError = new Error('unexpected runtime crash');
    vi.mocked(authOutLinkLimit).mockRejectedValueOnce(systemError);

    await expect(
      runOutlinkRuntime({
        outLinkConfig,
        message,
        respond: async () => undefined
      })
    ).resolves.toEqual({ status: 'handled' });

    expect(mockLogger.error).toHaveBeenCalledWith(
      'Outlink runtime failed',
      expect.objectContaining({
        shareId: outLinkConfig.shareId,
        error: systemError
      })
    );
  });

  it('logs expected UserError responder failures as warn while preserving chat errorMsg', async () => {
    const respond = vi.fn(async (stream: AsyncIterable<OutlinkResponseEvent>) => {
      for await (const event of stream) {
        if (event.type === 'done') {
          throw new UserError('session expired', 'WeChat session expired');
        }
      }
    });

    await expect(runOutlinkRuntime({ outLinkConfig, message, respond })).resolves.toEqual({
      status: 'handled'
    });
    expect(mockLogger.error).not.toHaveBeenCalled();
    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Outlink responder failed',
      expect.objectContaining({
        shareId: outLinkConfig.shareId,
        chatId: message.chatId,
        messageId: message.messageId
      })
    );
    expect(finalizeChatRound).toHaveBeenCalledWith(
      expect.objectContaining({
        errorMsg: 'WeChat session expired'
      })
    );
  });

  it('translates a scheduling error before delivering the final Wechat reply', async () => {
    const key = 'common:api_error.workflow_step_limit';
    const client = new ILinkClient('https://ilinkai.weixin.qq.com', 'bot-token');
    const send = vi.spyOn(client, 'sendMessage').mockResolvedValue(undefined);
    const adapter = createWechatOutlinkAdapter({
      client,
      appId: 'app-id',
      jobData: {
        shareId: outLinkConfig.shareId,
        userId: message.chatUserId,
        contextToken: 'context-1',
        lastMsgId: message.messageId,
        items: [{ type: 1, text_item: { text: 'hello' } }]
      }
    });
    const dispatch = vi.mocked(dispatchWorkFlow).getMockImplementation()!;
    vi.mocked(dispatchWorkFlow).mockImplementationOnce(async (props) => {
      const result = await dispatch(props);
      return {
        ...result,
        scheduleError: new UserError(key),
        workflowRuntimeSummary: { ...result.workflowRuntimeSummary, errorCount: 1, errorText: key }
      };
    });
    const { t } = await createServerTranslator({
      resourceLoaders: generatedLoaders,
      locale: 'en',
      namespaces: []
    });
    const english = 'The workflow reached its step limit. Check the loop logic.';
    await runOutlinkRuntime({
      outLinkConfig,
      message: await adapter.normalizeMessage(),
      respond: adapter.respond,
      translateError: t
    });
    expect(send).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'App run error: ' + english })
    );
  });

  it('does not retry sendMessage or log errmsg across the real Wechat responder chain on -14', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: vi.fn().mockResolvedValue('{"errcode":-14,"errmsg":"session timeout: upstream-secret"}')
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const adapter = createWechatOutlinkAdapter({
        client: new ILinkClient('https://ilinkai.weixin.qq.com', 'bot-token'),
        appId: 'app-id',
        jobData: {
          shareId: outLinkConfig.shareId,
          userId: message.chatUserId,
          contextToken: 'context-1',
          lastMsgId: message.messageId,
          items: [{ type: 1, text_item: { text: 'hello' } }]
        }
      });

      await expect(
        runOutlinkRuntime({
          outLinkConfig,
          message: await adapter.normalizeMessage(),
          respond: adapter.respond
        })
      ).resolves.toEqual({ status: 'handled' });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(mockLogger.error).not.toHaveBeenCalled();
      expect(mockLogger.warn).toHaveBeenCalledWith(
        'Outlink responder failed',
        expect.objectContaining({
          shareId: outLinkConfig.shareId
        })
      );
      expect(JSON.stringify(mockLogger.warn.mock.calls)).not.toContain('upstream-secret');
      expect(finalizeChatRound).toHaveBeenCalledWith(
        expect.objectContaining({
          errorMsg: 'publish:wechat.error.session_expired'
        })
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('passes an isolated channel sandboxUserId and never falls back to outLinkConfig.tmbId when chatUserId is empty', async () => {
    const respond = vi.fn<OutlinkResponder>(async (events) => {
      for await (const _event of events) {
        // consume stream
      }
    });

    await runOutlinkRuntime({
      outLinkConfig,
      message: { ...message, chatUserId: 'feishu-user-42' },
      respond
    });
    expect(dispatchWorkFlow).toHaveBeenLastCalledWith(
      expect.objectContaining({
        uid: 'feishu-user-42',
        sandboxUserId: resolveAppSandboxUserId({
          type: 'channel',
          outLinkId: String(outLinkConfig._id),
          chatUserId: 'feishu-user-42'
        })
      })
    );

    await runOutlinkRuntime({
      outLinkConfig,
      message: { ...message, messageId: 'msg-empty-uid', chatUserId: '' },
      respond
    });
    const lastCall = vi.mocked(dispatchWorkFlow).mock.calls.at(-1)?.[0];
    const expectedAnonymous = resolveAppSandboxUserId({
      type: 'channel',
      outLinkId: String(outLinkConfig._id),
      chatUserId: ''
    });
    expect(lastCall?.sandboxUserId).toBe(expectedAnonymous);
    expect(lastCall?.sandboxUserId).not.toBe(outLinkConfig.tmbId);
    expect(lastCall?.uid).not.toBe(outLinkConfig.tmbId);
  });
});

describe('dispatchOutlinkProviderMessage', () => {
  it('returns one terminal error through the provider responder', async () => {
    const events: OutlinkResponseEvent[] = [];
    const onProcessingError = vi.fn();
    const onResponseError = vi.fn();
    dispatchOutlinkProviderMessage({
      onMessage: vi.fn().mockRejectedValue(new Error('runtime failed')),
      outLinkConfig: outLinkConfig as any,
      message,
      respond: async (stream) => {
        for await (const event of stream) events.push(event);
      },
      onProcessingError,
      onResponseError
    });

    await vi.waitFor(() => {
      expect(events).toEqual([{ type: 'error', content: '文件处理失败，请稍后重试' }]);
    });
    expect(onProcessingError).toHaveBeenCalledWith(expect.any(Error));
    expect(onResponseError).not.toHaveBeenCalled();
  });

  it('forwards the runtime result to the provider callback', async () => {
    const onMessageResult = vi.fn();
    dispatchOutlinkProviderMessage({
      onMessage: vi.fn().mockResolvedValue({ status: 'duplicate' }),
      outLinkConfig: outLinkConfig as any,
      message,
      respond: vi.fn<OutlinkResponder>(),
      onProcessingError: vi.fn(),
      onResponseError: vi.fn(),
      onMessageResult
    });

    await vi.waitFor(() => {
      expect(onMessageResult).toHaveBeenCalledWith({ status: 'duplicate' });
    });
  });
});
