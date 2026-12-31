import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { ChatCheckpointRepoToken } from '@fastgpt/dal/db/repos/chatCheckpoint/repo';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  ChatGenerateStatusEnum,
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { CHAT_TEST_DRAFT_RESUME_REQUIRED_ERROR } from '@fastgpt/global/core/workflow/checkpoint/type';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { AppReadChatLogRoleVal } from '@fastgpt/global/support/permission/app/constant';
import { decryptSecretValue } from '@fastgpt/service/common/secret/utils';
import type { startLocalFallbackWorkflowRun } from '@fastgpt/service/core/workflow/transport';
import { AuthUserTypeEnum, PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { getUser } from '@test/datas/users';
import { insertAppDoc } from '@test/utils/appFixture';
import { insertResourcePermissionDoc } from '@test/utils/resourcePermissionFixture';

const mocks = vi.hoisted(() => ({
  authChatTargetCrud: vi.fn(),
  cancelChatActiveInterrupts: vi.fn(),
  realCancelChatActiveInterrupts: undefined as
    | typeof import('@fastgpt/service/core/chat/interrupt/service').cancelChatActiveInterrupts
    | undefined,
  authChatCompletionHeaderRequest: vi.fn(),
  authShareChatRequest: vi.fn(),
  teamFrequencyLimit: vi.fn(),
  getAppLatestVersion: vi.fn(),
  getChatItems: vi.fn(),
  findInitDetailBySourceChatId: vi.fn(),
  findAuthCheckBySourceChatId: vi.fn(),
  getWorkflowFileLimits: vi.fn(),
  prepareWorkflowFileQuery: vi.fn(),
  preChatRound: vi.fn(),
  sealLegacyTailInteractiveInTx: vi.fn(),
  updateChatItemInteractiveCardStatus: vi.fn(),
  enqueue: vi.fn(),
  shouldFallbackToLocal: vi.fn(),
  startLocalFallbackWorkflowRun: vi.fn<typeof startLocalFallbackWorkflowRun>(),
  getChatGenerationLeaseState: vi.fn(),
  getChatGenerationStatuses: vi.fn(),
  tryStartChatGenerationLease: vi.fn(),
  setAgentRuntimeStop: vi.fn(),
  shouldWorkflowStop: vi.fn(),
  checkEntryModeration: vi.fn(),
  findActiveRunByChat: vi.fn(),
  enqueueActiveRunAnswers: vi.fn(),
  clearActiveRun: vi.fn(),
  hotChannelRepoEnabled: true,
  findCheckpointByChat: vi.fn(),
  deleteCheckpointByChat: vi.fn(),
  findChatItemByDataId: vi.fn(),
  findLatestActiveInteractiveTail: vi.fn(),
  runInTransaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn({ mockTx: true })),
  notifyWorkflowCommandWake: vi.fn(),
  probeWorkflowCommandSubscribers: vi.fn(),
  realProbeWorkflowCommandSubscribers: undefined as
    | typeof import('@fastgpt/service/core/workflow/interrupt/hotChannel').probeWorkflowCommandSubscribers
    | undefined
}));

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (fn: (req: NextApiRequest, res: NextApiResponse) => unknown) => fn
}));
vi.mock('@fastgpt/service/core/chat/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/chat/auth')>()),
  authChatTargetCrud: mocks.authChatTargetCrud
}));
vi.mock('@fastgpt/service/core/chat/interrupt/service', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@fastgpt/service/core/chat/interrupt/service')>();
  mocks.realCancelChatActiveInterrupts = actual.cancelChatActiveInterrupts;
  return {
    ...actual,
    cancelChatActiveInterrupts: mocks.cancelChatActiveInterrupts
  };
});
vi.mock('@fastgpt/dal/db/transaction', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/dal/db/transaction')>()),
  runInTransaction: mocks.runInTransaction
}));
vi.mock('@fastgpt/service/core/workflow/checkpoint/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/workflow/checkpoint/service')>()),
  chatCheckpointService: {
    findByChat: mocks.findCheckpointByChat,
    deleteByChat: mocks.deleteCheckpointByChat
  }
}));
const realStopRef: {
  mod?: typeof import('@fastgpt/service/core/chat/stop');
} = vi.hoisted(() => ({}));
vi.mock('@fastgpt/service/core/chat/stop', async (importOriginal) => {
  realStopRef.mod = await importOriginal<typeof import('@fastgpt/service/core/chat/stop')>();
  return {
    setAgentRuntimeStop: mocks.setAgentRuntimeStop,
    shouldWorkflowStop: mocks.shouldWorkflowStop
  };
});
const realAuthHeaderRef: {
  fn?: typeof import('@/service/support/permission/auth/chatCompletion').authChatCompletionHeaderRequest;
} = vi.hoisted(() => ({}));
vi.mock('@/service/support/permission/auth/chatCompletion', async (importOriginal) => {
  realAuthHeaderRef.fn = (
    await importOriginal<typeof import('@/service/support/permission/auth/chatCompletion')>()
  ).authChatCompletionHeaderRequest;
  return {
    authChatCompletionHeaderRequest: mocks.authChatCompletionHeaderRequest,
    authShareChatRequest: mocks.authShareChatRequest
  };
});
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
vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  return {
    ...actual,
    injectRepo: vi.fn((token: Parameters<typeof actual.injectRepo>[0]) => {
      if (token === ChatRepoToken) {
        return {
          findInitDetailBySourceChatId: mocks.findInitDetailBySourceChatId,
          findAuthCheckBySourceChatId: mocks.findAuthCheckBySourceChatId
        };
      }
      if (token === ChatCheckpointRepoToken) {
        return mocks.hotChannelRepoEnabled
          ? {
              findByChat: mocks.findCheckpointByChat,
              findActiveRunByChat: mocks.findActiveRunByChat,
              enqueueActiveRunAnswers: mocks.enqueueActiveRunAnswers,
              clearActiveRun: mocks.clearActiveRun
            }
          : { findByChat: mocks.findCheckpointByChat };
      }
      if (token === ChatItemRepoToken) {
        return {
          findByDataId: mocks.findChatItemByDataId,
          findLatestActiveInteractiveTail: mocks.findLatestActiveInteractiveTail
        };
      }
      return actual.injectRepo(token);
    })
  };
});
vi.mock('@fastgpt/service/core/workflow/utils/fileLimits', () => ({
  getWorkflowFileLimits: mocks.getWorkflowFileLimits,
  prepareWorkflowFileQuery: mocks.prepareWorkflowFileQuery
}));
vi.mock('@fastgpt/service/core/chat/utils/prepare', () => ({
  preChatRound: mocks.preChatRound,
  sealLegacyTailInteractiveInTx: mocks.sealLegacyTailInteractiveInTx,
  updateChatItemInteractiveCardStatus: mocks.updateChatItemInteractiveCardStatus
}));
vi.mock('@fastgpt/service/core/chat/generationLease', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/chat/generationLease')>()),
  getChatGenerationLeaseState: mocks.getChatGenerationLeaseState,
  getChatGenerationStatuses: mocks.getChatGenerationStatuses,
  tryStartChatGenerationLease: mocks.tryStartChatGenerationLease
}));
vi.mock('@fastgpt/service/core/plugin/moderation/entry', () => ({
  checkEntryModeration: mocks.checkEntryModeration
}));
vi.mock('@fastgpt/service/core/workflow/interrupt/hotChannel', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@fastgpt/service/core/workflow/interrupt/hotChannel')>();
  mocks.realProbeWorkflowCommandSubscribers = actual.probeWorkflowCommandSubscribers;
  return {
    notifyWorkflowCommandWake: mocks.notifyWorkflowCommandWake,
    probeWorkflowCommandSubscribers: mocks.probeWorkflowCommandSubscribers
  };
});
vi.mock('@fastgpt/service/core/workflow/transport', () => ({
  getWorkflowRunTransport: () => ({
    mode: 'bullmq',
    shouldFallbackToLocal: mocks.shouldFallbackToLocal,
    enqueue: mocks.enqueue
  }),
  startLocalFallbackWorkflowRun: mocks.startLocalFallbackWorkflowRun
}));
vi.mock('@/service/core/workflow/realtimeWorker', () => ({
  ensureAppWorkflowLoopbackRegistered: vi.fn()
}));

