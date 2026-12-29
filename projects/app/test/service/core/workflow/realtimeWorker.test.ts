import { injectRepo } from '@fastgpt/dal/db/container';
import type * as DalContainerModule from '@fastgpt/dal/db/container';
import type { AppRepository } from '@fastgpt/dal/db/repos/app/repo.type';
import { ChatCheckpointRepoToken } from '@fastgpt/dal/db/repos/chatCheckpoint/repo';
import { ChatItemResponseRepoToken } from '@fastgpt/dal/db/repos/chatItemResponse/repo';
import { ChatStepMemoRepoToken } from '@fastgpt/dal/db/repos/chatStepMemo/repo';
import { workflowRealtimeMQService } from '@fastgpt/dal/redis/bullmq/services/workflowRealtime';
import {
  markWorkflowRunNonReplayable,
  workflowRunStateStore
} from '@fastgpt/dal/redis/workflow/runState';
import {
  workflowRunPayloadStore,
  type WorkflowAppChatRunInput,
  type WorkflowAppTestRunInput,
  type WorkflowRunResultPayload
} from '@fastgpt/dal/redis/workflow/runPayload';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { UserConfigError, UserError } from '@fastgpt/global/common/error/utils';
import {
  ChatFileTypeEnum,
  ChatGenerateStatusEnum,
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum,
  NO_RECORD_CHAT_ID
} from '@fastgpt/global/core/chat/constants';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import {
  resetWorkflowShutdownStop,
  triggerWorkflowShutdownStop,
  WORKFLOW_SHUTDOWN_STOP_REASON
} from '@fastgpt/service/common/system/abort';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import {
  buildChatResponseOffloadKey,
  getS3ChatResponseOffloadSource
} from '@fastgpt/service/common/s3/sources/chatResponseOffload';
import type { FlowNodeInputItemType } from '@fastgpt/global/core/workflow/type/io';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import { WorkflowIOValueTypeEnum } from '@fastgpt/global/core/workflow/constants';
import { serverGetWorkflowToolRunUserQuery } from '@fastgpt/service/core/app/tool/workflowTool/utils';
import {
  assertWorkflowInputWithinTransportLimit,
  toTransportUserContent
} from '@fastgpt/service/core/workflow/transport/httpRunner';
import { getWorkflowServiceUnavailableI18nMessage } from '@fastgpt/service/core/workflow/transport/errors';
import { WorkflowEpochSupersededError } from '@fastgpt/service/core/workflow/transport/epochAuthority';
import { WorkflowNodeResponseWriter } from '@fastgpt/service/core/chat/nodeResponseStorage';
import { WorkflowStepMemoContext } from '@fastgpt/service/core/workflow/memo/context';
import { buildDeterministicNodeResponseId } from '@fastgpt/service/core/workflow/memo/policy';
import { WorkflowStreamWriter } from '@fastgpt/service/core/workflow/stream/writer';
import * as chatStopMod from '@fastgpt/service/core/chat/stop';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type AppFindByIdResult = NonNullable<Awaited<ReturnType<AppRepository['findById']>>>;

const mocks = vi.hoisted(() => ({
  findAppById: vi.fn<AppRepository['findById']>(),
  appOverrides: {} as Partial<AppRepository>,
  claimChatGenerationEpoch: vi.fn(),
  getAppVersionById: vi.fn(),
  getRunningUserInfoByTmbId: vi.fn(),
  getChatItems: vi.fn(),
  takeoverChatGenerationLease: vi.fn(),
  getChatGenerationLeaseState: vi.fn(),
  dispatchWorkFlow: vi.fn(),
  finalizeChatRound: vi.fn(),
  failChatRound: vi.fn(),
  syncGeneratedChatTitleFromUserContent: vi.fn(),
  updateApiKeyUsageById: vi.fn(),
  updateApiKeyUsage: vi.fn(),
  addOutLinkUsage: vi.fn(),
  pushResult2Remote: vi.fn(),
  recordUsage: vi.fn()
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof DalContainerModule>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'AppRepository',
    overrides: mocks.appOverrides
  });
});
vi.mock('@fastgpt/service/core/app/version/controller', () => ({
  getAppVersionById: mocks.getAppVersionById
}));
vi.mock('@fastgpt/service/support/user/team/utils', () => ({
  getRunningUserInfoByTmbId: mocks.getRunningUserInfoByTmbId
}));
vi.mock('@fastgpt/service/core/chat/controller', () => ({ getChatItems: mocks.getChatItems }));
vi.mock('@fastgpt/service/core/chat/generationLease', () => ({
  CHAT_GENERATION_LEASE_RENEW_INTERVAL_MS: 10_000,
  takeoverChatGenerationLease: mocks.takeoverChatGenerationLease,
  acquireOrTakeoverChatGenerationLeaseForRecovery: mocks.takeoverChatGenerationLease,
  acquireChatGenerationLeaseForSettlement: mocks.takeoverChatGenerationLease,
  inspectChatGenerationLeaseForRecoveryFailure: vi.fn(async () => ({
    ownership: 'owned' as const,
    release: async () => {}
  })),
  getChatGenerationLeaseState: mocks.getChatGenerationLeaseState
}));
vi.mock('@fastgpt/service/core/workflow/dispatch', () => ({
  dispatchWorkFlow: mocks.dispatchWorkFlow
}));
vi.mock('@fastgpt/service/core/chat/saveChat', () => ({
  claimChatGenerationEpoch: mocks.claimChatGenerationEpoch,
  finalizeChatRound: mocks.finalizeChatRound,
  failChatRound: mocks.failChatRound,
  updateInteractiveChat: vi.fn()
}));
vi.mock('@fastgpt/service/core/chat/title', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/core/chat/title')>();
  return {
    ...actual,
    syncGeneratedChatTitleFromUserContent: mocks.syncGeneratedChatTitleFromUserContent
  };
});
vi.mock('@fastgpt/service/support/openapi/tools', () => ({
  updateApiKeyUsageById: mocks.updateApiKeyUsageById,
  updateApiKeyUsage: mocks.updateApiKeyUsage
}));
vi.mock('@fastgpt/service/support/outLink/tools', () => ({
  addOutLinkUsage: mocks.addOutLinkUsage,
  pushResult2Remote: mocks.pushResult2Remote
}));
vi.mock('@fastgpt/service/core/app/record/service', () => ({
  appRecordService: { recordUsage: mocks.recordUsage }
}));

import {
  executeAppChatRealtimeRun,
  executeAppTestRealtimeRun,
  processWorkflowRealtimeJob
} from '@/service/core/workflow/realtimeWorker';

const createInput = (
  overrides: Partial<WorkflowAppChatRunInput> = {}
): WorkflowAppChatRunInput => ({
  kind: 'appChat',
  runId: 'run-worker-1',
  epoch: 1,
  teamId: 'team-1',
  tmbId: 'tmb-1',
  uid: 'uid-1',
  chatId: 'chat-worker-1',
  responseChatItemId: 'resp-worker-1',
  stream: true,
  enqueuedAt: Date.now(),
  shouldPersistChatRound: true,
  shouldFinalizePreparedRound: true,
  shouldGenerateTitle: true,
  requestContext: { lang: 'zh-CN', originIp: '10.0.0.1' },
  lease: {
    sourceType: ChatSourceTypeEnum.app,
    sourceId: 'app-1',
    chatId: 'chat-worker-1',
    expectedValue: 'http-lease-value',
    recovery: { responseChatItemId: 'resp-worker-1' }
  },
  entryModerationChecked: { queryChecked: true, variablesChecked: true },
  authorizedFiles: [],
  maxFileAmount: 5,
  maxBytesPerFile: 1024 * 1024,
  userContent: { obj: ChatRoleEnum.Human, value: [{ text: { content: 'hi' } }] },
  query: [{ text: { content: 'hi' } }],
  historyLimit: 6,
  apiVersion: 'v1',
  appId: 'app-1',
  appVersionId: 'ver-1',
  detail: true,
  showCite: true,
  showRunningStatus: false,
  responseAllData: false,
  workflowRetainDatasetCite: false,
  jsonRetainDatasetCite: false,
  authType: AuthUserTypeEnum.apikey,
  source: ChatSourceEnum.api,
  sourceName: 'api',
  apiKeyId: 'apikey-id-99',
  variables: {},
  ...overrides
});

const runAppChat = async (
  overrides: Partial<WorkflowAppChatRunInput> = {},
  extra: Partial<
    Omit<Parameters<typeof executeAppChatRealtimeRun>[0], 'input' | 'writer' | 'setResult'>
  > & {
    onFrame?: (frame: { seq: number; kind: string; payload: any }) => void;
  } = {}
) => {
  const input = createInput(overrides);
  const frames: Array<{ seq: number; kind: string; payload: any }> = [];
  const writer = new WorkflowStreamWriter({
    runId: input.runId,
    epoch: input.epoch,
    onLocalFrame: (frame) => {
      frames.push(frame);
      extra.onFrame?.(frame);
    }
  });
  const setResult = vi.fn<(_: WorkflowRunResultPayload) => Promise<void>>(async () => {});
  await executeAppChatRealtimeRun({ input, writer, setResult, ...extra });
  return { frames, writer, setResult };
};

