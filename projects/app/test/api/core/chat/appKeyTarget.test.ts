import { beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { insertAppDocs } from '@test/utils/appFixture';
import { findOneChatDoc, insertChatDocs } from '@test/utils/chatFixture';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { ChatSourceTypeEnum, ChatSourceEnum } from '@fastgpt/global/core/chat/constants';
import { getFakeUsers } from '@test/datas/users';
import { Call } from '@test/utils/request';
import getHistories from '@/pages/api/core/chat/history/getHistories';
import updateHistory from '@/pages/api/core/chat/history/updateHistory';
import clearHistories from '@/pages/api/core/chat/history/clearHistories';
import listLogs from '@/pages/api/core/app/logs/list';
import { authChatCompletionHeaderRequest } from '@/service/support/permission/auth/chatCompletion';

// 此文件保留真实凭证、应用及会话鉴权和 Mongo 查询，只隔离本轮无关的 Redis 运行状态。
vi.unmock('@fastgpt/service/support/permission/auth/common');
vi.mock('@fastgpt/service/core/chat/generationLease', () => ({
  getChatGenerationStatuses: vi.fn(async () => new Map())
}));

let appId: string;
let otherAppId: string;
const headers = { authorization: 'Bearer app-target-fixture-key' };
let user: Awaited<ReturnType<typeof getFakeUsers>>['members'][number];

beforeEach(async () => {
  const { owner, members } = await getFakeUsers(1);
  user = members[0];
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
        outLinkUid: 'customer-42',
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

  it('only accepts customUid with an app key, even for a personal key owned by the app owner', async () => {
    const chat = await findOneChatDoc({ appId, chatId: 'bound-api' });
    await injectRepo(OpenApiRepoToken).create({
      data: {
        teamId: user.teamId,
        tmbId: String(chat!.tmbId),
        type: ApiKeyTypeEnum.personal,
        apiKey: 'personal-owner-fixture-key'
      }
    });
    const personal = { authorization: 'Bearer personal-owner-fixture-key' };
    const target = { appId, customUid: 'customer-42' };
    const expectedError = {
      message: ChatErrEnum.unAuthChat,
      displayMessage: 'common:code_error.chat_error.personal_key_custom_uid'
    };
    const { req } = createNextHttpContext({
      headers: { authorization: `${personal.authorization}-${appId}` }
    });
    await expect(authChatCompletionHeaderRequest({ req })).resolves.toMatchObject({
      apiKeyType: ApiKeyTypeEnum.personal
    });
    await expect(
      authChatCompletionHeaderRequest({ req, customUid: target.customUid })
    ).rejects.toMatchObject(expectedError);
    const list = await Call(getHistories, { headers, body: target });
    expect(list.data.list.map((row: { chatId: string }) => row.chatId)).toEqual(['bound-api']);
    const own = await Call(getHistories, { headers: personal, body: { appId } });
    expect(own.error).toBeUndefined();
    const denied = await Call(getHistories, { headers: personal, body: target });
    expect(denied.error).toMatchObject(expectedError);
    const clear = await Call(clearHistories, { headers: personal, query: target });
    expect(clear.error).toMatchObject(expectedError);
    expect(
      (await findOneChatDoc({ appId, chatId: 'bound-api' }, { projection: { deleteTime: 1 } }))
        ?.deleteTime
    ).toBeFalsy();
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
      const { req } = createNextHttpContext({ headers: { authorization } });
      const auth = await authChatCompletionHeaderRequest({ req, appId: otherAppId });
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
});