import cancelHandler from '@/pages/api/core/chat/interrupt/cancel';
import submitHandler from '@/pages/api/core/chat/interrupt/submit';
import stopHandler from '@/pages/api/v2/chat/stop';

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

const makeFormEntry = (interruptId: string, nodeId = 'form1', description = 'Fill') => ({
  interruptId,
  scopePath: `root/${nodeId}`,
  priority: 1 as const,
  rootEntryNodeId: nodeId,
  sourceNodeId: nodeId,
  prompt: { type: 'userInput' as const, params: { description, inputForm: [] } }
});

const makeSelectEntry = (interruptId: string, nodeId = 'select1', description = 'Confirm') => ({
  interruptId,
  scopePath: `root/${nodeId}`,
  priority: 1 as const,
  rootEntryNodeId: nodeId,
  sourceNodeId: nodeId,
  prompt: {
    type: 'userSelect' as const,
    params: { description, userSelectOptions: [{ key: 'y', value: 'Yes' }] }
  }
});

const makePreparedRound = (overrides: Record<string, unknown> = {}) => ({
  chatId: 'chat-1',
  responseChatItemId: 'ai-1',
  runId: 'run-cold-1',
  epoch: 1,
  handoffGenerationLease: vi.fn(),
  getGenerationLeaseValue: () => 'lease-val',
  getGenerationLeaseRecovery: () => ({ reusePreviousAi: true }),
  shouldPersistChatRound: true,
  shouldFinalizePreparedRound: false,
  ...overrides
});