describe('realtimeWorker executeAppChatRealtimeRun', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetWorkflowShutdownStop();
    mocks.appOverrides.findById = mocks.findAppById;
    mocks.claimChatGenerationEpoch.mockResolvedValue(true);
    const mockApp: Pick<AppFindByIdResult, '_id' | 'name' | 'type' | 'teamId' | 'tmbId'> = {
      _id: 'app-1',
      name: 'Test App',
      type: AppTypeEnum.simple,
      teamId: 'team-1',
      tmbId: 'tmb-owner'
    };
    mocks.findAppById.mockResolvedValue(mockApp as AppFindByIdResult);
    mocks.getAppVersionById.mockResolvedValue({
      versionId: 'ver-1',
      nodes: [],
      edges: [],
      chatConfig: {},
      resources: []
    });
    mocks.getRunningUserInfoByTmbId.mockResolvedValue({
      tmbId: 'tmb-1',
      teamId: 'team-1',
      username: 'alice',
      memberName: 'Alice'
    });
    mocks.getChatItems.mockResolvedValue({ histories: [] });
    mocks.takeoverChatGenerationLease.mockResolvedValue({
      acquired: true,
      leaseValue: 'wl',
      release: vi.fn(async () => {}),
      handoff: vi.fn()
    });
    mocks.syncGeneratedChatTitleFromUserContent.mockResolvedValue('Generated Title');
    mocks.finalizeChatRound.mockResolvedValue(undefined);
    mocks.failChatRound.mockResolvedValue(undefined);
    mocks.recordUsage.mockResolvedValue(undefined);
    vi.spyOn(workflowRunPayloadStore, 'deleteInput').mockResolvedValue(true);
  });

  afterEach(() => {
    resetWorkflowShutdownStop();
    vi.restoreAllMocks();
  });

  it('reports a rejected schedule to the stream without turning node errors into terminal errors', async () => {
    const message = 'common:api_error.workflow_dead_loop';
    for (const rejected of [false, true]) {
      mocks.dispatchWorkFlow.mockResolvedValueOnce({
        flowUsages: [],
        assistantResponses: [],
        newVariables: {},
        durationSeconds: 0,
        flatNodeResponses: [],
        workflowRuntimeSummary: { errorCount: 1, errorText: message },
        ...(rejected ? { scheduleError: new UserError(message) } : {})
      });
      const { frames } = await runAppChat({
        runId: 'schedule-' + rejected,
        shouldGenerateTitle: false
      });
      expect(frames.at(-1)).toMatchObject({
        kind: 'terminal',
        payload: rejected
          ? { status: 'error', error: { message, isUserError: true } }
          : { status: 'completed', finalError: message }
      });
    }
    expect(mocks.finalizeChatRound).toHaveBeenCalledTimes(2);
    expect(mocks.failChatRound).not.toHaveBeenCalled();
  });

  it('reconstructs query from userContent when omitted and bills API key using combined workflowRuntimeSummary totalPoints on memo recovery', async () => {
    mocks.dispatchWorkFlow.mockResolvedValueOnce({
      // 模拟 epoch 2 备忘短路：flowUsages 仅含新跑节点（3 pts），workflowRuntimeSummary.totalPoints 含全轮合计（15 pts）
      flowUsages: [{ totalPoints: 3 }],
      assistantResponses: [{ type: 'text', text: { content: 'ok' } }],
      newVariables: {},
      durationSeconds: 0.1,
      flatNodeResponses: [],
      workflowRuntimeSummary: { totalPoints: 15 },
      stopped: false
    });

    await runAppChat({
      runId: 'run-memo-billing',
      epoch: 2,
      chatId: 'shared-chat-id',
      query: undefined,
      shouldGenerateTitle: false
    });

    expect(mocks.dispatchWorkFlow).toHaveBeenCalledWith(
      expect.objectContaining({ query: [{ text: { content: 'hi' } }] })
    );
    expect(mocks.updateApiKeyUsageById).toHaveBeenCalledWith({
      apiKeyId: 'apikey-id-99',
      totalPoints: 15
    });
  });

  it('suppresses DB/billing on Worker CAS or local leaseLostSignal loss while preserving normal user stop & immediate releaseLocalLease', async () => {
    const stubLease = () => {
      let onLost: (() => void) | undefined;
      mocks.takeoverChatGenerationLease.mockImplementationOnce(
        async (opts: { onLeaseLost?: () => void }) => {
          onLost = opts.onLeaseLost;
          return { acquired: true, leaseValue: 'wl', release: vi.fn(async () => {}) };
        }
      );
      return () => onLost?.();
    };
    const baseRes = {
      flowUsages: [{ totalPoints: 99 }],
      assistantResponses: [{ type: 'text', text: { content: 'partial' } }],
      newVariables: {},
      durationSeconds: 0.2,
      flatNodeResponses: [],
      stopped: true
    };

    // 1. Worker CAS lease lost on return & throw -> zero DB/billing/failChatRound
    const lose1 = stubLease();
    mocks.dispatchWorkFlow.mockImplementationOnce(async () => (lose1(), baseRes));
    const r1 = await runAppChat({ runId: 'run-lost-1', shouldGenerateTitle: false });
    expect(mocks.finalizeChatRound).not.toHaveBeenCalled();
    expect(mocks.recordUsage).not.toHaveBeenCalled();
    expect(mocks.updateApiKeyUsageById).not.toHaveBeenCalled();
    expect(r1.frames.at(-1)).toMatchObject({ kind: 'terminal', payload: { status: 'error' } });

    const lose2 = stubLease();
    mocks.dispatchWorkFlow.mockImplementationOnce(async () => {
      lose2();
      throw new Error('aborted');
    });
    await runAppChat({ runId: 'run-lost-2', shouldGenerateTitle: false });
    expect(mocks.failChatRound).not.toHaveBeenCalled();

    // 2. Local fallback leaseLostSignal abort -> suppresses DB writes; normal local stop -> persists & calls releaseLocalLease
    const localLost = new AbortController();
    const localRel1 = vi.fn();
    mocks.dispatchWorkFlow.mockImplementationOnce(
      async () => (localLost.abort('lease_lost'), baseRes)
    );
    await runAppChat(
      { runId: 'run-local-lost', lease: undefined, shouldGenerateTitle: false },
      { isLocalExecution: true, leaseLostSignal: localLost.signal, releaseLocalLease: localRel1 }
    );
    expect(mocks.finalizeChatRound).not.toHaveBeenCalled();
    expect(localRel1).toHaveBeenCalledTimes(1);

    const localRel2 = vi.fn();
    mocks.dispatchWorkFlow.mockResolvedValueOnce(baseRes);
    await runAppChat(
      { runId: 'run-local-stop', lease: undefined, shouldGenerateTitle: false },
      { isLocalExecution: true, releaseLocalLease: localRel2 }
    );
    expect(mocks.finalizeChatRound).toHaveBeenCalledTimes(1);
    expect(localRel2).toHaveBeenCalledTimes(1);
  });

  it('loads live DB state, streams Worker title, bills by apiKeyId, enforces strict termination order, and separates stateless flowResponses', async () => {
    const timeline: string[] = [];
    let released = false;
    mocks.takeoverChatGenerationLease.mockResolvedValueOnce({
      acquired: true,
      leaseValue: 'wl-1',
      release: vi.fn(async () => {
        if (!released) {
          released = true;
          timeline.push('lease_release');
        }
      })
    });
    mocks.dispatchWorkFlow.mockImplementationOnce(async () => {
      timeline.push('dispatch_done');
      return {
        flowUsages: [{ totalPoints: 12 }],
        assistantResponses: [{ type: 'text', text: { content: 'hello' } }],
        newVariables: {},
        durationSeconds: 1.2,
        customFeedbacks: [],
        flatNodeResponses: [{ id: 'n1', moduleName: 'chat' }],
        usageId: 'u1',
        stopped: false
      };
    });
    mocks.finalizeChatRound.mockImplementationOnce(async () => {
      timeline.push('db_finalize');
    });

    const frames: Array<{ seq: number; kind: string; payload: any }> = [];
    const writer = new WorkflowStreamWriter({
      runId: 'run-worker-1',
      epoch: 1,
      onLocalFrame: (frame) => {
        frames.push(frame);
        if (frame.kind === 'terminal') timeline.push('stream_terminal');
        else if (
          frame.kind === 'sse' &&
          (frame.payload as { items: Array<{ data: string }> }).items.some((i) =>
            i.data.includes('"finish_reason":"stop"')
          )
        ) {
          timeline.push('stream_answer_stop');
        }
      }
    });
    const fenceSpy = vi.spyOn(writer, 'fence').mockImplementation(async () => {
      timeline.push('writer_fence');
    });
    const setResult = vi.fn<(_: WorkflowRunResultPayload) => Promise<void>>(async () => {});
    await executeAppChatRealtimeRun({ input: createInput(), writer, setResult });

    expect(mocks.getAppVersionById).toHaveBeenCalledWith(
      expect.objectContaining({ appId: 'app-1', versionId: 'ver-1' })
    );
    expect(mocks.getRunningUserInfoByTmbId).toHaveBeenCalledWith('tmb-1', {
      verifyActiveAndCancellation: true,
      expectedTeamId: 'team-1'
    });
    expect(setResult).not.toHaveBeenCalled();
    expect(mocks.updateApiKeyUsageById).toHaveBeenCalledWith({
      apiKeyId: 'apikey-id-99',
      totalPoints: 12
    });
    expect(mocks.updateApiKeyUsage).not.toHaveBeenCalled();
    expect(
      frames
        .filter((f) => f.kind === 'sse')
        .flatMap((f) => f.payload.items)
        .some((i: { event?: string }) => i.event === 'chatTitle')
    ).toBe(true);
    expect(fenceSpy).toHaveBeenCalledTimes(1);
    expect(timeline).toEqual([
      'dispatch_done',
      'writer_fence',
      'db_finalize',
      'lease_release',
      'stream_answer_stop',
      'stream_terminal'
    ]);
    expect(frames.at(-1)).toMatchObject({
      kind: 'terminal',
      payload: { status: 'completed', shouldBackfillFlowResponses: true, hasResultPayload: false }
    });
    expect(workflowRunPayloadStore.deleteInput).toHaveBeenCalledWith('run-worker-1');

    // Stateless v1 detail=true stores flowResponses in wf:result without putting them into Stream frames
    mocks.finalizeChatRound.mockClear();
    mocks.dispatchWorkFlow.mockResolvedValueOnce({
      flowUsages: [],
      assistantResponses: [{ type: 'text', text: { content: 'stateless' } }],
      newVariables: {},
      durationSeconds: 0.5,
      flatNodeResponses: [{ id: 'node-stateless', moduleName: 'LLM' }],
      stopped: false
    });
    const stateless = await runAppChat({
      runId: 'run-stateless',
      chatId: NO_RECORD_CHAT_ID,
      shouldPersistChatRound: false,
      shouldFinalizePreparedRound: false,
      shouldGenerateTitle: false,
      lease: undefined
    });
    expect(mocks.finalizeChatRound).not.toHaveBeenCalled();
    expect(stateless.setResult).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: 'run-stateless',
        status: 'completed',
        flowResponses: [expect.objectContaining({ id: 'node-stateless' })]
      })
    );
    expect(JSON.stringify(stateless.frames.filter((f) => f.kind === 'sse'))).not.toContain(
      'node-stateless'
    );
  });

  it('handles cancelled member, graceful shutdown metadata, lease takeover failures, UserConfigError 400, and missing wf:input', async () => {
    // 1. Cancelled member fails round and releases lease
    const release = vi.fn(async () => {});
    mocks.takeoverChatGenerationLease.mockResolvedValueOnce({
      acquired: true,
      leaseValue: 'wl',
      release
    });
    mocks.getRunningUserInfoByTmbId.mockRejectedValueOnce(
      new Error('Account is pending cancellation')
    );
    const rCancel = await runAppChat({ runId: 'run-cancelled' });
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
    expect(mocks.failChatRound).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalled();
    expect(rCancel.frames.at(-1)).toMatchObject({
      kind: 'terminal',
      payload: { status: 'error', error: { message: 'Account is pending cancellation' } }
    });

    // 2. Shutdown stop writes interrupted metadata
    mocks.dispatchWorkFlow.mockImplementationOnce(async () => {
      triggerWorkflowShutdownStop();
      return {
        flowUsages: [],
        assistantResponses: [{ type: 'text', text: { content: 'p' } }],
        newVariables: {},
        durationSeconds: 3,
        flatNodeResponses: [],
        stopped: true
      };
    });
    const rShut = await runAppChat({ runId: 'run-shutdown', shouldGenerateTitle: false });
    expect(mocks.finalizeChatRound).toHaveBeenCalledWith(
      expect.objectContaining({
        stopped: true,
        metadata: expect.objectContaining({
          terminationStatus: 'interrupted',
          terminationReason: WORKFLOW_SHUTDOWN_STOP_REASON
        }),
        workflowRuntimeSummary: expect.objectContaining({
          errorText: 'Workflow execution interrupted by server shutdown'
        })
      })
    );
    expect(rShut.frames.at(-1)).toMatchObject({ kind: 'terminal', payload: { status: 'stopped' } });
    resetWorkflowShutdownStop();

    // 3. Lease takeover throw & miss without active replacement -> failChatRound + deleteInput
    mocks.failChatRound.mockClear();
    mocks.takeoverChatGenerationLease.mockRejectedValueOnce(new Error('Redis lease CAS down'));
    const rErr = await runAppChat({ runId: 'run-takeover-err' });
    expect(mocks.failChatRound).toHaveBeenCalledTimes(1);
    expect(workflowRunPayloadStore.deleteInput).toHaveBeenCalledWith('run-takeover-err');
    expect(rErr.frames.at(-1)).toMatchObject({
      kind: 'terminal',
      payload: { status: 'error', error: { message: 'Redis lease CAS down' } }
    });

    mocks.failChatRound.mockClear();
    mocks.takeoverChatGenerationLease.mockResolvedValueOnce({
      acquired: false,
      release: vi.fn(async () => {})
    });
    mocks.getChatGenerationLeaseState.mockResolvedValueOnce({
      status: ChatGenerateStatusEnum.done
    });
    await runAppChat({ runId: 'run-takeover-expired' });
    expect(mocks.failChatRound).toHaveBeenCalledTimes(1);

    // 4. UserConfigError 400 serialization + missing wf:input terminal error
    mocks.dispatchWorkFlow.mockRejectedValueOnce(new UserConfigError('Invalid provider API key'));
    const rCfg = await runAppChat({ runId: 'run-cfg-err' });
    expect(rCfg.frames.at(-1)).toMatchObject({
      kind: 'terminal',
      payload: {
        status: 'error',
        error: {
          code: 400,
          httpStatus: 400,
          isUserError: true,
          message: 'Invalid provider API key'
        }
      }
    });

    vi.spyOn(workflowRunPayloadStore, 'getInput').mockResolvedValueOnce(undefined);
    const finishSpy = vi
      .spyOn(WorkflowStreamWriter.prototype, 'finish')
      .mockResolvedValueOnce(undefined);
    await processWorkflowRealtimeJob({
      id: 'job-missing',
      data: { runId: 'run-missing', epoch: 1, kind: 'appChat' }
    } as Parameters<typeof processWorkflowRealtimeJob>[0]);
    expect(finishSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'error',
        error: expect.objectContaining({
          code: 500,
          message: getWorkflowServiceUnavailableI18nMessage('queue_timeout')
        })
      })
    );
  });

  it('preserves historyLimit=0 / submit-resume histories and reconstructs 7 MiB deduplicated workflowTool inputs', async () => {
    mocks.dispatchWorkFlow.mockResolvedValue({
      flowUsages: [],
      assistantResponses: [{ type: 'text', text: { content: 'ok' } }],
      newVariables: {},
      durationSeconds: 0.2,
      flatNodeResponses: []
    });

    // 1. Agent historyLimit=0 strips only placeholder; submit interactive resume keeps paused round
    mocks.getChatItems.mockResolvedValueOnce({
      histories: [
        { dataId: 't1', obj: ChatRoleEnum.Human, value: [{ text: { content: 'q1' } }] },
        { dataId: 't1', obj: ChatRoleEnum.AI, value: [{ text: { content: 'a1' } }] },
        { dataId: 'resp-new', obj: ChatRoleEnum.Human, value: [{ text: { content: 'q2' } }] },
        { dataId: 'resp-new', obj: ChatRoleEnum.AI, value: [] }
      ]
    });
    await runAppChat({
      runId: 'run-hist-0',
      responseChatItemId: 'resp-new',
      historyLimit: 0,
      shouldGenerateTitle: false
    });
    expect(mocks.getChatItems).toHaveBeenCalledWith(
      expect.objectContaining({ offset: 0, limit: 0 })
    );
    expect(mocks.dispatchWorkFlow.mock.calls[0]?.[0]?.histories).toHaveLength(2);

    mocks.dispatchWorkFlow.mockClear();
    mocks.getChatItems.mockResolvedValueOnce({
      histories: [
        { dataId: 't1', obj: ChatRoleEnum.Human, value: [{ text: { content: 'q1' } }] },
        {
          dataId: 'paused-id',
          obj: ChatRoleEnum.Human,
          value: [{ file: { type: 'image', name: 'p.png', key: 'chat/a/u/p.png', url: '' } }]
        },
        {
          dataId: 'paused-id',
          obj: ChatRoleEnum.AI,
          value: [{ interactive: { type: 'userSelect', status: 'pending', interruptId: 'i1' } }]
        }
      ]
    });
    await runAppChat({
      runId: 'run-resume',
      responseChatItemId: 'paused-id',
      historyLimit: 6,
      shouldFinalizePreparedRound: false,
      shouldGenerateTitle: false
    });
    expect(mocks.dispatchWorkFlow.mock.calls[0]?.[0]?.histories).toHaveLength(3);

    // 2. 7 MiB workflowTool input deduplication & reconstruction
    const bigText = 'x'.repeat(7 * 1024 * 1024);
    const pluginInputs: FlowNodeInputItemType[] = [
      {
        key: 'content',
        label: 'content',
        valueType: WorkflowIOValueTypeEnum.string,
        renderTypeList: [FlowNodeInputTypeEnum.textarea]
      }
    ];
    const pluginNodes: StoreNodeItemType[] = [
      {
        nodeId: 'in',
        name: 'PluginInput',
        flowNodeType: FlowNodeTypeEnum.pluginInput,
        inputs: pluginInputs,
        outputs: []
      }
    ];
    const fullUserContent = serverGetWorkflowToolRunUserQuery({
      pluginInputs,
      variables: { content: bigText },
      files: [
        { type: ChatFileTypeEnum.file, name: 'spec.pdf', url: 'https://example.com/spec.pdf' }
      ]
    });
    const transportUserContent = toTransportUserContent(fullUserContent, true);
    expect(() =>
      assertWorkflowInputWithinTransportLimit(
        { userContent: transportUserContent, pluginInputVariables: { content: bigText } },
        'tool'
      )
    ).not.toThrow();

    mocks.dispatchWorkFlow.mockClear();
    mocks.findAppById.mockResolvedValueOnce({
      _id: 'app-tool',
      name: 'Tool',
      type: AppTypeEnum.workflowTool,
      teamId: 'team-1',
      tmbId: 'tmb-owner'
    } as AppFindByIdResult);
    mocks.getAppVersionById.mockResolvedValueOnce({
      versionId: 'vt1',
      nodes: pluginNodes,
      edges: [],
      chatConfig: {},
      resources: []
    });
    await runAppChat({
      runId: 'run-tool-7mb',
      appId: 'app-tool',
      userContent: transportUserContent,
      query: undefined,
      pluginInputVariables: { content: bigText },
      shouldGenerateTitle: false
    });

    const dispatchedQuery = mocks.dispatchWorkFlow.mock.calls[0]?.[0]?.query ?? [];
    expect(dispatchedQuery[0]?.file?.name).toBe('spec.pdf');
    expect(dispatchedQuery[1]?.text?.content).toContain('x'.repeat(1024));
    expect(mocks.finalizeChatRound).toHaveBeenCalledWith(
      expect.objectContaining({
        userContent: expect.objectContaining({
          value: [
            expect.objectContaining({ file: expect.objectContaining({ name: 'spec.pdf' }) }),
            expect.objectContaining({
              text: expect.objectContaining({ content: expect.stringContaining('x'.repeat(1024)) })
            })
          ]
        })
      })
    );
  });

  it('aborts superseded zombie epoch silently, unlocks deleted-chat epoch=1 with terminal error, and suppresses commit CAS conflict', async () => {
    // 1. 高代次（epoch > 1）认领被更新代次拒绝 -> 静默让位：不执行工作流、不写终态帧、不删 wf:input
    mocks.claimChatGenerationEpoch.mockResolvedValueOnce(false);
    const rSupersededRejected = await runAppChat({
      runId: 'run-epoch-superseded',
      epoch: 2,
      shouldGenerateTitle: false
    });
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
    expect(mocks.finalizeChatRound).not.toHaveBeenCalled();
    expect(workflowRunPayloadStore.deleteInput).not.toHaveBeenCalledWith('run-epoch-superseded');
    expect(rSupersededRejected.frames).toEqual([]);

    // 2. epoch=1 首次认领失败且无更高代次（如会话已删除/被新轮覆盖）-> 写终态错误帧解锁前端并清理 wf:input
    mocks.claimChatGenerationEpoch.mockResolvedValueOnce(false);
    const rEpoch1Deleted = await runAppChat({
      runId: 'run-epoch1-deleted',
      epoch: 1,
      shouldGenerateTitle: false
    });
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
    expect(workflowRunPayloadStore.deleteInput).toHaveBeenCalledWith('run-epoch1-deleted');
    expect(rEpoch1Deleted.frames.some((f) => f.kind === 'terminal')).toBe(true);

    // 3. 提交阶段 finalizeChatRound 命中 CAS 失配 -> 抑制 recordUsage/apiKey 计费/终态帧/deleteInput
    mocks.dispatchWorkFlow.mockResolvedValueOnce({
      flowUsages: [{ totalPoints: 42 }],
      assistantResponses: [{ type: 'text', text: { content: 'stale' } }],
      newVariables: {},
      durationSeconds: 0.3,
      flatNodeResponses: [],
      stopped: false
    });
    mocks.finalizeChatRound.mockImplementationOnce(
      async (params: { onGenerationConflict?: () => void }) => {
        params.onGenerationConflict?.();
      }
    );
    const rCommitConflict = await runAppChat({
      runId: 'run-commit-conflict',
      epoch: 1,
      shouldGenerateTitle: false
    });
    expect(mocks.recordUsage).not.toHaveBeenCalled();
    expect(mocks.updateApiKeyUsageById).not.toHaveBeenCalled();
    expect(workflowRunPayloadStore.deleteInput).not.toHaveBeenCalledWith('run-commit-conflict');
    expect(rCommitConflict.frames.some((f) => f.kind === 'terminal')).toBe(false);
  });

  it('merges E1 memo rows with E2 in-memory rows for resultPayload and Share callback', async () => {
    const respRepo = injectRepo(ChatItemResponseRepoToken);
    const httpType = FlowNodeTypeEnum.httpRequest468;
    const meta = { nodeId: 'n-http', moduleName: 'HTTP', moduleType: httpType, totalPoints: 1 };
    const pre = { id: 'memo-pre', nodeId: 'n-pre', moduleName: 'Pre', moduleType: httpType };
    const failRepo = { createMany: vi.fn().mockRejectedValue(new Error('flush fail')) };
    const ok = { flowUsages: [], newVariables: {}, durationSeconds: 0.1, stopped: false };
    const assistantResponses = [{ type: 'text', text: { content: 'e2-ok' } }];
    const base = { ...ok, assistantResponses, workflowRuntimeSummary: { errorCount: 0 } };
    for (const mode of ['normal', 'degrade', 'degradeStream', 'degradeUnmatched'] as const) {
      const [degrade, stream] = [mode !== 'normal', mode === 'degradeStream'];
      const hasUnmatched = mode === 'degradeUnmatched';
      mocks.pushResult2Remote.mockClear();
      const [tid, aid, id] = [createEntityId(), createEntityId(), createEntityId()];
      const scope = { teamId: tid, sourceType: ChatSourceTypeEnum.app, sourceId: aid, chatId: id };
      const r1Id = buildDeterministicNodeResponseId({ runId: id, memoKey: 'root::n-http::0' });
      const r0 = { ...pre, totalPoints: 2, runId: id, runEpoch: 1 };
      const e1 = { id: r1Id, ...meta, errorText: 'E1 HTTP 500', runId: id, runEpoch: 1 };
      const e1Other = {
        id: 'e1-unmatched-fail',
        ...meta,
        errorText: 'E1 unmatched error',
        runId: id,
        runEpoch: 1
      };
      const seedRows = hasUnmatched ? [r0, e1, e1Other] : [r0, e1];
      const items = seedRows.map((data) => ({ ...scope, chatItemDataId: id, data }));
      await respRepo.createMany({ items });
      mocks.dispatchWorkFlow.mockImplementationOnce(async () => {
        const wOpts = { ...scope, chatItemDataId: id, batchSize: 1, retainInMemory: true };
        const repo = degrade ? failRepo : respRepo;
        const w = new WorkflowNodeResponseWriter({ ...wOpts, runId: id, runEpoch: 2, repo });
        await w.record([{ id: r1Id, ...meta, textOutput: 'e2-ok', totalPoints: 3 }]);
        await w.close();
        expect(w.getFailedFlushCount()).toBe(degrade ? 1 : 0);
        if (degrade) {
          const mOpts = { ...scope, runId: id, epoch: 2, responseChatItemId: id };
          const memoCtx = new WorkflowStepMemoContext({ ...mOpts, canPersistMemos: true });
          const payload = { data: { text: 'e2-ok' } };
          expect(await memoCtx.saveMemo({ memoKey: 'root::n-http::0', payload })).toBe(true);
        }
        return { ...base, flatNodeResponses: w.getFlatNodeResponses() };
      });
      const ids = { runId: id, epoch: 2, teamId: tid, tmbId: tid, appId: aid, chatId: id };
      const req = { ...ids, responseChatItemId: id, stream, detail: true, shareId: 's1' };
      const { setResult } = await runAppChat(req, { isRecovery: true });
      const remoteCalls = mocks.pushResult2Remote.mock.calls;
      const out = setResult.mock.calls[0]?.[0];
      expect([remoteCalls.length, setResult.mock.calls.length]).toEqual([1, stream ? 0 : 1]);
      if (!stream) expect([out?.status, out?.finalError]).toEqual(['completed', undefined]);
      const remoteFlows = remoteCalls[0]?.[0]?.flowResponses;
      for (const flows of stream ? [remoteFlows] : [remoteFlows, out?.flowResponses]) {
        const expected = [
          expect.objectContaining({ id: 'memo-pre', totalPoints: 2 }),
          expect.objectContaining({ id: r1Id, textOutput: 'e2-ok', totalPoints: 3 }),
          ...(hasUnmatched
            ? [
                expect.objectContaining({
                  id: 'e1-unmatched-fail',
                  errorText: 'E1 unmatched error'
                })
              ]
            : [])
        ];
        expect(flows).toEqual(expected);
        const curFlow = flows?.find((item: { id?: string }) => item.id === r1Id);
        expect(curFlow).not.toHaveProperty('errorText');
        expect(JSON.stringify(flows)).not.toContain('E1 HTTP 500');
      }
      if (degrade) {
        const memos = await injectRepo(ChatStepMemoRepoToken).findByRunId({ runId: id });
        expect(memos[0]?.outputPayload).toMatchObject({ data: { text: 'e2-ok' } });
        expect([memos.length, memos[0]?.nodeResponseId]).toEqual([1, undefined]);
      }
    }

    const readSpy = vi.spyOn(getS3ChatResponseOffloadSource(), 'readPayload');
    const runOffload = async (opts: {
      stream: boolean;
      shareId?: string;
      failS3: boolean;
      e1Id?: string;
    }) => {
      const [tid, aid, id, rowId] = [0, 1, 2, 3].map(createEntityId);
      const scope = { teamId: tid, sourceType: ChatSourceTypeEnum.app, sourceId: aid, chatId: id };
      const key = buildChatResponseOffloadKey({ ...scope, kind: 'response', rowId });
      const data = {
        id: opts.e1Id ?? 'memo-e1',
        ...meta,
        moduleType: FlowNodeTypeEnum.pluginModule,
        runId: id,
        runEpoch: 1
      };
      const row = { _id: rowId, ...scope, chatItemDataId: id, offloadKey: key, data };
      await respRepo.createMany({ items: [row] });
      if (opts.failS3) readSpy.mockRejectedValue(new Error('s3 down'));
      else readSpy.mockResolvedValue({ ...data, httpResult: { h: 1 }, pluginOutput: { p: 1 } });
      mocks.pushResult2Remote.mockClear();
      mocks.addOutLinkUsage.mockClear();
      const e2 = [{ id: 'e2-node', ...meta, textOutput: 'e2-live' }];
      mocks.dispatchWorkFlow.mockResolvedValueOnce({
        ...base,
        flowUsages: [{ totalPoints: 5 }],
        workflowRuntimeSummary: { errorCount: 0, totalPoints: 5 },
        flatNodeResponses: e2
      });
      const ids = { runId: id, epoch: 2, teamId: tid, tmbId: tid, appId: aid, chatId: id };
      return runAppChat(
        { ...ids, responseChatItemId: id, detail: true, ...opts },
        { isRecovery: true }
      );
    };
    try {
      const okFlows = (await runOffload({ stream: false, failS3: false })).setResult.mock
        .calls[0]?.[0]?.flowResponses;
      expect(okFlows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'memo-e1', httpResult: { h: 1 }, pluginOutput: { p: 1 } }),
          expect.objectContaining({ id: 'e2-node', textOutput: 'e2-live' })
        ])
      );

      const failOut = (await runOffload({ stream: false, failS3: true })).setResult.mock
        .calls[0]?.[0];
      expect([failOut?.status, failOut?.flowResponses]).toEqual(['completed', undefined]);

      const st = await runOffload({ stream: true, shareId: 'share-1', failS3: true });
      expect(JSON.stringify(st.frames.filter((f) => f.kind === 'sse'))).toContain('finish_reason');
      expect(st.frames.at(-1)).toMatchObject({
        kind: 'terminal',
        payload: { status: 'completed', doneEvent: SseResponseEventEnum.answer }
      });
      expect(mocks.addOutLinkUsage).toHaveBeenCalledWith({ shareId: 'share-1', totalPoints: 5 });
      const remoteFlows = mocks.pushResult2Remote.mock.calls[0]?.[0]?.flowResponses;
      expect(remoteFlows).toEqual([expect.objectContaining({ id: 'e2-node' })]);

      // 被 E2 内存行覆盖的废弃 E1 外置对象失效，不触发 backfillFailed / 503
      const supOut = (await runOffload({ stream: false, failS3: true, e1Id: 'e2-node' })).setResult
        .mock.calls[0]?.[0];
      expect(supOut?.flowResponses).toEqual([
        expect.objectContaining({ id: 'e2-node', textOutput: 'e2-live' })
      ]);
    } finally {
      readSpy.mockRestore();
    }
  });

  it('keeps hotInterruptController enabled during local fallback execution for streaming persisted appChat and appTest runs', async () => {
    const observedControllers: Array<{
      defined: boolean;
      enabledDuringDispatch: boolean;
      controller?: { enabled: boolean };
    }> = [];
    mocks.dispatchWorkFlow.mockImplementation(
      async (params: { hotInterruptController?: { enabled: boolean } }) => {
        observedControllers.push({
          defined: Boolean(params.hotInterruptController),
          enabledDuringDispatch: Boolean(params.hotInterruptController?.enabled),
          controller: params.hotInterruptController
        });
        return {
          flowUsages: [],
          assistantResponses: [{ type: 'text', text: { content: 'ok' } }],
          newVariables: {},
          durationSeconds: 0.1,
          flatNodeResponses: []
        };
      }
    );

    // 1. appChat 本机降级流式持久化运行应开启热中断控制器，并在收尾时自动清理；非流式或非持久化保持关闭
    await runAppChat(
      { runId: 'run-local-hot-chat', lease: undefined, shouldGenerateTitle: false, stream: true },
      { isLocalExecution: true }
    );
    expect(observedControllers[0]).toMatchObject({ defined: true, enabledDuringDispatch: true });
    expect(observedControllers[0]?.controller?.enabled).toBe(false);

    await runAppChat(
      { runId: 'run-local-nonstream', lease: undefined, shouldGenerateTitle: false, stream: false },
      { isLocalExecution: true }
    );
    expect(observedControllers[1]).toMatchObject({ defined: false, enabledDuringDispatch: false });

    await runAppChat(
      {
        runId: 'run-local-stateless',
        lease: undefined,
        shouldGenerateTitle: false,
        shouldPersistChatRound: false,
        stream: true
      },
      { isLocalExecution: true }
    );
    expect(observedControllers[2]).toMatchObject({ defined: false, enabledDuringDispatch: false });

    // 2. appTest 本机降级运行同样保留热中断控制器并在收尾清理
    const testInput: WorkflowAppTestRunInput = {
      kind: 'appTest',
      runId: 'run-local-hot-test',
      epoch: 1,
      teamId: 'team-1',
      tmbId: 'tmb-1',
      uid: 'uid-1',
      chatId: 'chat-local-test-1',
      responseChatItemId: 'resp-local-test-1',
      stream: true,
      enqueuedAt: Date.now(),
      shouldPersistChatRound: true,
      shouldFinalizePreparedRound: true,
      shouldGenerateTitle: false,
      requestContext: { lang: 'zh-CN', originIp: '10.0.0.1' },
      entryModerationChecked: { queryChecked: true, variablesChecked: true },
      authorizedFiles: [],
      maxFileAmount: 5,
      maxBytesPerFile: 1024 * 1024,
      userContent: { obj: ChatRoleEnum.Human, value: [{ text: { content: 'hi' } }] },
      query: [{ text: { content: 'hi' } }],
      historyLimit: 6,
      appId: 'app-1',
      appName: 'Test App',
      isRoot: true,
      nodes: [],
      edges: [],
      chatConfig: {},
      resources: [],
      variables: {},
      appSandboxEnabled: false
    };
    const testWriter = new WorkflowStreamWriter({
      runId: testInput.runId,
      epoch: testInput.epoch,
      onLocalFrame: () => {}
    });
    await executeAppTestRealtimeRun({
      input: testInput,
      writer: testWriter,
      setResult: vi.fn(async () => {}),
      isLocalExecution: true
    });
    expect(observedControllers[3]).toMatchObject({ defined: true, enabledDuringDispatch: true });
    expect(observedControllers[3]?.controller?.enabled).toBe(false);
  });

  it('runs hotInterruptController.cleanup() before failChatRound and releaseOwnedLease when dispatchWorkFlow throws', async () => {
    const hotChannelMod = await import('@fastgpt/service/core/workflow/interrupt/hotChannel');
    const order: string[] = [];
    const cleanupSpy = vi.fn(async () => {
      order.push('cleanup');
    });
    const stopListeningSpy = vi.fn(async () => {
      order.push('stopListening');
    });
    const fakeHotController: NonNullable<
      Awaited<ReturnType<typeof hotChannelMod.createWorkflowHotInterruptController>>
    > = {
      enabled: true,
      initialActiveIds: new Set<string>(),
      registerActiveInterrupt: vi.fn(async () => true),
      drainPendingAnswers: vi.fn(async () => []),
      ackAppliedAnswers: vi.fn(async () => undefined),
      waitForWakeSignal: vi.fn(async () => undefined),
      tryBeginClosing: vi.fn(async () => ({ status: 'closing' as const })),
      hasTouchedActiveRun: vi.fn(() => false),
      stopListening: stopListeningSpy,
      cleanup: cleanupSpy
    };
    const createHotSpy = vi
      .spyOn(hotChannelMod, 'createWorkflowHotInterruptController')
      .mockResolvedValueOnce(fakeHotController);

    const releaseLease = vi.fn(async () => {
      order.push('releaseLease');
    });
    mocks.failChatRound.mockImplementationOnce(async () => {
      order.push('failChatRound');
    });
    mocks.dispatchWorkFlow.mockRejectedValueOnce(new Error('pre-queue boom'));

    try {
      await runAppChat(
        {
          runId: 'run-fail-order',
          lease: undefined,
          shouldGenerateTitle: false,
          stream: true
        },
        {
          isLocalExecution: true,
          releaseLocalLease: releaseLease
        }
      );

      expect(cleanupSpy).toHaveBeenCalled();
      expect(order.indexOf('cleanup')).toBeGreaterThanOrEqual(0);
      expect(order.indexOf('failChatRound')).toBeGreaterThan(order.indexOf('cleanup'));
      expect(order.indexOf('releaseLease')).toBeGreaterThan(order.indexOf('cleanup'));
    } finally {
      createHotSpy.mockRestore();
    }
  });

  it('blocks shutdown handoff & epoch 2 replay after touching activeRun, settles with clearActiveRun preserving cold checkpoint, and skips cleanup on superseded epoch', async () => {
    const hotChannelMod = await import('@fastgpt/service/core/workflow/interrupt/hotChannel');
    const checkpointRepo = injectRepo(ChatCheckpointRepoToken);
    const enqueueSpy = vi
      .spyOn(workflowRealtimeMQService, 'enqueueRun')
      .mockResolvedValue({} as Awaited<ReturnType<typeof workflowRealtimeMQService.enqueueRun>>);
    const hasJobSpy = vi.spyOn(workflowRealtimeMQService, 'hasJob').mockResolvedValue(false);

    const stubHot = (touched: boolean) => {
      const cleanup = vi.fn(async () => undefined);
      const stopListening = vi.fn(async () => undefined);
      const spy = vi
        .spyOn(hotChannelMod, 'createWorkflowHotInterruptController')
        .mockResolvedValueOnce({
          enabled: true,
          initialActiveIds: new Set<string>(),
          registerActiveInterrupt: vi.fn(async () => true),
          drainPendingAnswers: vi.fn(async () => []),
          ackAppliedAnswers: vi.fn(async () => undefined),
          waitForWakeSignal: vi.fn(async () => undefined),
          tryBeginClosing: vi.fn(async () => ({ status: 'closing' as const })),
          hasTouchedActiveRun: () => touched,
          stopListening,
          cleanup
        });
      return { spy, cleanup, stopListening };
    };

    try {
      // 1. 触达热交互态后优雅停机拒绝交接（走本地终态结算 + cleanup），未触达热交互态的普通运行仍正常交接
      for (const touched of [true, false] as const) {
        enqueueSpy.mockClear();
        mocks.finalizeChatRound.mockClear();
        mocks.failChatRound.mockClear();
        const runId = `run-handoff-hot-${touched ? 'blocked' : 'allowed'}`;
        await workflowRunStateStore.initRun({ runId, epoch: 1 });
        const hot = stubHot(touched);
        mocks.dispatchWorkFlow.mockImplementationOnce(async () => {
          triggerWorkflowShutdownStop();
          return {
            flowUsages: [],
            assistantResponses: [{ type: 'text', text: { content: 'partial' } }],
            newVariables: {},
            durationSeconds: 0.1,
            flatNodeResponses: [],
            stopped: true,
            stoppedByUser: false
          };
        });
        try {
          await runAppChat(
            { runId, epoch: 1, shouldGenerateTitle: false, stream: true },
            { ownsRunState: true }
          );
          if (touched) {
            expect(enqueueSpy).not.toHaveBeenCalled();
            expect(mocks.finalizeChatRound).not.toHaveBeenCalled();
            expect(mocks.failChatRound).toHaveBeenCalledTimes(1);
            expect(hot.cleanup).toHaveBeenCalled();
          } else {
            expect(enqueueSpy).toHaveBeenCalledWith(
              expect.objectContaining({ runId, epoch: 2, kind: 'appChat' })
            );
            expect(mocks.finalizeChatRound).not.toHaveBeenCalled();
            expect(mocks.failChatRound).not.toHaveBeenCalled();
            expect(hot.cleanup).not.toHaveBeenCalled();
            expect(hot.stopListening).toHaveBeenCalled();
          }
        } finally {
          resetWorkflowShutdownStop();
          hot.spy.mockRestore();
        }
      }

      // 2. 触达热交互标记 nonReplayable 后发生崩溃 stall：不重放 Epoch 2、不调 dispatchWorkFlow，
      // 直接 settleInterruptedRealtimeRun 并清掉孤儿 activeRun，同时完整保留底层冷断点 pendingInterrupts
      const [tid, aid, cid, runId] = [
        createEntityId(),
        createEntityId(),
        `chat-nr-${createEntityId()}`,
        `run-nr-${createEntityId()}`
      ];
      const coldEntry = {
        interruptId: 'int-cold-keep',
        scopePath: 'root/n1',
        priority: 1 as const,
        rootEntryNodeId: 'n1',
        sourceNodeId: 'n1',
        prompt: {
          type: 'userSelect' as const,
          params: { description: 'keep', userSelectOptions: [] }
        }
      };
      await checkpointRepo.upsertByChat({
        data: {
          teamId: tid,
          sourceType: ChatSourceTypeEnum.app,
          sourceId: aid,
          chatId: cid,
          aiChatItemDataId: 'ai-cold-1',
          scopes: {},
          pendingInterrupts: [coldEntry]
        }
      });
      await checkpointRepo.initActiveRun?.({
        teamId: tid,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: aid,
        chatId: cid,
        aiChatItemDataId: 'ai-cold-1',
        runId,
        initialActiveEntries: [coldEntry],
        initialConsumedIds: []
      });
      await workflowRunStateStore.initRun({ runId, epoch: 1 });
      await markWorkflowRunNonReplayable(runId);

      const inputPayload = createInput({
        apiVersion: 'v2',
        runId,
        teamId: tid,
        tmbId: tid,
        uid: tid,
        chatId: cid,
        responseChatItemId: 'ai-cold-1',
        shouldFinalizePreparedRound: false,
        chatEpochArmed: true,
        shouldGenerateTitle: false,
        lease: undefined,
        appId: aid,
        detail: false,
        showCite: false,
        showRunningStatus: true,
        source: ChatSourceEnum.online,
        sourceName: '',
        apiKeyId: undefined
      });
      vi.spyOn(workflowRunPayloadStore, 'getInput').mockResolvedValueOnce(inputPayload);
      mocks.dispatchWorkFlow.mockClear();
      mocks.failChatRound.mockResolvedValueOnce({ status: 'settled' });
      enqueueSpy.mockClear();

      await processWorkflowRealtimeJob({
        id: 'job-stall-nr',
        attemptsStarted: 2,
        data: { runId, epoch: 1, kind: 'appChat' }
      });

      expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
      expect(enqueueSpy).not.toHaveBeenCalled();
      const afterCkpt = await checkpointRepo.findByChat({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: aid,
        chatId: cid,
        teamId: tid
      });
      expect(afterCkpt?.activeRun).toBeUndefined();
      expect(afterCkpt?.pendingInterrupts.map((e) => e.interruptId)).toEqual(['int-cold-keep']);

      // 3. 被高代次接管（suppressedByGenerationConflict）的旧 Epoch 严禁调 cleanup() 误删新 Epoch 的 activeRun
      const sup = stubHot(true);
      mocks.dispatchWorkFlow.mockResolvedValueOnce({
        flowUsages: [],
        assistantResponses: [{ type: 'text', text: { content: 'stale' } }],
        newVariables: {},
        durationSeconds: 0.1,
        flatNodeResponses: [],
        stopped: false
      });
      mocks.finalizeChatRound.mockImplementationOnce(
        async (params: { onGenerationConflict?: () => void }) => {
          params.onGenerationConflict?.();
        }
      );
      try {
        await runAppChat({
          runId: 'run-sup-no-cleanup',
          epoch: 1,
          shouldGenerateTitle: false,
          stream: true
        });
        expect(sup.cleanup).not.toHaveBeenCalled();
        expect(sup.stopListening).toHaveBeenCalled();
      } finally {
        sup.spy.mockRestore();
      }

      // 4. ownsRunState=true 时向 createWorkflowHotInterruptController 严格透传 epoch+ownsRunState，
      // 且 WorkflowEpochSupersededError 传播至 workerRunner 时跳过 onBeforeLeaseRelease(cleanup) 与 failChatRound
      const supThrow = stubHot(false);
      mocks.failChatRound.mockClear();
      mocks.dispatchWorkFlow.mockRejectedValueOnce(
        new WorkflowEpochSupersededError('run-superseded-throw', 1)
      );
      try {
        await workflowRunStateStore.initRun({ runId: 'run-superseded-throw', epoch: 1 });
        await runAppChat(
          { runId: 'run-superseded-throw', epoch: 1, shouldGenerateTitle: false, stream: true },
          { ownsRunState: true }
        );
        expect(supThrow.spy).toHaveBeenCalledWith(
          expect.objectContaining({ runId: 'run-superseded-throw', epoch: 1, ownsRunState: true })
        );
        expect(supThrow.cleanup).not.toHaveBeenCalled();
        expect(mocks.failChatRound).not.toHaveBeenCalled();
        expect(supThrow.stopListening).toHaveBeenCalled();
      } finally {
        supThrow.spy.mockRestore();
      }

      // 5. P1 #1 真实端到端链路：wf:run 缺失(missing)或 Redis 瞬态报错时绝不伪装为 WorkflowEpochSupersededError 静默完成任务，
      // 须 0 写 activeRun 并经 workerRunner 进入 claimTerminal('error') 故障路径
      for (const mode of ['missing', 'redis_error'] as const) {
        const errRunId = `run-nonreplay-${mode}-${createEntityId()}`;
        const errChatId = `chat-nonreplay-${mode}-${createEntityId()}`;
        mocks.failChatRound.mockClear();
        await workflowRunStateStore.initRun({ runId: errRunId, epoch: 1 });
        const markSpy =
          mode === 'redis_error'
            ? vi
                .spyOn(workflowRunStateStore, 'markNonReplayable')
                .mockRejectedValueOnce(new Error('redis ETIMEDOUT'))
            : undefined;
        mocks.dispatchWorkFlow.mockImplementationOnce(
          async (props: {
            hotInterruptController?: {
              registerActiveInterrupt: (entry: typeof coldEntry) => Promise<boolean>;
            };
          }) => {
            if (mode === 'missing') {
              await workflowRunStateStore.deleteStateIfEpochMatches({
                runId: errRunId,
                expectedEpoch: 1
              });
            }
            await props.hotInterruptController?.registerActiveInterrupt(coldEntry);
            return {
              flowUsages: [],
              assistantResponses: [],
              newVariables: {},
              durationSeconds: 0.1,
              flatNodeResponses: [],
              stopped: false
            };
          }
        );
        try {
          if (mode === 'missing') {
            await expect(
              runAppChat(
                {
                  runId: errRunId,
                  chatId: errChatId,
                  epoch: 1,
                  shouldGenerateTitle: false,
                  stream: true
                },
                { ownsRunState: true }
              )
            ).rejects.toThrow('Workflow run state missing before hot interrupt write');
          } else {
            await runAppChat(
              {
                runId: errRunId,
                chatId: errChatId,
                epoch: 1,
                shouldGenerateTitle: false,
                stream: true
              },
              { ownsRunState: true }
            );
            expect(mocks.failChatRound).toHaveBeenCalledTimes(1);
          }
          const ckpt = await checkpointRepo.findByChat({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: aid,
            chatId: errChatId,
            teamId: tid
          });
          expect(ckpt?.activeRun).toBeUndefined();
        } finally {
          markSpy?.mockRestore();
        }
      }
      const mockShutdownDispatch = (totalPoints: number) =>
        mocks.dispatchWorkFlow.mockImplementationOnce(async () => {
          triggerWorkflowShutdownStop();
          return {
            flowUsages: [{ totalPoints }],
            assistantResponses: [{ text: { content: 'partial' } }],
            newVariables: {},
            durationSeconds: 0.1,
            flatNodeResponses: [],
            stopped: true,
            stoppedByUser: false
          };
        });

      // 6. P1 unknown/superseded 结算守卫：队列模式保留共享载荷/租约/activeRun 并抛错；本地降级模式正常收口释租；非 settled 均不更新外链/API Key 用量
      for (const caseMode of ['queue_unknown', 'local_unknown', 'superseded'] as const) {
        const isLocal = caseMode === 'local_unknown';
        const isSuperseded = caseMode === 'superseded';
        const [uRunId, uChatId] = [`run-shutdown-${caseMode}`, `chat-shutdown-${caseMode}`];
        const [release, handoff, releaseLocalLease] = [
          vi.fn(async () => {}),
          vi.fn(),
          vi.fn(async () => {})
        ];
        const hot = stubHot(true);
        const delState = vi.spyOn(workflowRunStateStore, 'deleteStateIfEpochMatches');
        const delStop = vi.spyOn(chatStopMod, 'delAgentRuntimeStopSign');
        mocks.addOutLinkUsage.mockClear();
        mocks.updateApiKeyUsageById.mockClear();
        mocks.takeoverChatGenerationLease.mockResolvedValueOnce({
          acquired: true,
          leaseValue: 'wl-u',
          release,
          handoff
        });
        mockShutdownDispatch(7);
        mocks.failChatRound.mockResolvedValueOnce({
          status: isSuperseded ? 'superseded' : 'unknown'
        });
        vi.mocked(workflowRunPayloadStore.deleteInput).mockClear();
        const frames: Array<{ kind: string; payload: unknown }> = [];
        const base = {
          runId: uRunId,
          chatId: uChatId,
          shareId: `sh-${caseMode}`,
          apiKeyId: `ak-${caseMode}`,
          epoch: 1,
          shouldGenerateTitle: false,
          stream: false
        };
        try {
          if (caseMode === 'queue_unknown') {
            await workflowRunStateStore.initRun({ runId: uRunId, epoch: 1 });
            await expect(
              runAppChat(base, { ownsRunState: true, onFrame: (f) => frames.push(f) })
            ).rejects.toThrow('Workflow execution interrupted by server shutdown');
            const delIn = vi.mocked(workflowRunPayloadStore.deleteInput).mock.calls.length;
            expect([
              handoff.mock.calls.length > 0,
              release.mock.calls.length,
              hot.cleanup.mock.calls.length,
              delIn,
              delState.mock.calls.length,
              delStop.mock.calls.length,
              frames.some((f) => f.kind === 'terminal')
            ]).toEqual([true, 0, 0, 0, 0, 0, false]);
          } else if (isLocal) {
            const res = await runAppChat(base, {
              isLocalExecution: true,
              ownsRunState: false,
              releaseLocalLease
            });
            const termStatus = res.frames.find((f) => f.kind === 'terminal')?.payload?.status;
            expect([
              res.setResult.mock.calls[0]?.[0]?.status,
              termStatus,
              hot.cleanup.mock.calls.length > 0,
              releaseLocalLease.mock.calls.length
            ]).toEqual(['error', 'error', true, 1]);
          } else {
            await workflowRunStateStore.initRun({ runId: uRunId, epoch: 1 });
            const res = await runAppChat(base, { ownsRunState: true });
            expect([
              res.frames.some((f) => f.kind === 'terminal'),
              hot.cleanup.mock.calls.length
            ]).toEqual([false, 0]);
          }
          expect([
            mocks.addOutLinkUsage.mock.calls.length,
            mocks.updateApiKeyUsageById.mock.calls.length
          ]).toEqual([0, 0]);
        } finally {
          resetWorkflowShutdownStop();
          hot.spy.mockRestore();
          delState.mockRestore();
          delStop.mockRestore();
        }
      }

      // 7. P1 #3 + Note 2：停机渠道用量须在返回前 await 落库；afterFinish 抛错仅记告警不覆写 wf:result
      let resolveOutLink!: () => void;
      let resolveApiKey!: () => void;
      const outLinkDeferred = new Promise<void>((r) => (resolveOutLink = r));
      const apiKeyDeferred = new Promise<void>((r) => (resolveApiKey = r));
      const localOpts = { isLocalExecution: true, ownsRunState: false };
      for (const mode of ['await_usage', 'throw_isolated'] as const) {
        const hot = stubHot(true);
        const isDelay = mode === 'await_usage';
        if (isDelay) {
          mocks.addOutLinkUsage.mockImplementationOnce(() => outLinkDeferred);
          mocks.updateApiKeyUsageById.mockImplementationOnce(() => apiKeyDeferred);
        } else {
          mocks.addOutLinkUsage.mockImplementationOnce(() => {
            throw new Error('afterFinish boom');
          });
        }
        mockShutdownDispatch(7);
        mocks.failChatRound.mockResolvedValueOnce({ status: 'settled' });
        const inputPatch = {
          runId: `run-shutdown-${mode}`,
          chatId: `chat-shutdown-${mode}`,
          shareId: `sh-${mode}`,
          apiKeyId: `ak-${mode}`,
          epoch: 1,
          shouldGenerateTitle: false,
          stream: false
        };
        try {
          if (isDelay) {
            let done = false;
            const pending = runAppChat(inputPatch, localOpts).then(() => (done = true));
            await new Promise((r) => setTimeout(r, 25));
            expect(done).toBe(false);
            resolveOutLink();
            resolveApiKey();
            await pending;
            expect(done).toBe(true);
          } else {
            const res = await runAppChat(inputPatch, localOpts);
            expect(res.setResult).toHaveBeenCalledTimes(1);
            expect(res.setResult.mock.calls[0]?.[0]).toMatchObject({
              status: 'error',
              errorMessage: 'Workflow execution interrupted by server shutdown'
            });
            expect(res.frames.filter((f) => f.kind === 'terminal')).toHaveLength(1);
          }
        } finally {
          resetWorkflowShutdownStop();
          hot.spy.mockRestore();
        }
      }
    } finally {
      enqueueSpy.mockRestore();
      hasJobSpy.mockRestore();
    }
  });

  it('writes all restricted-share cited quote patch frames and answerStop synchronously before closing WorkflowStreamWriter (OD-2)', async () => {
    mocks.dispatchWorkFlow.mockResolvedValueOnce({
      flowUsages: [],
      assistantResponses: [{ text: { content: 'Answer citing [ext-1](CITE) and [ext-2](CITE)' } }],
      newVariables: {},
      durationSeconds: 0.4,
      flatNodeResponses: [
        {
          id: 'ds-node-1',
          nodeId: 'n1',
          moduleName: 'Search 1',
          moduleType: FlowNodeTypeEnum.datasetSearchNode,
          runningTime: 0.2,
          quoteList: [
            {
              id: 'ext-1',
              datasetId: 'ds-1',
              collectionId: 'external:ds-1:doc-1',
              sourceName: 'Guide A.md',
              q: 'Cited snippet 1',
              a: '',
              chunkIndex: 0,
              score: [],
              isExternalDataset: true,
              canReadExternalChunk: true,
              sourceUrl: 'https://internal.example.com/a',
              externalTargetFingerprint: 'v1:secret-fp-1',
              metadata: { secretNote: 'hide-me' }
            },
            {
              id: 'ext-uncited',
              datasetId: 'ds-1',
              collectionId: 'external:ds-1:doc-2',
              sourceName: 'Uncited.md',
              q: 'Uncited secret',
              a: '',
              chunkIndex: 1,
              score: [],
              isExternalDataset: true
            }
          ],
          retrievalResults: [
            {
              id: 'cand-1',
              datasetId: 'ds-1',
              collectionId: 'external:ds-1:doc-3',
              sourceName: 'Candidate.md',
              q: 'Candidate body',
              a: '',
              chunkIndex: 0,
              score: [],
              isExternalDataset: true
            }
          ]
        },
        {
          id: 'ds-node-2',
          nodeId: 'n2',
          moduleName: 'Search 2',
          moduleType: FlowNodeTypeEnum.datasetSearchNode,
          runningTime: 0.2,
          quoteList: [
            {
              id: 'ext-2',
              datasetId: 'ds-2',
              collectionId: 'external:ds-2:doc-9',
              sourceName: 'Guide B.md',
              q: 'Cited snippet 2',
              a: '',
              chunkIndex: 2,
              score: [],
              isExternalDataset: true,
              canReadExternalChunk: true,
              sourceUrl: 'https://internal.example.com/b',
              externalTargetFingerprint: 'v1:secret-fp-2',
              metadata: { token: 'never-leak' }
            }
          ]
        }
      ],
      workflowRuntimeSummary: {}
    });

    const { frames } = await runAppChat({
      runId: 'run-restricted-share-patch',
      apiVersion: 'v2',
      stream: true,
      detail: true,
      shareId: 'share-1',
      showCite: true,
      showFullText: false,
      shouldGenerateTitle: false
    });

    const terminalIndex = frames.findIndex((frame) => frame.kind === 'terminal');
    expect(terminalIndex).toBeGreaterThan(0);

    const sseItemsBeforeTerminal = frames
      .slice(0, terminalIndex)
      .filter((frame) => frame.kind === 'sse')
      .flatMap(
        (frame) => (frame.payload as { items: Array<{ event?: string; data: string }> }).items
      );
    const patchFrames = sseItemsBeforeTerminal
      .filter((item) => item.event === SseResponseEventEnum.flowNodeResponse)
      .map((item) => {
        const parsed: unknown = JSON.parse(item.data);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('Expected flowNodeResponse patch object');
        }
        return parsed as Record<string, unknown>;
      });
    const answerStopIndex = sseItemsBeforeTerminal.findIndex((item) =>
      item.data.includes('"finish_reason":"stop"')
    );

    // 两条引用补丁帧与 answerStop 必须在 terminal 关闭 writer 前全部完整写入，绝不丢帧。
    expect(patchFrames).toHaveLength(2);
    expect(answerStopIndex).toBeGreaterThanOrEqual(2);
    expect(patchFrames[0]?.id).toBe('ds-node-1');
    expect(patchFrames[0]?.quoteList).toEqual([
      expect.objectContaining({
        id: 'ext-1',
        sourceName: 'Guide A.md',
        isExternalDataset: true,
        canReadExternalChunk: true
      })
    ]);
    expect(patchFrames[1]?.id).toBe('ds-node-2');
    expect(patchFrames[1]?.quoteList).toEqual([
      expect.objectContaining({
        id: 'ext-2',
        sourceName: 'Guide B.md',
        isExternalDataset: true,
        canReadExternalChunk: true
      })
    ]);
    for (const patch of patchFrames) {
      expect(patch).not.toHaveProperty('runningTime');
      expect(patch).not.toHaveProperty('retrievalResults');
      const quoteList = Array.isArray(patch.quoteList) ? patch.quoteList : [];
      const quote = quoteList[0];
      expect(quote).not.toHaveProperty('q');
      expect(quote).not.toHaveProperty('sourceUrl');
      expect(quote).not.toHaveProperty('metadata');
      expect(quote).not.toHaveProperty('externalTargetFingerprint');
    }
  });

  it.each([
    { label: 'ordinary restricted public share', responseAllData: false },
    { label: 'workflowTool restricted public share', responseAllData: true }
  ])(
    'emits cited quote patch frames for backfilled Epoch 1 memoized datasetSearchNode during cross-epoch recovery ($label)',
    async ({ responseAllData }) => {
      const teamId = createEntityId();
      const appId = createEntityId();
      const chatId = `chat-recovery-patch-${responseAllData ? 'tool' : 'share'}`;
      const responseChatItemId = `item-recovery-patch-${responseAllData ? 'tool' : 'share'}`;
      const runId = `run-recovery-patch-${responseAllData ? 'tool' : 'share'}`;

      mocks.findAppById.mockResolvedValueOnce({
        _id: appId,
        name: 'Test App',
        type: responseAllData ? AppTypeEnum.workflowTool : AppTypeEnum.simple,
        teamId,
        tmbId: 'tmb-owner'
      } as AppFindByIdResult);

      // 预先落库 Epoch 1 的 datasetSearchNode（跨代恢复命中备忘时不会进入 Epoch 2 的 dispatchRes.flatNodeResponses）
      await injectRepo(ChatItemResponseRepoToken).createMany({
        items: [
          {
            teamId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId: appId,
            chatId,
            chatItemDataId: responseChatItemId,
            data: {
              id: 'ds-epoch1-memo',
              nodeId: 'n-search-1',
              moduleName: 'Memoized External Search',
              moduleType: FlowNodeTypeEnum.datasetSearchNode,
              runningTime: 0.3,
              runId,
              runEpoch: 1,
              quoteList: [
                {
                  id: 'ext-epoch1-cited',
                  datasetId: 'ds-1',
                  collectionId: 'external:ds-1:doc-1',
                  sourceName: 'Epoch1 Cited.md',
                  q: '',
                  a: '',
                  chunkIndex: 0,
                  score: [],
                  isExternalDataset: true,
                  canReadExternalChunk: true,
                  canReadExternalSource: true,
                  remoteDocumentId: 'doc-1',
                  sourceUrl: 'https://internal.example.com/epoch1',
                  externalTargetFingerprint: 'v1:epoch1-secret-fp',
                  metadata: { remoteChunkId: 'rc-1', internalOnly: 'hide-me' }
                },
                {
                  id: 'ext-epoch1-uncited',
                  datasetId: 'ds-1',
                  collectionId: 'external:ds-1:doc-2',
                  sourceName: 'Epoch1 Uncited.md',
                  q: '',
                  a: '',
                  chunkIndex: 1,
                  score: [],
                  isExternalDataset: true
                }
              ],
              retrievalResults: [
                {
                  id: 'cand-epoch1',
                  datasetId: 'ds-1',
                  collectionId: 'external:ds-1:doc-3',
                  sourceName: 'Candidate.md',
                  q: '',
                  a: '',
                  chunkIndex: 0,
                  score: [],
                  isExternalDataset: true
                }
              ]
            }
          }
        ]
      });

      // Epoch 2 仅完成后续 AI 节点，flatNodeResponses 不再包含已备忘的 Epoch 1 检索节点
      mocks.dispatchWorkFlow.mockResolvedValueOnce({
        flowUsages: [],
        assistantResponses: [
          { text: { content: 'Recovered answer citing [ext-epoch1-cited](CITE)' } }
        ],
        newVariables: {},
        durationSeconds: 0.2,
        flatNodeResponses: [],
        workflowRuntimeSummary: {}
      });

      const { frames } = await runAppChat(
        {
          teamId,
          appId,
          runId,
          epoch: 2,
          chatId,
          responseChatItemId,
          apiVersion: 'v2',
          stream: true,
          detail: true,
          shareId: 'share-recovery-1',
          responseAllData,
          showCite: true,
          showFullText: false,
          shouldPersistChatRound: true,
          shouldGenerateTitle: false
        },
        {
          isRecovery: true
        }
      );

      const terminalIndex = frames.findIndex((frame) => frame.kind === 'terminal');
      expect(terminalIndex).toBeGreaterThan(0);

      const patchFrames = frames
        .slice(0, terminalIndex)
        .filter((frame) => frame.kind === 'sse')
        .flatMap(
          (frame) => (frame.payload as { items: Array<{ event?: string; data: string }> }).items
        )
        .filter((item) => item.event === SseResponseEventEnum.flowNodeResponse)
        .map((item) => {
          const parsed: unknown = JSON.parse(item.data);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('Expected flowNodeResponse patch object');
          }
          return parsed as Record<string, unknown>;
        });

      expect(patchFrames).toHaveLength(1);
      expect(patchFrames[0]).toMatchObject({
        id: 'ds-epoch1-memo',
        nodeId: 'n-search-1',
        moduleName: 'Memoized External Search',
        moduleType: FlowNodeTypeEnum.datasetSearchNode
      });
      expect(patchFrames[0]).not.toHaveProperty('runningTime');
      expect(patchFrames[0]).not.toHaveProperty('retrievalResults');

      const quoteList = Array.isArray(patchFrames[0]?.quoteList) ? patchFrames[0].quoteList : [];
      expect(quoteList).toHaveLength(1);
      expect(quoteList[0]).toMatchObject({
        id: 'ext-epoch1-cited',
        sourceName: 'Epoch1 Cited.md',
        isExternalDataset: true,
        canReadExternalChunk: true
      });
      expect(quoteList[0]).not.toHaveProperty('q');
      expect(quoteList[0]).not.toHaveProperty('sourceUrl');
      expect(quoteList[0]).not.toHaveProperty('remoteDocumentId');
      expect(quoteList[0]).not.toHaveProperty('canReadExternalSource');
      expect(quoteList[0]).not.toHaveProperty('metadata');
      expect(quoteList[0]).not.toHaveProperty('externalTargetFingerprint');
    }
  );
});
