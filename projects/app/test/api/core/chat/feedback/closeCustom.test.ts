import type { AIChatItemType } from '@fastgpt/global/core/chat/type';
import { MongoResourcePermission } from '@fastgpt/service/support/permission/schema';
import { MongoOutLink } from '@fastgpt/service/support/outLink/schema';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import {
  PerResourceTypeEnum,
  ReadRoleVal,
  WriteRoleVal
} from '@fastgpt/global/support/permission/constant';
import { AppReadChatLogRoleVal } from '@fastgpt/global/support/permission/app/constant';
import handler from '@/pages/api/core/chat/feedback/closeCustom';
import {
  type CloseCustomFeedbackBodyType,
  type CloseCustomFeedbackResponseType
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
import { getUser } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { describe, expect, it, beforeEach } from 'vitest';

type EmptyQuery = Record<string, never>;

describe.sequential('closeCustom api test', () => {
  let testUser: Awaited<ReturnType<typeof getUser>>;
  let appId: string;
  let chatId: string;
  let dataId: string;

  beforeEach(async () => {
    testUser = await getUser(`test-user-close-custom-${Math.random()}`);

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

    // Create chat item with custom feedbacks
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
      ],
      customFeedbacks: ['feedback1', 'feedback2', 'feedback3']
    });
  });

  it('should close custom feedback successfully', async () => {
    const res = await Call<
      CloseCustomFeedbackBodyType,
      EmptyQuery,
      CloseCustomFeedbackResponseType
    >(handler, {
      auth: testUser,
      body: {
        appId,
        chatId,
        dataId,
        index: 1
      }
    });

    expect(res.code).toBe(200);
    expect(res.error).toBeUndefined();

    // Verify that custom feedback at index 1 was removed
    const updatedChatItem = await MongoChatItem.findOne({
      appId,
      chatId,
      dataId
    });

    expect(updatedChatItem?.customFeedbacks).toHaveLength(2);
    expect(updatedChatItem?.customFeedbacks?.[0]).toBe('feedback1');
    expect(updatedChatItem?.customFeedbacks?.[1]).toBe('feedback3');
  });

  it('should fail when user does not have permission', async () => {
    const unauthorizedUser = await getUser(`unauthorized-user-close-${Math.random()}`);

    const res = await Call<
      CloseCustomFeedbackBodyType,
      EmptyQuery,
      CloseCustomFeedbackResponseType
    >(handler, {
      auth: unauthorizedUser,
      body: {
        appId,
        chatId,
        dataId,
        index: 0
      }
    });

    expect(res.code).toBe(500);
    expect(res.error).toBeDefined();
  });

  it('should handle closing first feedback', async () => {
    const res = await Call<
      CloseCustomFeedbackBodyType,
      EmptyQuery,
      CloseCustomFeedbackResponseType
    >(handler, {
      auth: testUser,
      body: {
        appId,
        chatId,
        dataId,
        index: 0
      }
    });

    expect(res.code).toBe(200);

    const updatedChatItem = await MongoChatItem.findOne({
      appId,
      chatId,
      dataId
    });

    expect(updatedChatItem?.customFeedbacks).toHaveLength(2);
    expect(updatedChatItem?.customFeedbacks?.[0]).toBe('feedback2');
  });

  it('should handle closing last feedback', async () => {
    const res = await Call<
      CloseCustomFeedbackBodyType,
      EmptyQuery,
      CloseCustomFeedbackResponseType
    >(handler, {
      auth: testUser,
      body: {
        appId,
        chatId,
        dataId,
        index: 2
      }
    });

    expect(res.code).toBe(200);

    const updatedChatItem = await MongoChatItem.findOne({
      appId,
      chatId,
      dataId
    });

    expect(updatedChatItem?.customFeedbacks).toHaveLength(2);
    expect(updatedChatItem?.customFeedbacks?.[1]).toBe('feedback2');
  });
  it('only updates AI when Human and AI share the round dataId', async () => {
    const original = await MongoChatItem.findOne({
      appId,
      chatId,
      dataId,
      obj: ChatRoleEnum.AI
    }).lean();
    await MongoChatItem.deleteOne({ _id: original!._id });
    const human = await MongoChatItem.create({
      ...original,
      _id: undefined,
      obj: ChatRoleEnum.Human,
      adminFeedback: undefined,
      customFeedbacks: ['human-keep']
    });
    const ai = await MongoChatItem.create({ ...original, _id: undefined });
    const res = await Call(handler, { auth: testUser, body: { appId, chatId, dataId, index: 0 } });
    expect(res.code).toBe(200);
    const afterHuman = await MongoChatItem.findById(human._id).lean();
    expect(afterHuman?.adminFeedback).toBeUndefined();
    expect(afterHuman?.customFeedbacks).toEqual(['human-keep']);
    expect((await MongoChatItem.findById(ai._id).lean())?.customFeedbacks).toEqual([
      'feedback2',
      'feedback3'
    ]);
  });

  it('rejects outLink visitors and collaborators without readChatLog permission, and allows readChatLog collaborators', async () => {
    const shareId = getNanoid();
    const outLinkUid = 'visitor-close-custom';
    const visitorChatId = getNanoid();
    const visitorDataId = getNanoid();
    const link = await MongoOutLink.create({
      shareId,
      appId,
      teamId: String(testUser.teamId),
      tmbId: String(testUser.tmbId),
      type: PublishChannelEnum.share,
      name: 'Close Custom OutLink',
      allowAnonymous: true
    });
    await MongoChat.create({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId: visitorChatId,
      source: ChatSourceEnum.share,
      outLinkUid
    });
    await MongoChat.updateOne(
      { appId, chatId: visitorChatId },
      { $set: { publishSource: { type: 'share', id: link._id }, outLinkUid } }
    );
    await MongoChatItem.create({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      userId: testUser.userId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId: visitorChatId,
      dataId: visitorDataId,
      obj: ChatRoleEnum.AI,
      value: [{ type: 'text', text: { content: 'Share response' } }],
      customFeedbacks: ['f1', 'f2']
    });

    const outLinkRes = await Call(handler, {
      body: {
        appId,
        chatId: visitorChatId,
        dataId: visitorDataId,
        index: 0,
        outLinkAuthData: { shareId, outLinkUid }
      }
    });
    expect(outLinkRes.code).toBe(500);
    expect(outLinkRes.error).toBe(ChatErrEnum.unAuthChat);
    expect(
      (
        await MongoChatItem.findOne({
          appId,
          chatId: visitorChatId,
          dataId: visitorDataId
        }).lean<AIChatItemType | null>()
      )?.customFeedbacks
    ).toEqual(['f1', 'f2']);

    const readMember = await getUser(`read-member-cc-${Math.random()}`, String(testUser.teamId));
    const writeMember = await getUser(`write-member-cc-${Math.random()}`, String(testUser.teamId));
    const logViewer = await getUser(`log-viewer-cc-${Math.random()}`, String(testUser.teamId));

    await Promise.all([
      MongoResourcePermission.create({
        teamId: testUser.teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: appId,
        tmbId: readMember.tmbId,
        permission: ReadRoleVal
      }),
      MongoResourcePermission.create({
        teamId: testUser.teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: appId,
        tmbId: writeMember.tmbId,
        permission: WriteRoleVal
      }),
      MongoResourcePermission.create({
        teamId: testUser.teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: appId,
        tmbId: logViewer.tmbId,
        permission: AppReadChatLogRoleVal
      })
    ]);

    for (const member of [readMember, writeMember]) {
      const memberChatId = getNanoid();
      const memberDataId = getNanoid();
      await MongoChat.create({
        teamId: testUser.teamId,
        tmbId: member.tmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId: memberChatId,
        source: ChatSourceEnum.online
      });
      await MongoChatItem.create({
        teamId: testUser.teamId,
        tmbId: member.tmbId,
        userId: member.userId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId: memberChatId,
        dataId: memberDataId,
        obj: ChatRoleEnum.AI,
        value: [{ type: 'text', text: { content: 'Member response' } }],
        customFeedbacks: ['m1', 'm2']
      });

      const denied = await Call<
        CloseCustomFeedbackBodyType,
        EmptyQuery,
        CloseCustomFeedbackResponseType
      >(handler, {
        auth: member,
        body: { appId, chatId: memberChatId, dataId: memberDataId, index: 0 }
      });
      expect(denied.code).toBe(500);
      expect(denied.error).toBe(ChatErrEnum.unAuthChat);
      expect(
        (
          await MongoChatItem.findOne({
            appId,
            chatId: memberChatId,
            dataId: memberDataId
          }).lean<AIChatItemType | null>()
        )?.customFeedbacks
      ).toEqual(['m1', 'm2']);
    }

    const allowed = await Call<
      CloseCustomFeedbackBodyType,
      EmptyQuery,
      CloseCustomFeedbackResponseType
    >(handler, {
      auth: logViewer,
      body: { appId, chatId, dataId, index: 0 }
    });
    expect(allowed.code).toBe(200);
    expect(
      (await MongoChatItem.findOne({ appId, chatId, dataId }).lean<AIChatItemType | null>())
        ?.customFeedbacks
    ).toEqual(['feedback2', 'feedback3']);
  });
});
