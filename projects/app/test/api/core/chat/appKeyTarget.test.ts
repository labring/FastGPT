import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { PerResourceTypeEnum, ReadRoleVal } from '@fastgpt/global/support/permission/constant';
import { insertAppDocs } from '@test/utils/appFixture';
import { findOneChatDoc, insertChatDocs } from '@test/utils/chatFixture';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { ChatSourceTypeEnum, ChatSourceEnum } from '@fastgpt/global/core/chat/constants';
import { getFakeUsers } from '@test/datas/users';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { Call } from '@test/utils/request';
import getHistories from '@/pages/api/core/chat/history/getHistories';
import updateHistory from '@/pages/api/core/chat/history/updateHistory';
import clearHistories from '@/pages/api/core/chat/history/clearHistories';
import batchDelete from '@/pages/api/core/chat/history/batchDelete';
import searchLogs from '@/pages/api/core/app/logs/search';
import getLogUsers from '@/pages/api/core/app/logs/getUsers';
import exportLogs from '@/pages/api/core/app/logs/exportLogs';
import listLogs from '@/pages/api/core/app/logs/list';
import sandboxUpload from '@/pages/api/core/ai/sandbox/upload';
import { authChatCompletionHeaderRequest } from '@/service/support/permission/auth/chatCompletion';

const getSandboxClient = vi.hoisted(() => vi.fn());

// 此文件保留真实凭证、应用及会话鉴权和 Mongo 查询，只隔离本轮无关的 Redis/OpenSandbox 运行状态。
vi.unmock('@fastgpt/service/support/permission/auth/common');
vi.mock('@fastgpt/service/core/chat/generationLease', () => ({
  getChatGenerationStatuses: vi.fn(async () => new Map())
}));
vi.mock('@fastgpt/service/core/ai/sandbox/application/availability', () => ({
  resolveAppSandboxAvailability: vi.fn(async () => ({ available: true })),
  assertSandboxAvailable: vi.fn(async () => undefined)
}));
vi.mock('@fastgpt/service/core/ai/sandbox/application/quota', () => ({
  assertDockerSandboxWorkspaceWritable: vi.fn(async () => undefined),
  rethrowSandboxDiskQuotaExceededError: vi.fn((err: unknown) => {
    throw err;
  })
}));
vi.mock('@fastgpt/service/core/ai/sandbox/application/diskCheck', () => ({
  enqueueSandboxDiskCheck: vi.fn()
}));
vi.mock('@fastgpt/service/core/ai/sandbox/application/runtime/client', () => ({
  getSandboxClient
}));

const origSandboxEnabled = getTestInstanceConfig().subservice.agentSandbox.enabled;

let appId: string;
let otherAppId: string;
const headers = { authorization: 'Bearer app-target-fixture-key' };
let owner: Awaited<ReturnType<typeof getFakeUsers>>['owner'];
let user: Awaited<ReturnType<typeof getFakeUsers>>['members'][number];

