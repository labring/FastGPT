import type { AIChatItemType } from '@fastgpt/global/core/chat/type';
import { MongoResourcePermission } from '@fastgpt/service/support/permission/schema';
import { MongoOutLink } from '@fastgpt/service/support/outLink/schema';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { MongoChatItem } from '@fastgpt/service/core/chat/chatItemSchema';
import { MongoChat } from '@fastgpt/service/core/chat/chatSchema';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { AppReadChatLogRoleVal } from '@fastgpt/global/support/permission/app/constant';
import {
  PerResourceTypeEnum,
  ReadRoleVal,
  WriteRoleVal
} from '@fastgpt/global/support/permission/constant';
import { getFakeUsers } from '@test/datas/users';
import { Call } from '@test/utils/request';
import adminUpdate from '@/pages/api/core/chat/feedback/adminUpdate';
import updateFeedbackReadStatus from '@/pages/api/core/chat/feedback/updateFeedbackReadStatus';
import closeCustom from '@/pages/api/core/chat/feedback/closeCustom';
import getFeedbackRecordIds from '@/pages/api/core/chat/feedback/getFeedbackRecordIds';

// 保留真实凭证解析、API Key 作用域与应用/会话鉴权链路，验证单应用 Key 与个人 Key 的完整分支。
vi.unmock('@fastgpt/service/support/permission/auth/common');

const appKeyHeader = { authorization: 'Bearer feedback-bound-app-key' };
const logViewerKeyHeader = { authorization: 'Bearer feedback-log-viewer-personal-key' };
const readMemberKeyHeader = { authorization: 'Bearer feedback-read-member-personal-key' };
const writeMemberKeyHeader = { authorization: 'Bearer feedback-write-member-personal-key' };

