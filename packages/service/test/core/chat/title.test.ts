import {
  AUTO_EXECUTE_QUERY_SENTINEL,
  CHAT_FIXED_TITLE_I18N,
  ChatFileTypeEnum,
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import type { ChatRepository } from '@fastgpt/dal/db/repos/chat/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { findOneChatDoc, insertChatDoc } from '@test/utils/chatFixture';
import type { UserChatItemType } from '@fastgpt/global/core/chat/type';
import { redisCacheAdapter } from '@fastgpt/dal/redis/adapter';
import { preChatRound } from '@fastgpt/service/core/chat/utils/prepare';
import {
  CHAT_TITLE_GENERATION_TIMEOUT_MS,
  CHAT_TITLE_SEND_WAIT_TIMEOUT_MS,
  createGeneratedChatTitleSender,
  syncGeneratedChatTitleFromUserContent
} from '@fastgpt/service/core/chat/title';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const chatRepoOverrides = vi.hoisted<Partial<ChatRepository>>(() => ({}));
vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'ChatRepository',
    overrides: chatRepoOverrides
  });
});

const recordTitleUsage = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@fastgpt/service/support/wallet/usage/title', () => ({
  recordChatTitleUsage: recordTitleUsage
}));

const createLLMResponseMock = vi.hoisted(() => vi.fn());
const getDefaultChatTitleModelDataMock = vi.hoisted(() => vi.fn());

vi.mock('@fastgpt/service/core/ai/llm/request', () => ({
  createLLMResponse: createLLMResponseMock
}));

vi.mock('@fastgpt/service/core/ai/model/catalog/service', () => ({
  getSystemModelHandle: async () => ({
    getDefaultModelData: (slot: string) =>
      (({ chatTitleLLM: getDefaultChatTitleModelDataMock }) as Record<string, () => unknown>)[
        slot
      ]?.()
  }),
  getTeamModelHandle: async () => ({
    getDefaultModelData: (slot: string) =>
      (({ chatTitleLLM: getDefaultChatTitleModelDataMock }) as Record<string, () => unknown>)[
        slot
      ]?.()
  })
}));

const base = {
  appId: '67e0d5535c02d1d5cdede71f',
  sourceType: ChatSourceTypeEnum.app,
  sourceId: '67e0d5535c02d1d5cdede71f',
  chatId: 'chat-title-test',
  teamId: '654a4107c32f3bf5f998452f',
  tmbId: '65ab7007462ada7dbb899948'
};

const createChat = (override: Record<string, unknown> = {}) =>
  insertChatDoc({
    chatId: base.chatId,
    teamId: base.teamId,
    tmbId: base.tmbId,
    sourceType: base.sourceType,
    appId: base.appId,
    source: ChatSourceEnum.online,
    ...override
  });

const fileOnlyContent: UserChatItemType = {
  obj: ChatRoleEnum.Human,
  value: [
    {
      file: {
        type: ChatFileTypeEnum.file,
        name: 'readme.md',
        url: '',
        key: 'file-key'
      }
    }
  ]
};

const textContent = (content: string): UserChatItemType => ({
  obj: ChatRoleEnum.Human,
  value: [{ text: { content } }]
});

const readStoredTitle = async () => {
  const chat = await findOneChatDoc({ appId: base.appId, chatId: base.chatId });
  return chat?.title;
};

