import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import {
  PerResourceTypeEnum,
  ReadRoleVal,
  WriteRoleVal
} from '@fastgpt/global/support/permission/constant';
import { ApiRequestInputParseError } from '@fastgpt/service/common/zod/requestParseError';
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
import listLogs from '@/pages/api/core/app/logs/list';
import sandboxUpload from '@/pages/api/core/ai/sandbox/upload';
import sandboxExtractZip from '@/pages/api/core/ai/sandbox/extractZip';
import sandboxGetTicket from '@/pages/api/core/ai/sandbox/getTicket';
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
const origProxySecret = getTestInstanceConfig().subservice.agentSandbox.proxy.secret;
const origProxyWsUrl = getTestInstanceConfig().subservice.agentSandbox.proxy.wsUrl;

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
  getTestInstanceConfig().subservice.agentSandbox.proxy.secret = origProxySecret;
  getTestInstanceConfig().subservice.agentSandbox.proxy.wsUrl = origProxyWsUrl;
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

  it('rejects sandbox writes for app API keys and read-only personal keys while keeping sandbox reads and writable personal keys working', async () => {
    getTestInstanceConfig().subservice.agentSandbox.enabled = true;
    getTestInstanceConfig().subservice.agentSandbox.proxy.secret =
      'proxy-secret-at-least-32-characters';
    getTestInstanceConfig().subservice.agentSandbox.proxy.wsUrl = 'wss://sandbox-proxy.example.com';
    getSandboxClient.mockReset().mockResolvedValue({
      opensandbox: {
        sandboxId: 'sandbox-1',
        sourceType: ChatSourceTypeEnum.app,
        createDirectories: vi.fn(async () => undefined),
        writeFiles: vi.fn(async ([entry]) => [{ path: entry.path, bytesWritten: 5, error: null }])
      },
      getRuntimePaths: () => ({
        workspaceRoot: '/workspace',
        sessionWorkDirectory: '/workspace/sessions/bound-api'
      }),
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

    // 1. 单应用 Key 调用 sandbox/upload 与 sandbox/extractZip：缺 appId 被 Schema 拒绝，显式传 appId 抛 unAuthApp 且不触达沙盒客户端。
    const implicitUpload = await uploadFile(headers, {
      chatId: 'bound-api',
      customUid: 'customer-42',
      path: 'test.txt'
    });
    expect(implicitUpload).toMatchObject({ code: 500 });
    expect(
      typeof implicitUpload === 'object' &&
        implicitUpload !== null &&
        'error' in implicitUpload &&
        implicitUpload.error instanceof ApiRequestInputParseError
    ).toBe(true);

    for (const query of [
      { appId, chatId: 'bound-api', path: 'test.txt' },
      { appId: otherAppId, chatId: 'bound-api', path: 'test.txt' }
    ]) {
      await expect(uploadFile(headers, query)).resolves.toMatchObject({
        error: AppErrEnum.unAuthApp
      });
    }

    const implicitExtract = await Call(sandboxExtractZip, {
      headers,
      body: { chatId: 'bound-api', path: 'demo.zip' }
    });
    expect(implicitExtract.error).toBeInstanceOf(ApiRequestInputParseError);

    const explicitExtract = await Call(sandboxExtractZip, {
      headers,
      body: { appId, chatId: 'bound-api', path: 'demo.zip' }
    });
    expect(explicitExtract.error).toBe(AppErrEnum.unAuthApp);

    const writeTicket = await Call(sandboxGetTicket, {
      headers,
      body: { chatId: 'bound-api', channel: 'fs', permission: 'write' }
    });
    expect(writeTicket.error).toBe(AppErrEnum.unAuthApp);
    expect(getSandboxClient).not.toHaveBeenCalled();

    // 2. 单应用 Key 调用沙盒只读接口（getTicket read，可省略 appId）需匹配对应 customUid；缺省 customUid 跨主体访问被拒绝。
    const mismatchedReadTicket = await Call(sandboxGetTicket, {
      headers,
      body: { chatId: 'bound-api', channel: 'fs', permission: 'read' }
    });
    expect(mismatchedReadTicket.error).toBe(ChatErrEnum.unAuthChat);
    expect(getSandboxClient).not.toHaveBeenCalled();

    const readTicket = await Call(sandboxGetTicket, {
      headers,
      body: { chatId: 'bound-api', customUid: 'customer-42', channel: 'fs', permission: 'read' }
    });
    expect(readTicket.error).toBeUndefined();
    expect(readTicket.data.wsUrl).toMatch(/^wss:\/\/sandbox-proxy\.example\.com\/fs\?ticket=/);
    expect(getSandboxClient).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: 'bound-api'
      })
    );

    // 3. 授予 ReadRoleVal 的个人 Key 对本人会话发起上传被拒绝；升级为 WriteRoleVal 后正常上传。
    await injectRepo(ResourcePermissionRepoToken).upsertCollaborator({
      teamId: owner.teamId,
      resourceType: PerResourceTypeEnum.app,
      resourceId: appId,
      collaborator: { tmbId: user.tmbId },
      permission: ReadRoleVal
    });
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

    await injectRepo(ResourcePermissionRepoToken).upsertCollaborator({
      teamId: owner.teamId,
      resourceType: PerResourceTypeEnum.app,
      resourceId: appId,
      collaborator: { tmbId: user.tmbId },
      permission: WriteRoleVal
    });
    // 即使携带具备写权限的个人 Key，混传已弃用的 outLinkAuthData 与内部目标也在参数层返回 400 且不触达沙盒。
    const writablePersonalHeaders = { authorization: 'Bearer personal-target-fixture-key' };
    const shareAuth = { shareId: 'share-1', outLinkUid: 'user-1' };
    for (const mixedTarget of [{ appId }, { skillId: appId }]) {
      const mixedUpload = await uploadFile(writablePersonalHeaders, {
        ...mixedTarget,
        chatId: 'member-readonly-api',
        path: 'test.txt',
        outLinkAuthData: JSON.stringify(shareAuth)
      });
      expect(
        typeof mixedUpload === 'object' &&
          mixedUpload !== null &&
          'error' in mixedUpload &&
          mixedUpload.error instanceof ApiRequestInputParseError
      ).toBe(true);

      const mixedExtract = await Call(sandboxExtractZip, {
        headers: writablePersonalHeaders,
        body: {
          ...mixedTarget,
          chatId: 'member-readonly-api',
          path: 'demo.zip',
          outLinkAuthData: shareAuth
        }
      });
      expect(mixedExtract.error).toBeInstanceOf(ApiRequestInputParseError);
    }
    expect(getSandboxClient).not.toHaveBeenCalled();

    await expect(
      uploadFile(writablePersonalHeaders, {
        appId,
        chatId: 'member-readonly-api',
        path: 'test.txt'
      })
    ).resolves.toMatchObject({
      code: 200,
      data: { path: 'test.txt', bytesWritten: 5 }
    });
    expect(getSandboxClient).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: 'member-readonly-api'
      })
    );
  });
});