describe('admin chat feedback API credential & permission matrix', () => {
  let appId: string;
  let otherAppId: string;
  let ownerChatId: string;
  let ownerDataId: string;
  let otherChatId: string;
  let otherDataId: string;
  let readChatId: string;
  let readDataId: string;
  let writeChatId: string;
  let writeDataId: string;
  let shareId: string;
  let outLinkUid: string;

  beforeEach(async () => {
    const { owner, members } = await getFakeUsers(4);
    const [appKeyCreator, readMember, writeMember, logViewer] = members;

    const apps = await MongoApp.create([
      {
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        name: 'Feedback Bound App',
        type: AppTypeEnum.simple
      },
      {
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        name: 'Feedback Other App',
        type: AppTypeEnum.simple
      }
    ]);
    [appId, otherAppId] = apps.map((app) => String(app._id));

    await Promise.all([
      MongoResourcePermission.create({
        teamId: owner.teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: appId,
        tmbId: readMember.tmbId,
        permission: ReadRoleVal
      }),
      MongoResourcePermission.create({
        teamId: owner.teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: appId,
        tmbId: writeMember.tmbId,
        permission: WriteRoleVal
      }),
      MongoResourcePermission.create({
        teamId: owner.teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: appId,
        tmbId: logViewer.tmbId,
        permission: AppReadChatLogRoleVal
      })
    ]);

    const openApiRepo = injectRepo(OpenApiRepoToken);
    await Promise.all([
      openApiRepo.create({
        data: {
          teamId: owner.teamId,
          tmbId: appKeyCreator.tmbId,
          type: ApiKeyTypeEnum.app,
          appId,
          apiKey: 'feedback-bound-app-key'
        }
      }),
      openApiRepo.create({
        data: {
          teamId: owner.teamId,
          tmbId: logViewer.tmbId,
          type: ApiKeyTypeEnum.personal,
          apiKey: 'feedback-log-viewer-personal-key'
        }
      }),
      openApiRepo.create({
        data: {
          teamId: owner.teamId,
          tmbId: readMember.tmbId,
          type: ApiKeyTypeEnum.personal,
          apiKey: 'feedback-read-member-personal-key'
        }
      }),
      openApiRepo.create({
        data: {
          teamId: owner.teamId,
          tmbId: writeMember.tmbId,
          type: ApiKeyTypeEnum.personal,
          apiKey: 'feedback-write-member-personal-key'
        }
      })
    ]);

    const seedChat = async ({
      targetAppId,
      tmbId,
      userId,
      source = ChatSourceEnum.online
    }: {
      targetAppId: string;
      tmbId: string;
      userId: string;
      source?: ChatSourceEnum;
    }) => {
      const chatId = getNanoid();
      const dataId = getNanoid();
      await MongoChat.create({
        teamId: owner.teamId,
        tmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId: targetAppId,
        chatId,
        source
      });
      await MongoChatItem.create({
        teamId: owner.teamId,
        tmbId,
        userId,
        sourceType: ChatSourceTypeEnum.app,
        appId: targetAppId,
        chatId,
        dataId,
        obj: ChatRoleEnum.AI,
        value: [{ type: 'text', text: { content: 'AI answer' } }],
        userGoodFeedback: 'Good',
        isFeedbackRead: false,
        customFeedbacks: ['c1', 'c2']
      });
      return { chatId, dataId };
    };

    ({ chatId: ownerChatId, dataId: ownerDataId } = await seedChat({
      targetAppId: appId,
      tmbId: owner.tmbId,
      userId: owner.userId
    }));
    ({ chatId: otherChatId, dataId: otherDataId } = await seedChat({
      targetAppId: otherAppId,
      tmbId: owner.tmbId,
      userId: owner.userId
    }));
    ({ chatId: readChatId, dataId: readDataId } = await seedChat({
      targetAppId: appId,
      tmbId: readMember.tmbId,
      userId: readMember.userId
    }));
    ({ chatId: writeChatId, dataId: writeDataId } = await seedChat({
      targetAppId: appId,
      tmbId: writeMember.tmbId,
      userId: writeMember.userId,
      source: ChatSourceEnum.test
    }));

    shareId = getNanoid(16);
    outLinkUid = `visitor-${getNanoid(8)}`;
    const link = await MongoOutLink.create({
      shareId,
      appId,
      teamId: String(owner.teamId),
      tmbId: String(owner.tmbId),
      type: PublishChannelEnum.share,
      name: 'Feedback Share Link',
      allowAnonymous: true
    });
    await MongoChat.updateOne(
      { appId, chatId: ownerChatId },
      { $set: { publishSource: { type: 'share', id: link._id }, outLinkUid } }
    );
  });

  it('allows bound single-app API key on all 4 admin feedback routes without creator ACL and binds target strictly to bound app', async () => {
    const idsRes = await Call(getFeedbackRecordIds, {
      headers: appKeyHeader,
      body: {
        chatId: ownerChatId,
        feedbackType: 'good',
        unreadOnly: true
      }
    });
    expect(idsRes.code).toBe(200);
    expect(idsRes.data).toEqual({ total: 1, dataIds: [ownerDataId] });

    const readRes = await Call(updateFeedbackReadStatus, {
      headers: appKeyHeader,
      body: {
        chatId: ownerChatId,
        dataId: ownerDataId,
        isRead: true
      }
    });
    expect(readRes.code).toBe(200);
    expect(
      (
        await MongoChatItem.findOne({
          appId,
          chatId: ownerChatId,
          dataId: ownerDataId
        }).lean<AIChatItemType | null>()
      )?.isFeedbackRead
    ).toBe(true);

    const adminRes = await Call(adminUpdate, {
      headers: appKeyHeader,
      body: {
        chatId: ownerChatId,
        dataId: ownerDataId,
        datasetId: 'app-key-ds',
        feedbackDataId: 'app-key-fb',
        q: 'q',
        a: 'a'
      }
    });
    expect(adminRes.code).toBe(200);
    expect(
      (
        await MongoChatItem.findOne({
          appId,
          chatId: ownerChatId,
          dataId: ownerDataId
        }).lean<AIChatItemType | null>()
      )?.adminFeedback?.feedbackDataId
    ).toBe('app-key-fb');

    const closeRes = await Call(closeCustom, {
      headers: appKeyHeader,
      body: {
        chatId: ownerChatId,
        dataId: ownerDataId,
        index: 0
      }
    });
    expect(closeRes.code).toBe(200);
    expect(
      (
        await MongoChatItem.findOne({
          appId,
          chatId: ownerChatId,
          dataId: ownerDataId
        }).lean<AIChatItemType | null>()
      )?.customFeedbacks
    ).toEqual(['c2']);

    // 显式传入其他 appId 时仍锁定绑定应用，不修改其他应用会话数据。
    await Call(updateFeedbackReadStatus, {
      headers: appKeyHeader,
      body: {
        appId: otherAppId,
        chatId: otherChatId,
        dataId: otherDataId,
        isRead: true
      }
    });
    expect(
      (
        await MongoChatItem.findOne({
          appId: otherAppId,
          chatId: otherChatId,
          dataId: otherDataId
        }).lean<AIChatItemType | null>()
      )?.isFeedbackRead
    ).toBe(false);
  });

  it('allows personal API key of a readChatLog collaborator on all 4 admin feedback routes', async () => {
    const idsRes = await Call(getFeedbackRecordIds, {
      headers: logViewerKeyHeader,
      body: {
        appId,
        chatId: ownerChatId,
        feedbackType: 'good',
        unreadOnly: true
      }
    });
    expect(idsRes.code).toBe(200);
    expect(idsRes.data).toEqual({ total: 1, dataIds: [ownerDataId] });

    const readRes = await Call(updateFeedbackReadStatus, {
      headers: logViewerKeyHeader,
      body: {
        appId,
        chatId: ownerChatId,
        dataId: ownerDataId,
        isRead: true
      }
    });
    expect(readRes.code).toBe(200);
    expect(
      (
        await MongoChatItem.findOne({
          appId,
          chatId: ownerChatId,
          dataId: ownerDataId
        }).lean<AIChatItemType | null>()
      )?.isFeedbackRead
    ).toBe(true);

    const adminRes = await Call(adminUpdate, {
      headers: logViewerKeyHeader,
      body: {
        appId,
        chatId: ownerChatId,
        dataId: ownerDataId,
        datasetId: 'log-key-ds',
        feedbackDataId: 'log-key-fb',
        q: 'q',
        a: 'a'
      }
    });
    expect(adminRes.code).toBe(200);
    expect(
      (
        await MongoChatItem.findOne({
          appId,
          chatId: ownerChatId,
          dataId: ownerDataId
        }).lean<AIChatItemType | null>()
      )?.adminFeedback?.feedbackDataId
    ).toBe('log-key-fb');

    const closeRes = await Call(closeCustom, {
      headers: logViewerKeyHeader,
      body: {
        appId,
        chatId: ownerChatId,
        dataId: ownerDataId,
        index: 0
      }
    });
    expect(closeRes.code).toBe(200);
    expect(
      (
        await MongoChatItem.findOne({
          appId,
          chatId: ownerChatId,
          dataId: ownerDataId
        }).lean<AIChatItemType | null>()
      )?.customFeedbacks
    ).toEqual(['c2']);
  });

  it('rejects personal API keys without required app permission with ChatErrEnum.unAuthChat', async () => {
    const readIds = await Call(getFeedbackRecordIds, {
      headers: readMemberKeyHeader,
      body: { appId, chatId: readChatId, feedbackType: 'good', unreadOnly: false }
    });
    expect(readIds.code).toBe(500);
    expect(readIds.error).toBe(ChatErrEnum.unAuthChat);

    const readStatus = await Call(updateFeedbackReadStatus, {
      headers: readMemberKeyHeader,
      body: { appId, chatId: readChatId, dataId: readDataId, isRead: true }
    });
    expect(readStatus.code).toBe(500);
    expect(readStatus.error).toBe(ChatErrEnum.unAuthChat);

    const readAdmin = await Call(adminUpdate, {
      headers: readMemberKeyHeader,
      body: {
        appId,
        chatId: readChatId,
        dataId: readDataId,
        datasetId: 'ds',
        feedbackDataId: 'read-tamper',
        q: 'q',
        a: 'a'
      }
    });
    expect(readAdmin.code).toBe(500);
    expect(readAdmin.error).toBe(ChatErrEnum.unAuthChat);

    const readClose = await Call(closeCustom, {
      headers: readMemberKeyHeader,
      body: { appId, chatId: readChatId, dataId: readDataId, index: 0 }
    });
    expect(readClose.code).toBe(500);
    expect(readClose.error).toBe(ChatErrEnum.unAuthChat);

    const readItem = await MongoChatItem.findOne({
      appId,
      chatId: readChatId,
      dataId: readDataId
    }).lean<AIChatItemType | null>();
    expect(readItem?.isFeedbackRead).toBe(false);
    expect(readItem?.adminFeedback).toBeUndefined();
    expect(readItem?.customFeedbacks).toEqual(['c1', 'c2']);

    // 仅具 Write 权限的个人 Key：允许标注本人会话，拒绝标注他人会话及其他三个日志管理接口。
    const writeOwnAdmin = await Call(adminUpdate, {
      headers: writeMemberKeyHeader,
      body: {
        appId,
        chatId: writeChatId,
        dataId: writeDataId,
        datasetId: 'write-ds',
        feedbackDataId: 'write-own-fb',
        q: 'q',
        a: 'a'
      }
    });
    expect(writeOwnAdmin.code).toBe(200);
    expect(
      (
        await MongoChatItem.findOne({
          appId,
          chatId: writeChatId,
          dataId: writeDataId
        }).lean<AIChatItemType | null>()
      )?.adminFeedback?.feedbackDataId
    ).toBe('write-own-fb');

    const writeOtherAdmin = await Call(adminUpdate, {
      headers: writeMemberKeyHeader,
      body: {
        appId,
        chatId: ownerChatId,
        dataId: ownerDataId,
        datasetId: 'write-ds',
        feedbackDataId: 'write-other-tamper',
        q: 'q',
        a: 'a'
      }
    });
    expect(writeOtherAdmin.code).toBe(500);
    expect(writeOtherAdmin.error).toBe(ChatErrEnum.unAuthChat);
    expect(
      (
        await MongoChatItem.findOne({
          appId,
          chatId: ownerChatId,
          dataId: ownerDataId
        }).lean<AIChatItemType | null>()
      )?.adminFeedback
    ).toBeUndefined();

    const writeIds = await Call(getFeedbackRecordIds, {
      headers: writeMemberKeyHeader,
      body: { appId, chatId: writeChatId, feedbackType: 'good', unreadOnly: false }
    });
    expect(writeIds.code).toBe(500);
    expect(writeIds.error).toBe(ChatErrEnum.unAuthChat);

    const writeStatus = await Call(updateFeedbackReadStatus, {
      headers: writeMemberKeyHeader,
      body: { appId, chatId: writeChatId, dataId: writeDataId, isRead: true }
    });
    expect(writeStatus.code).toBe(500);
    expect(writeStatus.error).toBe(ChatErrEnum.unAuthChat);

    const writeClose = await Call(closeCustom, {
      headers: writeMemberKeyHeader,
      body: { appId, chatId: writeChatId, dataId: writeDataId, index: 0 }
    });
    expect(writeClose.code).toBe(500);
    expect(writeClose.error).toBe(ChatErrEnum.unAuthChat);

    const writeItem = await MongoChatItem.findOne({
      appId,
      chatId: writeChatId,
      dataId: writeDataId
    }).lean<AIChatItemType | null>();
    expect(writeItem?.isFeedbackRead).toBe(false);
    expect(writeItem?.customFeedbacks).toEqual(['c1', 'c2']);
  });

  it('rejects non-app sourceType and outLinkAuthData even when carrying a valid API key header', async () => {
    for (const headers of [appKeyHeader, logViewerKeyHeader]) {
      for (const extra of [
        { sourceType: ChatSourceTypeEnum.workflowBuilder },
        { outLinkAuthData: { shareId, outLinkUid } }
      ]) {
        const idsRes = await Call(getFeedbackRecordIds, {
          headers,
          body: {
            appId,
            chatId: ownerChatId,
            feedbackType: 'good',
            unreadOnly: false,
            ...extra
          }
        });
        expect(idsRes.code).toBe(500);
        expect(idsRes.error).toBe(ChatErrEnum.unAuthChat);

        const statusRes = await Call(updateFeedbackReadStatus, {
          headers,
          body: {
            appId,
            chatId: ownerChatId,
            dataId: ownerDataId,
            isRead: true,
            ...extra
          }
        });
        expect(statusRes.code).toBe(500);
        expect(statusRes.error).toBe(ChatErrEnum.unAuthChat);

        const adminRes = await Call(adminUpdate, {
          headers,
          body: {
            appId,
            chatId: ownerChatId,
            dataId: ownerDataId,
            datasetId: 'ds',
            feedbackDataId: 'blocked',
            q: 'q',
            a: 'a',
            ...extra
          }
        });
        expect(adminRes.code).toBe(500);
        expect(adminRes.error).toBe(ChatErrEnum.unAuthChat);

        const closeRes = await Call(closeCustom, {
          headers,
          body: {
            appId,
            chatId: ownerChatId,
            dataId: ownerDataId,
            index: 0,
            ...extra
          }
        });
        expect(closeRes.code).toBe(500);
        expect(closeRes.error).toBe(ChatErrEnum.unAuthChat);
      }
    }

    const ownerItem = await MongoChatItem.findOne({
      appId,
      chatId: ownerChatId,
      dataId: ownerDataId
    }).lean<AIChatItemType | null>();
    expect(ownerItem?.isFeedbackRead).toBe(false);
    expect(ownerItem?.adminFeedback).toBeUndefined();
    expect(ownerItem?.customFeedbacks).toEqual(['c1', 'c2']);
  });
});
