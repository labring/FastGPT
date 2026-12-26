import type * as DalContainerModule from '@fastgpt/dal/db/container';
import type { AppRepository } from '@fastgpt/dal/db/repos/app/repo.type';
import {
  workflowRunPayloadStore,
  type WorkflowAppChatRunInput,
  type WorkflowAppTestRunInput,
  type WorkflowRunResultPayload
} from '@fastgpt/dal/redis/workflow/runPayload';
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
import type { FlowNodeInputItemType } from '@fastgpt/global/core/workflow/type/io';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import { WorkflowIOValueTypeEnum } from '@fastgpt/global/core/workflow/constants';
import { serverGetWorkflowToolRunUserQuery } from '@fastgpt/service/core/app/tool/workflowTool/utils';
import {
  assertWorkflowInputWithinTransportLimit,
  toTransportUserContent
} from '@fastgpt/service/core/workflow/transport/httpRunner';
import { getWorkflowServiceUnavailableI18nMessage } from '@fastgpt/service/core/workflow/transport/errors';
import { setAgentRuntimeStop } from '@fastgpt/service/core/chat/stop';
import { WorkflowStreamWriter } from '@fastgpt/service/core/workflow/stream/writer';
import { buildWorkflowRunStopSignalChatId } from '@fastgpt/service/core/workflow/transport/workerRunner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type AppFindByIdResult = NonNullable<Awaited<ReturnType<AppRepository['findById']>>>;

const mocks = vi.hoisted(() => ({
  findAppById: vi.fn<AppRepository['findById']>(),
  appOverrides: {} as Partial<AppRepository>,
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
  takeoverChatGenerationLease: mocks.takeoverChatGenerationLease,
  getChatGenerationLeaseState: mocks.getChatGenerationLeaseState
}));
vi.mock('@fastgpt/service/core/workflow/dispatch', () => ({
  dispatchWorkFlow: mocks.dispatchWorkFlow
}));
vi.mock('@fastgpt/service/core/chat/saveChat', () => ({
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
      release: vi.fn(async () => {})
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

  it('scopes v1 stop-signal strictly by runId so disconnect never leaks across rounds on the same chatId', async () => {
    expect(buildWorkflowRunStopSignalChatId('run-42')).toBe('run:run-42');
    const observed: boolean[] = [];
    mocks.dispatchWorkFlow.mockImplementation(
      async (params: { externalStopSignal?: AbortSignal }) => {
        observed.push(Boolean(params.externalStopSignal?.aborted));
        return {
          flowUsages: [],
          assistantResponses: [{ type: 'text', text: { content: 'ok' } }],
          newVariables: {},
          durationSeconds: 0.1,
          flatNodeResponses: [],
          stopped: Boolean(params.externalStopSignal?.aborted)
        };
      }
    );

    await setAgentRuntimeStop({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      chatId: buildWorkflowRunStopSignalChatId('run-round-a')
    });
    for (const runId of ['run-round-a', 'run-round-b']) {
      await runAppChat({
        runId,
        chatId: 'shared-chat-id',
        query: undefined,
        shouldGenerateTitle: false
      });
    }
    expect(observed).toEqual([true, false]);
    expect(mocks.dispatchWorkFlow).toHaveBeenCalledWith(
      expect.objectContaining({ query: [{ text: { content: 'hi' } }] })
    );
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

    // 2. Local fallback leaseLostSignal abort -> suppresses DB writes; normal local abortSignal -> persists & calls releaseLocalLease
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

    const localAbort = new AbortController();
    const localRel2 = vi.fn();
    mocks.dispatchWorkFlow.mockImplementationOnce(
      async () => (localAbort.abort('user_stop'), baseRes)
    );
    await runAppChat(
      { runId: 'run-local-stop', lease: undefined, shouldGenerateTitle: false },
      { isLocalExecution: true, abortSignal: localAbort.signal, releaseLocalLease: localRel2 }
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
});
