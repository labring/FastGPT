import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { ChatSourceEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';

const mocks = vi.hoisted(() => ({
  authChatTargetCrud: vi.fn(),
  cancelChatActiveInterrupts: vi.fn(),
  authChatCompletionHeaderRequest: vi.fn(),
  teamFrequencyLimit: vi.fn(),
  getAppLatestVersion: vi.fn(),
  getChatItems: vi.fn(),
  findVariablesBySourceChatId: vi.fn(),
  getWorkflowFileLimits: vi.fn(),
  prepareWorkflowFileQuery: vi.fn(),
  preChatRound: vi.fn(),
  enqueue: vi.fn(),
  shouldFallbackToLocal: vi.fn()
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
  authChatCompletionHeaderRequest: mocks.authChatCompletionHeaderRequest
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
    findVariablesBySourceChatId: mocks.findVariablesBySourceChatId
  }))
}));
vi.mock('@fastgpt/service/core/workflow/utils/fileLimits', () => ({
  getWorkflowFileLimits: mocks.getWorkflowFileLimits,
  prepareWorkflowFileQuery: mocks.prepareWorkflowFileQuery
}));
vi.mock('@fastgpt/service/core/chat/utils/prepare', () => ({
  preChatRound: mocks.preChatRound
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

const createReq = (body: Record<string, unknown>): NextApiRequest =>
  ({
    method: 'POST',
    headers: {},
    query: {},
    body
  }) as any;

const createRes = (): NextApiResponse =>
  ({
    headersSent: false,
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis()
  }) as any;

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
    mocks.findVariablesBySourceChatId.mockResolvedValue({ variables: {} });
    mocks.getWorkflowFileLimits.mockResolvedValue({ maxFileAmount: 10, maxBytesPerFile: 1024 });
    mocks.prepareWorkflowFileQuery.mockImplementation(async ({ query }) => ({
      query,
      maxFileAmount: 10,
      maxBytesPerFile: 1024
    }));
    mocks.shouldFallbackToLocal.mockResolvedValue(false);
    mocks.enqueue.mockResolvedValue(undefined);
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
        { entry: entryA, payload: { city: 'Shanghai' } },
        { entry: entryB, payload: 'Yes' }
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
});
