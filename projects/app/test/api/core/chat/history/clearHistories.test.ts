import handler from '@/pages/api/core/chat/history/clearHistories';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { ChatSourceEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { findChatDocs, findOneChatDoc, insertChatDoc } from '@test/utils/chatFixture';
import { workflowCheckpointService } from '@fastgpt/service/core/workflow/checkpoint/service';
import { getUser } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { describe, expect, it, beforeEach } from 'vitest';
import { insertResourcePermissionDoc } from '@test/utils/resourcePermissionFixture';
import { AppReadChatLogPerVal } from '@fastgpt/global/support/permission/app/constant';
import { AuthUserTypeEnum, PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';

describe('clearHistories api test', () => {
  let testUser: Awaited<ReturnType<typeof getUser>>;
  let appId: string;
  let chatIds: string[];

  const seedActiveCheckpoint = (targetChatId: string, teamId = testUser.teamId) =>
    workflowCheckpointService.saveSuspendedCheckpoint({
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId: targetChatId,
      aiChatItemDataId: getNanoid(),
      scopes: {},
      pendingInterrupts: [
        {
          interruptId: getNanoid(),
          scopePath: 'root/select_1',
          continuationMode: 'submit',
          priority: 1,
          rootEntryNodeId: 'select_1',
          sourceNodeId: 'select_1',
          prompt: {
            type: 'userSelect',
            params: { description: 'Pick', userSelectOptions: [{ key: 'a', value: 'A' }] }
          }
        }
      ]
    });

  beforeEach(async () => {
    testUser = await getUser('test-user-clear-histories');

    const app = await MongoApp.create({
      name: 'Test App',
      type: AppTypeEnum.simple,
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      modules: []
    });
    appId = String(app._id);
    await insertResourcePermissionDoc({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      resourceId: appId,
      permission: AppReadChatLogPerVal,
      resourceType: PerResourceTypeEnum.app
    });

    chatIds = [getNanoid(), getNanoid(), getNanoid()];
    await Promise.all(
      chatIds.map((chatId) =>
        insertChatDoc({
          teamId: testUser.teamId,
          tmbId: testUser.tmbId,
          sourceType: ChatSourceTypeEnum.app,
          appId,
          chatId,
          source: ChatSourceEnum.online
        })
      )
    );
  });

  it('should clear only the current user chats and their active checkpoints with token auth', async () => {
    const otherUser = await getUser('other-user-clear-histories');
    const otherChatId = getNanoid();

    await Promise.all([
      insertChatDoc({
        teamId: otherUser.teamId,
        tmbId: otherUser.tmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId: otherChatId,
        source: ChatSourceEnum.online
      }),
      seedActiveCheckpoint(chatIds[0]),
      seedActiveCheckpoint(otherChatId, otherUser.teamId)
    ]);

    const res = await Call<any, any, any>(handler, { auth: testUser, query: { appId } });
    expect(res.code).toBe(200);
    expect(res.error).toBeUndefined();

    const [userChats, otherChat, clearedCkpt, otherCkpt] = await Promise.all([
      findChatDocs({ appId, chatId: { $in: chatIds } }, { projection: { deleteTime: 1 } }),
      findOneChatDoc({ appId, chatId: otherChatId }, { projection: { deleteTime: 1 } }),
      workflowCheckpointService.findActiveByChat({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: chatIds[0]
      }),
      workflowCheckpointService.findActiveByChat({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: otherChatId
      })
    ]);

    expect(userChats).toHaveLength(chatIds.length);
    userChats.forEach((chat) => expect(chat.deleteTime).toBeInstanceOf(Date));
    expect(clearedCkpt).toBeNull();
    expect(otherChat?.deleteTime).toBeNull();
    expect(otherCkpt).not.toBeNull();
  });

  it('should filter by source when clearing API chats and only clean matched checkpoints', async () => {
    const apiChatId = getNanoid();
    await Promise.all([
      insertChatDoc({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId: apiChatId,
        source: ChatSourceEnum.api
      }),
      seedActiveCheckpoint(apiChatId),
      seedActiveCheckpoint(chatIds[0])
    ]);

    const res = await Call<any, any, any>(handler, {
      auth: { ...testUser, authType: AuthUserTypeEnum.apikey },
      query: { appId }
    });
    expect(res.code).toBe(200);

    const [apiChat, onlineChats, apiCkpt, onlineCkpt] = await Promise.all([
      findOneChatDoc({ appId, chatId: apiChatId }, { projection: { deleteTime: 1 } }),
      findChatDocs({ appId, chatId: { $in: chatIds } }, { projection: { deleteTime: 1 } }),
      workflowCheckpointService.findActiveByChat({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: apiChatId
      }),
      workflowCheckpointService.findActiveByChat({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: chatIds[0]
      })
    ]);

    expect(apiChat?.deleteTime).toBeInstanceOf(Date);
    expect(apiCkpt).toBeNull();
    onlineChats.forEach((chat) => expect(chat.deleteTime).toBeNull());
    expect(onlineCkpt).not.toBeNull();
  });

  it('should reject missing appId or unauthorized user without deleting checkpoints', async () => {
    await seedActiveCheckpoint(chatIds[0]);
    const unauthorizedUser = await getUser('unauthorized-user-clear-histories');

    const [missingRes, unauthRes] = await Promise.all([
      Call<any, any, any>(handler, { auth: testUser, query: {} }),
      Call<any, any, any>(handler, { auth: unauthorizedUser, query: { appId } })
    ]);
    expect(missingRes.code).toBe(500);
    expect(missingRes.error).toBeDefined();
    expect(unauthRes.code).toBe(500);
    expect(unauthRes.error).toBeDefined();
    expect(
      await workflowCheckpointService.findActiveByChat({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: chatIds[0]
      })
    ).not.toBeNull();
  });

  it('should succeed even when there are no chats to clear', async () => {
    const newApp = await MongoApp.create({
      name: 'Empty App',
      type: AppTypeEnum.simple,
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      modules: []
    });

    const res = await Call<any, any, any>(handler, {
      auth: testUser,
      query: { appId: String(newApp._id) }
    });
    expect(res.code).toBe(200);
    expect(res.error).toBeUndefined();
  });

  it('should soft delete visible legacy chat with empty chatId without breaking checkpoint cleanup', async () => {
    const legacyEmptyApp = await MongoApp.create({
      name: 'Legacy Empty ChatId App',
      type: AppTypeEnum.simple,
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      modules: []
    });
    const legacyEmptyAppId = String(legacyEmptyApp._id);
    const otherUser = await getUser('other-user-empty-chat-id');
    const otherUserChatId = getNanoid();

    await Promise.all([
      insertChatDoc({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        appId: legacyEmptyAppId,
        chatId: '',
        source: ChatSourceEnum.online
      }),
      insertChatDoc({
        teamId: otherUser.teamId,
        tmbId: otherUser.tmbId,
        appId: legacyEmptyAppId,
        chatId: otherUserChatId,
        source: ChatSourceEnum.online
      })
    ]);

    const historyScope = {
      sourceType: ChatSourceTypeEnum.app,
      sourceId: legacyEmptyAppId,
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      sources: [ChatSourceEnum.online]
    };
    const chatRepo = injectRepo(ChatRepoToken);
    const beforePage = await chatRepo.listHistoryPage({ scope: historyScope });
    expect(beforePage.total).toBe(1);
    expect(beforePage.list[0].chatId).toBe('');

    const res = await Call<any, any, any>(handler, {
      auth: testUser,
      query: { appId: legacyEmptyAppId }
    });
    expect(res.code).toBe(200);
    expect(res.error).toBeUndefined();

    const [deletedOwnChat, preservedOtherChat, afterPage] = await Promise.all([
      findOneChatDoc(
        { appId: legacyEmptyAppId, tmbId: testUser.tmbId, chatId: '' },
        { projection: { deleteTime: 1 } }
      ),
      findOneChatDoc(
        { appId: legacyEmptyAppId, tmbId: otherUser.tmbId, chatId: otherUserChatId },
        { projection: { deleteTime: 1 } }
      ),
      chatRepo.listHistoryPage({ scope: historyScope })
    ]);
    expect(deletedOwnChat?.deleteTime).toBeInstanceOf(Date);
    expect(preservedOtherChat?.deleteTime).toBeNull();
    expect(afterPage).toEqual({ list: [], total: 0 });
  });
});