/** 挂起模型响应以稳定复现跨轮竞争，Redis lease 使用全局内存 Redis 的真实实现。 */
const deferTitleResponse = () => {
  let resolve!: (value: { answerText: string }) => void;
  let onStarted!: () => void;
  const response = new Promise<{ answerText: string }>((done) => (resolve = done));
  const started = new Promise<void>((done) => (onStarted = done));
  createLLMResponseMock.mockImplementationOnce(() => {
    onStarted();
    return response;
  });
  return { started, resolve };
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('syncGeneratedChatTitleFromUserContent', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    getDefaultChatTitleModelDataMock.mockReturnValue({
      model: 'gpt-title',
      config: { reasoning: true, reasoningEffort: true }
    });
    createLLMResponseMock.mockResolvedValue({
      answerText: '"FastGPT Docker Deployment"',
      usage: {
        inputTokens: 12,
        outputTokens: 4
      }
    });
  });

  it.each(['error', 'close'])(
    'skips fallback counters without a model response (%s)',
    async (finish_reason) => {
      await createChat();
      const usage = { inputTokens: 0, outputTokens: 0 };
      const params = { ...base, userContent: textContent('Question') };
      createLLMResponseMock.mockResolvedValueOnce({ answerText: '', finish_reason, usage });
      await syncGeneratedChatTitleFromUserContent(params);
      expect(recordTitleUsage).not.toHaveBeenCalled();
      createLLMResponseMock.mockResolvedValueOnce({
        answerText: 'Title',
        finish_reason: 'stop',
        usage,
        rawUsage: { total_tokens: 0 }
      });
      await syncGeneratedChatTitleFromUserContent(params);
      expect(recordTitleUsage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ usage }));
    }
  );

  it('records the returned model usage even if title generation was interrupted', async () => {
    await createChat();
    const usage = { inputTokens: 6, outputTokens: 1 };
    createLLMResponseMock.mockResolvedValueOnce({
      finish_reason: 'close',
      answerText: '',
      usage,
      rawUsage: { total_tokens: 7 }
    });
    await syncGeneratedChatTitleFromUserContent({ ...base, userContent: textContent('Question') });
    expect(recordTitleUsage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ usage }));
  });

  it('generates a model title for the current UI question', async () => {
    await createChat();

    const result = await syncGeneratedChatTitleFromUserContent({
      ...base,
      userContent: {
        obj: ChatRoleEnum.Human,
        value: [
          {
            text: {
              content: 'How do I deploy FastGPT with Docker?'
            }
          }
        ]
      }
    });

    const chat = await findOneChatDoc({ appId: base.appId, chatId: base.chatId });
    expect(chat?.title).toBe('FastGPT Docker Deployment');
    expect(result).toBe('FastGPT Docker Deployment');
    expect(createLLMResponseMock).toHaveBeenCalledWith(
      expect.objectContaining({
        teamId: base.teamId,
        throwError: false,
        saveLLMResponseRecord: false,
        body: expect.objectContaining({
          model: expect.objectContaining({ model: 'gpt-title' }),
          stream: false,
          reasoning_effort: 'none'
        })
      })
    );
    expect(createLLMResponseMock.mock.calls[0]?.[0]?.body).not.toHaveProperty('max_tokens');
    const systemPrompt = createLLMResponseMock.mock.calls[0]?.[0]?.body.messages[0]?.content;
    expect(systemPrompt).toContain("The output language must follow the user's message");
    expect(systemPrompt).toContain("If the user's message is English, output English only");
    expect(systemPrompt).toContain("Never answer the user's message");
  });

  it('uses the lowest supported reasoning effort when the title model cannot disable reasoning, and omits it when unconfigurable', async () => {
    getDefaultChatTitleModelDataMock.mockReturnValueOnce({
      model: 'gpt-title-min',
      config: {
        reasoning: true,
        reasoningEffort: true,
        reasoningEffortList: ['minimal', 'low', 'medium', 'high']
      }
    });
    await createChat({ chatId: 'chat-title-min-effort' });

    await syncGeneratedChatTitleFromUserContent({
      ...base,
      chatId: 'chat-title-min-effort',
      userContent: textContent('Summarize FastGPT')
    });

    expect(createLLMResponseMock.mock.calls[0]?.[0]?.body.reasoning_effort).toBe('minimal');

    createLLMResponseMock.mockClear();
    getDefaultChatTitleModelDataMock.mockReturnValueOnce({
      model: 'gpt-title-fixed-reasoning',
      config: {
        reasoning: true,
        reasoningEffort: false
      }
    });
    await createChat({ chatId: 'chat-title-no-effort' });

    await syncGeneratedChatTitleFromUserContent({
      ...base,
      chatId: 'chat-title-no-effort',
      userContent: textContent('Summarize FastGPT')
    });

    expect(createLLMResponseMock.mock.calls[0]?.[0]?.body).not.toHaveProperty('reasoning_effort');
  });

  it('skips later rounds while a background title still holds the lease', async () => {
    const pending = deferTitleResponse();
    const params = { ...base, source: ChatSourceEnum.online, userContent: textContent('First') };
    const first = await preChatRound({ ...params, responseChatItemId: 'first-round' });
    try {
      await pending.started;
      const sender = createGeneratedChatTitleSender({
        titleGeneration: first.titleGeneration,
        stream: true,
        detail: true
      });
      sender.close();
      await first.releaseGenerationLease?.();

      try {
        for (const fixedTitle of [undefined, 'Plugin Run']) {
          const next = await preChatRound({
            ...params,
            fixedTitle,
            responseChatItemId: fixedTitle ?? 'second-round'
          });
          try {
            expect(await next.titleGeneration).toBeUndefined();
            expect(createLLMResponseMock).toHaveBeenCalledTimes(1);
            expect(await readStoredTitle()).toBe('');
          } finally {
            await next.releaseGenerationLease?.();
          }
        }
      } finally {
        pending.resolve({ answerText: 'First Title' });
        expect(await first.titleGeneration).toBe('First Title');
      }

      // 即使调用方仍传旧的生成资格，lease 内也要重查已落库的有效标题。
      expect(await syncGeneratedChatTitleFromUserContent(params)).toBeUndefined();
      expect(createLLMResponseMock).toHaveBeenCalledTimes(1);
    } finally {
      await first.releaseGenerationLease?.();
    }
  });

  it.each([
    { sourceId: base.sourceId, chatId: 'another-chat' },
    { sourceId: '67e0d5535c02d1d5cdede720', chatId: base.chatId }
  ])('allows an independent lease for $sourceId / $chatId', async (target) => {
    await createChat();
    await createChat({ appId: target.sourceId, chatId: target.chatId });
    const pending = deferTitleResponse();
    const first = syncGeneratedChatTitleFromUserContent({
      ...base,
      userContent: textContent('First')
    });
    await pending.started;
    try {
      expect(
        await syncGeneratedChatTitleFromUserContent({
          ...base,
          ...target,
          userContent: textContent('Independent question')
        })
      ).toBe('FastGPT Docker Deployment');
      expect(createLLMResponseMock).toHaveBeenCalledTimes(2);
    } finally {
      pending.resolve({ answerText: 'First Title' });
      await first;
    }
  });

  it.each(['model', 'write'])(
    'releases the lease after a %s failure so later rounds can retry',
    async (step) => {
      await createChat();
      const error = new Error('Temporary failure');
      if (step === 'model') createLLMResponseMock.mockRejectedValueOnce(error);
      else chatRepoOverrides.updateGeneratedTitle = vi.fn().mockRejectedValueOnce(error);
      const params = { ...base, userContent: textContent('Retry question') };

      try {
        expect(await syncGeneratedChatTitleFromUserContent(params)).toBeUndefined();
        expect(await readStoredTitle()).toBe('');
      } finally {
        resetDalRepoOverrides(chatRepoOverrides);
      }
      expect(await syncGeneratedChatTitleFromUserContent(params)).toBe('FastGPT Docker Deployment');
    }
  );

  it('skips title generation when Redis cannot acquire the lease', async () => {
    await createChat();
    vi.spyOn(redisCacheAdapter, 'acquireLease').mockRejectedValueOnce(
      new Error('Redis unavailable')
    );

    expect(
      await syncGeneratedChatTitleFromUserContent({ ...base, userContent: textContent('Question') })
    ).toBeUndefined();
    expect(createLLMResponseMock).not.toHaveBeenCalled();
    expect(await readStoredTitle()).toBe('');
  });

  it('aborts the model and rejects late writes after losing the lease', async () => {
    await createChat();
    vi.spyOn(redisCacheAdapter, 'renewLease').mockResolvedValueOnce(false);
    const pending = deferTitleResponse();
    const first = syncGeneratedChatTitleFromUserContent({
      ...base,
      userContent: textContent('First')
    });
    // acquireLease 尚未返回，先启用假时钟，使后续创建的续租定时器可控。
    vi.useFakeTimers();
    await pending.started;
    try {
      await vi.advanceTimersByTimeAsync(CHAT_TITLE_GENERATION_TIMEOUT_MS / 6);
      expect(createLLMResponseMock.mock.calls[0][0].signal.aborted).toBe(true);
    } finally {
      pending.resolve({ answerText: 'Late Title' });
      expect(await first).toBeUndefined();
      vi.useRealTimers();
    }
    expect(await readStoredTitle()).toBe('');
  });

  it('does not generate a title for a deleted chat', async () => {
    expect(
      await syncGeneratedChatTitleFromUserContent({ ...base, userContent: textContent('Question') })
    ).toBeUndefined();
    expect(createLLMResponseMock).not.toHaveBeenCalled();
  });

  it.each([
    { fixedTitle: '"Plugin Run"', expected: 'Plugin Run' },
    { fixedTitle: '新对话', expected: undefined },
    { fixedTitle: '   ', expected: undefined }
  ])('normalizes and validates a fixed title: $fixedTitle', async ({ fixedTitle, expected }) => {
    await createChat();
    const prepared = await preChatRound({
      ...base,
      source: ChatSourceEnum.online,
      userContent: textContent('Plugin question'),
      fixedTitle
    });
    try {
      expect(await prepared.titleGeneration).toBe(expected);
      expect(await readStoredTitle()).toBe(expected ?? '');
      expect(createLLMResponseMock).not.toHaveBeenCalled();
    } finally {
      await prepared.releaseGenerationLease?.();
    }
  });

  it('does not write or return a title when title generation fails', async () => {
    createLLMResponseMock.mockResolvedValue({
      answerText: '',
      usage: {
        inputTokens: 0,
        outputTokens: 0
      }
    });
    await createChat();

    const result = await syncGeneratedChatTitleFromUserContent({
      ...base,
      userContent: {
        obj: ChatRoleEnum.Human,
        value: [
          {
            text: {
              content: '介绍一下知识库配置'
            }
          }
        ]
      }
    });

    const chat = await findOneChatDoc({ appId: base.appId, chatId: base.chatId });
    expect(chat?.title).toBe('');
    expect(result).toBeUndefined();
  });

  it('uses local question text fallback when title model is unavailable', async () => {
    getDefaultChatTitleModelDataMock.mockReturnValue(undefined);
    await createChat();

    const result = await syncGeneratedChatTitleFromUserContent({
      ...base,
      userContent: {
        obj: ChatRoleEnum.Human,
        value: [
          {
            text: {
              content: 'How do I deploy FastGPT with Docker and Kubernetes?'
            }
          }
        ]
      }
    });

    const chat = await findOneChatDoc({ appId: base.appId, chatId: base.chatId });
    expect(chat?.title).toBe('How do I deploy Fast');
    expect(result).toBe('How do I deploy Fast');
    expect(createLLMResponseMock).not.toHaveBeenCalled();
  });

  it('truncates model title input question to 1000 characters', async () => {
    await createChat();
    const longQuestion = `${'a'.repeat(1000)}tail`;

    await syncGeneratedChatTitleFromUserContent({
      ...base,
      userContent: {
        obj: ChatRoleEnum.Human,
        value: [
          {
            text: {
              content: longQuestion
            }
          }
        ]
      }
    });

    const userMessage = createLLMResponseMock.mock.calls[0]?.[0]?.body.messages[1];
    expect(userMessage).toMatchObject({
      role: 'user',
      content: expect.stringContaining(`<user_message>\n${'a'.repeat(1000)}\n</user_message>`)
    });
    expect(userMessage.content).toContain('Do not answer it');
    expect(userMessage.content).toContain('Return only the title');
    expect(userMessage.content).not.toContain('tail');
  });

  it('skips title generation for skill edit debug chats', async () => {
    const skillId = '67e0d5535c02d1d5cdede720';
    await createChat({
      appId: skillId,
      sourceType: ChatSourceTypeEnum.skillEdit
    });

    const result = await syncGeneratedChatTitleFromUserContent({
      ...base,
      sourceType: ChatSourceTypeEnum.skillEdit,
      sourceId: skillId,
      fixedTitle: 'Should Not Write',
      userContent: {
        obj: ChatRoleEnum.Human,
        value: [
          {
            text: {
              content: 'Debug this skill'
            }
          }
        ]
      }
    });

    const chat = await findOneChatDoc({ appId: skillId, chatId: base.chatId });
    expect(chat?.title).toBe('');
    expect(result).toBeUndefined();
    expect(createLLMResponseMock).not.toHaveBeenCalled();
  });

  it('does not write or return a title when model returns a placeholder title', async () => {
    createLLMResponseMock.mockResolvedValue({
      answerText: '新对话',
      usage: {
        inputTokens: 0,
        outputTokens: 0
      }
    });
    await createChat();

    const result = await syncGeneratedChatTitleFromUserContent({
      ...base,
      userContent: {
        obj: ChatRoleEnum.Human,
        value: [
          {
            text: {
              content: '介绍一下知识库配置'
            }
          }
        ]
      }
    });

    const chat = await findOneChatDoc({ appId: base.appId, chatId: base.chatId });
    expect(chat?.title).toBe('');
    expect(result).toBeUndefined();
  });

  it('does not call title model when caller says title is not writable', async () => {
    await createChat({ title: 'Existing Topic' });

    const result = await syncGeneratedChatTitleFromUserContent({
      ...base,
      shouldGenerateTitle: false,
      userContent: {
        obj: ChatRoleEnum.Human,
        value: [
          {
            text: {
              content: 'Follow up question'
            }
          }
        ]
      }
    });

    const chat = await findOneChatDoc({ appId: base.appId, chatId: base.chatId });
    expect(chat?.title).toBe('Existing Topic');
    expect(result).toBeUndefined();
    expect(createLLMResponseMock).not.toHaveBeenCalled();
  });

  it('retries later rounds with the current question when the title is still empty', async () => {
    await createChat();

    const result = await syncGeneratedChatTitleFromUserContent({
      ...base,
      userContent: {
        obj: ChatRoleEnum.Human,
        value: [
          {
            text: {
              content: 'Follow up question should not become title'
            }
          }
        ]
      }
    });

    const chat = await findOneChatDoc({ appId: base.appId, chatId: base.chatId });
    expect(chat?.title).toBe('FastGPT Docker Deployment');
    expect(result).toBe('FastGPT Docker Deployment');
    expect(createLLMResponseMock).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({
          messages: expect.arrayContaining([
            expect.objectContaining({
              role: 'user',
              content: expect.stringContaining(
                '<user_message>\nFollow up question should not become title\n</user_message>'
              )
            })
          ])
        })
      })
    );
  });

  it('does not overwrite a custom title', async () => {
    await createChat({ customTitle: 'Manual Title' });

    const result = await syncGeneratedChatTitleFromUserContent({
      ...base,
      shouldGenerateTitle: false,
      userContent: {
        obj: ChatRoleEnum.Human,
        value: [
          {
            text: {
              content: 'How do I deploy FastGPT with Docker?'
            }
          }
        ]
      }
    });

    const chat = await findOneChatDoc({ appId: base.appId, chatId: base.chatId });
    expect(chat?.title).toBe('');
    expect(result).toBeUndefined();
    expect(createLLMResponseMock).not.toHaveBeenCalled();
  });

  it('writes the localized upload-file title for file-only questions', async () => {
    await createChat();

    const result = await syncGeneratedChatTitleFromUserContent({
      ...base,
      userContent: fileOnlyContent,
      locale: 'zh-CN'
    });

    expect(await readStoredTitle()).toBe(CHAT_FIXED_TITLE_I18N.uploadFile['zh-CN']);
    expect(result).toBe(CHAT_FIXED_TITLE_I18N.uploadFile['zh-CN']);
    expect(createLLMResponseMock).not.toHaveBeenCalled();
  });

  it('falls back to zh-CN upload-file title when locale is missing', async () => {
    await createChat();

    await syncGeneratedChatTitleFromUserContent({ ...base, userContent: fileOnlyContent });

    expect(await readStoredTitle()).toBe(CHAT_FIXED_TITLE_I18N.uploadFile['zh-CN']);
  });

  it('writes the English upload-file title for an English locale', async () => {
    await createChat();

    await syncGeneratedChatTitleFromUserContent({
      ...base,
      userContent: fileOnlyContent,
      locale: 'en'
    });

    expect(await readStoredTitle()).toBe(CHAT_FIXED_TITLE_I18N.uploadFile.en);
  });

  it('overwrites the upload-file title with the next text round', async () => {
    await createChat({ title: CHAT_FIXED_TITLE_I18N.uploadFile['zh-CN'] });

    const result = await syncGeneratedChatTitleFromUserContent({
      ...base,
      userContent: textContent('How do I deploy FastGPT with Docker?'),
      shouldGenerateTitle: true
    });

    expect(await readStoredTitle()).toBe('FastGPT Docker Deployment');
    expect(result).toBe('FastGPT Docker Deployment');
  });

  it('does not return a title again for consecutive file-only rounds', async () => {
    await createChat({ title: CHAT_FIXED_TITLE_I18N.uploadFile['zh-CN'] });

    const result = await syncGeneratedChatTitleFromUserContent({
      ...base,
      userContent: fileOnlyContent,
      locale: 'zh-CN'
    });

    // 库里已经是同一个固定文案，不再重复下发 chatTitle 事件
    expect(result).toBeUndefined();
    expect(await readStoredTitle()).toBe(CHAT_FIXED_TITLE_I18N.uploadFile['zh-CN']);
  });

  it('keeps generating titles from text when files are attached', async () => {
    await createChat();

    await syncGeneratedChatTitleFromUserContent({
      ...base,
      userContent: {
        obj: ChatRoleEnum.Human,
        value: [
          ...fileOnlyContent.value,
          {
            text: {
              content: 'How do I deploy FastGPT with Docker?'
            }
          }
        ]
      },
      locale: 'zh-CN'
    });

    expect(await readStoredTitle()).toBe('FastGPT Docker Deployment');
  });

  it('writes the auto-run title for the sentinel question', async () => {
    await createChat();

    const result = await syncGeneratedChatTitleFromUserContent({
      ...base,
      userContent: textContent(AUTO_EXECUTE_QUERY_SENTINEL),
      locale: 'zh-CN'
    });

    expect(await readStoredTitle()).toBe(CHAT_FIXED_TITLE_I18N.autoExecute['zh-CN']);
    expect(result).toBe(CHAT_FIXED_TITLE_I18N.autoExecute['zh-CN']);
    expect(createLLMResponseMock).not.toHaveBeenCalled();
  });

  it('writes the auto-run title for the sentinel question', async () => {
    await createChat();

    await syncGeneratedChatTitleFromUserContent({
      ...base,
      userContent: textContent(AUTO_EXECUTE_QUERY_SENTINEL),
      locale: 'en'
    });

    expect(await readStoredTitle()).toBe(CHAT_FIXED_TITLE_I18N.autoExecute.en);
    expect(createLLMResponseMock).not.toHaveBeenCalled();
  });

  it('overwrites the English auto-run title on the next round', async () => {
    // 英文固定文案与 sentinel（AUTO_EXECUTE）是两个独立白名单条目，
    // 这里锁定英文首轮写入后第二轮仍能被真实标题覆盖。
    expect(CHAT_FIXED_TITLE_I18N.autoExecute.en).not.toBe(AUTO_EXECUTE_QUERY_SENTINEL);
    await createChat();

    await syncGeneratedChatTitleFromUserContent({
      ...base,
      userContent: textContent(AUTO_EXECUTE_QUERY_SENTINEL),
      locale: 'en'
    });
    expect(await readStoredTitle()).toBe(CHAT_FIXED_TITLE_I18N.autoExecute.en);

    const result = await syncGeneratedChatTitleFromUserContent({
      ...base,
      userContent: textContent('How do I deploy FastGPT with Docker?')
    });

    expect(await readStoredTitle()).toBe('FastGPT Docker Deployment');
    expect(result).toBe('FastGPT Docker Deployment');
  });

  it('overwrites the auto-run title on the next round', async () => {
    await createChat({ title: CHAT_FIXED_TITLE_I18N.autoExecute['zh-CN'] });

    const result = await syncGeneratedChatTitleFromUserContent({
      ...base,
      userContent: textContent('How do I deploy FastGPT with Docker?')
    });

    expect(await readStoredTitle()).toBe('FastGPT Docker Deployment');
    expect(result).toBe('FastGPT Docker Deployment');
  });

  it('overwrites a legacy AUTO_EXECUTE title on the next round', async () => {
    await createChat({ title: AUTO_EXECUTE_QUERY_SENTINEL });

    const result = await syncGeneratedChatTitleFromUserContent({
      ...base,
      userContent: textContent('How do I deploy FastGPT with Docker?')
    });

    expect(await readStoredTitle()).toBe('FastGPT Docker Deployment');
    expect(result).toBe('FastGPT Docker Deployment');
  });

  it('does not write the upload-file title for empty text without files', async () => {
    // 定时触发未配默认提示词时也是空 text，但没有文件，不能误标成「上传文件」
    await createChat();

    const result = await syncGeneratedChatTitleFromUserContent({
      ...base,
      userContent: textContent(''),
      locale: 'zh-CN'
    });

    expect(await readStoredTitle()).toBe('');
    expect(result).toBeUndefined();
    expect(createLLMResponseMock).not.toHaveBeenCalled();
  });

  it('does not write the upload-file title when every file was filtered out', async () => {
    // 应用关闭文件上传或超出额度时，prepareWorkflowFileQuery 会过滤掉全部 file 项，
    // userContent.value 变成空数组。文件根本没被接受，不应把会话命名为「上传文件」。
    await createChat();

    const result = await syncGeneratedChatTitleFromUserContent({
      ...base,
      userContent: { obj: ChatRoleEnum.Human, value: [] },
      locale: 'zh-CN'
    });

    expect(await readStoredTitle()).toBe('');
    expect(result).toBeUndefined();
    expect(createLLMResponseMock).not.toHaveBeenCalled();
  });

  it('rechecks custom titles inside the lease even when the caller allows generation', async () => {
    await createChat({ title: 'Manual Title', customTitle: 'Manual Title' });

    const result = await syncGeneratedChatTitleFromUserContent({
      ...base,
      userContent: fileOnlyContent,
      locale: 'zh-CN'
    });

    expect(await readStoredTitle()).toBe('Manual Title');
    expect(result).toBeUndefined();
    expect(createLLMResponseMock).not.toHaveBeenCalled();
  });

  it('generates model titles for non UI sources too', async () => {
    await createChat({ source: ChatSourceEnum.cronJob });

    const result = await syncGeneratedChatTitleFromUserContent({
      ...base,
      userContent: {
        obj: ChatRoleEnum.Human,
        value: [
          {
            text: {
              content: 'Run scheduled report'
            }
          }
        ]
      }
    });

    const chat = await findOneChatDoc({ appId: base.appId, chatId: base.chatId });
    expect(chat?.title).toBe('FastGPT Docker Deployment');
    expect(result).toBe('FastGPT Docker Deployment');
    expect(createLLMResponseMock).toHaveBeenCalledWith(
      expect.objectContaining({
        timeout: CHAT_TITLE_GENERATION_TIMEOUT_MS
      })
    );
  });
});

