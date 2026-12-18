import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  ChatGenerateStatusEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { CHAT_TEST_DRAFT_RESUME_REQUIRED_ERROR } from '@fastgpt/global/core/workflow/checkpoint/type';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';

const mocks = vi.hoisted(() => ({
  authChatTargetCrud: vi.fn(),
  cancelChatActiveInterrupts: vi.fn(),
  authChatCompletionHeaderRequest: vi.fn(),
  authShareChatRequest: vi.fn(),
  teamFrequencyLimit: vi.fn(),
  getAppLatestVersion: vi.fn(),
  getChatItems: vi.fn(),
  findInitDetailBySourceChatId: vi.fn(),
  getWorkflowFileLimits: vi.fn(),
  prepareWorkflowFileQuery: vi.fn(),
  preChatRound: vi.fn(),
  enqueue: vi.fn(),
  shouldFallbackToLocal: vi.fn(),
  getChatGenerationLeaseState: vi.fn(),
  checkEntryModeration: vi.fn(),
  findActiveRunByChat: vi.fn(),
  enqueueActiveRunAnswers: vi.fn(),
  notifyWorkflowCommandWake: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (fn: (req: NextApiRequest, res: NextApiResponse) => unknown) => fn
}));
vi.mock('@fastgpt/service/core/chat/auth', () => ({
  authChatTargetCrud: mocks.authChatTargetCrud
}));
vi.mock('@fastgpt/service/core/chat/interrupt/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/chat/interrupt/service')>()),
  cancelChatActiveInterrupts: mocks.cancelChatActiveInterrupts
}));
vi.mock('@/service/support/permission/auth/chatCompletion', () => ({
  authChatCompletionHeaderRequest: mocks.authChatCompletionHeaderRequest,
  authShareChatRequest: mocks.authShareChatRequest
}));
vi.mock('@fastgpt/service/common/api/frequencyLimit', () => ({
  LimitTypeEnum: { chat: 'chat' },
  teamFrequencyLimit: mocks.teamFrequencyLimit
}));
vi.mock('@fastgpt/service/common/middle/tracks/utils', () => ({
  pushTrack: { teamChatQPM: vi.fn() }
}));
vi.mock('@fastgpt/service/core/app/version/controller', () => ({
  getAppLatestVersion: mocks.getAppLatestVersion
}));
vi.mock('@fastgpt/service/core/chat/controller', () => ({
  getChatItems: mocks.getChatItems
}));
vi.mock('@fastgpt/dal/db/container', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/dal/db/container')>()),
  injectRepo: vi.fn(() => ({
    findInitDetailBySourceChatId: mocks.findInitDetailBySourceChatId,
    findActiveRunByChat: mocks.findActiveRunByChat,
    enqueueActiveRunAnswers: mocks.enqueueActiveRunAnswers
  }))
}));
vi.mock('@fastgpt/service/core/workflow/utils/fileLimits', () => ({
  getWorkflowFileLimits: mocks.getWorkflowFileLimits,
  prepareWorkflowFileQuery: mocks.prepareWorkflowFileQuery
}));
vi.mock('@fastgpt/service/core/chat/utils/prepare', () => ({
  preChatRound: mocks.preChatRound
}));
vi.mock('@fastgpt/service/core/chat/generationLease', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/chat/generationLease')>()),
  getChatGenerationLeaseState: mocks.getChatGenerationLeaseState
}));
vi.mock('@fastgpt/service/core/plugin/moderation/entry', () => ({
  checkEntryModeration: mocks.checkEntryModeration
}));
vi.mock('@fastgpt/service/core/workflow/interrupt/hotChannel', () => ({
  notifyWorkflowCommandWake: mocks.notifyWorkflowCommandWake
}));
vi.mock('@fastgpt/service/core/workflow/transport', () => ({
  getWorkflowRunTransport: () => ({
    mode: 'bullmq',
    shouldFallbackToLocal: mocks.shouldFallbackToLocal,
    enqueue: mocks.enqueue
  }),
  startLocalFallbackWorkflowRun: vi.fn()
}));
vi.mock('@/service/core/workflow/realtimeWorker', () => ({
  ensureAppWorkflowLoopbackRegistered: vi.fn()
}));

import cancelHandler from '@/pages/api/core/chat/interrupt/cancel';
import submitHandler from '@/pages/api/core/chat/interrupt/submit';

const createReq = (body: Record<string, unknown>): NextApiRequest => {
  const req = new IncomingMessage(new Socket());
  req.method = 'POST';
  req.headers = {};
  return Object.assign(req, {
    query: {},
    cookies: {},
    body,
    env: {}
  });
};

