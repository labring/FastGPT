import { beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { ReadPermissionVal, WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { insertAppDocs } from '@test/utils/appFixture';
import { findOneChatDoc, insertChatDocs } from '@test/utils/chatFixture';
import { ChatSourceTypeEnum, ChatSourceEnum } from '@fastgpt/global/core/chat/constants';
import { getFakeUsers } from '@test/datas/users';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { Call } from '@test/utils/request';
import getHistories from '@/pages/api/core/chat/history/getHistories';
import updateHistory from '@/pages/api/core/chat/history/updateHistory';
import clearHistories from '@/pages/api/core/chat/history/clearHistories';
import listLogs from '@/pages/api/core/app/logs/list';
import sandboxUpload from '@/pages/api/core/ai/sandbox/upload';
import sandboxExtractZip from '@/pages/api/core/ai/sandbox/extractZip';
import { authSandboxSession } from '@/service/core/sandbox/auth';
import { authChatCompletionHeaderRequest } from '@/service/support/permission/auth/chatCompletion';

// 此文件保留真实凭证、应用及会话鉴权和 Mongo 查询，只隔离本轮无关的 Redis 运行状态。
vi.unmock('@fastgpt/service/support/permission/auth/common');
vi.mock('@fastgpt/service/core/chat/generationLease', () => ({
  getChatGenerationStatuses: vi.fn(async () => new Map())
}));

let appId: string;
let otherAppId: string;
const headers = { authorization: 'Bearer app-target-fixture-key' };
let owner: Awaited<ReturnType<typeof getFakeUsers>>['owner'];
let user: Awaited<ReturnType<typeof getFakeUsers>>['members'][number];

beforeEach(async () => {
  const fakeUsers = await getFakeUsers(1);
  owner = fakeUsers.owner;
  user = fakeUsers.members[0];
  const apps = await insertAppDocs(
    ['bound', 'other'].map((name) => ({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      name,
      type: 'simple'
    }))
  );
  [appId, otherAppId] = apps.map((app) => String(app._id));
  const openApiRepo = injectRepo(OpenApiRepoToken);
  const key = await openApiRepo.create({
    data: {
      teamId: user.teamId,
      tmbId: user.tmbId,
      type: ApiKeyTypeEnum.app,
      appId,
      apiKey: 'app-target-fixture-key'
    }
  });
  await openApiRepo.create({
    data: {
      teamId: user.teamId,
      tmbId: user.tmbId,
      type: ApiKeyTypeEnum.personal,
      apiKey: 'personal-target-fixture-key'
    }
  });
  await insertChatDocs(
    [
      {
        appId,
        chatId: 'bound-api',
        source: ChatSourceEnum.api,
        publishSource: { type: ChatSourceEnum.api, id: String(key._id) }
      },
      {
        appId,
        chatId: 'bound-online',
        source: ChatSourceEnum.online,
        publishSource: { type: ChatSourceEnum.online }
      },
      {
        appId: otherAppId,
        chatId: 'other-api',
        source: ChatSourceEnum.api,
        publishSource: { type: ChatSourceEnum.api }
      }
    ].map((chat) => ({
      ...chat,
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      sourceType: ChatSourceTypeEnum.app,
      title: chat.chatId,
      createTime: new Date(),
      updateTime: new Date()
    }))
  );
});

describe('app API key implicit targets through real request handlers', () => {
  it('reads and updates the bound application across authors without granting the creator ACL', async () => {
    const list = await Call(getHistories, { headers, body: {} });
    expect(list.error).toBeUndefined();
    expect(list.data.list.map((chat: { chatId: string }) => chat.chatId)).toEqual(['bound-api']);
    const update = await Call(updateHistory, {
      headers,
      body: { chatId: 'bound-api', customTitle: 'renamed' }
    });
    expect(update.error).toBeUndefined();
    expect((await findOneChatDoc({ appId, chatId: 'bound-api' }))?.customTitle).toBe('renamed');
    const dates = {
      dateStart: new Date(Date.now() - 3600000).toISOString(),
      dateEnd: new Date(Date.now() + 3600000).toISOString()
    };
    const logs = await Call(listLogs, { headers, body: dates });
    expect(logs.error).toBeUndefined();
    expect(logs.data.list.map((chat: { chatId: string }) => chat.chatId).sort()).toEqual([
      'bound-api',
      'bound-online'
    ]);
  });

  it('rejects non-App targets and implicit personal/session targets', async () => {
    for (const body of [
      { skillId: otherAppId },
      { sourceType: ChatSourceTypeEnum.workflowBuilder },
      { source: ChatSourceEnum.api },
      { source: ChatSourceEnum.online }
    ]) {
      const result = await Call(getHistories, { headers, body });
      expect(result.error).toBeDefined();
    }
    for (const cert of [
      { headers: { authorization: 'Bearer personal-target-fixture-key' } },
      { auth: user }
    ]) {
      const result = await Call(getHistories, { ...cert, body: {} });
      expect(result.error).toBeDefined();
    }
  });

  it('uses the binding for completions, history and log requests even with a conflicting appId or SDK suffix', async () => {
    for (const authorization of [headers.authorization, `${headers.authorization}-${otherAppId}`]) {
      const auth = await authChatCompletionHeaderRequest({
        req: { headers: { authorization } } as any,
        appId: otherAppId
      });
      expect(String(auth.app._id)).toBe(appId);
    }
    const list = await Call(getHistories, { headers, body: { appId: otherAppId } });
    expect(list.error).toBeUndefined();
    expect(list.data.list.map((chat: { chatId: string }) => chat.chatId)).toEqual(['bound-api']);
    const logs = await Call(listLogs, {
      headers,
      body: {
        appId: otherAppId,
        dateStart: new Date(Date.now() - 3600000).toISOString(),
        dateEnd: new Date(Date.now() + 3600000).toISOString()
      }
    });
    expect(logs.error).toBeUndefined();
    expect(logs.data.list.map((chat: { chatId: string }) => chat.chatId).sort()).toEqual([
      'bound-api',
      'bound-online'
    ]);
    const change = await Call(updateHistory, {
      headers,
      body: { appId: otherAppId, chatId: 'other-api', customTitle: 'forbidden' }
    });
    expect(change.error).toBeUndefined();
    expect(
      (await findOneChatDoc({ appId: otherAppId, chatId: 'other-api' }))?.customTitle
    ).toBeUndefined();
  });

  it('fixes the list to API source even when the explicit-appId branch supplies another source', async () => {
    const list = await Call(getHistories, {
      headers,
      body: { appId: otherAppId, source: ChatSourceEnum.online }
    });
    expect(list.error).toBeUndefined();
    expect(list.data.total).toBe(1);
    expect(list.data.list.map((chat: { chatId: string }) => chat.chatId)).toEqual(['bound-api']);

    // 固定列表筛选不缩小按 ID 管理会话的既有权限。
    const update = await Call(updateHistory, {
      headers,
      body: { chatId: 'bound-online', customTitle: 'managed by app key' }
    });
    expect(update.error).toBeUndefined();
    expect((await findOneChatDoc({ appId, chatId: 'bound-online' }))?.customTitle).toBe(
      'managed by app key'
    );
  });

  it('clears only API conversations in the bound application when the request omits appId', async () => {
    const result = await Call(clearHistories, { headers, query: {} });
    expect(result.error).toBeUndefined();
    expect(
      (await findOneChatDoc({ appId, chatId: 'bound-api' }, { projection: { deleteTime: 1 } }))
        ?.deleteTime
    ).toBeTruthy();
    expect(
      (await findOneChatDoc({ appId, chatId: 'bound-online' }, { projection: { deleteTime: 1 } }))
        ?.deleteTime
    ).toBeFalsy();
    expect(
      (
        await findOneChatDoc(
          { appId: otherAppId, chatId: 'other-api' },
          { projection: { deleteTime: 1 } }
        )
      )?.deleteTime
    ).toBeFalsy();
  });

  it('allows read sandbox auth but rejects write sandbox auth and write APIs for app API keys', async () => {
    const openApiRepo = injectRepo(OpenApiRepoToken);
    const ownerAppKey = await openApiRepo.create({
      data: {
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        type: ApiKeyTypeEnum.app,
        appId,
        apiKey: 'owner-app-target-fixture-key'
      }
    });
    await openApiRepo.create({
      data: {
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        type: ApiKeyTypeEnum.personal,
        apiKey: 'owner-personal-target-fixture-key'
      }
    });
    await insertChatDocs([
      {
        appId,
        chatId: 'bound-owner-api',
        teamId: owner.teamId,
        tmbId: owner.tmbId,
        sourceType: ChatSourceTypeEnum.app,
        source: ChatSourceEnum.api,
        publishSource: { type: ChatSourceEnum.api, id: String(ownerAppKey._id) },
        title: 'bound-owner-api',
        createTime: new Date(),
        updateTime: new Date()
      }
    ]);

    // 正例对照：具备应用写权限的 Owner 个人 Key 可通过沙盒写鉴权。
    const ownerWriteAuth = await authSandboxSession({
      req: createNextHttpContext({
        headers: { authorization: 'Bearer owner-personal-target-fixture-key' }
      }).req,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId: 'bound-api',
      per: WritePermissionVal
    });
    expect(ownerWriteAuth.sourceId).toBe(appId);

    // 无论单应用 API Key 创建人是普通成员还是应用 Owner，沙盒读鉴权放行，写鉴权与写接口均以 unAuthApp 拦截。
    for (const { keyHeaders, chatId } of [
      { keyHeaders: headers, chatId: 'bound-api' },
      {
        keyHeaders: { authorization: 'Bearer owner-app-target-fixture-key' },
        chatId: 'bound-owner-api'
      }
    ]) {
      const readAuth = await authSandboxSession({
        req: createNextHttpContext({ headers: keyHeaders }).req,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId,
        per: ReadPermissionVal
      });
      expect(readAuth.sourceType).toBe(ChatSourceTypeEnum.app);
      expect(readAuth.sourceId).toBe(appId);

      await expect(
        authSandboxSession({
          req: createNextHttpContext({ headers: keyHeaders }).req,
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatId,
          per: WritePermissionVal
        })
      ).rejects.toBe(AppErrEnum.unAuthApp);

      const uploadRes = await Call(sandboxUpload, {
        headers: keyHeaders,
        query: { appId, chatId, path: 'test.txt' }
      });
      expect(uploadRes.error).toBe(AppErrEnum.unAuthApp);

      const extractRes = await Call(sandboxExtractZip, {
        headers: keyHeaders,
        body: { appId, chatId, path: 'archive.zip' }
      });
      expect(extractRes.error).toBe(AppErrEnum.unAuthApp);
    }
  });
});