describe('createGeneratedChatTitleSender', () => {
  it('writes a stream title as soon as generation resolves', async () => {
    const writeChatTitle = vi.fn();
    const titleSender = createGeneratedChatTitleSender({
      titleGeneration: Promise.resolve('Generated Title'),
      stream: true,
      detail: true,
      writeChatTitle
    });

    const title = await titleSender.send();

    expect(title).toBe('Generated Title');
    expect(writeChatTitle).toHaveBeenCalledWith({
      event: SseResponseEventEnum.chatTitle,
      data: {
        title: 'Generated Title'
      }
    });
  });

  it('reuses the in-flight title send promise without writing duplicate title events', async () => {
    const writeChatTitle = vi.fn();
    let resolveTitle: ((value: string | undefined) => void) | undefined;
    const titleGeneration = new Promise<string | undefined>((resolve) => {
      resolveTitle = resolve;
    });
    const titleSender = createGeneratedChatTitleSender({
      titleGeneration,
      stream: true,
      detail: true,
      writeChatTitle
    });

    const firstTitle = titleSender.send();
    const secondTitle = titleSender.send();
    resolveTitle?.('Generated Title');

    await expect(firstTitle).resolves.toBe('Generated Title');
    await expect(secondTitle).resolves.toBe('Generated Title');
    expect(writeChatTitle).toHaveBeenCalledTimes(1);
    expect(writeChatTitle).toHaveBeenCalledWith({
      event: SseResponseEventEnum.chatTitle,
      data: {
        title: 'Generated Title'
      }
    });
  });

  it('does not wait more than the send timeout for slow title generation', async () => {
    const writeChatTitle = vi.fn();
    const titleGeneration = new Promise<string | undefined>(() => {});
    const titleSender = createGeneratedChatTitleSender({
      titleGeneration,
      stream: true,
      detail: true,
      writeChatTitle
    });

    vi.useFakeTimers();
    const titlePromise = titleSender.send();

    await vi.advanceTimersByTimeAsync(CHAT_TITLE_SEND_WAIT_TIMEOUT_MS);

    await expect(titlePromise).resolves.toBeUndefined();
    expect(writeChatTitle).not.toHaveBeenCalled();
  });

  it('can send a title after an earlier send call timed out', async () => {
    const writeChatTitle = vi.fn();
    let resolveTitle: ((value: string | undefined) => void) | undefined;
    const titleGeneration = new Promise<string | undefined>((resolve) => {
      resolveTitle = resolve;
    });
    const titleSender = createGeneratedChatTitleSender({
      titleGeneration,
      stream: true,
      detail: true,
      writeChatTitle
    });

    vi.useFakeTimers();
    const timeoutTitle = titleSender.send();
    await vi.advanceTimersByTimeAsync(CHAT_TITLE_SEND_WAIT_TIMEOUT_MS);
    await expect(timeoutTitle).resolves.toBeUndefined();

    resolveTitle?.('Generated Title');
    await vi.runAllTimersAsync();

    await expect(titleSender.send()).resolves.toBe('Generated Title');
    expect(writeChatTitle).toHaveBeenCalledTimes(1);
    expect(writeChatTitle).toHaveBeenCalledWith({
      event: SseResponseEventEnum.chatTitle,
      data: {
        title: 'Generated Title'
      }
    });
  });

  it('keeps the background sender alive after the workflow end wait times out', async () => {
    const writeChatTitle = vi.fn();
    let resolveTitle: ((value: string | undefined) => void) | undefined;
    const titleGeneration = new Promise<string | undefined>((resolve) => {
      resolveTitle = resolve;
    });
    const titleSender = createGeneratedChatTitleSender({
      titleGeneration,
      stream: true,
      detail: true,
      writeChatTitle
    });

    vi.useFakeTimers();
    const backgroundTitle = titleSender.start();
    const workflowEndTitle = titleSender.send();

    await vi.advanceTimersByTimeAsync(CHAT_TITLE_SEND_WAIT_TIMEOUT_MS);
    await expect(workflowEndTitle).resolves.toBeUndefined();
    expect(writeChatTitle).not.toHaveBeenCalled();

    resolveTitle?.('Generated Title');
    await expect(backgroundTitle).resolves.toBe('Generated Title');
    expect(writeChatTitle).toHaveBeenCalledTimes(1);
    expect(writeChatTitle).toHaveBeenCalledWith({
      event: SseResponseEventEnum.chatTitle,
      data: {
        title: 'Generated Title'
      }
    });
  });

  it('does not write a late stream title after the response is closed', async () => {
    const writeChatTitle = vi.fn();
    let resolveTitle: ((value: string | undefined) => void) | undefined;
    const titleGeneration = new Promise<string | undefined>((resolve) => {
      resolveTitle = resolve;
    });
    const titleSender = createGeneratedChatTitleSender({
      titleGeneration,
      stream: true,
      detail: true,
      writeChatTitle
    });

    vi.useFakeTimers();
    const backgroundTitle = titleSender.start();
    const workflowEndTitle = titleSender.send();

    await vi.advanceTimersByTimeAsync(CHAT_TITLE_SEND_WAIT_TIMEOUT_MS);
    await expect(workflowEndTitle).resolves.toBeUndefined();
    titleSender.close();

    resolveTitle?.('Generated Title');
    await expect(backgroundTitle).resolves.toBe('Generated Title');
    expect(writeChatTitle).not.toHaveBeenCalled();
  });
});
