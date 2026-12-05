import handler from '@/pages/api/core/chat/feedback/updateUserFeedback';
import {
  type UpdateUserFeedbackBodyType,
  type UpdateUserFeedbackResponseType
} from '@fastgpt/global/openapi/core/chat/feedback/api';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { MongoChatItem } from '@fastgpt/service/core/chat/chatItemSchema';
import { MongoChat } from '@fastgpt/service/core/chat/chatSchema';
import {
  findOneAppChatLogDoc,
  insertAppChatLogDocs,
  updateOneAppChatLogDoc
} from '@test/utils/appChatLogFixture';
import { getUser } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { afterEach, describe, expect, it, beforeEach, vi } from 'vitest';

describe('updateUserFeedback api test', () => {
  let testUser: Awaited<ReturnType<typeof getUser>>;
  let appId: string;
  let chatId: string;
  let dataId: string;

  afterEach(() => vi.restoreAllMocks());

  beforeEach(async () => {
    testUser = await getUser(`test-user-update-feedback-${Math.random()}`);

    // Create test app
    const app = await MongoApp.create({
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
    await MongoChat.create({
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
    await MongoChatItem.create({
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
    update: { $set?: Record<string, string | null>; $unset?: Record<string, ''> };
  }>([
    {
      name: 'both feedback fields',
      feedback: { userGoodFeedback: 'Good', userBadFeedback: 'Bad' },
      update: { $set: { userGoodFeedback: 'Good', userBadFeedback: 'Bad' } }
    },
    {
      name: 'neither feedback field',
      feedback: {},
      update: { $unset: { userGoodFeedback: '', userBadFeedback: '' } }
    },
    {
      name: 'nullable feedback fields',
      feedback: { userGoodFeedback: null, userBadFeedback: null },
      update: { $set: { userGoodFeedback: null, userBadFeedback: null } }
    },
    {
      name: 'nullable and omitted feedback',
      feedback: { userGoodFeedback: null },
      update: { $set: { userGoodFeedback: null }, $unset: { userBadFeedback: '' } }
    },
    {
      name: 'empty feedback strings',
      feedback: { userGoodFeedback: '', userBadFeedback: '' },
      update: { $set: { userGoodFeedback: '', userBadFeedback: '' } }
    }
  ])('sends only non-empty MongoDB operators for $name', async ({ feedback, update }) => {
    const updateOne = vi.spyOn(MongoChatItem, 'updateOne');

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
    expect(updateOne).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ appId, chatId, dataId, obj: ChatRoleEnum.AI }),
      update,
      expect.objectContaining({ session: null })
    );
    const item = await MongoChatItem.findOne({ appId, chatId, dataId }).lean();
    expect(item?.userGoodFeedback).toBe(feedback.userGoodFeedback);
    expect(item?.userBadFeedback).toBe(feedback.userBadFeedback);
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
    const updatedChatItem = await MongoChatItem.findOne({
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
      await MongoChat.create({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        sourceType: ChatSourceTypeEnum.workflowBuilder,
        appId,
        chatId,
        source: ChatSourceEnum.test
      });
      await MongoChatItem.create({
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
        const item = await MongoChatItem.findOne({ ...query, dataId });
        if (item?.obj !== ChatRoleEnum.AI) throw new Error('Expected a Builder AI record');
        expect(item.userGoodFeedback).toBe(feedback.userGoodFeedback);
        expect(item.userBadFeedback).toBe(feedback.userBadFeedback);
        const chat = await MongoChat.findOne(query);
        expect(!!chat?.hasGoodFeedback).toBe(!!feedback.userGoodFeedback);
        expect(!!chat?.hasBadFeedback).toBe(!!feedback.userBadFeedback);

        const appItem = await MongoChatItem.findOne({
          appId,
          chatId,
          dataId,
          sourceType: ChatSourceTypeEnum.app
        });
        expect(appItem?.toObject()).not.toHaveProperty('userGoodFeedback');
        expect(appItem?.toObject()).not.toHaveProperty('userBadFeedback');
        const log = await findOneAppChatLogDoc({ appId, chatId });
        expect(log?.goodFeedbackCount).toBe(0);
        expect(log?.badFeedbackCount).toBe(0);
      }
    });

    it('rejects feedback for another member’s Builder conversation', async () => {
      const otherUser = await getUser(`other-feedback-owner-${Math.random()}`);
      await MongoChat.updateOne(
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
      const item = await MongoChatItem.findOne({
        sourceType: ChatSourceTypeEnum.workflowBuilder,
        appId,
        chatId,
        dataId
      });
      expect(item?.toObject()).not.toHaveProperty('userGoodFeedback');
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
    const updatedChatItem = await MongoChatItem.findOne({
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
    await MongoChatItem.updateOne({ appId, chatId, dataId }, { userGoodFeedback: 'Great!' });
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
    const updatedChatItem = await MongoChatItem.findOne({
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
    await MongoChatItem.updateOne({ appId, chatId, dataId }, { userBadFeedback: 'Not helpful' });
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
    const updatedChatItem = await MongoChatItem.findOne({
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
    await MongoChatItem.updateOne({ appId, chatId, dataId }, { userGoodFeedback: 'Good' });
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
    const updatedChatItem = await MongoChatItem.findOne({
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
    await MongoChatItem.create({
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

    const humanChatItem = await MongoChatItem.findOne({
      appId,
      chatId,
      dataId,
      obj: ChatRoleEnum.Human
    });
    const aiChatItem = await MongoChatItem.findOne({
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
    await MongoChatItem.updateOne({ appId, chatId, dataId }, { userGoodFeedback: 'Good' });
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
    const updatedChatItem = await MongoChatItem.findOne({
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

  it('should fail when chat item does not exist', async () => {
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
    expect(res.error).toBeDefined();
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
