import { EventEmitter } from 'node:events';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatCheckpointRepoToken } from '@fastgpt/dal/db/repos/chatCheckpoint/repo';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import v1 from '@/pages/api/v1/chat/completions';
import v2 from '@/pages/api/v2/chat/completions';
import interruptSubmit from '@/pages/api/core/chat/interrupt/submit';
import * as completionsTransport from '@/service/core/workflow/completionsTransport';
import { buildTeamMemberNameSortKey } from '@fastgpt/service/support/user/team/sortKey';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { insertAppDoc } from '@test/utils/appFixture';
import { countChatDocs, findOneChatDoc, insertRawChatDocs } from '@test/utils/chatFixture';
import { Types } from '@fastgpt/service/common/mongo';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { Call } from '@test/utils/request';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { SANDBOX_USER_ID_CHAT_METADATA_KEY } from '@fastgpt/global/core/ai/sandbox/constants';
import { resolveAppSandboxUserId } from '@fastgpt/service/core/ai/sandbox/utils/id';
import { runOutlinkRuntime } from '@fastgpt/service/support/outLink/runtime/service';
import { dispatchWorkFlow } from '@fastgpt/service/core/workflow/dispatch';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { jsonRes, responseWrite, sseErrRes } from '@fastgpt/service/common/response';
import { ApiRequestInputParseError } from '@fastgpt/service/common/zod/requestParseError';
import { FASTGPT_REDIS_PREFIX, getRedisRuntime } from '@fastgpt/dal/redis/runtime';
import { getChatGenerationLeaseKey } from '@fastgpt/dal/redis/lease/chat/chatGenerationLease';
import { ChatRoleEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { CHAT_GENERATION_LEASE_RENEW_INTERVAL_MS } from '@fastgpt/service/core/chat/generationLease';
import {
  BullMQWorkflowRunTransport,
  setWorkflowRunTransportForTest
} from '@fastgpt/service/core/workflow/transport';
import { WORKFLOW_INTERRUPTED_I18N_MESSAGE } from '@fastgpt/service/core/workflow/transport/errors';
import { createApiI18n, translateApiMessage } from '@fastgpt/service/common/i18n/request';
import type { NodeHttpResponse } from '@fastgpt/service/types/http';
import { generatedLoaders } from '@fastgpt/web/i18n/resourceLoaders.generated';

const withApiI18n = createApiI18n(generatedLoaders);

vi.mock('@fastgpt/service/core/workflow/dispatch', () => ({ dispatchWorkFlow: vi.fn() }));
vi.mock('@fastgpt/service/common/api/frequencyLimit', () => ({
  LimitTypeEnum: { chat: 'chat' },
  teamFrequencyLimit: vi.fn(async () => true),
  assertTeamFrequencyLimit: vi.fn(async () => ({}))
}));

describe.each([
  ['v1', v1],
  ['v2', v2]
] as const)('%s completions identity', (_version, handler) => {
  let auth: any;
  let appId: string;
  let proxyId: string;
  beforeEach(async () => {
    vi.clearAllMocks();
    const userRepo = injectRepo(UserRepoToken);
    const user = await userRepo.create({
      data: { username: 'identity-owner', password: 'password' }
    });
    const team = await injectRepo(TeamRepoToken).create({
      data: { name: 'Identity team', ownerId: user._id }
    });
    const proxyUser = await userRepo.create({
      data: { username: 'identity-proxy', password: 'password' }
    });
    const [member, proxy] = await injectRepo(TeamMemberRepoToken).createMany({
      items: [
        {
          teamId: String(team._id),
          userId: String(user._id),
          name: 'Owner',
          nameSortKey: buildTeamMemberNameSortKey('Owner'),
          role: TeamMemberRoleEnum.owner,
          status: TeamMemberStatusEnum.active
        },
        {
          teamId: String(team._id),
          userId: String(proxyUser._id),
          name: 'Proxy',
          nameSortKey: buildTeamMemberNameSortKey('Proxy'),
          role: TeamMemberRoleEnum.owner,
          status: TeamMemberStatusEnum.active
        }
      ]
    });
    proxyId = proxy._id;
    const app = await insertAppDoc({
      teamId: team._id,
      tmbId: member._id,
      name: 'Identity app',
      type: AppTypeEnum.workflow,
      modules: [],
      edges: [],
      chatConfig: {}
    });
    appId = String(app._id);
    const key = await injectRepo(OpenApiRepoToken).create({
      data: {
        type: ApiKeyTypeEnum.personal,
        teamId: String(team._id),
        tmbId: String(member._id),
        apiKey: 'identity-test-key',
        name: 'Identity key'
      }
    });
    auth = {
      userId: String(user._id),
      teamId: String(team._id),
      tmbId: String(member._id),
      authType: 'apikey',
      apiKeyId: String(key._id),
      apiKeyType: ApiKeyTypeEnum.personal,
      apiKeyAuthProxy: true,
      isRoot: false
    };
    vi.mocked(dispatchWorkFlow).mockResolvedValue({
      flowUsages: [],
      assistantResponses: [{ type: 'text', text: { content: 'answer' } }],
      newVariables: {},
      durationSeconds: 1,
      flatNodeResponses: [],
      workflowRuntimeSummary: { errorCount: 0 }
    } as any);
  });

  it.each([
    { customUid: '', stream: false },
    { customUid: 'customer-42', stream: true }
  ])(
    'explains why personal keys cannot send customUid (stream=$stream)',
    async ({ customUid, stream }) => {
      const response = await vi.importActual<typeof import('@fastgpt/service/common/response')>(
        '@fastgpt/service/common/response'
      );
      const http = createNextHttpContext({ headers: { 'x-fastgpt-language': 'zh-CN' } });
      const expected = {
        statusText: ChatErrEnum.unAuthChat,
        message: '禁止个人 API Key 使用 customUid 参数，请使用应用 API Key。'
      };
      await withApiI18n(http, async () => {
        await Call(handler, {
          auth,
          body: {
            appId,
            chatId: 'denied',
            customUid,
            stream,
            messages: [{ role: 'user', content: 'hi' }]
          }
        });
        if (stream) {
          const [, error] = vi.mocked(sseErrRes).mock.calls[0];
          const frame = response.getSseErrorResponse(error, http.res);
          expect(JSON.parse(frame.data)).toMatchObject({ ...expected, httpStatus: 403 });
        } else {
          const [, props] = vi.mocked(jsonRes).mock.calls[0];
          response.jsonRes(http.res, props);
          expect(http.res.statusCode).toBe(403);
          expect(http.res.json).toHaveBeenCalledWith(expect.objectContaining(expected));
        }
      });
      expect(dispatchWorkFlow).not.toHaveBeenCalled();
      expect(await countChatDocs()).toBe(0);
    }
  );

  it.each([undefined, '', '0', 'customer-42'])(
    'runs and persists customUid=%j without changing authorizer',
    async (customUid) => {
      const key = await injectRepo(OpenApiRepoToken).create({
        data: {
          type: ApiKeyTypeEnum.app,
          teamId: auth.teamId,
          tmbId: auth.tmbId,
          appId,
          apiKey: 'identity-app-key'
        }
      });
      const result = await Call(handler, {
        auth: {
          ...auth,
          apiKeyType: ApiKeyTypeEnum.app,
          apiKeyId: String(key._id),
          apiKeyAuthProxy: false,
          boundAppId: appId
        },
        body: {
          chatId: 'identity-chat',
          customUid,
          messages: [{ role: 'user', content: 'hi' }]
        }
      });
      expect(result.code, String(result.error)).toBe(200);
      expect(jsonRes).not.toHaveBeenCalled();
      expect(sseErrRes).not.toHaveBeenCalled();
      const expectedSandboxUserId = resolveAppSandboxUserId({
        type: 'appApiKey',
        appId,
        customUid: customUid || undefined
      });
      expect(dispatchWorkFlow).toHaveBeenCalledWith(
        expect.objectContaining({
          uid: customUid || auth.tmbId,
          sandboxUserId: expectedSandboxUserId,
          runningUserInfo: expect.objectContaining({ tmbId: expect.anything() })
        })
      );
      const chat = await findOneChatDoc({ appId, chatId: 'identity-chat' });
      expect(String(chat?.tmbId)).toBe(auth.tmbId);
      expect(chat?.outLinkUid).toBe(customUid);
      expect(chat?.metadata?.[SANDBOX_USER_ID_CHAT_METADATA_KEY]).toBe(expectedSandboxUserId);
    }
  );

  it('persists immutable server sandboxUserId, strips forged client metadata.sandboxUserId, and enforces cross-principal isolation', async () => {
    const [SB, rId, dw] = [
      SANDBOX_USER_ID_CHAT_METADATA_KEY,
      resolveAppSandboxUserId,
      vi.mocked(dispatchWorkFlow)
    ];
    const openApiRepo = injectRepo(OpenApiRepoToken);
    const mkKey = (apiKey: string) =>
      openApiRepo.create({
        data: { type: ApiKeyTypeEnum.app, teamId: auth.teamId, tmbId: auth.tmbId, appId, apiKey }
      });
    const [keyA, keyB] = await Promise.all([mkKey('iso-key-a'), mkKey('iso-key-b')]);
    const appAuth = (apiKeyId: string) => ({
      ...auth,
      apiKeyType: ApiKeyTypeEnum.app,
      apiKeyId,
      apiKeyAuthProxy: false,
      boundAppId: appId
    });
    const metaOf = async (cid: string) => (await findOneChatDoc({ appId, chatId: cid }))?.metadata;
    const storedSb = async (cid: string) => (await metaOf(cid))?.[SB];
    const [kA, kB] = [appAuth(String(keyA._id)), appAuth(String(keyB._id))];
    const send = (a: typeof auth, body: Record<string, unknown>) =>
      Call(handler, { auth: a, body: { messages: [{ role: 'user', content: 'hi' }], ...body } });
    const hasSb = (s: string) => expect.objectContaining({ sandboxUserId: s });

    // 1. 剥离伪造 metadata.sandboxUserId，落盘权威 app-apikey:；删旧 Key 后轮换续聊，个人 Key 被拒。
    const expCust = rId({ type: 'appApiKey', appId, customUid: 'cust-iso' });
    const fMeta = { [SB]: auth.tmbId, keep: 'ok' };
    await send(kA, { chatId: 'forged-meta-chat', customUid: 'cust-iso', metadata: fMeta });
    expect(await metaOf('forged-meta-chat')).toMatchObject({ [SB]: expCust, keep: 'ok' });
    await openApiRepo.deleteById({ id: String(keyA._id), teamId: auth.teamId });
    dw.mockClear();
    await send(kB, {
      chatId: 'forged-meta-chat',
      customUid: 'cust-iso',
      metadata: { [SB]: 'forged-again' }
    });
    expect(dw).toHaveBeenCalledWith(hasSb(expCust));
    expect(await storedSb('forged-meta-chat')).toBe(expCust);

    const expDefault = rId({ type: 'appApiKey', appId });
    await send(kA, { chatId: 'default-key-chat' });
    expect(await storedSb('default-key-chat')).toBe(expDefault);
    dw.mockClear();
    await send(kB, { chatId: 'default-key-chat' });
    expect(dw).toHaveBeenCalledWith(hasSb(expDefault));
    dw.mockClear();
    vi.mocked(jsonRes).mockClear();
    await send(auth, { appId, chatId: 'default-key-chat' });
    const unAuth = expect.objectContaining({ error: ChatErrEnum.unAuthChat });
    expect(jsonRes).toHaveBeenCalledWith(expect.anything(), unAuth);
    expect(dw).not.toHaveBeenCalled();

    // 2. 个人 Key 伪造 metadata.sandboxUserId 必须剥离并保留 member 身份。
    const pMeta = { [SB]: 'outlink:forged' };
    await send(auth, { appId, chatId: 'personal-forged-chat', metadata: pMeta });
    expect(await storedSb('personal-forged-chat')).toBe(auth.tmbId);

    // 3. interrupt/submit 与 runOutlinkRuntime 渠道隔离（仅 v2 跑一次防重复）。
    if (_version === 'v2') {
      const [cid, tId, mId] = ['submit-sandbox-chat', auth.teamId, auth.tmbId];
      const [appT, fsh] = [ChatSourceTypeEnum.app, PublishChannelEnum.feishu];
      const expSub = rId({ type: 'appApiKey', appId, customUid: 'cust-sub' });
      const scope = { teamId: tId, sourceType: appT, sourceId: appId, chatId: cid };
      const oid = (v: string) => new Types.ObjectId(v);
      const rawDoc = {
        appId: oid(appId),
        chatId: cid,
        teamId: oid(tId),
        tmbId: oid(mId),
        sourceType: appT,
        source: 'api',
        publishSource: { type: 'api', id: oid(String(keyB._id)) },
        outLinkUid: 'cust-sub',
        updateTime: new Date()
      };
      await insertRawChatDocs([rawDoc]);
      await injectRepo(ChatItemRepoToken).createMany({
        items: [{ ...scope, tmbId: mId, dataId: 'ai-sub-1', obj: ChatRoleEnum.AI, value: [] }]
      });
      await injectRepo(ChatCheckpointRepoToken).upsertByChat({
        data: {
          ...scope,
          aiChatItemDataId: 'ai-sub-1',
          scopes: { root: {} },
          pendingInterrupts: [
            {
              interruptId: 'int-sub-1',
              scopePath: 'root/sel1',
              priority: 1,
              rootEntryNodeId: 'sel1',
              sourceNodeId: 'sel1',
              prompt: {
                type: 'userSelect',
                params: { description: 'Confirm', userSelectOptions: [{ key: 'y', value: 'Yes' }] }
              }
            }
          ]
        }
      });
      const buildSpy = vi.spyOn(completionsTransport, 'buildAppChatWorkflowRunInput');
      const enqueued: Array<{ sandboxUserId?: string }> = [];
      const no = async () => false;
      const noop = () => {};
      setWorkflowRunTransportForTest({
        mode: 'bullmq',
        enqueue: async ({ input }) => {
          if (input.kind === 'appChat') enqueued.push({ sandboxUserId: input.sandboxUserId });
        },
        removePendingJob: no,
        isRunAlive: no,
        subscribeStream: async () => ({
          iterator: (async function* () {})(),
          unsubscribe: async () => {},
          pause: noop,
          resume: noop
        }),
        getResult: async () => undefined,
        deleteInput: no
      });
      try {
        const answers = [{ interruptId: 'int-sub-1', payload: 'Yes' }];
        const res = await Call(interruptSubmit, {
          auth: kB,
          body: { appId, chatId: cid, customUid: 'cust-sub', answers }
        });
        expect(res.code, String(res.error)).toBe(200);
        expect(buildSpy).toHaveBeenCalledWith(expect.objectContaining({ sandboxUserId: expSub }));
        expect(enqueued).toEqual([{ sandboxUserId: expSub }]);
        expect(await storedSb(cid)).toBe(expSub);
      } finally {
        setWorkflowRunTransportForTest(undefined);
        buildSpy.mockRestore();
      }

      const mkFsh = (shareId: string) =>
        injectRepo(OutLinkRepoToken).create({
          data: { teamId: tId, tmbId: mId, appId, shareId, type: fsh, name: shareId }
        });
      const [feishuA, feishuB] = await Promise.all([mkFsh('feishu-a'), mkFsh('feishu-b')]);
      const expChan = rId({ type: 'channel', appId, uid: 'ou_same_user' });
      const expAnon = rId({ type: 'channel', appId, outLinkId: String(feishuA._id) });
      const drain = async (s: AsyncIterable<unknown>) => {
        for await (const _e of s) void _e;
      };
      for (const [link, chatId, chatUserId, expUid, expSb] of [
        [feishuA, 'chan-chat-a', '  ou_same_user  ', 'ou_same_user', expChan],
        [feishuB, 'chan-chat-b', 'ou_same_user', 'ou_same_user', expChan],
        [feishuA, 'chan-chat-empty', '   ', expAnon, expAnon]
      ] as const) {
        vi.mocked(dispatchWorkFlow).mockClear();
        const message = {
          chatId,
          messageId: `msg-${chatId}`,
          chatUserId,
          query: [{ text: { content: 'hi' } }]
        };
        await runOutlinkRuntime({
          outLinkConfig: { ...link, type: fsh, app: undefined },
          message,
          respond: drain
        });
        expect(dispatchWorkFlow).toHaveBeenCalledWith(
          expect.objectContaining({ uid: expUid, sandboxUserId: expSb })
        );
        expect(expUid).not.toBe(mId);
        expect(await storedSb(chatId)).toBe(expSb);
      }
    }
  });

  it('keeps the effective proxy member in the workflow and chat', async () => {
    await Call(handler, {
      auth,
      headers: {},
      body: {
        appId,
        chatId: 'proxy-chat',
        authProxy: { tmbId: proxyId },
        messages: [{ role: 'user', content: 'hi' }]
      }
    });
    expect(jsonRes).not.toHaveBeenCalled();
    expect(sseErrRes).not.toHaveBeenCalled();
    expect(dispatchWorkFlow).toHaveBeenCalledWith(expect.objectContaining({ uid: proxyId }));
    const chat = await findOneChatDoc({ appId, chatId: 'proxy-chat' });
    expect(String(chat?.tmbId)).toBe(proxyId);
    expect(chat?.outLinkUid).toBeUndefined();
  });

  it('rejects conflicting identities before dispatch or writing a chat', async () => {
    const result = await Call(handler, {
      auth,
      headers: {},
      body: {
        appId,
        customUid: 'customer-42',
        authProxy: { tmbId: proxyId },
        messages: [{ role: 'user', content: 'hi' }]
      }
    });
    expect(result.code).toBe(500);
    expect(result.error).toBeInstanceOf(ApiRequestInputParseError);
    expect(result.error).toMatchObject({
      context: { inputSource: 'body' },
      cause: { issues: [expect.objectContaining({ code: 'invalid_union' })] }
    });
    expect(dispatchWorkFlow).not.toHaveBeenCalled();
    expect(await countChatDocs()).toBe(0);
  });

  it.each(['missing', 'type-only', 'id-only', 'same', 'other-channel', 'other-user'] as const)(
    'checks sharing by publishSource and UID without storing shareId: %s',
    async (scenario) => {
      const link = await injectRepo(OutLinkRepoToken).create({
        data: {
          teamId: String(auth.teamId),
          tmbId: String(auth.tmbId),
          appId,
          shareId: 'current-share',
          type: PublishChannelEnum.share,
          name: 'Current share',
          allowAnonymous: true
        }
      });
      const publishSource = (() => {
        if (scenario === 'missing') return undefined;
        if (scenario === 'type-only') return { type: 'share' };
        if (scenario === 'id-only') return { id: new Types.ObjectId() };
        return {
          type: 'share',
          id: scenario === 'other-channel' ? new Types.ObjectId() : new Types.ObjectId(link._id)
        };
      })();
      // 历史来源可缺 type/id；原生写入保留该形态，会话不再存储 shareId。
      await insertRawChatDocs([
        {
          teamId: new Types.ObjectId(auth.teamId),
          tmbId: new Types.ObjectId(auth.tmbId),
          appId: new Types.ObjectId(appId),
          sourceType: 'app',
          chatId: 'share-chat',
          source: 'share',
          outLinkUid: 'u1',
          ...(publishSource ? { publishSource } : {})
        }
      ]);
      const before = await findOneChatDoc({ appId, chatId: 'share-chat' });
      await Call(handler, {
        headers: {},
        body: {
          chatId: 'share-chat',
          outLinkAuthData: {
            shareId: 'current-share',
            outLinkUid: scenario === 'other-user' ? 'u2' : 'u1'
          },
          messages: [{ role: 'user', content: 'hi' }]
        }
      });
      const after = await findOneChatDoc({ appId, chatId: 'share-chat' });
      if (scenario === 'other-channel' || scenario === 'other-user') {
        expect(jsonRes).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ error: ChatErrEnum.unAuthChat })
        );
        expect(dispatchWorkFlow).not.toHaveBeenCalled();
        expect(after).toEqual(before);
      } else {
        expect(jsonRes).not.toHaveBeenCalled();
        expect(sseErrRes).not.toHaveBeenCalled();
        expect(dispatchWorkFlow).toHaveBeenCalledWith(expect.objectContaining({ uid: 'u1' }));
        expect(after?.publishSource?.type).toBe('share');
        expect(String(after?.publishSource?.id)).toBe(String(link._id));
        expect(after).not.toHaveProperty('shareId');
      }
    }
  );

  it('defaults showRunningStatus to true for header auth while honoring explicit false on OutLink', async () => {
    vi.mocked(dispatchWorkFlow).mockImplementation(async (params: any) => {
      params.workflowStreamResponse?.({
        event: SseResponseEventEnum.flowNodeStatus,
        data: { status: 'running', name: 'Node A' }
      });
      return {
        flowUsages: [],
        debugResponse: { memoryEdges: [], memoryNodes: [], entryNodeIds: [], nodeResponses: {} },
        toolResponse: undefined,
        assistantResponses: [{ text: { content: 'ok' } }],
        runTimes: 1,
        newVariables: {},
        durationSeconds: 1,
        flatNodeResponses: [],
        workflowRuntimeSummary: {
          responseIds: [],
          finishedNodeIds: [],
          errorCount: 0,
          hasLoopRunBreak: false,
          hasToolStop: false,
          hasNestedEnd: false,
          citeCollectionIds: [],
          llmInputTokens: 0,
          llmOutputTokens: 0
        }
      };
    });

    await Call(handler, {
      auth,
      headers: {},
      body: {
        appId,
        chatId: 'status-header-chat',
        stream: true,
        detail: true,
        messages: [{ role: 'user', content: 'hi' }]
      }
    });
    expect(responseWrite).toHaveBeenCalledWith(
      expect.objectContaining({ event: SseResponseEventEnum.flowNodeStatus })
    );

    vi.mocked(responseWrite).mockClear();
    await injectRepo(OutLinkRepoToken).create({
      data: {
        shareId: 'share-no-status',
        teamId: auth.teamId,
        tmbId: auth.tmbId,
        appId,
        type: PublishChannelEnum.share,
        name: 'No Status Link',
        showRunningStatus: false
      }
    });
    await Call(handler, {
      headers: {},
      body: {
        chatId: 'status-outlink-chat',
        stream: true,
        detail: true,
        outLinkAuthData: { shareId: 'share-no-status', outLinkUid: 'u-status' },
        messages: [{ role: 'user', content: 'hi' }]
      }
    });
    expect(responseWrite).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: SseResponseEventEnum.flowNodeStatus })
    );
  });

  it.each([false, true])(
    'aborts local-fallback Round A on Redis lease loss (stream=%s) with localized zh-CN error and preserves Round B variables',
    async (stream) => {
      const chatId = `fallback-lease-loss-chat-${stream ? 'sse' : 'json'}`;
      const leaseKey = `${FASTGPT_REDIS_PREFIX}${getChatGenerationLeaseKey({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId
      })}`;
      const renewCallbacks: (() => void)[] = [];
      const origSetInterval = globalThis.setInterval;
      const intervalSpy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((
        fn: (...args: any[]) => void,
        ms?: number,
        ...args: any[]
      ) => {
        if (ms === CHAT_GENERATION_LEASE_RENEW_INTERVAL_MS) {
          renewCallbacks.push(() => fn(...args));
        }
        return origSetInterval(fn, ms, ...args);
      }) as typeof setInterval);

      setWorkflowRunTransportForTest(
        new BullMQWorkflowRunTransport({
          checkMemoryPressure: async () => ({ blocked: true })
        })
      );
      try {
        const makeDispatchResult = (
          content: string,
          winner: string
        ): Awaited<ReturnType<typeof dispatchWorkFlow>> => ({
          flowUsages: [],
          debugResponse: { memoryEdges: [], memoryNodes: [], entryNodeIds: [], nodeResponses: {} },
          toolResponse: undefined,
          assistantResponses: [{ text: { content } }],
          runTimes: 1,
          newVariables: { winner },
          durationSeconds: 1,
          flatNodeResponses: [],
          workflowRuntimeSummary: {
            responseIds: [],
            finishedNodeIds: [],
            errorCount: 0,
            hasLoopRunBreak: false,
            hasToolStop: false,
            hasNestedEnd: false,
            citeCollectionIds: [],
            llmInputTokens: 0,
            llmOutputTokens: 0
          }
        });

        const roundAEntered = Promise.withResolvers<void>();
        let roundAAborted = false;
        vi.mocked(dispatchWorkFlow)
          .mockImplementationOnce(async (params) => {
            roundAEntered.resolve();
            await new Promise<void>((resolve) => {
              const sig = params.externalStopSignal;
              if (!sig || sig.aborted) {
                roundAAborted = Boolean(sig?.aborted);
                resolve();
              } else {
                sig.addEventListener(
                  'abort',
                  () => {
                    roundAAborted = true;
                    resolve();
                  },
                  { once: true }
                );
              }
            });
            return makeDispatchResult('stale-A', 'A');
          })
          .mockResolvedValueOnce(makeDispatchResult('fresh-B', 'B'));

        const i18nRes = {} as NodeHttpResponse;
        await withApiI18n(
          { req: { headers: { 'x-fastgpt-language': 'zh-CN' } }, res: i18nRes },
          async () => {
            const roundAPromise = Call(handler, {
              auth,
              headers: { 'x-fastgpt-language': 'zh-CN' },
              body: { appId, chatId, stream, messages: [{ role: 'user', content: 'round A' }] }
            });
            await roundAEntered.promise;

            // Simulate lease expiry + Round B acquiring lease and committing winner='B'
            await getRedisRuntime().getCommandConnection().del(leaseKey);
            const roundBResult = await Call(handler, {
              auth,
              headers: { 'x-fastgpt-language': 'zh-CN' },
              body: {
                appId,
                chatId,
                stream: false,
                messages: [{ role: 'user', content: 'round B' }]
              }
            });
            expect(roundBResult.code, String(roundBResult.error)).toBe(200);

            // Trigger Round A's renew heartbeat -> CAS returns false -> leaseLostSignal aborts Round A & blocks DB overwrite
            expect(renewCallbacks.length).toBeGreaterThanOrEqual(1);
            renewCallbacks[0]();
            await roundAPromise;

            expect(roundAAborted).toBe(true);
            const chat = await findOneChatDoc({ appId, chatId });
            expect(chat?.variables).toEqual({ winner: 'B' });

            if (stream) {
              const errCalls = vi
                .mocked(responseWrite)
                .mock.calls.filter(([arg]) => arg?.event === SseResponseEventEnum.error);
              expect(errCalls.length).toBeGreaterThanOrEqual(1);
              const payload = JSON.parse(String(errCalls.at(-1)?.[0]?.data ?? '{}'));
              expect(payload.message).toBe('执行意外中断，请刷新查看状态或重试');
            } else {
              const jsonCalls = vi.mocked(jsonRes).mock.calls;
              expect(jsonCalls.length).toBeGreaterThanOrEqual(1);
              const [, propsArg] = jsonCalls.at(-1)!;
              expect(propsArg?.error).toMatchObject({ message: WORKFLOW_INTERRUPTED_I18N_MESSAGE });
              expect(translateApiMessage(String(propsArg?.error?.message ?? ''), i18nRes)).toBe(
                '执行意外中断，请刷新查看状态或重试'
              );
            }
          }
        );
      } finally {
        setWorkflowRunTransportForTest(undefined);
        intervalSpy.mockRestore();
      }
    }
  );
});

describe('v1 completions socket listener cleanup on 400 parse errors', () => {
  it('does not leak req.socket error listeners across repeated 400 parseApiInput failures on a Keep-Alive socket', async () => {
    const sharedSocket = new EventEmitter();
    for (let i = 0; i < 12; i++) {
      const req = Object.assign(new EventEmitter(), {
        method: 'POST',
        headers: {},
        socket: sharedSocket,
        body: {
          // Invalid: messages must be array → fails parseApiInput before try block
          messages: 'not-an-array'
        }
      });
      const res = Object.assign(new EventEmitter(), {
        statusCode: 200,
        status: vi.fn(function (this: { statusCode: number }, code: number) {
          this.statusCode = code;
          return this;
        }),
        json: vi.fn(),
        setHeader: vi.fn(),
        end: vi.fn()
      });

      await Reflect.apply(v1, undefined, [req, res]);
    }

    expect(sharedSocket.listenerCount('error')).toBe(0);
  });
});
