import handler from '@/pages/api/core/chat/feedback/updateUserFeedback';
import {
  type UpdateUserFeedbackBodyType,
  type UpdateUserFeedbackResponseType
} from '@fastgpt/global/openapi/core/chat/feedback/api';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { FASTGPT_LANGUAGE_HEADER } from '@fastgpt/global/common/system/constants';
import {
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import type { ChatItemRepository } from '@fastgpt/dal/db/repos/chatItem/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { insertAppDoc } from '@test/utils/appFixture';
import { findOneChatDoc, insertChatDoc, updateOneChatDoc } from '@test/utils/chatFixture';
import {
  findOneChatItemDoc,
  insertChatItemDoc,
  updateOneChatItemDoc
} from '@test/utils/chatItemFixture';
import {
  findOneAppChatLogDoc,
  insertAppChatLogDocs,
  updateOneAppChatLogDoc
} from '@test/utils/appChatLogFixture';
import { getUser } from '@test/datas/users';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { Call } from '@test/utils/request';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const chatItemRepoOverrides = vi.hoisted((): Partial<ChatItemRepository> => ({}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'ChatItemRepository',
    overrides: chatItemRepoOverrides
  });
});

describe('updateUserFeedback api test', () => {
  let testUser: Awaited<ReturnType<typeof getUser>>;
  let appId: string;
  let chatId: string;
  let dataId: string;

  afterEach(() => {
    resetDalRepoOverrides(chatItemRepoOverrides);
    vi.restoreAllMocks();
  });

  beforeAll(async () => {
    // 预热懒加载的 chatitems 索引就绪屏障，避免首次事务在锁住 chats 后才建索引触发 Mongo 8.3 catalog WriteConflict。
    const actualContainer = await vi.importActual<typeof import('@fastgpt/dal/db/container')>(
      '@fastgpt/dal/db/container'
    );
    await actualContainer.injectRepo(ChatItemRepoToken).findAiUserFeedbackByDataId({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: createEntityId(),
      chatId: '__warmup__',
      dataId: '__warmup__'
    });
  });

  beforeEach(async () => {
    testUser = await getUser(`test-user-update-feedback-${Math.random()}`);

    // Create test app
    const app = await insertAppDoc({
      name: 'Test App',
      type: AppTypeEnum.simple,
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      modules: []
    });
    appId = String(app._id);
    chatId = getNanoid();
    dataId = getNanoid();

    // Create chat
    await insertChatDoc({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId,
      source: ChatSourceEnum.test
    });

    // Create chat log
    await insertAppChatLogDocs([
      {
        teamId: testUser.teamId,
        appId,
        chatId,
        userId: String(testUser.userId),
        source: ChatSourceEnum.test,
        createTime: new Date(),
        updateTime: new Date(),
        goodFeedbackCount: 0,
        badFeedbackCount: 0
      }
    ]);

    // Create chat item
    await insertChatItemDoc({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      userId: testUser.userId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId,
      dataId,
      obj: ChatRoleEnum.AI,
      value: [
        {
          type: 'text',
          text: {
            content: 'Test response'
          }
        }
      ]
    });
  });

  it.each<{
    name: string;
    feedback: Pick<UpdateUserFeedbackBodyType, 'userGoodFeedback' | 'userBadFeedback'>;
    expectedHasGood: boolean;
    expectedHasBad: boolean;
  }>([
    {
      name: 'both feedback fields',
      feedback: { userGoodFeedback: 'Good', userBadFeedback: 'Bad' },
      expectedHasGood: true,
      expectedHasBad: true
    },
    {
      name: 'neither feedback field',
      feedback: {},
      expectedHasGood: false,
      expectedHasBad: false
    },
    {
      name: 'nullable feedback fields',
      feedback: { userGoodFeedback: null, userBadFeedback: null },
      expectedHasGood: true,
      expectedHasBad: true
    },
    {
      name: 'nullable and omitted feedback',
      feedback: { userGoodFeedback: null },
      expectedHasGood: true,
      expectedHasBad: false
    },
    {
      name: 'empty feedback strings',
      feedback: { userGoodFeedback: '', userBadFeedback: '' },
      expectedHasGood: true,
      expectedHasBad: true
    }
  ])(
    'persists tri-state feedback semantics for $name',
    async ({ feedback, expectedHasGood, expectedHasBad }) => {
      const actualContainer = await vi.importActual<typeof import('@fastgpt/dal/db/container')>(
        '@fastgpt/dal/db/container'
      );
      const realRepo = actualContainer.injectRepo(ChatItemRepoToken);
      const updateFeedbackSpy = vi.fn((params) => realRepo.updateUserFeedback(params));
      chatItemRepoOverrides.updateUserFeedback = updateFeedbackSpy;

      const res = await Call<
        UpdateUserFeedbackBodyType,
        Record<string, never>,
        UpdateUserFeedbackResponseType
      >(handler, {
        auth: testUser,
        body: { appId, chatId, dataId, ...feedback }
      });

      expect(res.code).toBe(200);
      expect(res.error).toBeUndefined();
      expect(updateFeedbackSpy).toHaveBeenCalledExactlyOnceWith({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId,
        dataId,
        userGoodFeedback: feedback.userGoodFeedback,
        userBadFeedback: feedback.userBadFeedback,
        tx: expect.objectContaining({ dialect: 'mongo', datasource: 'main' })
      });
      const item = await findOneChatItemDoc({ appId, chatId, dataId });
      expect(Object.hasOwn(item!, 'userGoodFeedback')).toBe(expectedHasGood);
      expect(Object.hasOwn(item!, 'userBadFeedback')).toBe(expectedHasBad);
      expect(item?.userGoodFeedback).toBe(feedback.userGoodFeedback);
      expect(item?.userBadFeedback).toBe(feedback.userBadFeedback);
    }
  );

  it('counts only the committed vote and re-reads a concurrent downvote on retry', async () => {
    const { getDbRuntime } = await import('@fastgpt/dal/db/runtime');
    const { DbTransactionConflictError } = await import('@fastgpt/dal/db/errors');
    const runtime = getDbRuntime('mongo');
    const inner = runtime.getTransactionRunner();
    let attempts = 0;
    vi.spyOn(runtime, 'getTransactionRunner').mockReturnValue(async (args) =>
      inner({
        ...args,
        execute: async (handle) => {
          // 首轮冲突回滚后，另一请求完成点踩；本轮点赞必须基于最新状态撤回该点踩。
          if (attempts === 1) {
            await updateOneChatItemDoc(
              { appId, chatId, dataId },
              { $set: { userBadFeedback: 'Not helpful' } }
            );
            await updateOneAppChatLogDoc(
              { teamId: testUser.teamId, appId, chatId },
              { $inc: { badFeedbackCount: 1 } }
            );
          }
          const value = await args.execute(handle);
          if (++attempts === 1) throw new DbTransactionConflictError();
          return value;
        }
      })
    );
    const res = await Call<
      UpdateUserFeedbackBodyType,
      Record<string, never>,
      UpdateUserFeedbackResponseType
    >(handler, {
      auth: testUser,
      body: { appId, chatId, dataId, userGoodFeedback: 'yes' }
    });
    const item = await findOneChatItemDoc({ appId, chatId, dataId });
    const log = await findOneAppChatLogDoc({ teamId: testUser.teamId, appId, chatId });
    expect([res.code, attempts, item?.userGoodFeedback, log?.goodFeedbackCount]).toEqual([
      200,
      2,
      'yes',
      1
    ]);
    expect(item?.userBadFeedback).toBeUndefined();
    expect(log?.badFeedbackCount).toBe(0);
  });

  it('should add good feedback', async () => {
    const res = await Call<
      UpdateUserFeedbackBodyType,
      Record<string, never>,
      UpdateUserFeedbackResponseType
    >(handler, {
      auth: testUser,
      body: {
        appId,
        chatId,
        dataId,
        userGoodFeedback: 'Great answer!'
      }
    });

    expect(res.code).toBe(200);
    expect(res.error).toBeUndefined();

    // Verify that good feedback was added
    const updatedChatItem = await findOneChatItemDoc({
      appId,
      chatId,
      dataId
    });

    expect(updatedChatItem?.userGoodFeedback).toBe('Great answer!');

    // Verify chat log was updated
    const chatLog = await findOneAppChatLogDoc({
      teamId: testUser.teamId,
      appId,
      chatId
    });

    expect(chatLog?.goodFeedbackCount).toBe(1);
    expect(chatLog?.badFeedbackCount).toBe(0);
  });

  describe('workflow Builder feedback', () => {
    beforeEach(async () => {
      await insertChatDoc({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        sourceType: ChatSourceTypeEnum.workflowBuilder,
        appId,
        chatId,
        source: ChatSourceEnum.test
      });
      await insertChatItemDoc({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        sourceType: ChatSourceTypeEnum.workflowBuilder,
        appId,
        chatId,
        dataId,
        obj: ChatRoleEnum.AI,
        value: [{ type: 'text', text: { content: 'Generated workflow version' } }]
      });
    });

    it('reuses feedback for like, dislike and cancellation without affecting ordinary app records or analytics', async () => {
      const query = { sourceType: ChatSourceTypeEnum.workflowBuilder, appId, chatId } as const;
      for (const feedback of [{ userGoodFeedback: 'yes' }, { userBadFeedback: '缺少节点' }, {}]) {
        const res = await Call<
          UpdateUserFeedbackBodyType,
          Record<string, never>,
          UpdateUserFeedbackResponseType
        >(handler, {
          auth: testUser,
          body: { ...query, dataId, ...feedback }
        });
        expect(res.code).toBe(200);
        expect(res.error).toBeUndefined();
        const item = await findOneChatItemDoc({ ...query, dataId });
        if (item?.obj !== ChatRoleEnum.AI) throw new Error('Expected a Builder AI record');
        expect(item.userGoodFeedback).toBe(feedback.userGoodFeedback);
        expect(item.userBadFeedback).toBe(feedback.userBadFeedback);
        const chat = await findOneChatDoc(query);
        expect(!!chat?.hasGoodFeedback).toBe(!!feedback.userGoodFeedback);
        expect(!!chat?.hasBadFeedback).toBe(!!feedback.userBadFeedback);

        const appItem = await findOneChatItemDoc({
          appId,
          chatId,
          dataId,
          sourceType: ChatSourceTypeEnum.app
        });
        expect(appItem).not.toHaveProperty('userGoodFeedback');
        expect(appItem).not.toHaveProperty('userBadFeedback');
        const log = await findOneAppChatLogDoc({ appId, chatId });
        expect(log?.goodFeedbackCount).toBe(0);
        expect(log?.badFeedbackCount).toBe(0);
      }
    });

    it('rejects feedback for another member’s Builder conversation', async () => {
      const otherUser = await getUser(`other-feedback-owner-${Math.random()}`);
      await updateOneChatDoc(
        { sourceType: ChatSourceTypeEnum.workflowBuilder, appId, chatId },
        { $set: { tmbId: otherUser.tmbId } }
      );
      const res = await Call<
        UpdateUserFeedbackBodyType,
        Record<string, never>,
        UpdateUserFeedbackResponseType
      >(handler, {
        auth: testUser,
        body: {
          sourceType: ChatSourceTypeEnum.workflowBuilder,
          appId,
          chatId,
          dataId,
          userGoodFeedback: 'yes'
        }
      });
      expect(res.code).not.toBe(200);
      const item = await findOneChatItemDoc({
        sourceType: ChatSourceTypeEnum.workflowBuilder,
        appId,
        chatId,
        dataId
      });
      expect(item).not.toHaveProperty('userGoodFeedback');
    });
  });

  it('should add bad feedback', async () => {
    const res = await Call<
      UpdateUserFeedbackBodyType,
      Record<string, never>,
      UpdateUserFeedbackResponseType
    >(handler, {
      auth: testUser,
      body: {
        appId,
        chatId,
        dataId,
        userBadFeedback: 'Not helpful'
      }
    });

    expect(res.code).toBe(200);
    expect(res.error).toBeUndefined();

    // Verify that bad feedback was added
    const updatedChatItem = await findOneChatItemDoc({
      appId,
      chatId,
      dataId
    });

    expect(updatedChatItem?.userBadFeedback).toBe('Not helpful');

    // Verify chat log was updated
    const chatLog = await findOneAppChatLogDoc({
      teamId: testUser.teamId,
      appId,
      chatId
    });

    expect(chatLog?.goodFeedbackCount).toBe(0);
    expect(chatLog?.badFeedbackCount).toBe(1);
  });

  it('should remove good feedback', async () => {
    // First add good feedback
    await updateOneChatItemDoc({ appId, chatId, dataId }, { $set: { userGoodFeedback: 'Great!' } });
    await updateOneAppChatLogDoc(
      { teamId: testUser.teamId, appId, chatId },
      { $set: { goodFeedbackCount: 1 } }
    );

    const res = await Call<
      UpdateUserFeedbackBodyType,
      Record<string, never>,
      UpdateUserFeedbackResponseType
    >(handler, {
      auth: testUser,
      body: {
        appId,
        chatId,
        dataId,
        userGoodFeedback: undefined
      }
    });

    expect(res.code).toBe(200);
    expect(res.error).toBeUndefined();

    // Verify that good feedback was removed
    const updatedChatItem = await findOneChatItemDoc({
      appId,
      chatId,
      dataId
    });

    expect(updatedChatItem?.userGoodFeedback).toBeUndefined();

    // Verify chat log was updated
    const chatLog = await findOneAppChatLogDoc({
      teamId: testUser.teamId,
      appId,
      chatId
    });

    expect(chatLog?.goodFeedbackCount).toBe(0);
  });

  it('should remove bad feedback', async () => {
    // First add bad feedback
    await updateOneChatItemDoc(
      { appId, chatId, dataId },
      { $set: { userBadFeedback: 'Not helpful' } }
    );
    await updateOneAppChatLogDoc(
      { teamId: testUser.teamId, appId, chatId },
      { $set: { badFeedbackCount: 1 } }
    );

    const res = await Call<
      UpdateUserFeedbackBodyType,
      Record<string, never>,
      UpdateUserFeedbackResponseType
    >(handler, {
      auth: testUser,
      body: {
        appId,
        chatId,
        dataId,
        userBadFeedback: undefined
      }
    });

    expect(res.code).toBe(200);
    expect(res.error).toBeUndefined();

    // Verify that bad feedback was removed
    const updatedChatItem = await findOneChatItemDoc({
      appId,
      chatId,
      dataId
    });

    expect(updatedChatItem?.userBadFeedback).toBeUndefined();

    // Verify chat log was updated
    const chatLog = await findOneAppChatLogDoc({
      teamId: testUser.teamId,
      appId,
      chatId
    });

    expect(chatLog?.badFeedbackCount).toBe(0);
  });

  it('should update good feedback', async () => {
    // First add good feedback
    await updateOneChatItemDoc({ appId, chatId, dataId }, { $set: { userGoodFeedback: 'Good' } });
    await updateOneAppChatLogDoc(
      { teamId: testUser.teamId, appId, chatId },
      { $set: { goodFeedbackCount: 1 } }
    );

    const res = await Call<
      UpdateUserFeedbackBodyType,
      Record<string, never>,
      UpdateUserFeedbackResponseType
    >(handler, {
      auth: testUser,
      body: {
        appId,
        chatId,
        dataId,
        userGoodFeedback: 'Excellent!'
      }
    });

    expect(res.code).toBe(200);
    expect(res.error).toBeUndefined();

    // Verify that good feedback was updated
    const updatedChatItem = await findOneChatItemDoc({
      appId,
      chatId,
      dataId
    });

    expect(updatedChatItem?.userGoodFeedback).toBe('Excellent!');

    // Verify chat log count remains the same
    const chatLog = await findOneAppChatLogDoc({
      teamId: testUser.teamId,
      appId,
      chatId
    });

    expect(chatLog?.goodFeedbackCount).toBe(1);
  });

  it('should update AI feedback when human and AI share the same dataId', async () => {
    await insertChatItemDoc({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      userId: testUser.userId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId,
      dataId,
      obj: ChatRoleEnum.Human,
      value: [{ type: 'text', text: { content: 'Test question' } }]
    });

    const res = await Call<
      UpdateUserFeedbackBodyType,
      Record<string, never>,
      UpdateUserFeedbackResponseType
    >(handler, {
      auth: testUser,
      body: {
        appId,
        chatId,
        dataId,
        userBadFeedback: 'Not helpful'
      }
    });

    expect(res.code).toBe(200);
    expect(res.error).toBeUndefined();

    const humanChatItem = await findOneChatItemDoc({
      appId,
      chatId,
      dataId,
      obj: ChatRoleEnum.Human
    });
    const aiChatItem = await findOneChatItemDoc({
      appId,
      chatId,
      dataId,
      obj: ChatRoleEnum.AI
    });

    expect(humanChatItem?.userBadFeedback).toBeUndefined();
    expect(aiChatItem?.userBadFeedback).toBe('Not helpful');
  });

  it('should switch from good to bad feedback', async () => {
    // First add good feedback
    await updateOneChatItemDoc({ appId, chatId, dataId }, { $set: { userGoodFeedback: 'Good' } });
    await updateOneAppChatLogDoc(
      { teamId: testUser.teamId, appId, chatId },
      { $set: { goodFeedbackCount: 1 } }
    );

    // Remove good and add bad feedback
    const res = await Call<
      UpdateUserFeedbackBodyType,
      Record<string, never>,
      UpdateUserFeedbackResponseType
    >(handler, {
      auth: testUser,
      body: {
        appId,
        chatId,
        dataId,
        userGoodFeedback: undefined,
        userBadFeedback: 'Actually not good'
      }
    });

    expect(res.code).toBe(200);
    expect(res.error).toBeUndefined();

    // Verify feedbacks were updated
    const updatedChatItem = await findOneChatItemDoc({
      appId,
      chatId,
      dataId
    });

    expect(updatedChatItem?.userGoodFeedback).toBeUndefined();
    expect(updatedChatItem?.userBadFeedback).toBe('Actually not good');

    // Verify chat log was updated
    const chatLog = await findOneAppChatLogDoc({
      teamId: testUser.teamId,
      appId,
      chatId
    });

    expect(chatLog?.goodFeedbackCount).toBe(0);
    expect(chatLog?.badFeedbackCount).toBe(1);
  });

  it('should fail when chatId is empty', async () => {
    const res = await Call<
      UpdateUserFeedbackBodyType,
      Record<string, never>,
      UpdateUserFeedbackResponseType
    >(handler, {
      auth: testUser,
      body: {
        appId,
        chatId: '',
        dataId,
        userGoodFeedback: 'Great!'
      }
    });

    expect(res.code).toBe(500);
    expect(res.error).toBeDefined();
  });

  it('should fail when dataId is empty', async () => {
    const res = await Call<
      UpdateUserFeedbackBodyType,
      Record<string, never>,
      UpdateUserFeedbackResponseType
    >(handler, {
      auth: testUser,
      body: {
        appId,
        chatId,
        dataId: '',
        userGoodFeedback: 'Great!'
      }
    });

    expect(res.code).toBe(500);
    expect(res.error).toBeDefined();
  });

  it('should reject with chatItemNotFound when chat item does not exist', async () => {
    const res = await Call<
      UpdateUserFeedbackBodyType,
      Record<string, never>,
      UpdateUserFeedbackResponseType
    >(handler, {
      auth: testUser,
      body: {
        appId,
        chatId,
        dataId: 'non-existent-id',
        userGoodFeedback: 'Great!'
      }
    });

    expect(res.code).toBe(500);
    expect(res.error).toBe(ChatErrEnum.chatItemNotFound);

    const chatLog = await findOneAppChatLogDoc({
      teamId: testUser.teamId,
      appId,
      chatId
    });
    expect(chatLog?.goodFeedbackCount).toBe(0);
    expect(chatLog?.badFeedbackCount).toBe(0);
  });

  it('should reject with chatItemNotFound when dataId only belongs to a Human message', async () => {
    const humanOnlyDataId = getNanoid();
    await insertChatItemDoc({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      userId: testUser.userId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId,
      dataId: humanOnlyDataId,
      obj: ChatRoleEnum.Human,
      value: [{ type: 'text', text: { content: 'Human only question' } }]
    });

    const res = await Call<
      UpdateUserFeedbackBodyType,
      Record<string, never>,
      UpdateUserFeedbackResponseType
    >(handler, {
      auth: testUser,
      body: {
        appId,
        chatId,
        dataId: humanOnlyDataId,
        userGoodFeedback: 'Great!'
      }
    });

    expect(res.code).toBe(500);
    expect(res.error).toBe(ChatErrEnum.chatItemNotFound);

    const humanItem = await findOneChatItemDoc({
      appId,
      chatId,
      dataId: humanOnlyDataId,
      obj: ChatRoleEnum.Human
    });
    expect(humanItem?.userGoodFeedback).toBeUndefined();

    const chatLog = await findOneAppChatLogDoc({
      teamId: testUser.teamId,
      appId,
      chatId
    });
    expect(chatLog?.goodFeedbackCount).toBe(0);
    expect(chatLog?.badFeedbackCount).toBe(0);
  });

  it('returns HTTP 404 without System unexpected error through the real NextAPI entry when chat item is missing or Human-only', async () => {
    const humanOnlyDataId = getNanoid();
    await insertChatItemDoc({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      userId: testUser.userId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId,
      dataId: humanOnlyDataId,
      obj: ChatRoleEnum.Human,
      value: [{ type: 'text', text: { content: 'Human only question' } }]
    });

    const httpErrorLogger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn()
    };
    const noopLogger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn()
    };

    try {
      vi.resetModules();
      vi.doUnmock('@fastgpt/service/common/http/entry');
      vi.doUnmock('@fastgpt/service/common/response');
      vi.doMock('@fastgpt/service/common/logger', async (importOriginal) => {
        const actual = await importOriginal<typeof import('@fastgpt/service/common/logger')>();
        return {
          ...actual,
          getLogger: vi.fn((category) =>
            category === actual.LogCategories.HTTP.ERROR ? httpErrorLogger : noopLogger
          )
        };
      });

      const { default: realHandler } =
        await import('@/pages/api/core/chat/feedback/updateUserFeedback');

      for (const target of [
        { dataId: 'non-existent-id', locale: 'en', expectedMessage: 'Chat message not found' },
        { dataId: humanOnlyDataId, locale: 'zh-CN', expectedMessage: '对话消息不存在' }
      ] as const) {
        httpErrorLogger.info.mockClear();
        httpErrorLogger.error.mockClear();

        const { req, res } = createNextHttpContext({
          method: 'POST',
          url: '/api/core/chat/feedback/updateUserFeedback',
          headers: { [FASTGPT_LANGUAGE_HEADER]: target.locale },
          body: {
            appId,
            chatId,
            dataId: target.dataId,
            userGoodFeedback: 'Great!'
          }
        });

        await realHandler(Object.assign(req, { auth: testUser }), res);

        expect(res.statusCode).toBe(404);
        expect(res.json).toHaveBeenCalledWith(
          expect.objectContaining({
            code: 504006,
            statusText: ChatErrEnum.chatItemNotFound,
            message: target.expectedMessage,
            data: null
          })
        );
        expect(httpErrorLogger.info).toHaveBeenCalledWith(
          'API response error',
          expect.objectContaining({
            url: '/api/core/chat/feedback/updateUserFeedback',
            code: 504006,
            statusText: ChatErrEnum.chatItemNotFound
          })
        );
        expect(httpErrorLogger.error).not.toHaveBeenCalled();
      }
    } finally {
      vi.doUnmock('@fastgpt/service/common/logger');
      vi.resetModules();
    }
  });

  it('should fail when user does not have permission', async () => {
    const unauthorizedUser = await getUser(`unauthorized-user-feedback-${Math.random()}`);

    const res = await Call<
      UpdateUserFeedbackBodyType,
      Record<string, never>,
      UpdateUserFeedbackResponseType
    >(handler, {
      auth: unauthorizedUser,
      body: {
        appId,
        chatId,
        dataId,
        userGoodFeedback: 'Great!'
      }
    });

    expect(res.code).toBe(500);
    expect(res.error).toBeDefined();
  });
});
