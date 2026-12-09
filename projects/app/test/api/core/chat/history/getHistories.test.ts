import handler from '@/pages/api/core/chat/history/getHistories';
import type {
  GetHistoriesBodyType,
  GetHistoriesResponseType
} from '@fastgpt/global/openapi/core/chat/history/api';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  ChatGenerateStatusEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { ChatGenerationLeaseCache } from '@fastgpt/dal/redis/lease/chat/chatGenerationLease';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { MongoChat } from '@fastgpt/service/core/chat/chatSchema';
import { getUser } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { describe, expect, it, beforeEach } from 'vitest';
import { insertResourcePermissionDoc } from '@test/utils/resourcePermissionFixture';
import { AppReadChatLogPerVal } from '@fastgpt/global/support/permission/app/constant';
import { PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { MongoAgentSkills } from '@fastgpt/service/core/ai/skill/model/schema';
import { AgentSkillSourceEnum } from '@fastgpt/global/core/ai/skill/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import { Types } from '@fastgpt/service/common/mongo';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';

describe('getHistories api test', () => {
  let testUser: Awaited<ReturnType<typeof getUser>>;
  let appId: string;
  let chatIds: string[];

  beforeEach(async () => {
    testUser = await getUser('test-user-get-histories');

    // Create test app
    const app = await MongoApp.create({
      name: 'Test App',
      type: AppTypeEnum.simple,
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      modules: []
    });
    appId = String(app._id);
    // Create log permission
    await insertResourcePermissionDoc({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      resourceId: appId,
      permission: AppReadChatLogPerVal,
      resourceType: PerResourceTypeEnum.app
    });
    // Create multiple chats with different attributes
    chatIds = [getNanoid(), getNanoid(), getNanoid()];

    await Promise.all([
      MongoChat.create({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId: chatIds[0],
        source: ChatSourceEnum.online,
        title: 'Chat 1',
        top: true
      }),
      MongoChat.create({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId: chatIds[1],
        source: ChatSourceEnum.online,
        title: 'Chat 2',
        customTitle: 'Custom Chat 2'
      }),
      MongoChat.create({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId: chatIds[2],
        source: ChatSourceEnum.online,
        title: 'Chat 3'
      })
    ]);
  });

  it('should get chat histories successfully', async () => {
    const res = await Call<GetHistoriesBodyType, any, GetHistoriesResponseType>(handler, {
      auth: testUser,
      body: {
        appId
      },
      query: {
        offset: 0,
        pageSize: 10
      }
    });

    expect(res.code).toBe(200);
    expect(res.error).toBeUndefined();
    expect(res.data).toBeDefined();
    expect(res.data.list).toHaveLength(3);
    expect(res.data.total).toBe(3);

    // Verify top chat is first
    expect(res.data.list[0].top).toBe(true);
  });

  it('uses the live lease for list state and ignores a stale Mongo generating value', async () => {
    const cache = new ChatGenerationLeaseCache();
    const params = { sourceType: ChatSourceTypeEnum.app, sourceId: appId, chatId: chatIds[0] };
    // 模拟旧版本遗留字段，新版本必须只按 lease 判断。
    await MongoChat.collection.updateOne(
      { chatId: chatIds[1] },
      { $set: { chatGenerateStatus: 0 } }
    );
    await cache.tryAcquire({ params, token: 'list-request', ttlMs: 90_000 });
    try {
      const res = await Call<GetHistoriesBodyType, any, GetHistoriesResponseType>(handler, {
        auth: testUser,
        body: { appId },
        query: { offset: 0, pageSize: 10 }
      });
      expect(res.code).toBe(200);
      expect(res.data.list.find((chat) => chat.chatId === chatIds[0])?.chatGenerateStatus).toBe(
        ChatGenerateStatusEnum.generating
      );
      expect(res.data.list.find((chat) => chat.chatId === chatIds[1])?.chatGenerateStatus).toBe(
        ChatGenerateStatusEnum.done
      );
    } finally {
      await cache.release({ params, token: 'list-request' });
    }
  });

  it('should return paginated results', async () => {
    const res = await Call<GetHistoriesBodyType, any, GetHistoriesResponseType>(handler, {
      auth: testUser,
      body: {
        appId
      },
      query: {
        offset: 0,
        pageSize: 2
      }
    });

    expect(res.code).toBe(200);
    expect(res.data.list).toHaveLength(2);
    expect(res.data.total).toBe(3);

    // Get second page
    const res2 = await Call<GetHistoriesBodyType, any, GetHistoriesResponseType>(handler, {
      auth: testUser,
      body: {
        appId
      },
      query: {
        offset: 2,
        pageSize: 2
      }
    });

    expect(res2.code).toBe(200);
    expect(res2.data.list).toHaveLength(1);
    expect(res2.data.total).toBe(3);
  });

  it('recovers only the current member’s latest non-deleted Builder session for the requested app', async () => {
    const otherMember = await getUser('other-builder-history-member', testUser.teamId);
    const otherApp = await MongoApp.create({
      name: 'Other Builder App',
      type: AppTypeEnum.workflow,
      teamId: testUser.teamId,
      tmbId: testUser.tmbId
    });
    const builderChat = {
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      sourceType: ChatSourceTypeEnum.workflowBuilder,
      source: ChatSourceEnum.test,
      appId
    };
    await MongoChat.create([
      { ...builderChat, chatId: 'old-builder', updateTime: new Date('2026-10-28T00:00:00Z') },
      { ...builderChat, chatId: 'latest-builder', updateTime: new Date('2026-10-29T00:00:00Z') },
      {
        ...builderChat,
        chatId: 'deleted-builder',
        updateTime: new Date('2026-10-30T00:00:00Z'),
        deleteTime: new Date()
      },
      {
        ...builderChat,
        tmbId: otherMember.tmbId,
        chatId: 'other-member-builder',
        updateTime: new Date('2026-10-30T00:00:00Z')
      },
      {
        ...builderChat,
        appId: otherApp._id,
        chatId: 'other-app-builder',
        updateTime: new Date('2026-10-30T00:00:00Z')
      }
    ]);

    const res = await Call<GetHistoriesBodyType, Record<string, never>, GetHistoriesResponseType>(
      handler,
      {
        auth: testUser,
        body: { appId, sourceType: ChatSourceTypeEnum.workflowBuilder, pageNum: 1, pageSize: 1 }
      }
    );

    expect(res.code).toBe(200);
    expect(res.data.total).toBe(2);
    expect(res.data.list).toHaveLength(1);
    expect(res.data.list[0]).toMatchObject({
      appId,
      sourceType: ChatSourceTypeEnum.workflowBuilder,
      chatId: 'latest-builder'
    });
  });

  it('should filter by source', async () => {
    // Create API source chat
    const apiChatId = getNanoid();
    await MongoChat.create({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId: apiChatId,
      source: ChatSourceEnum.api,
      title: 'API Chat'
    });

    const res = await Call<GetHistoriesBodyType, any, GetHistoriesResponseType>(handler, {
      auth: testUser,
      body: {
        appId,
        source: ChatSourceEnum.api
      },
      query: {
        offset: 0,
        pageSize: 10
      }
    });

    expect(res.code).toBe(200);
    expect(res.data.list).toHaveLength(1);
    expect(res.data.list[0].chatId).toBe(apiChatId);
  });

  it('should filter by createTime range', async () => {
    const now = new Date();
    const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);

    const res = await Call<GetHistoriesBodyType, any, GetHistoriesResponseType>(handler, {
      auth: testUser,
      body: {
        appId,
        startCreateTime: yesterday.toISOString(),
        endCreateTime: tomorrow.toISOString()
      },
      query: {
        offset: 0,
        pageSize: 10
      }
    });

    expect(res.code).toBe(200);
    expect(res.data.list).toHaveLength(3);
  });

  it('should filter by updateTime range', async () => {
    const now = new Date();
    const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);

    const res = await Call<GetHistoriesBodyType, any, GetHistoriesResponseType>(handler, {
      auth: testUser,
      body: {
        appId,
        startUpdateTime: yesterday.toISOString(),
        endUpdateTime: tomorrow.toISOString()
      },
      query: {
        offset: 0,
        pageSize: 10
      }
    });

    expect(res.code).toBe(200);
    expect(res.data.list).toHaveLength(3);
  });

  it('should exclude soft-deleted chats', async () => {
    // Soft delete one chat
    await MongoChat.updateOne({ appId, chatId: chatIds[0] }, { deleteTime: new Date() });

    const res = await Call<GetHistoriesBodyType, any, GetHistoriesResponseType>(handler, {
      auth: testUser,
      body: {
        appId
      },
      query: {
        offset: 0,
        pageSize: 10
      }
    });

    expect(res.code).toBe(200);
    expect(res.data.list).toHaveLength(2);
    expect(res.data.total).toBe(2);
    expect(res.data.list.find((chat) => chat.chatId === chatIds[0])).toBeUndefined();
  });

  it('should only return chats for the specific user', async () => {
    // Create another user's chat
    const otherUser = await getUser('other-user-get-histories');
    const otherChatId = getNanoid();

    // Create app for other user
    const otherApp = await MongoApp.create({
      name: 'Other App',
      type: AppTypeEnum.simple,
      teamId: otherUser.teamId,
      tmbId: otherUser.tmbId,
      modules: []
    });

    await MongoChat.create({
      teamId: otherUser.teamId,
      tmbId: otherUser.tmbId,
      sourceType: ChatSourceTypeEnum.app,
      appId: String(otherApp._id),
      chatId: otherChatId,
      source: ChatSourceEnum.online,
      title: 'Other User Chat'
    });

    // Get current user's chats
    const res = await Call<GetHistoriesBodyType, any, GetHistoriesResponseType>(handler, {
      auth: testUser,
      body: {
        appId
      },
      query: {
        offset: 0,
        pageSize: 10
      }
    });

    expect(res.code).toBe(200);
    expect(res.data.list).toHaveLength(3);
    expect(res.data.list.find((chat) => chat.chatId === otherChatId)).toBeUndefined();
  });

  it.each([false, true])('lists share histories (mixed=%s)', async (mixedTargets) => {
    const shareId = `share-${getNanoid(8)}`;
    const outLinkUid = `share-user-${getNanoid(8)}`;
    const otherOutLinkUid = `share-user-${getNanoid(8)}`;
    const shareChatId = getNanoid();
    const otherShareChatId = getNanoid();

    const link = await injectRepo(OutLinkRepoToken).create({
      data: {
        shareId,
        teamId: String(testUser.teamId),
        tmbId: String(testUser.tmbId),
        appId,
        type: PublishChannelEnum.share,
        name: 'History Share Link',
        showCite: true,
        showRunningStatus: true,
        showSkillReferences: false,
        showFullText: false,
        canDownloadSource: false,
        showWholeResponse: false,
        allowAnonymous: true
      }
    });

    await Promise.all([
      MongoChat.create({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId: shareChatId,
        source: ChatSourceEnum.share,
        publishSource: { type: ChatSourceEnum.share, id: link._id },
        outLinkUid,
        title: 'Current Share Chat'
      }),
      MongoChat.create({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId: otherShareChatId,
        source: ChatSourceEnum.share,
        publishSource: { type: ChatSourceEnum.share, id: link._id },
        outLinkUid: otherOutLinkUid,
        title: 'Other Share Chat'
      })
    ]);

    // 同访客的其他渠道与缺来源记录均不可被当前分享列表查询到。
    await MongoChat.create({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId: getNanoid(),
      source: ChatSourceEnum.share,
      publishSource: { type: ChatSourceEnum.share, id: appId },
      outLinkUid,
      title: 'Other Channel Chat'
    });
    await MongoChat.collection.insertOne({
      teamId: new Types.ObjectId(link.teamId),
      tmbId: new Types.ObjectId(link.tmbId),
      appId: new Types.ObjectId(link.appId),
      sourceType: ChatSourceTypeEnum.app,
      chatId: getNanoid(),
      shareId,
      outLinkUid,
      updateTime: new Date()
    });

    const res = await Call<unknown, unknown, GetHistoriesResponseType>(handler, {
      body: {
        ...(mixedTargets
          ? { appId, skillId: appId, sourceType: ChatSourceTypeEnum.workflowBuilder }
          : {}),
        outLinkAuthData: {
          shareId,
          outLinkUid
        }
      },
      query: {
        offset: 0,
        pageSize: 10
      }
    });

    expect(res.code).toBe(200);
    expect(res.data.total).toBe(1);
    expect(res.data.list).toHaveLength(1);
    expect(res.data.list[0]).toMatchObject({
      chatId: shareChatId,
      appId,
      title: 'Current Share Chat'
    });
    expect(res.data.list.find((chat) => chat.chatId === otherShareChatId)).toBeUndefined();
  });

  it('should fail when appId does not exist', async () => {
    const nonExistentAppId = '507f1f77bcf86cd799439011'; // Valid ObjectId format but non-existent

    const res = await Call<GetHistoriesBodyType, any, GetHistoriesResponseType>(handler, {
      auth: testUser,
      body: {
        appId: nonExistentAppId
      },
      query: {
        offset: 0,
        pageSize: 10
      }
    });

    expect(res.code).toBe(500);
    expect(res.error).toBeDefined();
  });

  it('should fail when appId is missing', async () => {
    const res = await Call<GetHistoriesBodyType, any, GetHistoriesResponseType>(handler, {
      auth: testUser,
      body: {},
      query: {
        offset: 0,
        pageSize: 10
      }
    });

    expect(res.code).toBe(500);
    expect(res.error).toBeDefined();
  });

  it('should include all required fields in response', async () => {
    const res = await Call<GetHistoriesBodyType, any, GetHistoriesResponseType>(handler, {
      auth: testUser,
      body: {
        appId
      },
      query: {
        offset: 0,
        pageSize: 10
      }
    });

    expect(res.code).toBe(200);

    const firstChat = res.data.list[0];
    expect(firstChat).toHaveProperty('chatId');
    expect(firstChat).toHaveProperty('updateTime');
    expect(firstChat).toHaveProperty('appId');
    expect(firstChat).toHaveProperty('title');
    expect(firstChat.appId).toBe(appId);
  });

  it('should order by top and updateTime', async () => {
    // Update one chat to be newer
    await new Promise((resolve) => setTimeout(resolve, 10));
    await MongoChat.updateOne({ appId, chatId: chatIds[2] }, { updateTime: new Date() });

    const res = await Call<GetHistoriesBodyType, any, GetHistoriesResponseType>(handler, {
      auth: testUser,
      body: {
        appId
      },
      query: {
        offset: 0,
        pageSize: 10
      }
    });

    expect(res.code).toBe(200);

    // First should be the top chat
    expect(res.data.list[0].chatId).toBe(chatIds[0]);

    // Second should be the most recently updated non-top chat
    expect(res.data.list[1].chatId).toBe(chatIds[2]);
  });

  it('should fail when appId format is invalid', async () => {
    const invalidAppId = 'invalid-app-id'; // Not a valid ObjectId format

    const res = await Call<GetHistoriesBodyType, any, GetHistoriesResponseType>(handler, {
      auth: testUser,
      body: {
        appId: invalidAppId
      },
      query: {
        offset: 0,
        pageSize: 10
      }
    });

    expect(res.code).toBe(500);
    expect(res.error).toBeDefined();
  });

  it('should fail when appId is empty string', async () => {
    const res = await Call<GetHistoriesBodyType, any, GetHistoriesResponseType>(handler, {
      auth: testUser,
      body: {
        appId: ''
      },
      query: {
        offset: 0,
        pageSize: 10
      }
    });

    expect(res.code).toBe(500);
    expect(res.error).toBeDefined();
  });

  it.each([false, true])('lists Skill histories (mixed=%s)', async (mixedTargets) => {
    const skill = await MongoAgentSkills.create({
      name: 'History Skill',
      source: AgentSkillSourceEnum.personal,
      teamId: testUser.teamId,
      tmbId: testUser.tmbId
    });
    const skillId = String(skill._id);
    const debugChatId = getNanoid();
    const onlineChatId = getNanoid();
    const legacyChatId = getNanoid();

    await Promise.all([
      MongoChat.create({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        sourceType: ChatSourceTypeEnum.skillEdit,
        appId: skillId,
        chatId: debugChatId,
        source: ChatSourceEnum.test,
        title: 'Skill Debug Session'
      }),
      MongoChat.create({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        sourceType: ChatSourceTypeEnum.skillEdit,
        appId: skillId,
        chatId: onlineChatId,
        source: ChatSourceEnum.online,
        title: 'Skill Online Session'
      }),
      MongoChat.create({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        sourceType: ChatSourceTypeEnum.skillEdit,
        appId: skillId,
        chatId: legacyChatId,
        source: ChatSourceEnum.test,
        title: 'Legacy Skill Debug Session'
      })
    ]);
    await MongoChat.updateOne(
      { appId: skillId, chatId: legacyChatId },
      { $unset: { sourceType: '' } }
    );

    const res = await Call<unknown, unknown, GetHistoriesResponseType>(handler, {
      auth: testUser,
      body: {
        ...(mixedTargets ? { appId, sourceType: ChatSourceTypeEnum.workflowBuilder } : {}),
        skillId,
        source: ChatSourceEnum.test
      },
      query: {
        offset: 0,
        pageSize: 10
      }
    });

    expect(res.code).toBe(200);
    expect(res.data.total).toBe(1);
    expect(res.data.list).toHaveLength(1);
    expect(res.data.list[0]).toMatchObject({
      chatId: debugChatId,
      skillId,
      title: 'Skill Debug Session'
    });
    expect(res.data.list[0]).not.toHaveProperty('appId');
    expect(res.data.list.find((item) => item.chatId === onlineChatId)).toBeUndefined();
    expect(res.data.list.find((item) => item.chatId === legacyChatId)).toBeUndefined();
  });
});