const createRes = (): NextApiResponse => {
  const res = new ServerResponse(new IncomingMessage(new Socket()));
  return Object.assign(res, {
    send: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
    status: vi.fn().mockReturnThis(),
    redirect: vi.fn().mockReturnThis(),
    setDraftMode: vi.fn().mockReturnThis(),
    setPreviewData: vi.fn().mockReturnThis(),
    clearPreviewData: vi.fn().mockReturnThis(),
    revalidate: vi.fn(async () => undefined)
  });
};

describe('POST /api/core/chat/interrupt/cancel & submit', () => {
  const appId = createEntityId();
  const teamId = createEntityId();
  const tmbId = createEntityId();

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.teamFrequencyLimit.mockResolvedValue(true);
    mocks.getAppLatestVersion.mockResolvedValue({
      versionId: 'ver-1',
      nodes: [],
      edges: [],
      chatConfig: {}
    });
    mocks.getChatItems.mockResolvedValue({ histories: [], total: 0 });
    mocks.findInitDetailBySourceChatId.mockResolvedValue({
      variables: {},
      source: ChatSourceEnum.online,
      publishSource: { type: ChatSourceEnum.online }
    });
    mocks.getWorkflowFileLimits.mockResolvedValue({ maxFileAmount: 10, maxBytesPerFile: 1024 });
    mocks.prepareWorkflowFileQuery.mockImplementation(async ({ query }) => ({
      query,
      maxFileAmount: 10,
      maxBytesPerFile: 1024
    }));
    mocks.shouldFallbackToLocal.mockResolvedValue(false);
    mocks.enqueue.mockResolvedValue(undefined);
    mocks.getChatGenerationLeaseState.mockResolvedValue({
      status: ChatGenerateStatusEnum.done
    });
    mocks.findActiveRunByChat.mockResolvedValue(null);
    mocks.checkEntryModeration.mockResolvedValue(undefined);
    mocks.enqueueActiveRunAnswers.mockResolvedValue({ status: 'not_running' });
    mocks.notifyWorkflowCommandWake.mockResolvedValue(undefined);
  });

  it('cancels active interrupts after authenticating chat target ownership', async () => {
    mocks.authChatTargetCrud.mockResolvedValue({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      teamId,
      tmbId,
      chat: { chatId: 'chat-1' }
    });
    mocks.cancelChatActiveInterrupts.mockResolvedValue({
      cancelled: true,
      expiredInterruptIds: ['int-1', 'int-2']
    });

    const result = await cancelHandler(createReq({ appId, chatId: 'chat-1' }), createRes());
    expect(result).toEqual({ cancelled: true, expiredInterruptIds: ['int-1', 'int-2'] });
    expect(mocks.cancelChatActiveInterrupts).toHaveBeenCalledWith({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId: 'chat-1',
      teamId
    });
  });

  it('submits multi-card interrupt answers via cold resume, hands off lease, and returns streamMode=attach', async () => {
    const handoffGenerationLease = vi.fn();
    const releaseGenerationLeaseIfOwned = vi.fn();
    const entryA = {
      interruptId: 'int-a',
      scopePath: 'root/formA',
      priority: 1 as const,
      rootEntryNodeId: 'formA',
      sourceNodeId: 'formA',
      nodeName: 'Form A',
      prompt: { type: 'userInput' as const, params: { description: 'A', inputForm: [] } }
    };
    const entryB = {
      interruptId: 'int-b',
      scopePath: 'root/selectB',
      priority: 1 as const,
      rootEntryNodeId: 'selectB',
      sourceNodeId: 'selectB',
      nodeName: 'Select B',
      prompt: {
        type: 'userSelect' as const,
        params: { description: 'B', userSelectOptions: [{ key: 'k1', value: 'Yes' }] }
      }
    };

    mocks.authChatCompletionHeaderRequest.mockResolvedValue({
      teamId,
      tmbId,
      app: { _id: appId, type: AppTypeEnum.workflow },
      showCite: true,
      authType: AuthUserTypeEnum.token,
      sourceName: 'Test App',
      publishSource: { type: ChatSourceEnum.online },
      responseAllData: true,
      canReadModerationRecords: true,
      hasVerifiedMember: true,
      showRunningStatus: true
    });
    mocks.preChatRound.mockResolvedValue({
      chatId: 'chat-1',
      responseChatItemId: 'ai-1',
      runId: 'run-cold-1',
      epoch: 1,
      generationToken: 'tok-1',
      handoffGenerationLease,
      releaseGenerationLeaseIfOwned,
      getGenerationLeaseValue: () => 'lease-val',
      getGenerationLeaseRecovery: () => ({ reusePreviousAi: true }),
      shouldPersistChatRound: true,
      shouldFinalizePreparedRound: false,
      activeCheckpoint: {
        _id: createEntityId(),
        teamId,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: 'chat-1',
        aiChatItemDataId: 'ai-1',
        appVersionId: 'ver-1',
        scopes: {},
        pendingInterrupts: [entryA, entryB],
        createdAt: new Date(),
        updatedAt: new Date()
      },
      answeringInterrupt: entryA,
      answeringInterrupts: [
        { entry: entryA, payload: { city: 'Shanghai' }, isStructuredAnswer: true },
        { entry: entryB, payload: 'Yes', isStructuredAnswer: true }
      ]
    });

    const result = await submitHandler(
      createReq({
        appId,
        chatId: 'chat-1',
        answers: [
          { interruptId: 'int-a', payload: { city: 'Shanghai' } },
          { interruptId: 'int-b', payload: 'Yes' }
        ]
      }),
      createRes()
    );

    expect(result).toEqual({
      runId: 'run-cold-1',
      epoch: 1,
      streamMode: 'attach',
      acceptedInterruptIds: ['int-a', 'int-b']
    });
    expect(mocks.preChatRound).toHaveBeenCalledWith(
      expect.objectContaining({
        appVersionId: 'ver-1',
        interruptAnswers: [
          { interruptId: 'int-a', payload: { city: 'Shanghai' } },
          { interruptId: 'int-b', payload: 'Yes' }
        ]
      })
    );
    expect(mocks.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          runId: 'run-cold-1',
          interruptAnswers: [
            { interruptId: 'int-a', payload: { city: 'Shanghai' } },
            { interruptId: 'int-b', payload: 'Yes' }
          ]
        })
      })
    );
    expect(handoffGenerationLease).toHaveBeenCalledTimes(1);
    expect(releaseGenerationLeaseIfOwned).not.toHaveBeenCalled();
  });

  it('releases lease via CAS when enqueue fails on cold submit', async () => {
    const releaseGenerationLeaseIfOwned = vi.fn().mockResolvedValue(true);
    mocks.authChatCompletionHeaderRequest.mockResolvedValue({
      teamId,
      tmbId,
      app: { _id: appId, type: AppTypeEnum.workflow },
      showCite: true,
      authType: AuthUserTypeEnum.token,
      sourceName: 'Test App',
      publishSource: { type: ChatSourceEnum.online },
      responseAllData: true,
      canReadModerationRecords: true,
      hasVerifiedMember: true,
      showRunningStatus: true
    });
    mocks.preChatRound.mockResolvedValue({
      chatId: 'chat-1',
      responseChatItemId: 'ai-1',
      runId: 'run-fail',
      epoch: 1,
      releaseGenerationLeaseIfOwned,
      handoffGenerationLease: vi.fn(),
      getGenerationLeaseValue: () => 'lease-val',
      getGenerationLeaseRecovery: () => ({ reusePreviousAi: true }),
      shouldPersistChatRound: true,
      shouldFinalizePreparedRound: false
    });
    mocks.enqueue.mockRejectedValueOnce(new Error('Redis down'));

    await expect(
      submitHandler(
        createReq({
          appId,
          chatId: 'chat-1',
          answers: [{ interruptId: 'int-a', payload: 'Yes' }]
        }),
        createRes()
      )
    ).rejects.toThrow('Redis down');
    expect(releaseGenerationLeaseIfOwned).toHaveBeenCalledTimes(1);
  });

  it('routes directly to DB durable inbox with streamMode=existing and rings Redis doorbell when chat run is actively generating', async () => {
    mocks.authChatCompletionHeaderRequest.mockResolvedValue({
      teamId,
      tmbId,
      app: { _id: appId, type: AppTypeEnum.workflow },
      showCite: true,
      authType: AuthUserTypeEnum.token,
      sourceName: 'Test App',
      publishSource: { type: ChatSourceEnum.online },
      responseAllData: true,
      canReadModerationRecords: true,
      hasVerifiedMember: true,
      showRunningStatus: true
    });
    mocks.getChatGenerationLeaseState.mockResolvedValueOnce({
      status: ChatGenerateStatusEnum.generating,
      runId: 'run-hot-live',
      epoch: 1
    });
    mocks.findActiveRunByChat.mockResolvedValueOnce({
      runId: 'run-hot-live',
      activeInterrupts: [
        {
          interruptId: 'int-hot-1',
          scopePath: 'root/form1',
          priority: 1,
          rootEntryNodeId: 'form1',
          sourceNodeId: 'form1',
          prompt: {
            type: 'userInput',
            params: { description: 'Fill city', inputForm: [] }
          }
        }
      ],
      consumedInterruptIds: [],
      queuedAnswers: []
    });
    mocks.enqueueActiveRunAnswers.mockResolvedValueOnce({
      status: 'accepted',
      acceptedInterruptIds: ['int-hot-1'],
      runId: 'run-hot-live'
    });

    const result = await submitHandler(
      createReq({
        appId,
        chatId: 'chat-hot',
        answers: [{ interruptId: 'int-hot-1', payload: { city: 'Shanghai' } }]
      }),
      createRes()
    );

    expect(result).toEqual({
      runId: 'run-hot-live',
      epoch: 1,
      streamMode: 'existing',
      acceptedInterruptIds: ['int-hot-1']
    });
    expect(mocks.checkEntryModeration).toHaveBeenCalledTimes(1);
    expect(mocks.notifyWorkflowCommandWake).toHaveBeenCalledWith('run-hot-live');
    expect(mocks.preChatRound).not.toHaveBeenCalled();
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it('waits out DB seal handoff window and falls back seamlessly to cold resume (streamMode=attach)', async () => {
    const handoffGenerationLease = vi.fn();
    mocks.authChatCompletionHeaderRequest.mockResolvedValue({
      teamId,
      tmbId,
      app: { _id: appId, type: AppTypeEnum.workflow },
      showCite: true,
      authType: AuthUserTypeEnum.token,
      sourceName: 'Test App',
      publishSource: { type: ChatSourceEnum.online },
      responseAllData: true,
      canReadModerationRecords: true,
      hasVerifiedMember: true,
      showRunningStatus: true
    });
    mocks.getChatGenerationLeaseState
      .mockResolvedValueOnce({
        status: ChatGenerateStatusEnum.generating,
        runId: 'run-closing-1',
        epoch: 1
      })
      .mockResolvedValueOnce({
        status: ChatGenerateStatusEnum.done
      });
    mocks.findActiveRunByChat.mockResolvedValueOnce(null);
    mocks.preChatRound.mockResolvedValueOnce({
      chatId: 'chat-closing',
      responseChatItemId: 'ai-1',
      runId: 'run-cold-2',
      epoch: 1,
      handoffGenerationLease,
      getGenerationLeaseValue: () => 'lease-val',
      getGenerationLeaseRecovery: () => ({ reusePreviousAi: true }),
      shouldPersistChatRound: true,
      shouldFinalizePreparedRound: false
    });

    const result = await submitHandler(
      createReq({
        appId,
        chatId: 'chat-closing',
        answers: [{ interruptId: 'int-closing-1', payload: 'Yes' }]
      }),
      createRes()
    );

    expect(result).toEqual({
      runId: 'run-cold-2',
      epoch: 1,
      streamMode: 'attach',
      acceptedInterruptIds: ['int-closing-1']
    });
    expect(mocks.preChatRound).toHaveBeenCalledTimes(1);
    expect(mocks.enqueue).toHaveBeenCalledTimes(1);
    expect(handoffGenerationLease).toHaveBeenCalledTimes(1);
  });

  it('rejects cold fallback for chatTest draft sessions instead of executing published version', async () => {
    mocks.authChatCompletionHeaderRequest.mockResolvedValue({
      teamId,
      tmbId,
      app: { _id: appId, type: AppTypeEnum.workflow },
      showCite: true,
      authType: AuthUserTypeEnum.token,
      sourceName: 'Test App',
      publishSource: { type: ChatSourceEnum.online },
      responseAllData: true,
      canReadModerationRecords: true,
      hasVerifiedMember: true,
      showRunningStatus: true
    });
    mocks.findInitDetailBySourceChatId.mockResolvedValueOnce({
      variables: {},
      source: ChatSourceEnum.test,
      publishSource: { type: ChatSourceEnum.test }
    });

    await expect(
      submitHandler(
        createReq({
          appId,
          chatId: 'chat-draft-test',
          answers: [{ interruptId: 'int-draft-1', payload: 'Yes' }]
        }),
        createRes()
      )
    ).rejects.toThrow(CHAT_TEST_DRAFT_RESUME_REQUIRED_ERROR);
    expect(mocks.preChatRound).not.toHaveBeenCalled();
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it('rejects hot userInput submission with omitted payload and strips private file URLs from enqueued userContent', async () => {
    mocks.authChatCompletionHeaderRequest.mockResolvedValue({
      teamId,
      tmbId,
      app: { _id: appId, type: AppTypeEnum.workflow },
      showCite: true,
      authType: AuthUserTypeEnum.token,
      sourceName: 'Test App',
      publishSource: { type: ChatSourceEnum.online },
      responseAllData: true,
      canReadModerationRecords: true,
      hasVerifiedMember: true,
      showRunningStatus: true
    });

    // 1. 热路径缺失 payload 的表单提交直接被拒绝，不入 DB 收件箱
    mocks.getChatGenerationLeaseState.mockResolvedValueOnce({
      status: ChatGenerateStatusEnum.generating,
      runId: 'run-hot-validate',
      epoch: 1
    });
    mocks.findActiveRunByChat.mockResolvedValueOnce({
      runId: 'run-hot-validate',
      activeInterrupts: [
        {
          interruptId: 'int-form-req',
          scopePath: 'root/form1',
          priority: 1,
          rootEntryNodeId: 'form1',
          sourceNodeId: 'form1',
          prompt: { type: 'userInput', params: { description: 'Fill', inputForm: [] } }
        }
      ],
      consumedInterruptIds: [],
      queuedAnswers: []
    });
    await expect(
      submitHandler(
        createReq({
          appId,
          chatId: 'chat-hot-validate',
          answers: [{ interruptId: 'int-form-req' }]
        }),
        createRes()
      )
    ).rejects.toThrow('Interactive form answer payload is required');
    expect(mocks.enqueueActiveRunAnswers).not.toHaveBeenCalled();

    // 2. 冷路径入队时，userContent 与 interruptAnswers 均剥离私有 S3 文件签名 URL
    const privateKey = `chat/${appId}/${tmbId}/chat-file-strip/doc123-secret.pdf`;
    const privateUrl = 'https://s3.internal/private/secret.pdf?X-Amz-Signature=deadbeef';
    mocks.preChatRound.mockResolvedValueOnce({
      chatId: 'chat-file-strip',
      responseChatItemId: 'ai-1',
      runId: 'run-file-strip',
      epoch: 1,
      handoffGenerationLease: vi.fn(),
      getGenerationLeaseValue: () => 'lease-val',
      getGenerationLeaseRecovery: () => ({ reusePreviousAi: true }),
      shouldPersistChatRound: true,
      shouldFinalizePreparedRound: false,
      answeringInterrupts: [
        {
          entry: {
            interruptId: 'int-file-1',
            scopePath: 'root/form1',
            priority: 1,
            rootEntryNodeId: 'form1',
            sourceNodeId: 'form1',
            prompt: { type: 'userInput', params: { description: 'Upload', inputForm: [] } }
          },
          payload: {
            docs: [{ key: privateKey, name: 'secret.pdf', type: 'file', url: privateUrl }]
          },
          isStructuredAnswer: true
        }
      ]
    });

    await submitHandler(
      createReq({
        appId,
        chatId: 'chat-file-strip',
        answers: [
          {
            interruptId: 'int-file-1',
            payload: {
              docs: [{ key: privateKey, name: 'secret.pdf', type: 'file', url: privateUrl }]
            }
          }
        ]
      }),
      createRes()
    );

    const enqueuedInput = mocks.enqueue.mock.calls.at(-1)?.[0]?.input;
    expect(JSON.stringify(enqueuedInput.interruptAnswers)).not.toContain('X-Amz-Signature');
    expect(JSON.stringify(enqueuedInput.userContent)).not.toContain('X-Amz-Signature');

    // 3. 租约查询异常时严格拒绝提交，绝不按空闲态降级落入冷恢复覆盖在途运行
    mocks.preChatRound.mockClear();
    mocks.enqueue.mockClear();
    mocks.getChatGenerationLeaseState.mockRejectedValueOnce(new Error('Redis down'));
    await expect(
      submitHandler(
        createReq({
          appId,
          chatId: 'chat-lease-err',
          answers: [{ interruptId: 'int-a', payload: 'Yes' }]
        }),
        createRes()
      )
    ).rejects.toBe(ChatErrEnum.chatIsGenerating);
    expect(mocks.getChatGenerationLeaseState).toHaveBeenLastCalledWith(
      expect.objectContaining({ fallbackOnError: false })
    );
    expect(mocks.preChatRound).not.toHaveBeenCalled();
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });
});