describe('POST /api/core/chat/interrupt/cancel & submit', () => {
  const appId = createEntityId();
  const teamId = createEntityId();
  const tmbId = createEntityId();

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authChatCompletionHeaderRequest.mockResolvedValue({
      teamId,
      tmbId,
      app: { _id: appId, type: AppTypeEnum.workflow },
      showCite: true,
      authType: AuthUserTypeEnum.token,
      isTestChat: false,
      canWrite: true,
      sourceName: 'Test App',
      publishSource: { type: ChatSourceEnum.online },
      responseAllData: true,
      canReadModerationRecords: true,
      hasVerifiedMember: true,
      showRunningStatus: true
    });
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
    mocks.findAuthCheckBySourceChatId.mockResolvedValue(null);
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
    mocks.getChatGenerationStatuses.mockResolvedValue(new Map());
    mocks.findActiveRunByChat.mockResolvedValue(null);
    mocks.checkEntryModeration.mockResolvedValue(undefined);
    mocks.enqueueActiveRunAnswers.mockResolvedValue({ status: 'not_running' });
    mocks.clearActiveRun.mockResolvedValue(undefined);
    mocks.hotChannelRepoEnabled = true;
    mocks.findCheckpointByChat.mockResolvedValue(null);
    mocks.deleteCheckpointByChat.mockResolvedValue(0);
    mocks.findChatItemByDataId.mockResolvedValue(null);
    mocks.findLatestActiveInteractiveTail.mockResolvedValue(null);
    mocks.sealLegacyTailInteractiveInTx.mockResolvedValue([]);
    mocks.tryStartChatGenerationLease.mockResolvedValue({
      releaseIfOwned: vi.fn(async () => true),
      getLeaseValue: () => 'cancel-lease-token',
      leaseLostSignal: new AbortController().signal
    });
    mocks.setAgentRuntimeStop.mockResolvedValue(undefined);
    mocks.shouldWorkflowStop.mockResolvedValue(false);
    mocks.notifyWorkflowCommandWake.mockResolvedValue(undefined);
    mocks.probeWorkflowCommandSubscribers.mockResolvedValue(true);
  });

  it('cancels active interrupts after authenticating chat target ownership', async () => {
    mocks.authChatTargetCrud.mockResolvedValue({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      teamId,
      tmbId,
      chat: { chatId: 'chat-1', tmbId, source: ChatSourceEnum.online }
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

  it('returns hot-running expired interrupt IDs through real cancelChatActiveInterrupts when worker self-finalizes and deletes checkpoint, excluding historical expired and submitted cards', async () => {
    vi.useFakeTimers();
    try {
      const aiItemId = createEntityId();
      mocks.authChatTargetCrud.mockResolvedValue({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        teamId,
        tmbId,
        chat: { chatId: 'chat-hot-api-cancel', tmbId, source: ChatSourceEnum.online }
      });
      mocks.cancelChatActiveInterrupts.mockImplementation((params) =>
        mocks.realCancelChatActiveInterrupts!(params)
      );

      // 首次热取消：快分支已早推 hot_fast_id，慢分支运行中；等待释租期间 Worker 自行落库并删除 chat_checkpoints
      mocks.getChatGenerationLeaseState
        .mockResolvedValueOnce({
          status: ChatGenerateStatusEnum.generating,
          runId: 'run-hot-api-1'
        })
        .mockResolvedValueOnce({
          status: ChatGenerateStatusEnum.done
        })
        // 第二次重复取消：空闲态幂等
        .mockResolvedValueOnce({
          status: ChatGenerateStatusEnum.done
        });

      mocks.findCheckpointByChat
        .mockResolvedValueOnce({
          _id: createEntityId(),
          teamId,
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatId: 'chat-hot-api-cancel',
          aiChatItemDataId: 'ai-hot-api-1',
          scopes: {},
          pendingInterrupts: [],
          activeRun: {
            runId: 'run-hot-api-1',
            activeInterrupts: [makeSelectEntry('hot_fast_id', 'fast1', 'Fast Card')],
            consumedInterruptIds: ['card_submitted'],
            queuedAnswers: []
          },
          createdAt: new Date(),
          updatedAt: new Date()
        })
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null);

      mocks.findChatItemByDataId
        // 停止前该复用 AI 消息上已存在旧轮过期卡 old_expired
        .mockResolvedValueOnce({
          _id: aiItemId,
          dataId: 'ai-hot-api-1',
          obj: ChatRoleEnum.AI,
          value: [
            {
              interactive: {
                type: 'userSelect',
                interruptId: 'old_expired',
                status: 'expired',
                params: { description: 'Old', userSelectOptions: [] }
              }
            }
          ]
        })
        // 停机后 Worker 写回终态：old_expired 保留，card_submitted 已提交，hot_fast_id 置为 expired
        .mockResolvedValueOnce({
          _id: aiItemId,
          dataId: 'ai-hot-api-1',
          obj: ChatRoleEnum.AI,
          value: [
            {
              interactive: {
                type: 'userSelect',
                interruptId: 'old_expired',
                status: 'expired',
                params: { description: 'Old', userSelectOptions: [] }
              }
            },
            {
              interactive: {
                type: 'userSelect',
                interruptId: 'card_submitted',
                status: 'submitted',
                params: { description: 'Submitted', userSelectOptions: [], userSelectedVal: 'Yes' }
              }
            },
            {
              interactive: {
                type: 'userSelect',
                interruptId: 'hot_fast_id',
                status: 'expired',
                params: { description: 'Fast Card', userSelectOptions: [] }
              }
            }
          ]
        });

      const firstPending = cancelHandler(
        createReq({ appId, chatId: 'chat-hot-api-cancel' }),
        createRes()
      );
      await vi.advanceTimersByTimeAsync(150);
      expect(await firstPending).toEqual({
        cancelled: true,
        expiredInterruptIds: ['hot_fast_id']
      });

      const secondResult = await cancelHandler(
        createReq({ appId, chatId: 'chat-hot-api-cancel' }),
        createRes()
      );
      expect(secondResult).toEqual({
        cancelled: false,
        expiredInterruptIds: []
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('submits multi-card interrupt answers via cold resume, hands off lease, and returns streamMode=attach', async () => {
    const handoffGenerationLease = vi.fn();
    const releaseGenerationLeaseIfOwned = vi.fn();
    const entryA = { ...makeFormEntry('int-a', 'formA', 'A'), nodeName: 'Form A' };
    const entryB = { ...makeSelectEntry('int-b', 'selectB', 'B'), nodeName: 'Select B' };

    mocks.preChatRound.mockResolvedValue(
      makePreparedRound({
        generationToken: 'tok-1',
        handoffGenerationLease,
        releaseGenerationLeaseIfOwned,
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
      })
    );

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
    mocks.preChatRound.mockResolvedValue(
      makePreparedRound({ runId: 'run-fail', releaseGenerationLeaseIfOwned })
    );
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
    mocks.getChatGenerationLeaseState.mockResolvedValueOnce({
      status: ChatGenerateStatusEnum.generating,
      runId: 'run-hot-live',
      epoch: 1
    });
    mocks.findActiveRunByChat.mockResolvedValueOnce({
      runId: 'run-hot-live',
      activeInterrupts: [makeFormEntry('int-hot-1', 'form1', 'Fill city')],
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

    // 热路径包含 password 表单字段：入库 queuedAnswers 必须加密无明文，外发 checkEntryModeration 不含明文与密文
    mocks.checkEntryModeration.mockClear();
    mocks.enqueueActiveRunAnswers.mockClear();
    mocks.getChatGenerationLeaseState.mockResolvedValueOnce({
      status: ChatGenerateStatusEnum.generating,
      runId: 'run-hot-pw',
      epoch: 1
    });
    mocks.findActiveRunByChat.mockResolvedValueOnce({
      runId: 'run-hot-pw',
      activeInterrupts: [
        {
          interruptId: 'int-hot-pw',
          scopePath: 'root/formPw',
          priority: 1 as const,
          rootEntryNodeId: 'formPw',
          sourceNodeId: 'formPw',
          prompt: {
            type: 'userInput' as const,
            params: {
              description: 'Credentials',
              inputForm: [
                {
                  type: FlowNodeInputTypeEnum.password,
                  key: 'apiKey',
                  label: 'API Key',
                  required: true
                },
                { type: FlowNodeInputTypeEnum.input, key: 'note', label: 'Note', required: false }
              ]
            }
          }
        }
      ],
      consumedInterruptIds: [],
      queuedAnswers: []
    });
    mocks.enqueueActiveRunAnswers.mockResolvedValueOnce({
      status: 'accepted',
      acceptedInterruptIds: ['int-hot-pw'],
      runId: 'run-hot-pw'
    });

    await submitHandler(
      createReq({
        appId,
        chatId: 'chat-hot-pw',
        answers: [{ interruptId: 'int-hot-pw', payload: { apiKey: 'sk-super-secret', note: 'hi' } }]
      }),
      createRes()
    );

    const moderationArg = JSON.stringify(mocks.checkEntryModeration.mock.calls[0]?.[0]?.query);
    expect(moderationArg).toContain('hi');
    expect(moderationArg).not.toContain('sk-super-secret');
    expect(moderationArg).not.toContain('"secret"');
    const enqueuedPayload = mocks.enqueueActiveRunAnswers.mock.calls[0]?.[0]?.answers?.[0]?.payload;
    expect(JSON.stringify(enqueuedPayload)).not.toContain('sk-super-secret');
    expect(enqueuedPayload?.apiKey).toMatchObject({ secret: expect.any(String) });
    expect(decryptSecretValue(enqueuedPayload?.apiKey)).toBe('sk-super-secret');
  });

  it('waits out DB seal handoff window and falls back seamlessly to cold resume (streamMode=attach)', async () => {
    vi.useFakeTimers();
    try {
      const handoffGenerationLease = vi.fn();
      const closingEntry = makeSelectEntry('int-closing-1');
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
      mocks.preChatRound.mockResolvedValueOnce(
        makePreparedRound({
          chatId: 'chat-closing',
          runId: 'run-cold-2',
          handoffGenerationLease,
          answeringInterrupt: closingEntry,
          answeringInterrupts: [{ entry: closingEntry, payload: 'Yes', isStructuredAnswer: true }]
        })
      );

      const pending = submitHandler(
        createReq({
          appId,
          chatId: 'chat-closing',
          answers: [{ interruptId: 'int-closing-1', payload: 'Yes' }]
        }),
        createRes()
      );
      await vi.advanceTimersByTimeAsync(150);
      const result = await pending;

      expect(result).toEqual({
        runId: 'run-cold-2',
        epoch: 1,
        streamMode: 'attach',
        acceptedInterruptIds: ['int-closing-1']
      });
      expect(mocks.preChatRound).toHaveBeenCalledTimes(1);
      expect(mocks.enqueue).toHaveBeenCalledTimes(1);
      expect(handoffGenerationLease).toHaveBeenCalledTimes(1);

      // 未实现可选热通道方法的方言仓储：submit 等待释租并无缝降级冷恢复，cancel 跳过可选 clearActiveRun 不抛错
      mocks.hotChannelRepoEnabled = false;
      mocks.getChatGenerationLeaseState
        .mockResolvedValueOnce({
          status: ChatGenerateStatusEnum.generating,
          runId: 'run-cold-dialect',
          epoch: 1
        })
        .mockResolvedValueOnce({ status: ChatGenerateStatusEnum.done });
      mocks.preChatRound.mockResolvedValueOnce(
        makePreparedRound({
          chatId: 'chat-cold-dialect',
          runId: 'run-cold-dialect-resumed',
          handoffGenerationLease,
          answeringInterrupt: closingEntry,
          answeringInterrupts: [{ entry: closingEntry, payload: 'Yes', isStructuredAnswer: true }]
        })
      );
      const coldPending = submitHandler(
        createReq({
          appId,
          chatId: 'chat-cold-dialect',
          answers: [{ interruptId: 'int-closing-1', payload: 'Yes' }]
        }),
        createRes()
      );
      await vi.advanceTimersByTimeAsync(150);
      expect(await coldPending).toEqual({
        runId: 'run-cold-dialect-resumed',
        epoch: 1,
        streamMode: 'attach',
        acceptedInterruptIds: ['int-closing-1']
      });

      mocks.getChatGenerationLeaseState
        .mockResolvedValueOnce({
          status: ChatGenerateStatusEnum.generating,
          runId: 'run-cold-stop'
        })
        .mockResolvedValueOnce({ status: ChatGenerateStatusEnum.done });
      const coldCancelPending = mocks.realCancelChatActiveInterrupts!({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: 'chat-cold-dialect',
        teamId
      });
      await vi.advanceTimersByTimeAsync(150);
      expect(await coldCancelPending).toEqual({ cancelled: true, expiredInterruptIds: [] });
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects cold fallback for chatTest draft sessions instead of executing published version', async () => {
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
    // 1. 热路径缺失 payload 的表单提交直接被拒绝，不入 DB 收件箱
    mocks.getChatGenerationLeaseState.mockResolvedValueOnce({
      status: ChatGenerateStatusEnum.generating,
      runId: 'run-hot-validate',
      epoch: 1
    });
    mocks.findActiveRunByChat.mockResolvedValueOnce({
      runId: 'run-hot-validate',
      activeInterrupts: [makeFormEntry('int-form-req')],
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
    mocks.preChatRound.mockResolvedValueOnce(
      makePreparedRound({
        chatId: 'chat-file-strip',
        runId: 'run-file-strip',
        answeringInterrupts: [
          {
            entry: makeFormEntry('int-file-1', 'form1', 'Upload'),
            payload: {
              docs: [{ key: privateKey, name: 'secret.pdf', type: 'file', url: privateUrl }]
            },
            isStructuredAnswer: true
          }
        ]
      })
    );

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

  it('returns streamMode=attach with runId/epoch when cold submit stops during entry moderation and rejects non-app OpenAPI targets', async () => {
    mocks.preChatRound.mockResolvedValueOnce({
      chatId: 'chat-mod-stop',
      responseChatItemId: 'ai-1',
      runId: 'run-mod-stop',
      epoch: 3,
      shouldPersistChatRound: false,
      shouldFinalizePreparedRound: false,
      stopped: true
    });

    const stoppedRes = await submitHandler(
      createReq({
        appId,
        chatId: 'chat-mod-stop',
        answers: [{ interruptId: 'int-1', payload: 'Yes' }]
      }),
      createRes()
    );
    expect(stoppedRes).toEqual({
      runId: 'run-mod-stop',
      epoch: 3,
      streamMode: 'attach',
      acceptedInterruptIds: []
    });

    // 公开 Schema 严格收窄为仅 App / App API Key / OutLink，显式传 skillId 被 Zod 边界直接拒绝
    await expect(
      submitHandler(
        createReq({
          skillId: createEntityId(),
          chatId: 'chat-skill',
          answers: [{ interruptId: 'int-1', payload: 'Yes' }]
        }),
        createRes()
      )
    ).rejects.toThrow();
  });

  it('enforces token + write permission fail-fast on chatTest sessions for both hot submit and cancel', async () => {
    const mockTestHeaderAuth = (overrides: Record<string, unknown> = {}) =>
      mocks.authChatCompletionHeaderRequest.mockResolvedValueOnce({
        teamId,
        tmbId,
        app: { _id: appId, type: AppTypeEnum.workflow },
        showCite: true,
        authType: AuthUserTypeEnum.token,
        isTestChat: true,
        canWrite: true,
        sourceName: 'Draft Test',
        publishSource: { type: ChatSourceEnum.test },
        responseAllData: true,
        canReadModerationRecords: true,
        hasVerifiedMember: true,
        showRunningStatus: true,
        ...overrides
      });
    const mockTestCrudAuth = (overrides: Record<string, unknown>) =>
      mocks.authChatTargetCrud.mockResolvedValueOnce({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        teamId,
        tmbId,
        authType: AuthUserTypeEnum.token,
        isProxy: false,
        canWrite: true,
        ...overrides
      });

    for (const item of [
      { bodyExtra: {}, auth: { canWrite: false } },
      { bodyExtra: {}, auth: { authType: AuthUserTypeEnum.apikey } },
      { bodyExtra: { authProxy: { tmbId } }, auth: {} }
    ]) {
      vi.clearAllMocks();
      mockTestHeaderAuth(item.auth);
      await expect(
        submitHandler(
          createReq({
            appId,
            chatId: 'chat-test-guarded',
            answers: [{ interruptId: 'int-hot-1', payload: 'Yes' }],
            ...item.bodyExtra
          }),
          createRes()
        )
      ).rejects.toBe(ChatErrEnum.unAuthChat);
      expect(mocks.getChatGenerationLeaseState).not.toHaveBeenCalled();
      expect(mocks.enqueueActiveRunAnswers).not.toHaveBeenCalled();
    }

    // 合法编辑者（token + !authProxy + canWrite）允许走 chatTest 热通道提交
    vi.clearAllMocks();
    mockTestHeaderAuth();
    mocks.getChatGenerationLeaseState.mockResolvedValueOnce({
      status: ChatGenerateStatusEnum.generating,
      runId: 'run-test-hot',
      epoch: 1
    });
    mocks.findActiveRunByChat.mockResolvedValueOnce({
      runId: 'run-test-hot',
      activeInterrupts: [makeSelectEntry('int-test-hot')],
      consumedInterruptIds: [],
      queuedAnswers: []
    });
    mocks.enqueueActiveRunAnswers.mockResolvedValueOnce({
      status: 'accepted',
      acceptedInterruptIds: ['int-test-hot'],
      runId: 'run-test-hot'
    });
    expect(
      await submitHandler(
        createReq({
          appId,
          chatId: 'chat-test-guarded',
          answers: [{ interruptId: 'int-test-hot', payload: 'Yes' }]
        }),
        createRes()
      )
    ).toEqual({
      runId: 'run-test-hot',
      epoch: 1,
      streamMode: 'existing',
      acceptedInterruptIds: ['int-test-hot']
    });

    // 对称入口 cancel & v2/chat/stop：覆盖 publishSource.type='test' 与历史 source='test'，拒绝只读/API Key/authProxy，放行合法编辑者
    for (const badCancel of [
      {
        chat: { chatId: 'chat-test-1', publishSource: { type: ChatSourceEnum.test } },
        canWrite: false
      },
      {
        chat: { chatId: 'chat-test-2', source: ChatSourceEnum.test },
        authType: AuthUserTypeEnum.apikey
      },
      {
        chat: { chatId: 'chat-test-3', publishSource: { type: ChatSourceEnum.test } },
        isProxy: true
      }
    ]) {
      mocks.cancelChatActiveInterrupts.mockClear();
      mocks.setAgentRuntimeStop.mockClear();
      mockTestCrudAuth(badCancel);
      await expect(
        cancelHandler(createReq({ appId, chatId: badCancel.chat.chatId }), createRes())
      ).rejects.toBe(ChatErrEnum.unAuthChat);
      expect(mocks.cancelChatActiveInterrupts).not.toHaveBeenCalled();

      mockTestCrudAuth(badCancel);
      await expect(
        stopHandler(createReq({ appId, chatId: badCancel.chat.chatId }), createRes())
      ).rejects.toBe(ChatErrEnum.unAuthChat);
      expect(mocks.setAgentRuntimeStop).not.toHaveBeenCalled();
    }

    mockTestCrudAuth({ chat: { chatId: 'chat-test-ok', tmbId, source: ChatSourceEnum.test } });
    mocks.cancelChatActiveInterrupts.mockResolvedValueOnce({
      cancelled: true,
      expiredInterruptIds: ['int-test-1']
    });
    expect(await cancelHandler(createReq({ appId, chatId: 'chat-test-ok' }), createRes())).toEqual({
      cancelled: true,
      expiredInterruptIds: ['int-test-1']
    });

    mockTestCrudAuth({ chat: { chatId: 'chat-test-ok', tmbId, source: ChatSourceEnum.test } });
    mocks.getChatGenerationLeaseState.mockResolvedValueOnce({
      status: ChatGenerateStatusEnum.generating,
      runId: 'run-stop-ok',
      epoch: 1
    });
    expect(await stopHandler(createReq({ appId, chatId: 'chat-test-ok' }), createRes())).toEqual({
      success: true,
      completed: false,
      chatGenerateStatus: ChatGenerateStatusEnum.done
    });
    expect(mocks.setAgentRuntimeStop).toHaveBeenCalledOnce();
    expect(mocks.clearActiveRun).toHaveBeenCalledWith({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId: 'chat-test-ok',
      runId: 'run-stop-ok'
    });
  });

  it('enforces cross-user ReadChatLog and App API Key source guards, omits password fields in share hookUrl question, and rejects hot submit after stop', async () => {
    const otherTmbId = createEntityId();

    // 1. 非 root 仅持有 ReadChatLog 查看他人会话时，submit / cancel / stop 一律拒绝 403
    mocks.authChatCompletionHeaderRequest.mockResolvedValueOnce({
      teamId,
      tmbId,
      app: { _id: appId, type: AppTypeEnum.workflow },
      chat: { chatId: 'chat-other', tmbId: otherTmbId, source: ChatSourceEnum.online },
      showCite: true,
      authType: AuthUserTypeEnum.token,
      isTestChat: false,
      canWrite: true,
      isRoot: false,
      sourceName: 'App',
      publishSource: { type: ChatSourceEnum.online },
      responseAllData: true,
      canReadModerationRecords: true,
      hasVerifiedMember: true,
      showRunningStatus: true
    });
    await expect(
      submitHandler(
        createReq({
          appId,
          chatId: 'chat-other',
          answers: [{ interruptId: 'int-1', payload: 'Yes' }]
        }),
        createRes()
      )
    ).rejects.toBe(ChatErrEnum.unAuthChat);

    for (const badAuth of [
      // ReadChatLog 跨人写操作
      {
        chat: { chatId: 'chat-other', tmbId: otherTmbId, source: ChatSourceEnum.online },
        authType: AuthUserTypeEnum.token,
        isRoot: false
      },
      // App API Key 跨渠道越权操作 online / share / feishu 会话一律拒绝（白名单仅允许 api）
      {
        chat: { chatId: 'chat-web', tmbId: otherTmbId, source: ChatSourceEnum.online },
        authType: AuthUserTypeEnum.apikey,
        apiKeyType: 'app',
        isRoot: false
      },
      {
        chat: {
          chatId: 'chat-share-channel',
          tmbId: otherTmbId,
          source: ChatSourceEnum.share,
          publishSource: { type: ChatSourceEnum.share, id: 'share-id-1' }
        },
        authType: AuthUserTypeEnum.apikey,
        apiKeyType: 'app',
        isRoot: false
      },
      {
        chat: {
          chatId: 'chat-feishu-channel',
          tmbId: otherTmbId,
          source: ChatSourceEnum.feishu,
          publishSource: { type: ChatSourceEnum.feishu, id: 'feishu-id-1' }
        },
        authType: AuthUserTypeEnum.apikey,
        apiKeyType: 'app',
        isRoot: false
      }
    ]) {
      mocks.authChatTargetCrud.mockResolvedValueOnce({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        teamId,
        tmbId,
        ...badAuth
      });
      await expect(
        cancelHandler(createReq({ appId, chatId: badAuth.chat.chatId }), createRes())
      ).rejects.toBe(ChatErrEnum.unAuthChat);

      mocks.authChatTargetCrud.mockResolvedValueOnce({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        teamId,
        tmbId,
        ...badAuth
      });
      await expect(
        stopHandler(createReq({ appId, chatId: badAuth.chat.chatId }), createRes())
      ).rejects.toBe(ChatErrEnum.unAuthChat);
    }

    // App API Key 在 submit 入口操作 online 会话同样被拒绝；操作 api 会话放行
    mocks.authChatCompletionHeaderRequest.mockResolvedValueOnce({
      teamId,
      tmbId,
      app: { _id: appId, type: AppTypeEnum.workflow },
      chat: { chatId: 'chat-web', tmbId: otherTmbId, source: ChatSourceEnum.online },
      showCite: true,
      authType: AuthUserTypeEnum.apikey,
      apiKeyType: 'app',
      isTestChat: false,
      canWrite: true,
      isRoot: false,
      sourceName: 'App',
      publishSource: { type: ChatSourceEnum.api },
      responseAllData: true,
      canReadModerationRecords: true,
      hasVerifiedMember: true,
      showRunningStatus: true
    });
    await expect(
      submitHandler(
        createReq({
          appId,
          chatId: 'chat-web',
          answers: [{ interruptId: 'int-1', payload: 'Yes' }]
        }),
        createRes()
      )
    ).rejects.toBe(ChatErrEnum.unAuthChat);

    // 2. 外链 shareId 鉴权后回调 resolveQuestion：
    // 先校验 chat 存在性、publishSource 与 outLinkUid，再查 checkpoint 剥离 password；
    // 同时模拟真实 authOutLinkChatStart 返回 authType=token 且外链已交接（outLink.tmbId !== chat.tmbId），合法访客须放行；
    // 对象与 JSON 字符串形态输出完全一致脱敏预览，不可解析字符串 fail-closed 返回空串。
    const sharePublishSource = { type: ChatSourceEnum.share, id: 'outlink-doc-1' } as const;
    const sharePwCheckpoint = {
      _id: createEntityId(),
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId: 'chat-share-pw',
      aiChatItemDataId: 'ai-1',
      scopes: {},
      pendingInterrupts: [
        {
          interruptId: 'int-share-pw',
          scopePath: 'root/formPw',
          priority: 1 as const,
          rootEntryNodeId: 'formPw',
          sourceNodeId: 'formPw',
          prompt: {
            type: 'userInput' as const,
            params: {
              description: 'Secret form',
              inputForm: [
                {
                  type: FlowNodeInputTypeEnum.password,
                  key: 'secretToken',
                  label: 'Token',
                  required: true
                },
                {
                  type: FlowNodeInputTypeEnum.password,
                  key: 'secretObj',
                  label: 'Obj',
                  required: true
                },
                {
                  type: FlowNodeInputTypeEnum.input,
                  key: 'publicNote',
                  label: 'Note',
                  required: false
                }
              ]
            }
          }
        }
      ],
      createdAt: new Date(),
      updatedAt: new Date()
    };
    const runSharePwPreview = async (
      payload: unknown,
      opts: { runId?: string; rejectAuth?: boolean } = {}
    ) => {
      let question = 'unset';
      mocks.findAuthCheckBySourceChatId.mockResolvedValueOnce({
        _id: createEntityId(),
        teamId,
        tmbId: otherTmbId,
        outLinkUid: 'share-uid-1',
        source: ChatSourceEnum.share,
        publishSource: sharePublishSource
      });
      mocks.findCheckpointByChat.mockResolvedValueOnce(sharePwCheckpoint);
      mocks.authShareChatRequest.mockImplementationOnce(async (params) => {
        question = await params.resolveQuestion?.({
          appId,
          teamId,
          publishSource: sharePublishSource,
          outLinkUid: 'share-uid-1',
          hasVerifiedMember: false
        });
        if (opts.rejectAuth) throw ChatErrEnum.unAuthChat;
        return {
          teamId,
          tmbId,
          app: { _id: appId, type: AppTypeEnum.workflow },
          // 真实场景：外链交接后 outLink.tmbId (tmbId) !== chat.tmbId (otherTmbId)，且 authOutLinkChatStart 返回 authType=token
          chat: {
            chatId: 'chat-share-pw',
            tmbId: otherTmbId,
            outLinkUid: 'share-uid-1',
            source: ChatSourceEnum.share,
            publishSource: sharePublishSource
          },
          showCite: true,
          authType: AuthUserTypeEnum.token,
          uid: 'share-uid-1',
          sourceName: 'Share',
          publishSource: sharePublishSource,
          responseAllData: false,
          canReadModerationRecords: false,
          hasVerifiedMember: false,
          showRunningStatus: false
        };
      });
      if (!opts.rejectAuth) {
        mocks.preChatRound.mockResolvedValueOnce(
          makePreparedRound({ chatId: 'chat-share-pw', runId: opts.runId ?? 'run-share-pw' })
        );
      }
      const req = createReq({
        outLinkAuthData: { shareId: 'share-1', outLinkUid: 'share-uid-1' },
        chatId: 'chat-share-pw',
        answers: [{ interruptId: 'int-share-pw', payload }]
      });
      if (opts.rejectAuth) {
        await expect(submitHandler(req, createRes())).rejects.toBe(ChatErrEnum.unAuthChat);
        return { question, res: undefined };
      }
      const res = await submitHandler(req, createRes());
      return { question, res };
    };

    const secretPayloadObj = {
      secretToken: 'plain-secret-123',
      secretObj: { value: 'obj-secret-456' },
      publicNote: 'visible-note'
    };
    const objPreview = await runSharePwPreview(secretPayloadObj, { runId: 'run-share-pw' });
    expect(objPreview.res).toMatchObject({ runId: 'run-share-pw', streamMode: 'attach' });
    expect(objPreview.question).toContain('visible-note');
    expect(objPreview.question).not.toContain('plain-secret-123');
    expect(objPreview.question).not.toContain('obj-secret-456');

    const strPreview = await runSharePwPreview(JSON.stringify(secretPayloadObj), {
      runId: 'run-share-pw-str'
    });
    expect(strPreview.question).toBe(objPreview.question);
    expect(strPreview.question).not.toContain('plain-secret-123');
    expect(strPreview.question).not.toContain('obj-secret-456');

    const invalidPreview = await runSharePwPreview('{"secretToken":"leak-raw"', {
      rejectAuth: true
    });
    expect(invalidPreview.question).toBe('');

    // #5054579519：热提交在入队前拒绝归一化为空的必填 fileSelect，并将补齐后的 defaultValue 写入收件箱
    mocks.getChatGenerationLeaseState.mockResolvedValueOnce({
      status: ChatGenerateStatusEnum.generating,
      runId: 'run-hot-form-val',
      epoch: 1
    });
    const hotFormEntry = {
      interruptId: 'int-hot-form-val',
      scopePath: 'root/formHot',
      priority: 1 as const,
      rootEntryNodeId: 'formHot',
      sourceNodeId: 'formHot',
      prompt: {
        type: 'userInput' as const,
        params: {
          description: 'Hot form',
          inputForm: [
            {
              type: FlowNodeInputTypeEnum.input,
              key: 'name',
              label: 'Name',
              required: true,
              defaultValue: 'Alice'
            },
            {
              type: FlowNodeInputTypeEnum.fileSelect,
              key: 'docs',
              label: 'Docs',
              required: true
            }
          ]
        }
      }
    };
    mocks.findActiveRunByChat.mockResolvedValueOnce({
      runId: 'run-hot-form-val',
      activeInterrupts: [hotFormEntry],
      consumedInterruptIds: [],
      queuedAnswers: []
    });
    mocks.enqueueActiveRunAnswers.mockClear();
    await expect(
      submitHandler(
        createReq({
          appId,
          chatId: 'chat-hot-form-val',
          answers: [
            {
              interruptId: 'int-hot-form-val',
              payload: { docs: [{ name: 'missing-url.pdf' }] }
            }
          ]
        }),
        createRes()
      )
    ).rejects.toThrow('Required interactive form field is missing: docs');
    expect(mocks.enqueueActiveRunAnswers).not.toHaveBeenCalled();

    mocks.getChatGenerationLeaseState.mockResolvedValueOnce({
      status: ChatGenerateStatusEnum.generating,
      runId: 'run-hot-form-val',
      epoch: 1
    });
    mocks.findActiveRunByChat.mockResolvedValueOnce({
      runId: 'run-hot-form-val',
      activeInterrupts: [hotFormEntry],
      consumedInterruptIds: [],
      queuedAnswers: []
    });
    mocks.enqueueActiveRunAnswers.mockResolvedValueOnce({
      status: 'accepted',
      acceptedInterruptIds: ['int-hot-form-val'],
      runId: 'run-hot-form-val'
    });
    await submitHandler(
      createReq({
        appId,
        chatId: 'chat-hot-form-val',
        answers: [
          {
            interruptId: 'int-hot-form-val',
            payload: { docs: [{ name: 'ok.pdf', url: 'https://example.com/ok.pdf' }] }
          }
        ]
      }),
      createRes()
    );
    expect(mocks.enqueueActiveRunAnswers).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: 'run-hot-form-val',
        answers: [
          expect.objectContaining({
            interruptId: 'int-hot-form-val',
            payload: expect.objectContaining({ name: 'Alice' })
          })
        ]
      })
    );

    // #5054579512：迟到旧卡提交命中在途 v2 热运行时仅报过期，绝不停止 run-v2 或清空收件箱
    mocks.setAgentRuntimeStop.mockClear();
    mocks.clearActiveRun.mockClear();
    mocks.enqueueActiveRunAnswers.mockClear();
    mocks.getChatGenerationLeaseState.mockResolvedValueOnce({
      status: ChatGenerateStatusEnum.generating,
      runId: 'run-v2',
      epoch: 2
    });
    mocks.findActiveRunByChat.mockResolvedValueOnce({
      runId: 'run-v2',
      activeInterrupts: [makeSelectEntry('int-v2')],
      consumedInterruptIds: [],
      queuedAnswers: []
    });
    await expect(
      submitHandler(
        createReq({
          appId,
          chatId: 'chat-v2-hot',
          answers: [{ interruptId: 'int-v1-stale', payload: 'Yes' }]
        }),
        createRes()
      )
    ).rejects.toThrow(ChatErrEnum.chatInterruptExpired);
    expect(mocks.setAgentRuntimeStop).not.toHaveBeenCalled();
    expect(mocks.clearActiveRun).not.toHaveBeenCalled();
    expect(mocks.enqueueActiveRunAnswers).not.toHaveBeenCalled();

    // 未鉴权 chatId（不同 publishSource / 不同 outLinkUid）绝不得查询主库 checkpoint 或泄露原始答案
    mocks.findCheckpointByChat.mockClear();
    mocks.findAuthCheckBySourceChatId.mockResolvedValueOnce({
      _id: createEntityId(),
      teamId,
      tmbId: otherTmbId,
      outLinkUid: 'victim-uid',
      source: ChatSourceEnum.share,
      publishSource: { type: ChatSourceEnum.share, id: 'other-outlink-id' }
    });
    mocks.authShareChatRequest.mockImplementationOnce(async (params) => {
      await params.resolveQuestion?.({
        appId,
        teamId,
        publishSource: sharePublishSource,
        outLinkUid: 'attacker-uid',
        hasVerifiedMember: false
      });
      throw new Error('should have rejected mismatched publishSource');
    });
    await expect(
      submitHandler(
        createReq({
          outLinkAuthData: { shareId: 'share-1', outLinkUid: 'attacker-uid' },
          chatId: 'victim-chat-1',
          answers: [{ interruptId: 'int-victim', payload: { secretToken: 'must-not-leak' } }]
        }),
        createRes()
      )
    ).rejects.toBe(ChatErrEnum.unAuthChat);
    expect(mocks.findCheckpointByChat).not.toHaveBeenCalled();

    let unmatchedQuestion = 'unset';
    mocks.findAuthCheckBySourceChatId.mockResolvedValueOnce({
      _id: createEntityId(),
      teamId,
      tmbId: otherTmbId,
      outLinkUid: 'victim-uid',
      source: ChatSourceEnum.share,
      publishSource: sharePublishSource
    });
    mocks.authShareChatRequest.mockImplementationOnce(async (params) => {
      unmatchedQuestion = await params.resolveQuestion?.({
        appId,
        teamId,
        publishSource: sharePublishSource,
        outLinkUid: 'attacker-uid',
        hasVerifiedMember: false
      });
      throw ChatErrEnum.unAuthChat;
    });
    await expect(
      submitHandler(
        createReq({
          outLinkAuthData: { shareId: 'share-1', outLinkUid: 'attacker-uid' },
          chatId: 'victim-chat-2',
          answers: [{ interruptId: 'int-missing', payload: { secretToken: 'must-not-leak' } }]
        }),
        createRes()
      )
    ).rejects.toBe(ChatErrEnum.unAuthChat);
    expect(unmatchedQuestion).toBe('');
    expect(mocks.findCheckpointByChat).not.toHaveBeenCalled();

    // 3-4. stop 已落盘拒 409；死 Worker 拒 409（零写/不删租约）；A1 封口交接窗回落冷恢复 200；瞬时重连（0→1）正常入队
    const activeDoc = (runId: string) => ({
      runId,
      activeInterrupts: [makeSelectEntry('int-hot-1')],
      consumedInterruptIds: [],
      queuedAnswers: []
    });
    const gen = (runId: string) => ({ status: ChatGenerateStatusEnum.generating, runId, epoch: 1 });
    const runHotProbe = (opts: {
      runId: string;
      publish?: () => Promise<number>;
      recheck?: 'same' | 'sealed';
    }) => {
      mocks.getChatGenerationLeaseState.mockResolvedValueOnce(gen(opts.runId));
      mocks.findActiveRunByChat.mockResolvedValueOnce(activeDoc(opts.runId));
      if (opts.recheck === 'same') {
        mocks.getChatGenerationLeaseState.mockResolvedValueOnce(gen(opts.runId));
        mocks.findActiveRunByChat.mockResolvedValueOnce(activeDoc(opts.runId));
      } else if (opts.recheck === 'sealed') {
        mocks.getChatGenerationLeaseState
          .mockResolvedValueOnce(gen(opts.runId))
          .mockResolvedValueOnce({ status: ChatGenerateStatusEnum.done });
        mocks.findActiveRunByChat.mockResolvedValueOnce(null);
      }
      if (opts.publish) {
        mocks.probeWorkflowCommandSubscribers.mockImplementationOnce((p) =>
          mocks.realProbeWorkflowCommandSubscribers!({
            ...p,
            redis: { publish: opts.publish! },
            retryDelayMs: 0
          })
        );
      }
      return submitHandler(
        createReq({
          appId,
          chatId: `c-${opts.runId}`,
          answers: [{ interruptId: 'int-hot-1', payload: 'Yes' }]
        }),
        createRes()
      );
    };
    mocks.shouldWorkflowStop.mockResolvedValueOnce(true);
    mocks.enqueueActiveRunAnswers.mockClear();
    await expect(runHotProbe({ runId: 'run-stopping' })).rejects.toBe(ChatErrEnum.chatIsGenerating);
    expect(mocks.enqueueActiveRunAnswers).not.toHaveBeenCalled();

    // 窗口 A：写前未停止但 enqueueActiveRunAnswers 返回 accepted 后写后复核命中 stopSign，绝不唤醒或返 200
    mocks.shouldWorkflowStop.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    mocks.enqueueActiveRunAnswers.mockResolvedValueOnce({
      status: 'accepted',
      acceptedInterruptIds: ['int-hot-1'],
      runId: 'run-stop-after-enq'
    });
    mocks.notifyWorkflowCommandWake.mockClear();
    await expect(runHotProbe({ runId: 'run-stop-after-enq' })).rejects.toBe(
      ChatErrEnum.chatIsGenerating
    );
    expect(mocks.enqueueActiveRunAnswers).toHaveBeenCalledTimes(1);
    expect(mocks.notifyWorkflowCommandWake).not.toHaveBeenCalled();
    mocks.enqueueActiveRunAnswers.mockClear();

    const mkPub = () => vi.fn<() => Promise<number>>();
    for (const [runId, publish] of [
      ['run-dead', mkPub().mockResolvedValue(0)],
      ['run-probe-err', mkPub().mockRejectedValue(new Error('redis err'))],
      ['run-probe-0-err', mkPub().mockResolvedValueOnce(0).mockRejectedValueOnce(new Error('err'))]
    ] as const) {
      mocks.notifyWorkflowCommandWake.mockClear();
      mocks.clearActiveRun.mockClear();
      await expect(runHotProbe({ runId, publish, recheck: 'same' })).rejects.toBe(
        ChatErrEnum.chatIsGenerating
      );
      expect([
        publish.mock.calls.length,
        mocks.enqueueActiveRunAnswers.mock.calls.length,
        mocks.notifyWorkflowCommandWake.mock.calls.length,
        mocks.clearActiveRun.mock.calls.length
      ]).toEqual([2, 0, 0, 0]);
    }

    mocks.probeWorkflowCommandSubscribers.mockResolvedValueOnce(false);
    mocks.preChatRound.mockResolvedValueOnce(
      makePreparedRound({
        chatId: 'c-run-seal',
        runId: 'run-cold-seal',
        answeringInterrupts: [
          { entry: makeSelectEntry('int-hot-1'), payload: 'Yes', isStructuredAnswer: true }
        ]
      })
    );
    await expect(runHotProbe({ runId: 'run-seal', recheck: 'sealed' })).resolves.toMatchObject({
      runId: 'run-cold-seal',
      streamMode: 'attach',
      acceptedInterruptIds: ['int-hot-1']
    });

    const flakyPublish = vi
      .fn<() => Promise<number>>()
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(1);
    mocks.enqueueActiveRunAnswers.mockResolvedValueOnce({
      status: 'accepted',
      acceptedInterruptIds: ['int-hot-1'],
      runId: 'run-flaky'
    });
    await expect(runHotProbe({ runId: 'run-flaky', publish: flakyPublish })).resolves.toEqual({
      runId: 'run-flaky',
      epoch: 1,
      streamMode: 'existing',
      acceptedInterruptIds: ['int-hot-1']
    });
    expect([
      flakyPublish.mock.calls.length,
      mocks.enqueueActiveRunAnswers.mock.calls.length
    ]).toEqual([2, 1]);
  });

  it('passes supportsStreamReset: true on cold attach and hands off lease on enqueue_indeterminate', async () => {
    const { WorkflowServiceUnavailableError } =
      await import('@fastgpt/service/core/workflow/transport/errors');
    mocks.getChatGenerationLeaseState.mockResolvedValue({
      status: ChatGenerateStatusEnum.done
    });
    const handoffLease = vi.fn();
    const releaseLease = vi.fn(async () => undefined);
    const makeColdPrepared = (runId: string) =>
      makePreparedRound({
        chatId: 'chat-cold-stream-reset',
        runId,
        handoffGenerationLease: handoffLease,
        releaseGenerationLease: releaseLease,
        releaseGenerationLeaseIfOwned: releaseLease,
        answeringInterrupts: [
          { entry: makeSelectEntry('int-cold-1'), payload: 'Yes', isStructuredAnswer: true }
        ]
      });

    // 1. 冷附着即使无 x-fastgpt-stream-reset 请求头也显式透传 supportsStreamReset: true
    mocks.preChatRound.mockResolvedValueOnce(makeColdPrepared('run-cold-reset'));
    mocks.enqueue.mockClear();
    await expect(
      submitHandler(
        createReq({
          appId,
          chatId: 'chat-cold-stream-reset',
          answers: [{ interruptId: 'int-cold-1', payload: 'Yes' }]
        }),
        createRes()
      )
    ).resolves.toMatchObject({ runId: 'run-cold-reset', streamMode: 'attach' });
    expect(mocks.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          runId: 'run-cold-reset',
          supportsStreamReset: true
        })
      })
    );

    // 2. enqueue_indeterminate 保留租约交接（handoffGenerationLease），绝不释租
    handoffLease.mockClear();
    releaseLease.mockClear();
    mocks.preChatRound.mockResolvedValueOnce(makeColdPrepared('run-cold-indet'));
    mocks.enqueue.mockRejectedValueOnce(
      new WorkflowServiceUnavailableError({
        reason: 'enqueue_indeterminate',
        message: 'indeterminate enqueue'
      })
    );
    const res = createRes();
    await submitHandler(
      createReq({
        appId,
        chatId: 'chat-cold-stream-reset',
        answers: [{ interruptId: 'int-cold-1', payload: 'Yes' }]
      }),
      res
    );
    expect(handoffLease).toHaveBeenCalledTimes(1);
    expect(releaseLease).not.toHaveBeenCalled();

    // 3. 本地 fallback 路径必须透传 adoptLocalLease 与 handoffLocalLease，遇 I3 未知事务结果时交接租约且不释租
    handoffLease.mockClear();
    releaseLease.mockClear();
    mocks.startLocalFallbackWorkflowRun.mockClear();
    mocks.startLocalFallbackWorkflowRun.mockReturnValueOnce({
      promise: Promise.resolve({ kind: 'terminal', terminal: { status: 'completed' } }),
      detach: () => undefined
    });
    mocks.shouldFallbackToLocal.mockReturnValueOnce(true);
    mocks.preChatRound.mockResolvedValueOnce(makeColdPrepared('run-cold-local-fallback'));
    await expect(
      submitHandler(
        createReq({
          appId,
          chatId: 'chat-cold-stream-reset',
          answers: [{ interruptId: 'int-cold-1', payload: 'Yes' }]
        }),
        createRes()
      )
    ).resolves.toMatchObject({ runId: 'run-cold-local-fallback', streamMode: 'attach' });
    const localCall = mocks.startLocalFallbackWorkflowRun.mock.calls[0]?.[0];
    expect(localCall?.adoptLocalLease).toBeTypeOf('function');
    expect(localCall?.handoffLocalLease).toBeTypeOf('function');
    const adoptedRelease = localCall?.adoptLocalLease?.();
    expect(adoptedRelease).toBeTypeOf('function');
    localCall?.handoffLocalLease?.();
    expect(handoffLease).toHaveBeenCalledTimes(1);
    expect(releaseLease).not.toHaveBeenCalled();
    await adoptedRelease?.();
    expect(releaseLease).toHaveBeenCalledTimes(1);
  });

  it('blocks root authProxy ReadChatLog on foreign chat and strips isRoot on cold recovery', async () => {
    const o = await getUser('int-proxy-o');
    const m = await getUser('int-proxy-m', o.teamId);
    const n = await getUser('int-proxy-n', o.teamId);
    const { teamId: tid, tmbId: oid } = o;
    const p = await insertAppDoc({
      name: 'p',
      type: AppTypeEnum.workflow,
      teamId: tid,
      tmbId: oid
    });
    const appId = String(p._id);
    await insertResourcePermissionDoc({
      teamId: tid,
      tmbId: m.tmbId,
      resourceType: PerResourceTypeEnum.app,
      resourceId: appId,
      permission: AppReadChatLogRoleVal
    });
    mocks.authChatCompletionHeaderRequest.mockImplementation((x) => realAuthHeaderRef.fn!(x));
    const auth = {
      ...o,
      isRoot: true,
      authType: AuthUserTypeEnum.apikey,
      apiKeyType: ApiKeyTypeEnum.personal,
      apikey: 'k',
      apiKeyAuthProxy: true
    };
    const answers = [{ interruptId: 'i1', payload: 'Yes' }];
    const send = (b: Record<string, unknown>) =>
      submitHandler(Object.assign(createReq({ appId, answers, ...b }), { auth }), createRes());
    const src = ChatSourceEnum.api;
    const doc = (t: string) => ({ _id: createEntityId(), teamId: tid, tmbId: t, source: src });

    const proxy = { tmbId: m.tmbId };
    mocks.findAuthCheckBySourceChatId.mockResolvedValueOnce(doc(n.tmbId));
    await expect(send({ chatId: 'c-n', authProxy: proxy })).rejects.toBe(ChatErrEnum.unAuthChat);
    const sideEffects = [mocks.enqueueActiveRunAnswers, mocks.enqueue, mocks.preChatRound];
    expect(sideEffects.map((f) => f.mock.calls.length)).toEqual([0, 0, 0]);

    const answering = [{ entry: makeSelectEntry('i1'), payload: 'Yes', isStructuredAnswer: true }];
    const done = { status: ChatGenerateStatusEnum.done };
    for (const c of [
      { own: m.tmbId, runId: 'r-m', proxy, isRoot: false, tmbId: m.tmbId },
      { own: n.tmbId, runId: 'r-root', proxy: undefined, isRoot: true, tmbId: oid }
    ]) {
      mocks.findAuthCheckBySourceChatId.mockResolvedValueOnce(doc(c.own));
      mocks.getChatGenerationLeaseState.mockResolvedValueOnce(done);
      mocks.preChatRound.mockResolvedValueOnce(
        makePreparedRound({ chatId: c.runId, runId: c.runId, answeringInterrupts: answering })
      );
      const body = { chatId: c.runId, ...(c.proxy ? { authProxy: c.proxy } : {}) };
      await expect(send(body)).resolves.toMatchObject({ runId: c.runId, streamMode: 'attach' });
      expect(mocks.enqueue.mock.lastCall?.[0]?.input).toMatchObject({
        tmbId: c.tmbId,
        authPolicy: { isRoot: c.isRoot }
      });
    }
  });

  it('rejects delayed hot submit after stop+finally cleanup via runId receipt, keeps normal seal 200 and isolates next runId', async () => {
    const realStop = realStopRef.mod!;
    mocks.shouldWorkflowStop.mockImplementation((p, o) => realStop.shouldWorkflowStop(p, o));
    const chatId = `chat-stop-receipt-${createEntityId()}`;
    const scope = { sourceType: ChatSourceTypeEnum.app, sourceId: appId, chatId };
    const setupHot = (runId: string) => {
      mocks.getChatGenerationLeaseState.mockResolvedValueOnce({
        status: ChatGenerateStatusEnum.generating,
        runId,
        epoch: 1
      });
      mocks.findActiveRunByChat.mockResolvedValueOnce({
        runId,
        activeInterrupts: [makeSelectEntry('int-hot-1')],
        consumedInterruptIds: [],
        queuedAnswers: []
      });
    };
    const callHot = () =>
      submitHandler(
        createReq({ appId, chatId, answers: [{ interruptId: 'int-hot-1', payload: 'Yes' }] }),
        createRes()
      );

    // 1. 停止丢弃延迟返回：写库暂停期间 stop 写入 + clearActiveRun + worker finally delAgentRuntimeStopSign 全部完成，写后复核仍凭 runId 回执拒 409
    const runStopped = `run-stopped-${createEntityId()}`;
    const enqEntered = Promise.withResolvers<void>();
    const enqRelease = Promise.withResolvers<void>();
    setupHot(runStopped);
    mocks.notifyWorkflowCommandWake.mockClear();
    mocks.enqueueActiveRunAnswers.mockImplementationOnce(async () => {
      enqEntered.resolve();
      await enqRelease.promise;
      return { status: 'accepted', acceptedInterruptIds: ['int-hot-1'], runId: runStopped };
    });
    const stoppedSubmit = callHot();
    await enqEntered.promise;
    await realStop.setAgentRuntimeStop({ ...scope, runId: runStopped });
    await realStop.delAgentRuntimeStopSign({ ...scope, runId: runStopped });
    expect(await realStop.shouldWorkflowStop({ ...scope, runId: runStopped })).toBe(false);
    enqRelease.resolve();
    await expect(stoppedSubmit).rejects.toBe(ChatErrEnum.chatIsGenerating);
    expect(mocks.notifyWorkflowCommandWake).not.toHaveBeenCalled();

    // 2. 正常消费封口延迟返回：Worker 正常消费并封口、退订(0 订阅者)、释租、finally 清理完毕，写后复核无停止回执仍返回 200
    const runNormal = `run-normal-${createEntityId()}`;
    const okEntered = Promise.withResolvers<void>();
    const okRelease = Promise.withResolvers<void>();
    setupHot(runNormal);
    mocks.enqueueActiveRunAnswers.mockImplementationOnce(async () => {
      okEntered.resolve();
      await okRelease.promise;
      return { status: 'accepted', acceptedInterruptIds: ['int-hot-1'], runId: runNormal };
    });
    const normalSubmit = callHot();
    await okEntered.promise;
    await realStop.delAgentRuntimeStopSign({ ...scope, runId: runNormal });
    okRelease.resolve();
    await expect(normalSubmit).resolves.toEqual({
      runId: runNormal,
      epoch: 1,
      streamMode: 'existing',
      acceptedInterruptIds: ['int-hot-1']
    });

    // 3. 同会话下一轮新 runId 对照：旧 runStopped 停止回执绝不污染新 runNext
    const runNext = `run-next-${createEntityId()}`;
    setupHot(runNext);
    mocks.enqueueActiveRunAnswers.mockResolvedValueOnce({
      status: 'accepted',
      acceptedInterruptIds: ['int-hot-1'],
      runId: runNext
    });
    expect(
      await realStop.shouldWorkflowStop({ ...scope, runId: runNext }, { includeRunReceipt: true })
    ).toBe(false);
    await expect(callHot()).resolves.toMatchObject({
      runId: runNext,
      streamMode: 'existing',
      acceptedInterruptIds: ['int-hot-1']
    });
  });

  it('merges password variables via mergeChatRequestVariables on cold interrupt submit (hydrates masked placeholder and rejects raw ciphertext)', async () => {
    const { SecretMaskedValue } = await import('@fastgpt/global/common/secret/constants');
    const { getSecretCipherValue } = await import('@fastgpt/global/common/secret/utils');
    const { VariableInputEnum } = await import('@fastgpt/global/core/workflow/constants');
    const { UserConfigError } = await import('@fastgpt/global/common/error/utils');
    const { decryptSecret, encryptSecret } =
      await import('@fastgpt/service/common/secret/aes256gcm');

    const storedCipher = encryptSecret('INT-STORED-SECRET');
    const stolenCipher = encryptSecret('INT-STOLEN-SECRET');
    const passwordChatConfig = {
      variables: [
        {
          id: 'v-pwd',
          key: 'apiKey',
          label: 'API Secret',
          type: VariableInputEnum.password
        }
      ]
    };

    mocks.getChatGenerationLeaseState.mockResolvedValue({
      status: ChatGenerateStatusEnum.done
    });
    mocks.getAppLatestVersion.mockResolvedValue({
      versionId: createEntityId(),
      nodes: [],
      edges: [],
      chatConfig: passwordChatConfig
    });
    mocks.findInitDetailBySourceChatId.mockResolvedValue({
      _id: createEntityId(),
      teamId,
      tmbId,
      source: ChatSourceEnum.online,
      variables: {
        apiKey: { secret: storedCipher },
        kept: 'yes'
      }
    });

    // 1. 收到密码脱敏占位时回填会话库中保存的真实密文
    mocks.preChatRound.mockResolvedValueOnce(
      makePreparedRound({
        chatId: 'chat-cold-pwd',
        runId: 'run-cold-pwd',
        answeringInterrupts: [
          { entry: makeSelectEntry('int-pwd-1'), payload: 'Yes', isStructuredAnswer: true }
        ]
      })
    );
    mocks.enqueue.mockClear();
    await expect(
      submitHandler(
        createReq({
          appId,
          chatId: 'chat-cold-pwd',
          variables: { apiKey: { secret: SecretMaskedValue } },
          answers: [{ interruptId: 'int-pwd-1', payload: 'Yes' }]
        }),
        createRes()
      )
    ).resolves.toMatchObject({ runId: 'run-cold-pwd', streamMode: 'attach' });

    const enqueuedVars = mocks.enqueue.mock.lastCall?.[0]?.input?.variables as Record<
      string,
      unknown
    >;
    expect(decryptSecret(getSecretCipherValue(enqueuedVars?.apiKey))).toBe('INT-STORED-SECRET');
    expect(enqueuedVars?.kept).toBe('yes');

    // 2. 通过 key 或 label 别名提交真实密文一律拒绝，不进入 preChatRound / enqueue
    mocks.preChatRound.mockClear();
    mocks.enqueue.mockClear();
    await expect(
      submitHandler(
        createReq({
          appId,
          chatId: 'chat-cold-pwd',
          variables: { 'API Secret': { secret: stolenCipher } },
          answers: [{ interruptId: 'int-pwd-1', payload: 'Yes' }]
        }),
        createRes()
      )
    ).rejects.toThrow(UserConfigError);
    expect(mocks.preChatRound).not.toHaveBeenCalled();
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });
});
