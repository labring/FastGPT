import type * as DalContainerModule from '@fastgpt/dal/db/container';
import type { AppRepository } from '@fastgpt/dal/db/repos/app/repo.type';
import {
  workflowRunPayloadStore,
  type WorkflowAppChatRunInput,
  type WorkflowRunResultPayload
} from '@fastgpt/dal/redis/workflow/runPayload';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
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

vi.mock('@fastgpt/service/core/chat/controller', () => ({
  getChatItems: mocks.getChatItems
}));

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
  appRecordService: {
    recordUsage: mocks.recordUsage
  }
}));

import {
  executeAppChatRealtimeRun,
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

  it('builds strictly runId-scoped stop-signal key so v1 disconnect never leaks across rounds on the same chatId', async () => {
    expect(buildWorkflowRunStopSignalChatId('run-42')).toBe('run:run-42');
    mocks.takeoverChatGenerationLease.mockResolvedValue({
      acquired: true,
      leaseValue: 'worker-lease',
      release: vi.fn().mockResolvedValue(undefined)
    });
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
      await executeAppChatRealtimeRun({
        input: createInput({
          runId,
          chatId: 'shared-chat-id',
          query: undefined,
          shouldGenerateTitle: false
        }),
        writer: new WorkflowStreamWriter({ runId, epoch: 1, onLocalFrame: () => {} }),
        setResult: vi.fn(async () => {})
      });
    }
    expect(observed).toEqual([true, false]);
    expect(mocks.dispatchWorkFlow).toHaveBeenCalledWith(
      expect.objectContaining({ query: [{ text: { content: 'hi' } }] })
    );
  });

  it('suppresses all DB writes, usage billing, and failChatRound when CAS lease is lost while preserving normal user stop persistence', async () => {
    const stubLease = () => {
      let onLost: (() => void) | undefined;
      mocks.takeoverChatGenerationLease.mockImplementationOnce(
        async (opts: { onLeaseLost?: () => void }) => {
          onLost = opts.onLeaseLost;
          return {
            acquired: true,
            leaseValue: 'wl',
            release: vi.fn().mockResolvedValue(undefined)
          };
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

    // 1. Lease lost on normal return: skips DB & billing, emits terminal error
    const lose1 = stubLease();
    mocks.dispatchWorkFlow.mockImplementationOnce(async () => (lose1(), baseRes));
    const framesLost: Array<{ kind: string; payload: any }> = [];
    await executeAppChatRealtimeRun({
      input: createInput({ runId: 'run-lease-lost-1', shouldGenerateTitle: false }),
      writer: new WorkflowStreamWriter({
        runId: 'run-lease-lost-1',
        epoch: 1,
        onLocalFrame: (f) => framesLost.push(f)
      }),
      setResult: vi.fn(async () => {})
    });
    expect(mocks.finalizeChatRound).not.toHaveBeenCalled();
    expect(mocks.recordUsage).not.toHaveBeenCalled();
    expect(mocks.updateApiKeyUsageById).not.toHaveBeenCalled();
    expect(framesLost.at(-1)).toMatchObject({ kind: 'terminal', payload: { status: 'error' } });

    // 2. Lease lost on thrown error: skips failChatRound
    const lose2 = stubLease();
    mocks.dispatchWorkFlow.mockImplementationOnce(async () => {
      lose2();
      throw new Error('aborted after lease loss');
    });
    await executeAppChatRealtimeRun({
      input: createInput({ runId: 'run-lease-lost-2', shouldGenerateTitle: false }),
      writer: new WorkflowStreamWriter({
        runId: 'run-lease-lost-2',
        epoch: 1,
        onLocalFrame: () => {}
      }),
      setResult: vi.fn(async () => {})
    });
    expect(mocks.failChatRound).not.toHaveBeenCalled();

    // 3. Normal user stop (lease still owned): persists stopped round
    stubLease();
    mocks.dispatchWorkFlow.mockResolvedValueOnce(baseRes);
    await executeAppChatRealtimeRun({
      input: createInput({ runId: 'run-user-stop-ok', shouldGenerateTitle: false }),
      writer: new WorkflowStreamWriter({
        runId: 'run-user-stop-ok',
        epoch: 1,
        onLocalFrame: () => {}
      }),
      setResult: vi.fn(async () => {})
    });
    expect(mocks.finalizeChatRound).toHaveBeenCalledTimes(1);
  });

  it('loads appVersion and active user live from DB, streams Worker title, bills by apiKeyId, and enforces strict termination order', async () => {
    const timeline: string[] = [];
    const frames: Array<{ seq: number; kind: string; payload: any }> = [];

    let released = false;
    mocks.takeoverChatGenerationLease.mockResolvedValue({
      acquired: true,
      leaseValue: 'worker-lease-value',
      release: vi.fn(async () => {
        if (released) return;
        released = true;
        timeline.push('lease_release');
      })
    });
    mocks.dispatchWorkFlow.mockImplementation(async () => {
      timeline.push('dispatch_done');
      return {
        flowUsages: [{ totalPoints: 12 }],
        assistantResponses: [{ type: 'text', text: { content: 'hello' } }],
        newVariables: {},
        durationSeconds: 1.2,
        system_memories: undefined,
        customFeedbacks: [],
        workflowRuntimeSummary: undefined,
        flatNodeResponses: [{ id: 'n1', moduleName: 'chat' }],
        workflowSuspendResult: undefined,
        usageId: 'usage-1',
        stopped: false
      };
    });
    mocks.finalizeChatRound.mockImplementation(async () => {
      timeline.push('db_finalize');
    });

    const writer = new WorkflowStreamWriter({
      runId: 'run-worker-1',
      epoch: 1,
      onLocalFrame: (frame) => {
        frames.push(frame);
        if (frame.kind === 'terminal') {
          timeline.push('stream_terminal');
        } else if (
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
    await executeAppChatRealtimeRun({
      input: createInput(),
      writer,
      setResult
    });

    // Live DB lookups with active/cancellation enforcement
    expect(mocks.getAppVersionById).toHaveBeenCalledWith(
      expect.objectContaining({ appId: 'app-1', versionId: 'ver-1' })
    );
    expect(mocks.getRunningUserInfoByTmbId).toHaveBeenCalledWith('tmb-1', {
      verifyActiveAndCancellation: true,
      expectedTeamId: 'team-1'
    });

    // Persisted v1 detail=true does NOT stuff flowResponses into wf:result (HTTP reads DB)
    expect(setResult).not.toHaveBeenCalled();

    // Bills by apiKeyId (zero raw apikey)
    expect(mocks.updateApiKeyUsageById).toHaveBeenCalledWith({
      apiKeyId: 'apikey-id-99',
      totalPoints: 12
    });
    expect(mocks.updateApiKeyUsage).not.toHaveBeenCalled();

    // Worker emitted chatTitle via the single stream writer
    const sseItems = frames
      .filter((f) => f.kind === 'sse')
      .flatMap((f) => f.payload.items as Array<{ event?: string; data: string }>);
    expect(sseItems.some((item) => item.event === 'chatTitle')).toBe(true);

    // Strict termination ordering: dispatch -> fence -> DB finalize -> lease release -> answerStop -> terminal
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
      payload: {
        status: 'completed',
        shouldBackfillFlowResponses: true,
        hasResultPayload: false
      }
    });
    expect(workflowRunPayloadStore.deleteInput).toHaveBeenCalledWith('run-worker-1');
  });

  it('stores flowResponses in wf:result for stateless v1 detail=true without putting them into Stream frames', async () => {
    mocks.takeoverChatGenerationLease.mockResolvedValue({
      acquired: true,
      leaseValue: 'worker-lease-2',
      release: vi.fn(async () => {})
    });
    mocks.dispatchWorkFlow.mockResolvedValue({
      flowUsages: [],
      assistantResponses: [{ type: 'text', text: { content: 'stateless' } }],
      newVariables: {},
      durationSeconds: 0.5,
      flatNodeResponses: [{ id: 'node-stateless', moduleName: 'LLM' }],
      stopped: false
    });

    const frames: Array<{ seq: number; kind: string; payload: any }> = [];
    const writer = new WorkflowStreamWriter({
      runId: 'run-stateless-1',
      epoch: 1,
      onLocalFrame: (frame) => frames.push(frame)
    });
    const setResult = vi.fn<(_: WorkflowRunResultPayload) => Promise<void>>(async () => {});

    await executeAppChatRealtimeRun({
      input: createInput({
        runId: 'run-stateless-1',
        chatId: NO_RECORD_CHAT_ID,
        shouldPersistChatRound: false,
        shouldFinalizePreparedRound: false,
        shouldGenerateTitle: false,
        lease: undefined,
        detail: true,
        stream: true
      }),
      writer,
      setResult
    });

    expect(mocks.finalizeChatRound).not.toHaveBeenCalled();
    expect(setResult).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: 'run-stateless-1',
        status: 'completed',
        flowResponses: [expect.objectContaining({ id: 'node-stateless', moduleName: 'LLM' })]
      })
    );
    expect(frames.at(-1)).toMatchObject({
      kind: 'terminal',
      payload: {
        status: 'completed',
        hasResultPayload: true,
        shouldBackfillFlowResponses: true
      }
    });
    // Verify flowResponses was NOT written as a stream frame
    const serializedSse = JSON.stringify(frames.filter((f) => f.kind === 'sse'));
    expect(serializedSse).not.toContain('node-stateless');
  });

  it('rejects cancelled/inactive member via live DB verification, fails chat round, releases lease, and emits terminal error', async () => {
    const release = vi.fn(async () => {});
    mocks.takeoverChatGenerationLease.mockResolvedValue({
      acquired: true,
      leaseValue: 'worker-lease-3',
      release
    });
    mocks.getRunningUserInfoByTmbId.mockRejectedValue(new Error('Account is pending cancellation'));

    const frames: Array<{ seq: number; kind: string; payload: any }> = [];
    const writer = new WorkflowStreamWriter({
      runId: 'run-cancelled-1',
      epoch: 1,
      onLocalFrame: (frame) => frames.push(frame)
    });
    const setResult = vi.fn<(_: WorkflowRunResultPayload) => Promise<void>>(async () => {});

    await executeAppChatRealtimeRun({
      input: createInput({ runId: 'run-cancelled-1' }),
      writer,
      setResult
    });

    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
    expect(mocks.failChatRound).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'chat-worker-1',
        responseChatItemId: 'resp-worker-1'
      })
    );
    expect(release).toHaveBeenCalled();
    expect(frames.at(-1)).toMatchObject({
      kind: 'terminal',
      payload: {
        status: 'error',
        error: { message: 'Account is pending cancellation' }
      }
    });
  });

  it('records interrupted termination metadata when stopped during graceful process shutdown', async () => {
    mocks.takeoverChatGenerationLease.mockResolvedValue({
      acquired: true,
      leaseValue: 'worker-lease-4',
      release: vi.fn(async () => {})
    });
    mocks.dispatchWorkFlow.mockImplementation(async () => {
      triggerWorkflowShutdownStop();
      return {
        flowUsages: [],
        assistantResponses: [{ type: 'text', text: { content: 'partial' } }],
        newVariables: {},
        durationSeconds: 3,
        flatNodeResponses: [],
        stopped: true
      };
    });

    const frames: Array<{ seq: number; kind: string; payload: any }> = [];
    const writer = new WorkflowStreamWriter({
      runId: 'run-shutdown-1',
      epoch: 1,
      onLocalFrame: (frame) => frames.push(frame)
    });

    await executeAppChatRealtimeRun({
      input: createInput({ runId: 'run-shutdown-1', shouldGenerateTitle: false }),
      writer,
      setResult: vi.fn(async () => {})
    });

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
    expect(frames.at(-1)).toMatchObject({
      kind: 'terminal',
      payload: { status: 'stopped' }
    });
  });

  it('cleans up wf:input, fails chat round, and emits terminal error when lease takeover throws or misses without active replacement', async () => {
    // 1. takeover throws → enters catch/finally, fails round, emits error frame, deletes wf:input
    const deleteInputSpy = vi.spyOn(workflowRunPayloadStore, 'deleteInput').mockResolvedValue(true);
    mocks.takeoverChatGenerationLease.mockRejectedValueOnce(new Error('Redis lease CAS down'));

    const frames1: Array<{ seq: number; kind: string; payload: any }> = [];
    const writer1 = new WorkflowStreamWriter({
      runId: 'run-takeover-err',
      epoch: 1,
      onLocalFrame: (frame) => frames1.push(frame)
    });

    await executeAppChatRealtimeRun({
      input: createInput({ runId: 'run-takeover-err' }),
      writer: writer1,
      setResult: vi.fn(async () => {})
    });

    expect(mocks.failChatRound).toHaveBeenCalledTimes(1);
    expect(deleteInputSpy).toHaveBeenCalledWith('run-takeover-err');
    expect(frames1.at(-1)).toMatchObject({
      kind: 'terminal',
      payload: { status: 'error', error: { message: 'Redis lease CAS down' } }
    });

    // 2. takeover returns acquired=false and no new lease is active → cleans up orphaned placeholder
    mocks.failChatRound.mockClear();
    mocks.takeoverChatGenerationLease.mockResolvedValueOnce({
      acquired: false,
      release: vi.fn(async () => {})
    });
    mocks.getChatGenerationLeaseState.mockResolvedValueOnce({
      status: ChatGenerateStatusEnum.done
    });
    const writer2 = new WorkflowStreamWriter({
      runId: 'run-takeover-expired',
      epoch: 1,
      onLocalFrame: () => {}
    });

    await executeAppChatRealtimeRun({
      input: createInput({ runId: 'run-takeover-expired' }),
      writer: writer2,
      setResult: vi.fn(async () => {})
    });

    expect(mocks.failChatRound).toHaveBeenCalledTimes(1);
    expect(deleteInputSpy).toHaveBeenCalledWith('run-takeover-expired');
  });

  it('preserves UserConfigError 400 status/code in serialized terminal error and emits error frame when wf:input is missing', async () => {
    mocks.takeoverChatGenerationLease.mockResolvedValueOnce({
      acquired: true,
      leaseValue: 'worker-lease-cfg',
      release: vi.fn(async () => {})
    });
    mocks.dispatchWorkFlow.mockRejectedValueOnce(new UserConfigError('Invalid provider API key'));

    const frames: Array<{ seq: number; kind: string; payload: any }> = [];
    const writer = new WorkflowStreamWriter({
      runId: 'run-user-cfg-err',
      epoch: 1,
      onLocalFrame: (frame) => frames.push(frame)
    });

    await executeAppChatRealtimeRun({
      input: createInput({ runId: 'run-user-cfg-err' }),
      writer,
      setResult: vi.fn(async () => {})
    });

    expect(frames.at(-1)).toMatchObject({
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

    // Missing wf:input emits terminal error frame via job.data instead of leaving HTTP hanging 65s
    vi.spyOn(workflowRunPayloadStore, 'getInput').mockResolvedValueOnce(undefined);
    const finishSpy = vi
      .spyOn(WorkflowStreamWriter.prototype, 'finish')
      .mockResolvedValueOnce(undefined);
    await processWorkflowRealtimeJob({
      id: 'job-missing-input',
      data: { runId: 'run-missing-input', epoch: 1, kind: 'appChat' }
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

  it('preserves full Agent/ToolCall history when historyLimit=0 and keeps paused round on submit interactive resume', async () => {
    mocks.takeoverChatGenerationLease.mockResolvedValue({
      acquired: true,
      leaseValue: 'worker-lease-hist',
      release: vi.fn(async () => {})
    });
    mocks.dispatchWorkFlow.mockResolvedValue({
      flowUsages: [],
      assistantResponses: [{ type: 'text', text: { content: 'ok' } }],
      newVariables: {},
      durationSeconds: 0.5,
      flatNodeResponses: []
    });

    // 1. Agent/ToolCall mode: historyLimit === 0 MUST call getChatItems with limit: 0 (NOT 2!)
    //    and filter ONLY the newly-inserted placeholder while preserving all earlier turns.
    mocks.getChatItems.mockResolvedValueOnce({
      histories: [
        { dataId: 'turn-1', obj: ChatRoleEnum.Human, value: [{ text: { content: 'q1' } }] },
        { dataId: 'turn-1', obj: ChatRoleEnum.AI, value: [{ text: { content: 'a1' } }] },
        { dataId: 'turn-2', obj: ChatRoleEnum.Human, value: [{ text: { content: 'q2' } }] },
        { dataId: 'turn-2', obj: ChatRoleEnum.AI, value: [{ text: { content: 'a2' } }] },
        { dataId: 'resp-agent-new', obj: ChatRoleEnum.Human, value: [{ text: { content: 'q3' } }] },
        { dataId: 'resp-agent-new', obj: ChatRoleEnum.AI, value: [] }
      ]
    });

    const writer1 = new WorkflowStreamWriter({
      runId: 'run-agent-hist-0',
      epoch: 1,
      onLocalFrame: () => {}
    });
    await executeAppChatRealtimeRun({
      input: createInput({
        runId: 'run-agent-hist-0',
        responseChatItemId: 'resp-agent-new',
        historyLimit: 0,
        shouldFinalizePreparedRound: true,
        shouldGenerateTitle: false
      }),
      writer: writer1,
      setResult: vi.fn(async () => {})
    });

    expect(mocks.getChatItems).toHaveBeenCalledWith(
      expect.objectContaining({ offset: 0, limit: 0 })
    );
    expect(mocks.dispatchWorkFlow).toHaveBeenCalledWith(
      expect.objectContaining({
        histories: expect.arrayContaining([
          expect.objectContaining({ dataId: 'turn-1', obj: ChatRoleEnum.Human }),
          expect.objectContaining({ dataId: 'turn-2', obj: ChatRoleEnum.AI })
        ])
      })
    );
    const agentHistories = mocks.dispatchWorkFlow.mock.calls[0]?.[0]?.histories ?? [];
    expect(agentHistories).toHaveLength(4);
    expect(agentHistories.some((h: { dataId?: string }) => h.dataId === 'resp-agent-new')).toBe(
      false
    );

    // 2. Submit interactive resume: shouldFinalizePreparedRound === false MUST keep paused round (dataId === responseChatItemId)
    mocks.getChatItems.mockClear();
    mocks.dispatchWorkFlow.mockClear();
    mocks.getChatItems.mockResolvedValueOnce({
      histories: [
        { dataId: 'turn-1', obj: ChatRoleEnum.Human, value: [{ text: { content: 'q1' } }] },
        { dataId: 'turn-1', obj: ChatRoleEnum.AI, value: [{ text: { content: 'a1' } }] },
        {
          dataId: 'paused-round-id',
          obj: ChatRoleEnum.Human,
          value: [{ file: { type: 'image', name: 'pic.png', key: 'chat/app/u/pic.png', url: '' } }]
        },
        {
          dataId: 'paused-round-id',
          obj: ChatRoleEnum.AI,
          value: [{ interactive: { type: 'userSelect', status: 'pending', interruptId: 'int-1' } }]
        }
      ]
    });

    const writer2 = new WorkflowStreamWriter({
      runId: 'run-submit-resume',
      epoch: 1,
      onLocalFrame: () => {}
    });
    await executeAppChatRealtimeRun({
      input: createInput({
        runId: 'run-submit-resume',
        responseChatItemId: 'paused-round-id',
        historyLimit: 6,
        shouldFinalizePreparedRound: false,
        shouldGenerateTitle: false
      }),
      writer: writer2,
      setResult: vi.fn(async () => {})
    });

    expect(mocks.getChatItems).toHaveBeenCalledWith(
      expect.objectContaining({ offset: 0, limit: 6 })
    );
    const resumeHistories = mocks.dispatchWorkFlow.mock.calls[0]?.[0]?.histories ?? [];
    expect(resumeHistories).toHaveLength(4);
    expect(
      resumeHistories.filter((h: { dataId?: string }) => h.dataId === 'paused-round-id')
    ).toHaveLength(2);
  });

  it('deduplicates 7 MiB workflowTool inputs in transport and reconstructs full userContent + files on Worker', async () => {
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
        nodeId: 'plugin-in',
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
        'tool.preCheck'
      )
    ).not.toThrow();

    const toolApp: Pick<AppFindByIdResult, '_id' | 'name' | 'type' | 'teamId' | 'tmbId'> = {
      _id: 'app-tool-1',
      name: 'Big Tool',
      type: AppTypeEnum.workflowTool,
      teamId: 'team-1',
      tmbId: 'tmb-owner'
    };
    mocks.findAppById.mockResolvedValueOnce(toolApp as AppFindByIdResult);
    mocks.getAppVersionById.mockResolvedValueOnce({
      versionId: 'ver-tool-1',
      nodes: pluginNodes,
      edges: [],
      chatConfig: {},
      resources: []
    });
    mocks.takeoverChatGenerationLease.mockResolvedValueOnce({
      acquired: true,
      leaseValue: 'wl-tool',
      release: vi.fn().mockResolvedValue(undefined)
    });
    mocks.dispatchWorkFlow.mockResolvedValueOnce({
      flowUsages: [],
      assistantResponses: [{ type: 'text', text: { content: 'tool-done' } }],
      newVariables: {},
      durationSeconds: 0.2,
      flatNodeResponses: []
    });

    await executeAppChatRealtimeRun({
      input: createInput({
        runId: 'run-tool-7mb',
        appId: 'app-tool-1',
        userContent: transportUserContent,
        query: undefined,
        pluginInputVariables: { content: bigText },
        shouldGenerateTitle: false
      }),
      writer: new WorkflowStreamWriter({ runId: 'run-tool-7mb', epoch: 1, onLocalFrame: () => {} }),
      setResult: vi.fn(async () => {})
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
});
