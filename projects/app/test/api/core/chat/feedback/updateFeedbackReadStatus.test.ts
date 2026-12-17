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
import handler from '@/pages/api/core/chat/feedback/updateFeedbackReadStatus';
import {
  type UpdateFeedbackReadStatusBodyType,
  type UpdateFeedbackReadStatusResponseType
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

describe('updateFeedbackReadStatus api test', () => {
  let testUser: Awaited<ReturnType<typeof getUser>>;
  let appId: string;
  let chatId: string;
  let dataId: string;

  beforeEach(async () => {
    // Use unique username for each test to avoid concurrency issues
    testUser = await getUser(`test-user-update-read-status-${Math.random()}`);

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

    // Create chat item with feedback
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
      userGoodFeedback: 'Great answer!',
      isFeedbackRead: false
    });
  });

  it('should mark feedback as read', async () => {
    const res = await Call<
      UpdateFeedbackReadStatusBodyType,
      Record<string, never>,
      UpdateFeedbackReadStatusResponseType
    >(handler, {
      auth: testUser,
      body: {
        appId,
        chatId,
        dataId,
        isRead: true
      }
    });

    expect(res.code).toBe(200);
    expect(res.error).toBeUndefined();
    expect(res.data?.success).toBe(true);

    // Verify that feedback was marked as read
    const updatedChatItem = await MongoChatItem.findOne({
      appId,
      chatId,
      dataId
    });

    expect(updatedChatItem?.isFeedbackRead).toBe(true);
  });

  it('should mark feedback as unread', async () => {
    // First mark as read
    await MongoChatItem.updateOne({ appId, chatId, dataId }, { isFeedbackRead: true });

    const res = await Call<
      UpdateFeedbackReadStatusBodyType,
      Record<string, never>,
      UpdateFeedbackReadStatusResponseType
    >(handler, {
      auth: testUser,
      body: {
        appId,
        chatId,
        dataId,
        isRead: false
      }
    });

    expect(res.code).toBe(200);
    expect(res.error).toBeUndefined();
    expect(res.data?.success).toBe(true);

    // Verify that feedback was marked as unread
    const updatedChatItem = await MongoChatItem.findOne({
      appId,
      chatId,
      dataId
    });

    expect(updatedChatItem?.isFeedbackRead).toBe(false);
  });

  it('should fail when user does not have permission', async () => {
    const unauthorizedUser = await getUser(`unauthorized-user-read-status-${Math.random()}`);

    const res = await Call<
      UpdateFeedbackReadStatusBodyType,
      Record<string, never>,
      UpdateFeedbackReadStatusResponseType
    >(handler, {
      auth: unauthorizedUser,
      body: {
        appId,
        chatId,
        dataId,
        isRead: true
      }
    });

    expect(res.code).toBe(500);
    expect(res.error).toBeDefined();
  });

  it('should only update AI role chat items', async () => {
    const sharedDataId = getNanoid();

    await MongoChatItem.create([
      {
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        userId: testUser.userId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId,
        dataId: sharedDataId,
        obj: ChatRoleEnum.Human,
        value: [
          {
            type: 'text',
            text: {
              content: 'Test question'
            }
          }
        ],
        userBadFeedback: 'Human feedback should stay unchanged',
        isFeedbackRead: false
      },
      {
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        userId: testUser.userId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId,
        dataId: sharedDataId,
        obj: ChatRoleEnum.AI,
        value: [
          {
            type: 'text',
            text: {
              content: 'Test response'
            }
          }
        ],
        isFeedbackRead: false
      }
    ]);

    const res = await Call<
      UpdateFeedbackReadStatusBodyType,
      Record<string, never>,
      UpdateFeedbackReadStatusResponseType
    >(handler, {
      auth: testUser,
      body: {
        appId,
        chatId,
        dataId: sharedDataId,
        isRead: true
      }
    });

    expect(res.code).toBe(200);

    const humanChatItem = await MongoChatItem.findOne({
      appId,
      chatId,
      dataId: sharedDataId,
      obj: ChatRoleEnum.Human
    });
    const aiChatItem = await MongoChatItem.findOne({
      appId,
      chatId,
      dataId: sharedDataId,
      obj: ChatRoleEnum.AI
    });

    expect(humanChatItem?.isFeedbackRead).toBe(false);
    expect(aiChatItem?.isFeedbackRead).toBe(true);
  });

  it('should not update human chat items without feedback', async () => {
    const humanDataId = getNanoid();

    // Create a human message
    await MongoChatItem.create({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      userId: testUser.userId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId,
      dataId: humanDataId,
      obj: ChatRoleEnum.Human,
      value: [
        {
          type: 'text',
          text: {
            content: 'Test question'
          }
        }
      ],
      isFeedbackRead: false
    });

    const res = await Call<
      UpdateFeedbackReadStatusBodyType,
      Record<string, never>,
      UpdateFeedbackReadStatusResponseType
    >(handler, {
      auth: testUser,
      body: {
        appId,
        chatId,
        dataId: humanDataId,
        isRead: true
      }
    });

    expect(res.code).toBe(200);

    // Verify that human message was not updated (obj filter should prevent it)
    const humanChatItem = await MongoChatItem.findOne({
      appId,
      chatId,
      dataId: humanDataId
    });

    expect(humanChatItem?.isFeedbackRead).toBe(false);
  });

  it('should handle non-existent dataId gracefully', async () => {
    const res = await Call<
      UpdateFeedbackReadStatusBodyType,
      Record<string, never>,
      UpdateFeedbackReadStatusResponseType
    >(handler, {
      auth: testUser,
      body: {
        appId,
        chatId,
        dataId: 'non-existent-id',
        isRead: true
      }
    });

    expect(res.code).toBe(200);
    expect(res.data?.success).toBe(true);
  });

  it('rejects outLink visitors and collaborators without readChatLog permission, and allows readChatLog collaborators', async () => {
    const shareId = getNanoid();
    const outLinkUid = 'visitor-read-status';
    const visitorChatId = getNanoid();
    const visitorDataId = getNanoid();
    const link = await MongoOutLink.create({
      shareId,
      appId,
      teamId: String(testUser.teamId),
      tmbId: String(testUser.tmbId),
      type: PublishChannelEnum.share,
      name: 'Read Status OutLink',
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
      userGoodFeedback: 'Good',
      isFeedbackRead: false
    });

    const outLinkRes = await Call(handler, {
      body: {
        appId,
        chatId: visitorChatId,
        dataId: visitorDataId,
        isRead: true,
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
      )?.isFeedbackRead
    ).toBe(false);

    const readMember = await getUser(`read-member-rs-${Math.random()}`, String(testUser.teamId));
    const writeMember = await getUser(`write-member-rs-${Math.random()}`, String(testUser.teamId));
    const logViewer = await getUser(`log-viewer-rs-${Math.random()}`, String(testUser.teamId));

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
        userGoodFeedback: 'Good',
        isFeedbackRead: false
      });

      const denied = await Call<
        UpdateFeedbackReadStatusBodyType,
        Record<string, never>,
        UpdateFeedbackReadStatusResponseType
      >(handler, {
        auth: member,
        body: {
          appId,
          chatId: memberChatId,
          dataId: memberDataId,
          isRead: true
        }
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
        )?.isFeedbackRead
      ).toBe(false);
    }

    const allowed = await Call<
      UpdateFeedbackReadStatusBodyType,
      Record<string, never>,
      UpdateFeedbackReadStatusResponseType
    >(handler, {
      auth: logViewer,
      body: {
        appId,
        chatId,
        dataId,
        isRead: true
      }
    });
    expect(allowed.code).toBe(200);
    expect(
      (await MongoChatItem.findOne({ appId, chatId, dataId }).lean<AIChatItemType | null>())
        ?.isFeedbackRead
    ).toBe(true);
  });
});
