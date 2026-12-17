import handler from '@/pages/api/core/chat/feedback/getFeedbackRecordIds';
import {
  type GetFeedbackRecordIdsBodyType,
  type GetFeedbackRecordIdsResponseType
} from '@fastgpt/global/openapi/core/chat/feedback/api';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { insertAppDoc } from '@test/utils/appFixture';
import { insertChatItemDoc } from '@test/utils/chatItemFixture';
import { insertChatDoc, updateOneChatDoc } from '@test/utils/chatFixture';
import { insertResourcePermissionDoc } from '@test/utils/resourcePermissionFixture';
import { getUser } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { describe, expect, it, beforeEach } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import {
  PerResourceTypeEnum,
  ReadRoleVal,
  WriteRoleVal
} from '@fastgpt/global/support/permission/constant';
import { AppReadChatLogRoleVal } from '@fastgpt/global/support/permission/app/constant';

describe('getFeedbackRecordIds api test', () => {
  let testUser: Awaited<ReturnType<typeof getUser>>;
  let appId: string;
  let chatId: string;

  beforeEach(async () => {
    testUser = await getUser(`test-user-get-feedback-ids-${Math.random()}`);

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

    // Create chat
    await insertChatDoc({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId,
      source: ChatSourceEnum.test
    });

    // Create chat items with different feedback types
    // Item 1: Good feedback, read
    await insertChatItemDoc({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      userId: testUser.userId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId,
      dataId: 'data-1',
      obj: ChatRoleEnum.AI,
      value: [{ type: 'text', text: { content: 'Response 1' } }],
      userGoodFeedback: 'Great answer!',
      isFeedbackRead: true
    });

    // Item 2: Good feedback, unread
    await insertChatItemDoc({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      userId: testUser.userId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId,
      dataId: 'data-2',
      obj: ChatRoleEnum.AI,
      value: [{ type: 'text', text: { content: 'Response 2' } }],
      userGoodFeedback: 'Excellent!',
      isFeedbackRead: false
    });

    // Item 3: Bad feedback, read
    await insertChatItemDoc({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      userId: testUser.userId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId,
      dataId: 'data-3',
      obj: ChatRoleEnum.AI,
      value: [{ type: 'text', text: { content: 'Response 3' } }],
      userBadFeedback: 'Not helpful',
      isFeedbackRead: true
    });

    // Item 4: Bad feedback, unread
    await insertChatItemDoc({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      userId: testUser.userId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId,
      dataId: 'data-4',
      obj: ChatRoleEnum.AI,
      value: [{ type: 'text', text: { content: 'Response 4' } }],
      userBadFeedback: 'Incorrect answer',
      isFeedbackRead: false
    });

    // Item 5: No feedback
    await insertChatItemDoc({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      userId: testUser.userId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId,
      dataId: 'data-5',
      obj: ChatRoleEnum.AI,
      value: [{ type: 'text', text: { content: 'Response 5' } }]
    });

    // Item 6: Human message (should not be included)
    await insertChatItemDoc({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      userId: testUser.userId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId,
      dataId: 'data-6',
      obj: ChatRoleEnum.Human,
      value: [{ type: 'text', text: { content: 'Question' } }],
      userGoodFeedback: 'Good question'
    });

    // Item 7: Same physical appId/chatId under another source type should not be included.
    await insertChatItemDoc({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      userId: testUser.userId,
      appId,
      sourceType: ChatSourceTypeEnum.skillEdit,
      chatId,
      dataId: 'data-skill-edit',
      obj: ChatRoleEnum.AI,
      value: [{ type: 'text', text: { content: 'Skill edit response' } }],
      userGoodFeedback: 'Skill edit feedback',
      isFeedbackRead: false
    });
  });

  it('should return all good feedback records', async () => {
    const res = await Call<
      GetFeedbackRecordIdsBodyType,
      Record<string, never>,
      GetFeedbackRecordIdsResponseType
    >(handler, {
      auth: testUser,
      body: {
        appId,
        chatId,
        feedbackType: 'good',
        unreadOnly: false
      }
    });

    expect(res.code).toBe(200);
    expect(res.data?.total).toBe(2);
    expect(res.data?.dataIds).toHaveLength(2);
    expect(res.data?.dataIds).toContain('data-1');
    expect(res.data?.dataIds).toContain('data-2');
  });

  it('should return only unread good feedback records', async () => {
    const res = await Call<
      GetFeedbackRecordIdsBodyType,
      Record<string, never>,
      GetFeedbackRecordIdsResponseType
    >(handler, {
      auth: testUser,
      body: {
        appId,
        chatId,
        feedbackType: 'good',
        unreadOnly: true
      }
    });

    expect(res.code).toBe(200);
    expect(res.data?.total).toBe(1);
    expect(res.data?.dataIds).toHaveLength(1);
    expect(res.data?.dataIds).toContain('data-2');
  });

  it('should return all bad feedback records', async () => {
    const res = await Call<
      GetFeedbackRecordIdsBodyType,
      Record<string, never>,
      GetFeedbackRecordIdsResponseType
    >(handler, {
      auth: testUser,
      body: {
        appId,
        chatId,
        feedbackType: 'bad',
        unreadOnly: false
      }
    });

    expect(res.code).toBe(200);
    expect(res.data?.total).toBe(2);
    expect(res.data?.dataIds).toHaveLength(2);
    expect(res.data?.dataIds).toContain('data-3');
    expect(res.data?.dataIds).toContain('data-4');
  });

  it('should return only unread bad feedback records', async () => {
    const res = await Call<
      GetFeedbackRecordIdsBodyType,
      Record<string, never>,
      GetFeedbackRecordIdsResponseType
    >(handler, {
      auth: testUser,
      body: {
        appId,
        chatId,
        feedbackType: 'bad',
        unreadOnly: true
      }
    });

    expect(res.code).toBe(200);
    expect(res.data?.total).toBe(1);
    expect(res.data?.dataIds).toHaveLength(1);
    expect(res.data?.dataIds).toContain('data-4');
  });

  it('should return all feedback records with has_feedback type', async () => {
    const res = await Call<
      GetFeedbackRecordIdsBodyType,
      Record<string, never>,
      GetFeedbackRecordIdsResponseType
    >(handler, {
      auth: testUser,
      body: {
        appId,
        chatId,
        feedbackType: 'has_feedback',
        unreadOnly: false
      }
    });

    expect(res.code).toBe(200);
    expect(res.data?.total).toBe(4);
    expect(res.data?.dataIds).toHaveLength(4);
    expect(res.data?.dataIds).toContain('data-1');
    expect(res.data?.dataIds).toContain('data-2');
    expect(res.data?.dataIds).toContain('data-3');
    expect(res.data?.dataIds).toContain('data-4');
    expect(res.data?.dataIds).not.toContain('data-6');
    expect(res.data?.dataIds).not.toContain('data-skill-edit');
  });

  it('should return only unread feedback records with has_feedback type', async () => {
    const res = await Call<
      GetFeedbackRecordIdsBodyType,
      Record<string, never>,
      GetFeedbackRecordIdsResponseType
    >(handler, {
      auth: testUser,
      body: {
        appId,
        chatId,
        feedbackType: 'has_feedback',
        unreadOnly: true
      }
    });

    expect(res.code).toBe(200);
    expect(res.data?.total).toBe(2);
    expect(res.data?.dataIds).toHaveLength(2);
    expect(res.data?.dataIds).toContain('data-2');
    expect(res.data?.dataIds).toContain('data-4');
  });

  it('should reject when chat target is missing or empty', async () => {
    const res = await Call<
      GetFeedbackRecordIdsBodyType,
      Record<string, never>,
      GetFeedbackRecordIdsResponseType
    >(handler, {
      auth: testUser,
      body: {
        appId: '',
        chatId: '',
        feedbackType: 'good',
        unreadOnly: false
      }
    });

    expect(res.code).toBe(500);
    expect(res.error).toBeDefined();
  });

  it('should fail when user does not have permission', async () => {
    const unauthorizedUser = await getUser(`unauthorized-user-get-ids-${Math.random()}`);

    const res = await Call<
      GetFeedbackRecordIdsBodyType,
      Record<string, never>,
      GetFeedbackRecordIdsResponseType
    >(handler, {
      auth: unauthorizedUser,
      body: {
        appId,
        chatId,
        feedbackType: 'good',
        unreadOnly: false
      }
    });

    expect(res.code).toBe(500);
    expect(res.error).toBeDefined();
  });

  it('rejects outLink visitors and collaborators without readChatLog permission, and allows readChatLog collaborators', async () => {
    const shareId = getNanoid();
    const outLinkUid = 'visitor-get-ids';
    const visitorChatId = getNanoid();
    const link = await injectRepo(OutLinkRepoToken).create({
      data: {
        shareId,
        appId,
        teamId: String(testUser.teamId),
        tmbId: String(testUser.tmbId),
        type: PublishChannelEnum.share,
        name: 'Get IDs OutLink',
        allowAnonymous: true
      }
    });
    await insertChatDoc({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId: visitorChatId,
      source: ChatSourceEnum.share,
      outLinkUid
    });
    await updateOneChatDoc(
      { appId, chatId: visitorChatId },
      { $set: { publishSource: { type: 'share', id: link._id }, outLinkUid } }
    );
    await insertChatItemDoc({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      userId: testUser.userId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId: visitorChatId,
      dataId: 'visitor-data-1',
      obj: ChatRoleEnum.AI,
      value: [{ type: 'text', text: { content: 'Share response' } }],
      userGoodFeedback: 'Good',
      isFeedbackRead: false
    });

    const outLinkRes = await Call(handler, {
      body: {
        appId,
        chatId: visitorChatId,
        feedbackType: 'good',
        unreadOnly: false,
        outLinkAuthData: { shareId, outLinkUid }
      }
    });
    expect(outLinkRes.code).toBe(500);
    expect(outLinkRes.error).toBe(ChatErrEnum.unAuthChat);

    const readMember = await getUser(`read-member-gi-${Math.random()}`, String(testUser.teamId));
    const writeMember = await getUser(`write-member-gi-${Math.random()}`, String(testUser.teamId));
    const logViewer = await getUser(`log-viewer-gi-${Math.random()}`, String(testUser.teamId));

    await Promise.all([
      insertResourcePermissionDoc({
        teamId: testUser.teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: appId,
        tmbId: readMember.tmbId,
        permission: ReadRoleVal
      }),
      insertResourcePermissionDoc({
        teamId: testUser.teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: appId,
        tmbId: writeMember.tmbId,
        permission: WriteRoleVal
      }),
      insertResourcePermissionDoc({
        teamId: testUser.teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: appId,
        tmbId: logViewer.tmbId,
        permission: AppReadChatLogRoleVal
      })
    ]);

    for (const member of [readMember, writeMember]) {
      const memberChatId = getNanoid();
      await insertChatDoc({
        teamId: testUser.teamId,
        tmbId: member.tmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId: memberChatId,
        source: ChatSourceEnum.online
      });
      await insertChatItemDoc({
        teamId: testUser.teamId,
        tmbId: member.tmbId,
        userId: member.userId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId: memberChatId,
        dataId: 'member-data-1',
        obj: ChatRoleEnum.AI,
        value: [{ type: 'text', text: { content: 'Member response' } }],
        userGoodFeedback: 'Good',
        isFeedbackRead: false
      });

      const denied = await Call<
        GetFeedbackRecordIdsBodyType,
        Record<string, never>,
        GetFeedbackRecordIdsResponseType
      >(handler, {
        auth: member,
        body: {
          appId,
          chatId: memberChatId,
          feedbackType: 'good',
          unreadOnly: false
        }
      });
      expect(denied.code).toBe(500);
      expect(denied.error).toBe(ChatErrEnum.unAuthChat);
    }

    const allowed = await Call<
      GetFeedbackRecordIdsBodyType,
      Record<string, never>,
      GetFeedbackRecordIdsResponseType
    >(handler, {
      auth: logViewer,
      body: {
        appId,
        chatId,
        feedbackType: 'good',
        unreadOnly: false
      }
    });
    expect(allowed.code).toBe(200);
    expect(allowed.data?.total).toBe(2);
    expect(allowed.data?.dataIds).toHaveLength(2);
    expect(allowed.data?.dataIds).toContain('data-1');
    expect(allowed.data?.dataIds).toContain('data-2');
  });
});