const grantReadAccess = async () => {
  await injectRepo(ResourcePermissionRepoToken).upsertCollaborator({
    teamId: owner.teamId,
    resourceType: PerResourceTypeEnum.app,
    resourceId: appId,
    collaborator: { tmbId: user.tmbId },
    permission: ReadRoleVal
  });
};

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
  await openApiRepo.create({
    data: {
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      type: ApiKeyTypeEnum.personal,
      apiKey: 'personal-owner-fixture-key'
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

afterEach(() => {
  getTestInstanceConfig().subservice.agentSandbox.enabled = origSandboxEnabled;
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
  });

  it('denies application logs even when the key supplies an explicit appId', async () => {
    const body = { appId, dateStart: '2026-01-01', dateEnd: '2026-01-02' };
    for (const handler of [listLogs, searchLogs, getLogUsers]) {
      expect((await Call(handler, { headers, body })).error).toBe(AppErrEnum.unAuthApp);
    }
    const exported = await Call(exportLogs, {
      headers,
      body: { ...body, title: 'logs', sourcesMap: {}, logKeys: [] }
    });
    expect(exported.error).toBe(AppErrEnum.unAuthApp);
  });

  it('keeps log access for an authorized personal key', async () => {
    const logs = await Call(listLogs, {
      headers: { authorization: 'Bearer personal-owner-fixture-key' },
      body: {
        appId,
        dateStart: new Date(Date.now() - 3600000).toISOString(),
        dateEnd: new Date(Date.now() + 3600000).toISOString()
      }
    });
    expect(logs.error).toBeUndefined();
    expect(logs.data.list.map((chat: { chatId: string }) => chat.chatId).sort()).toEqual([
      'bound-api',
      'bound-online'
    ]);
  });

  it('allows cross-UID batch deletion only in the bound app without granting it to read-only members', async () => {
    await grantReadAccess();
    await insertChatDocs([
      {
        appId,
        chatId: 'second-api',
        outLinkUid: 'customer-43',
        source: ChatSourceEnum.api,
        teamId: owner.teamId,
        tmbId: user.tmbId,
        sourceType: ChatSourceTypeEnum.app,
        title: 'second-api'
      }
    ]);
    const chatIds = ['bound-api', 'second-api'];
    const denied = await Call(batchDelete, {
      headers: { authorization: 'Bearer personal-target-fixture-key' },
      body: { appId, chatIds }
    });
    expect(denied.error).toBe(AppErrEnum.unAuthApp);
    expect(await findOneChatDoc({ appId, chatId: 'second-api' })).toBeTruthy();
    const deleted = await Call(batchDelete, {
      headers,
      body: { appId: otherAppId, chatIds: [...chatIds, 'other-api'] }
    });
    expect(deleted.error).toBeUndefined();
    for (const chatId of chatIds) {
      expect(await findOneChatDoc({ appId, chatId })).toBeNull();
    }
    expect(await findOneChatDoc({ appId: otherAppId, chatId: 'other-api' })).toBeTruthy();
  });

  it('only accepts customUid with an app key, even for a personal key owned by the app owner', async () => {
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

  it('uses the binding for completions and history requests even with a conflicting appId or SDK suffix', async () => {
    for (const authorization of [headers.authorization, `${headers.authorization}-${otherAppId}`]) {
      const { req } = createNextHttpContext({ headers: { authorization } });
      const auth = await authChatCompletionHeaderRequest({ req, appId: otherAppId });
      expect(String(auth.app._id)).toBe(appId);
    }
    const list = await Call(getHistories, { headers, body: { appId: otherAppId } });
    expect(list.error).toBeUndefined();
    expect(list.data.list.map((chat: { chatId: string }) => chat.chatId)).toEqual(['bound-api']);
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

  it('allows bound-session sandbox upload for app API keys while blocking read-only personal keys', async () => {
    getTestInstanceConfig().subservice.agentSandbox.enabled = true;
    getSandboxClient.mockReset().mockResolvedValue({
      opensandbox: {
        sandboxId: 'sandbox-1',
        sourceType: ChatSourceTypeEnum.app,
        createDirectories: vi.fn(async () => undefined),
        writeFiles: vi.fn(async ([entry]) => [{ path: entry.path, bytesWritten: 5, error: null }])
      },
      getEventContext: () => ({}),
      runWithRecovery: async (fn: () => Promise<unknown>) => fn(),
      resolveRuntimePath: (path: string) => `/workspace/sessions/${path}`
    });

    const uploadFile = async (
      reqHeaders: Record<string, string>,
      query: Record<string, string | undefined>
    ) => {
      const { req, res } = createNextHttpContext({
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': '5',
          ...reqHeaders
        },
        query
      });
      req.push(Buffer.from('hello'));
      req.push(null);
      return sandboxUpload(req, res);
    };

    // 1. 无写 ACL 的应用 Key 可上传到绑定会话，且传冲突 otherAppId 时仍锁死 boundAppId。
    for (const query of [
      { chatId: 'bound-api', customUid: 'customer-42', path: 'test.txt' },
      { appId: otherAppId, chatId: 'other-api', path: 'test.txt' }
    ]) {
      await expect(uploadFile(headers, query)).resolves.toMatchObject({
        code: 200,
        data: { path: 'test.txt', bytesWritten: 5 }
      });
      expect(getSandboxClient).toHaveBeenLastCalledWith(
        expect.objectContaining({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatId: query.chatId
        })
      );
    }

    // 2. 授予 ReadRoleVal 的个人 Key 对本人会话发起上传，越过 ReadPermissionVal 后被 !canWrite 拦截。
    await grantReadAccess();
    await insertChatDocs([
      {
        appId,
        chatId: 'member-readonly-api',
        teamId: owner.teamId,
        tmbId: user.tmbId,
        sourceType: ChatSourceTypeEnum.app,
        source: ChatSourceEnum.api,
        publishSource: { type: ChatSourceEnum.api },
        title: 'member-readonly-api'
      }
    ]);
    getSandboxClient.mockClear();
    await expect(
      uploadFile(
        { authorization: 'Bearer personal-target-fixture-key' },
        { appId, chatId: 'member-readonly-api', path: 'test.txt' }
      )
    ).resolves.toMatchObject({ error: AppErrEnum.unAuthApp });
    expect(getSandboxClient).not.toHaveBeenCalled();
  });
});
