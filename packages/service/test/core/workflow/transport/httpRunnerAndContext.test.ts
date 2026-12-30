import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { AsyncLocalStorage } from 'node:async_hooks';
import type * as DalContainerModule from '@fastgpt/dal/db/container';
import { DbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import type { ChatCheckpointRepository } from '@fastgpt/dal/db/repos/chatCheckpoint/repo.type';
import type { ChatRepository } from '@fastgpt/dal/db/repos/chat/repo.type';
import type { ChatItemRepository } from '@fastgpt/dal/db/repos/chatItem/repo.type';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';

const dalRepoOverrides = vi.hoisted(() => ({
  chatItem: {} as Partial<ChatItemRepository>,
  chat: { findGenerationStateBySourceChatId: async () => null } as Partial<ChatRepository>,
  chatCheckpoint: {} as Partial<ChatCheckpointRepository>
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof DalContainerModule>()
  ]);
  const wrap = (a: typeof actual, tokenName: string, overrides: object) =>
    createDalRepoContainerMock({ actual: a, tokenName, overrides });
  return wrap(
    wrap(
      wrap(actual, 'ChatItemRepository', dalRepoOverrides.chatItem),
      'ChatRepository',
      dalRepoOverrides.chat
    ),
    'ChatCheckpointRepository',
    dalRepoOverrides.chatCheckpoint
  );
});

import { workflowRunStateStore } from '@fastgpt/dal/redis/workflow/runState';
import {
  WorkflowRunInputPayloadSchema,
  workflowRunPayloadStore,
  type WorkflowAppChatRunInput
} from '@fastgpt/dal/redis/workflow/runPayload';
import {
  workflowStreamStore,
  type ParsedWorkflowStreamEntry,
  type WorkflowNotifyDoorbell,
  type WorkflowStreamSseItem
} from '@fastgpt/dal/redis/workflow/stream';
import { AuxiliaryGenerationEventEnum } from '@fastgpt/global/core/ai/auxiliaryGeneration/constants';
import {
  ChatFileTypeEnum,
  ChatGenerateStatusEnum,
  ChatRoleEnum,
  ChatSourceTypeEnum,
  STREAM_RESUME_REQUEST_HEADER
} from '@fastgpt/global/core/chat/constants';
import {
  SseResponseEventEnum,
  StreamResumeUnavailableReasonEnum
} from '@fastgpt/global/core/workflow/runtime/constants';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import {
  context,
  ROOT_CONTEXT,
  trace,
  type Context,
  type ContextManager
} from '@opentelemetry/api';
import * as dalRuntimeMod from '@fastgpt/service/common/db/dalRuntime';
import { processError } from '@fastgpt/service/common/response';
import {
  getWorkflowShutdownSignal,
  resetWorkflowShutdownStop
} from '@fastgpt/service/common/system/abort';
import {
  extractCurrentTraceCarrier,
  runWithTraceCarrier
} from '@fastgpt/service/common/tracing/client';
import { createAuxiliaryGenerationStream } from '@fastgpt/service/core/ai/auxiliaryGeneration/stream';
import * as generationLeaseMod from '@fastgpt/service/core/chat/generationLease';
import * as resumeMod from '@fastgpt/service/core/chat/resume';
import * as saveChatMod from '@fastgpt/service/core/chat/saveChat';
import * as stopMod from '@fastgpt/service/core/chat/stop';
import * as prepareMod from '@fastgpt/service/core/chat/utils/prepare';
import {
  consumeEntryModerationChecked,
  markEntryModerationChecked
} from '@fastgpt/service/core/plugin/moderation/entry';
import {
  exportAuthorizedManifest,
  fromAuthorizedManifest,
  stripPrivateFileUrlsForTransport
} from '@fastgpt/service/core/workflow/dispatch/context/file';
import { createClientAbortTracker } from '@fastgpt/service/core/workflow/dispatch/utils/clientAbort';
import * as memoryGuardMod from '@fastgpt/service/core/workflow/stream/memoryGuard';
import {
  WorkflowStreamMux,
  type WorkflowStreamSubscribeOptions
} from '@fastgpt/service/core/workflow/stream/mux';
import { WorkflowStreamWriter } from '@fastgpt/service/core/workflow/stream/writer';
import {
  createErrorFromWorkflowTransportPayload,
  getWorkflowServiceUnavailableI18nMessage,
  WorkflowServiceUnavailableError
} from '@fastgpt/service/core/workflow/transport/errors';
import {
  assertWorkflowInputWithinTransportLimit,
  resolveZombieTimeoutRound,
  runWorkflowViaTransport,
  settleUnstartedPreparedRound,
  writeZombieTimeoutStreamError
} from '@fastgpt/service/core/workflow/transport/httpRunner';
import {
  BullMQWorkflowRunTransport,
  LoopbackWorkflowRunTransport,
  registerWorkflowLoopbackExecutor,
  sanitizeWorkflowRunInputForTransport,
  setLocalFallbackMaxConcurrencyForTest,
  startLocalFallbackWorkflowRun
} from '@fastgpt/service/core/workflow/transport/index';
import { runRealtimeWorkerLifecycle } from '@fastgpt/service/core/workflow/transport/workerRunner';
import {
  getCurrentRequestOrigins,
  runWithHttpRequestContext
} from '@fastgpt/service/common/http/requestContext';
import { getCurrentSandboxPreviewMode } from '@fastgpt/service/core/ai/sandbox/application/preview';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { resolveWorkflowRunAuthPolicy } from '@fastgpt/service/support/user/team/utils';

const createMockReqRes = () => {
  const socket = new Socket();
  const req = new IncomingMessage(socket);
  const res = new ServerResponse(req);
  const chunks: string[] = [];
  vi.spyOn(res, 'write').mockImplementation((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  });
  vi.spyOn(res, 'end').mockImplementation(() => res);
  onTestFinished(() => {
    res.destroy();
    socket.destroy();
  });
  return { req, res, reqEmitter: req, resEmitter: res, chunks };
};

const createAppChatInput = (
  overrides: Partial<WorkflowAppChatRunInput> = {}
): WorkflowAppChatRunInput => ({
  kind: 'appChat',
  runId: 'run-guard-1',
  epoch: 1,
  teamId: 'team-1',
  tmbId: 'tmb-1',
  uid: 'uid-1',
  chatId: 'chat-1',
  responseChatItemId: 'resp-1',
  stream: true,
  enqueuedAt: Date.now(),
  shouldPersistChatRound: true,
  shouldFinalizePreparedRound: true,
  shouldGenerateTitle: false,
  requestContext: { lang: 'zh-CN' },
  entryModerationChecked: { queryChecked: true, variablesChecked: true },
  authorizedFiles: [],
  maxFileAmount: 5,
  maxBytesPerFile: 1024 * 1024,
  userContent: { obj: ChatRoleEnum.Human, value: [{ text: { content: 'hello' } }] },
  query: [{ text: { content: 'hello' } }],
  historyLimit: 6,
  apiVersion: 'v1',
  appId: 'app-1',
  appVersionId: 'ver-1',
  detail: false,
  showCite: true,
  showRunningStatus: false,
  responseAllData: false,
  workflowRetainDatasetCite: false,
  jsonRetainDatasetCite: false,
  authType: 'apikey',
  source: 'api',
  sourceName: 'api',
  variables: {},
  ...overrides
});

type BullmqCtorParams = NonNullable<ConstructorParameters<typeof BullMQWorkflowRunTransport>[0]>;
type BullmqMockOptions = {
  blocked?: boolean;
  checkMemoryPressure?: () => Promise<{ blocked: boolean }>;
  mq?: Partial<NonNullable<BullmqCtorParams['mqService']>>;
  payload?: Partial<NonNullable<BullmqCtorParams['payloadStore']>>;
  subscribe?: ReturnType<NonNullable<BullmqCtorParams['getMux']>>['subscribe'];
  onSubscribe?: (opts: WorkflowStreamSubscribeOptions) => void;
};

const createBullmqTransportMock = (opts: BullmqMockOptions = {}) => {
  const mqService: NonNullable<BullmqCtorParams['mqService']> = {
    enqueueRun: vi.fn().mockResolvedValue({ id: 'job-1' }),
    removePendingJob: vi.fn().mockResolvedValue(false),
    isJobAlive: vi.fn().mockResolvedValue(true),
    hasJob: vi.fn().mockResolvedValue(false),
    ...opts.mq
  };
  const payloadStore: NonNullable<BullmqCtorParams['payloadStore']> = {
    setInput: vi.fn().mockResolvedValue(undefined),
    deleteInput: vi.fn().mockResolvedValue(true),
    getResult: vi.fn().mockResolvedValue(undefined),
    ...opts.payload
  };
  const subHandle = {
    pause: vi.fn(),
    resume: vi.fn(),
    unsubscribe: vi.fn().mockResolvedValue(undefined)
  };
  let capturedSubscribeOpts: WorkflowStreamSubscribeOptions | undefined;
  const subscribe: ReturnType<NonNullable<BullmqCtorParams['getMux']>>['subscribe'] =
    opts.subscribe ??
    vi.fn(async (subOpts: WorkflowStreamSubscribeOptions) => {
      capturedSubscribeOpts = subOpts;
      subOpts.onSubscription?.(subHandle);
      if (opts.onSubscribe) queueMicrotask(() => opts.onSubscribe!(subOpts));
      return subHandle;
    });
  const transport = new BullMQWorkflowRunTransport({
    mqService,
    payloadStore,
    getMux: () => ({ subscribe }),
    checkMemoryPressure:
      opts.checkMemoryPressure ?? vi.fn().mockResolvedValue({ blocked: Boolean(opts.blocked) })
  });
  return {
    transport,
    mqService,
    payloadStore,
    subscribe,
    subHandle,
    getSubscribeOpts: () => capturedSubscribeOpts
  };
};

describe('runWorkflowViaTransport guardrails 1-4 and local fallback', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(dalRuntimeMod, 'isProcessDraining').mockReturnValue(false);
    setLocalFallbackMaxConcurrencyForTest(undefined);
  });

  afterEach(() => {
    setLocalFallbackMaxConcurrencyForTest(undefined);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('Guardrail 1: throws 503 & cleans up pending job on queue timeout; continues consuming when Worker already claimed', async () => {
    const mock1 = createBullmqTransportMock({
      mq: { removePendingJob: vi.fn().mockResolvedValue(true) }
    });
    const handoffLease = vi.fn();
    const releaseLeaseIfCancelled = vi.fn().mockResolvedValue(undefined);
    const p1 = runWorkflowViaTransport({
      input: createAppChatInput(),
      transport: mock1.transport,
      stream: true,
      ...createMockReqRes(),
      canReadModerationRecords: false,
      queueTimeoutMs: 1_000,
      handoffLease,
      releaseLeaseIfCancelled
    });
    const rej1 = expect(p1).rejects.toMatchObject({ httpStatus: 503, reason: 'queue_timeout' });
    await vi.advanceTimersByTimeAsync(1_000);
    await rej1;
    expect(handoffLease).toHaveBeenCalledTimes(1);
    expect(mock1.mqService.removePendingJob).toHaveBeenCalledWith({
      runId: 'run-guard-1',
      epoch: 1
    });
    expect(mock1.payloadStore.deleteInput).toHaveBeenCalledWith('run-guard-1');
    expect(releaseLeaseIfCancelled).toHaveBeenCalledTimes(1);
    expect(mock1.subHandle.unsubscribe).toHaveBeenCalledTimes(1);

    // Race: Worker already claimed -> removePendingJob returns false -> continue stream cleanly
    const mock2 = createBullmqTransportMock();
    const release2 = vi.fn().mockResolvedValue(undefined);
    const onStarted = vi.fn();
    const onTerminal = vi.fn();
    const p2 = runWorkflowViaTransport({
      input: createAppChatInput({ runId: 'run-race-1' }),
      transport: mock2.transport,
      stream: true,
      ...createMockReqRes(),
      canReadModerationRecords: false,
      queueTimeoutMs: 1_000,
      releaseLeaseIfCancelled: release2,
      onStarted,
      onTerminal
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mock2.mqService.removePendingJob).toHaveBeenCalledTimes(1);
    expect(release2).not.toHaveBeenCalled();

    mock2
      .getSubscribeOpts()!
      .onFrame({ id: '1-0', seq: 0, kind: 'started', payload: { startedAt: Date.now() } });
    mock2.getSubscribeOpts()!.onFrame({
      id: '2-0',
      seq: 1,
      kind: 'terminal',
      payload: { status: 'completed', doneEvent: '[DONE]' }
    });
    await expect(p2).resolves.toMatchObject({
      kind: 'terminal',
      terminal: { status: 'completed' }
    });
    expect(onStarted).toHaveBeenCalledTimes(1);
    expect(onTerminal).toHaveBeenCalledTimes(1);
    expect(release2).not.toHaveBeenCalled();
  });

  it('Guardrail 2 (local fallback): routes stream/non-stream/disconnect/leaseLostSignal with zero Redis writes', async () => {
    vi.useRealTimers();
    const mock = createBullmqTransportMock({ blocked: true });
    const markUnavailableSpy = vi
      .spyOn(resumeMod, 'setStreamResumeUnavailableState')
      .mockRejectedValueOnce(new Error('OOM command not allowed'))
      .mockResolvedValue(undefined);
    const stopSpy = vi.spyOn(stopMod, 'setAgentRuntimeStop').mockResolvedValue(undefined);

    const detachedDone = Promise.withResolvers<void>();
    const v1Completed = Promise.withResolvers<boolean>();
    let observedLeaseLostSignal: AbortSignal | undefined;

    registerWorkflowLoopbackExecutor(
      'appChat',
      async ({
        input,
        writer,
        setResult,
        leaseLostSignal,
        releaseLocalLease,
        isLocalExecution
      }) => {
        if (input.kind !== 'appChat') return;
        expect(isLocalExecution).toBe(true);
        expect(input.lease).toBeUndefined();
        await writer.emitStarted();

        if (input.runId === 'run-fb-stream') {
          observedLeaseLostSignal = leaseLostSignal;
          writer.writeSse({ event: SseResponseEventEnum.answer, data: '{"chunk":1}' });
          await releaseLocalLease?.();
          await writer.finish({ status: 'completed', doneEvent: '[DONE]' });
        } else if (input.runId === 'run-fb-json') {
          await setResult({
            runId: input.runId,
            epoch: input.epoch,
            status: 'completed',
            assistantResponses: [{ text: { content: 'local-json-ok' } }],
            flowResponses: [
              { id: 'n1', moduleName: 'AI', moduleType: 'chatNode', runningTime: 0.1 }
            ]
          });
          await writer.finish({ status: 'completed', hasResultPayload: true });
        } else if (input.runId === 'run-fb-v2') {
          writer.writeSse({ event: SseResponseEventEnum.answer, data: '{"chunk":"before"}' });
          await detachedDone.promise;
          await releaseLocalLease?.();
          await writer.finish({ status: 'completed', doneEvent: '[DONE]' });
        } else if (input.runId === 'run-fb-v1') {
          writer.writeSse({ event: SseResponseEventEnum.answer, data: '{"chunk":"start"}' });
          await detachedDone.promise;
          v1Completed.resolve(true);
          await releaseLocalLease?.();
          await writer.finish({ status: 'completed', doneEvent: '[DONE]' });
        }
      }
    );

    const leaseTarget = {
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      chatId: 'chat-1',
      roundToken: 'tok-fb-1'
    };

    // 1. Streaming fallback: tolerates OOM on markUnavailable, passes leaseLostSignal, releases lease before terminal
    const events: string[] = [];
    const leaseLostController = new AbortController();
    const out1 = await runWorkflowViaTransport({
      input: createAppChatInput({
        runId: 'run-fb-stream',
        lease: {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: 'app-1',
          chatId: 'chat-1',
          expectedValue: JSON.stringify({ token: 'tok-fb-1', runId: 'run-fb-stream', epoch: 1 }),
          recovery: { responseChatItemId: 'resp-1' }
        }
      }),
      transport: mock.transport,
      stream: true,
      ...createMockReqRes(),
      canReadModerationRecords: false,
      leaseTarget,
      leaseLostSignal: leaseLostController.signal,
      adoptLocalLease: () => () => {
        events.push('lease_released');
      },
      writeSseItem: (item) => {
        events.push(`sse:${item.data}`);
      },
      onTerminal: () => {
        events.push('on_terminal');
      }
    });
    expect(out1).toMatchObject({ kind: 'terminal', terminal: { status: 'completed' } });
    expect(observedLeaseLostSignal).toBe(leaseLostController.signal);
    expect(events.filter((e) => e === 'lease_released')).toHaveLength(1);
    expect(events).toContain('sse:{"chunk":1}');
    expect(events.indexOf('lease_released')).toBeLessThan(events.indexOf('on_terminal'));
    expect(markUnavailableSpy).toHaveBeenCalledWith(
      { teamId: 'team-1', sourceType: ChatSourceTypeEnum.app, sourceId: 'app-1', chatId: 'chat-1' },
      { reason: StreamResumeUnavailableReasonEnum.memoryPressure, token: 'tok-fb-1' }
    );

    // 2. Non-streaming (stream: false) + detail: true
    const out2 = await runWorkflowViaTransport({
      input: createAppChatInput({ runId: 'run-fb-json', stream: false, detail: true }),
      transport: mock.transport,
      stream: false,
      ...createMockReqRes(),
      canReadModerationRecords: false
    });
    expect(out2).toMatchObject({
      kind: 'terminal',
      result: {
        assistantResponses: [{ text: { content: 'local-json-ok' } }],
        flowResponses: [{ id: 'n1' }]
      }
    });

    // 3 & 4. Unified v1/v2 disconnect: BOTH detach without aborting background executor and retain lease until commit
    const r3 = createMockReqRes();
    const v2Started = Promise.withResolvers<void>();
    const v2Released = Promise.withResolvers<void>();
    const v2ReleaseFn = vi.fn(() => v2Released.resolve());
    const v2Promise = runWorkflowViaTransport({
      input: createAppChatInput({ runId: 'run-fb-v2', apiVersion: 'v2' }),
      transport: mock.transport,
      stream: true,
      ...r3,
      canReadModerationRecords: false,
      leaseTarget,
      adoptLocalLease: () => v2ReleaseFn,
      writeSseItem: () => v2Started.resolve()
    });
    await v2Started.promise;
    r3.resEmitter.emit('close');
    expect(await v2Promise).toEqual({ kind: 'disconnected' });
    expect(v2ReleaseFn).not.toHaveBeenCalled();

    const r4 = createMockReqRes();
    const v1Started = Promise.withResolvers<void>();
    const v1Released = Promise.withResolvers<void>();
    const v1ReleaseFn = vi.fn(() => v1Released.resolve());
    const v1Promise = runWorkflowViaTransport({
      input: createAppChatInput({ runId: 'run-fb-v1', apiVersion: 'v1' }),
      transport: mock.transport,
      stream: true,
      ...r4,
      canReadModerationRecords: false,
      adoptLocalLease: () => v1ReleaseFn,
      writeSseItem: () => v1Started.resolve()
    });
    await v1Started.promise;
    r4.reqEmitter.emit('aborted');
    expect(await v1Promise).toEqual({ kind: 'disconnected' });
    expect(v1ReleaseFn).not.toHaveBeenCalled();

    detachedDone.resolve();
    await Promise.all([v2Released.promise, v1Released.promise]);
    expect(v2ReleaseFn).toHaveBeenCalledTimes(1);
    expect(v1ReleaseFn).toHaveBeenCalledTimes(1);
    expect(await v1Completed.promise).toBe(true);

    expect(stopSpy).not.toHaveBeenCalled();
    expect(mock.payloadStore.setInput).not.toHaveBeenCalled();
    expect(mock.mqService.enqueueRun).not.toHaveBeenCalled();
    expect(mock.subscribe).not.toHaveBeenCalled();
  });

  it('Guardrail 2 (backpressure & stall): bounds slow-client buffer, detaches with stream_truncated, recovers on drain, and releases lease independently', async () => {
    vi.useRealTimers();

    // A. Buffer overflow -> rejects HTTP with stream_truncated while executor commits & releases lease independently
    const overflowReleased = Promise.withResolvers<void>();
    const allowFinish = Promise.withResolvers<void>();
    registerWorkflowLoopbackExecutor(
      'appChat',
      async ({ input, writer, setResult, releaseLocalLease }) => {
        await writer.emitStarted();
        if (input.runId === 'run-bp-overflow') {
          for (let i = 0; i < 6; i++) {
            writer.writeSse({ event: SseResponseEventEnum.answer, data: `{"i":${i}}` });
          }
          await allowFinish.promise;
          await releaseLocalLease?.();
          await writer.finish({ status: 'completed' });
        } else if (input.runId === 'run-bp-stall') {
          writer.writeSse({ event: SseResponseEventEnum.answer, data: '{"i":0}' });
          await releaseLocalLease?.();
          await writer.finish({ status: 'completed' });
        } else if (input.runId === 'run-bp-drain') {
          writer.writeSse({ event: SseResponseEventEnum.answer, data: '{"i":1}' });
          writer.writeSse({ event: SseResponseEventEnum.answer, data: '{"i":2}' });
          await setResult({
            runId: input.runId,
            epoch: input.epoch,
            status: 'completed',
            assistantResponses: [{ text: { content: 'drained-ok' } }]
          });
          await writer.finish({ status: 'completed', hasResultPayload: true });
        }
      }
    );

    const rOverflow = createMockReqRes();
    const hOverflow = startLocalFallbackWorkflowRun({
      input: createAppChatInput({ runId: 'run-bp-overflow' }),
      stream: true,
      res: rOverflow.res,
      canReadModerationRecords: false,
      maxQueuedFrames: 2,
      runInRequestContext: (fn) => fn(),
      adoptLocalLease: () => () => overflowReleased.resolve(),
      writeSseItem: () => false
    });
    await expect(hOverflow.promise).rejects.toMatchObject({ reason: 'stream_truncated' });
    allowFinish.resolve();
    await overflowReleased.promise;

    // B. Paused client with no drain hits idleTimeoutMs -> stream_truncated while lease already released
    const stallReleased = Promise.withResolvers<void>();
    const rStall = createMockReqRes();
    const hStall = startLocalFallbackWorkflowRun({
      input: createAppChatInput({ runId: 'run-bp-stall' }),
      stream: true,
      res: rStall.res,
      canReadModerationRecords: false,
      idleTimeoutMs: 30,
      runInRequestContext: (fn) => fn(),
      adoptLocalLease: () => () => stallReleased.resolve(),
      writeSseItem: () => false
    });
    await stallReleased.promise;
    await expect(hStall.promise).rejects.toMatchObject({ reason: 'stream_truncated' });

    // C. Slow client that emits drain AFTER executor already finished still gets all frames + terminal + result
    const rDrain = createMockReqRes();
    const written: string[] = [];
    const firstPaused = Promise.withResolvers<void>();
    const hDrain = startLocalFallbackWorkflowRun({
      input: createAppChatInput({ runId: 'run-bp-drain' }),
      stream: true,
      res: rDrain.res,
      canReadModerationRecords: false,
      runInRequestContext: (fn) => fn(),
      writeSseItem: (item) => {
        written.push(item.data);
        if (written.length === 1) {
          firstPaused.resolve();
          return false;
        }
        return true;
      }
    });
    await firstPaused.promise;
    await new Promise((r) => setTimeout(r, 15));
    rDrain.resEmitter.emit('drain');
    const outDrain = await hDrain.promise;
    expect(written).toEqual(['{"i":1}', '{"i":2}']);
    expect(outDrain).toMatchObject({
      kind: 'terminal',
      result: { assistantResponses: [{ text: { content: 'drained-ok' } }] }
    });
  });

  it('Guardrail 2 (concurrency cap & SIGTERM draining gate): caps concurrent fallback runs, rejects SIGTERM-mid-probe with 503, and drains admitted runs in Stage A', async () => {
    vi.useRealTimers();
    setLocalFallbackMaxConcurrencyForTest(2);

    const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const started: string[] = [];
    registerWorkflowLoopbackExecutor('appChat', async ({ input, writer }) => {
      started.push(input.runId);
      await writer.emitStarted();
      const idx = input.runId === 'run-cap-1' ? 0 : input.runId === 'run-cap-2' ? 1 : -1;
      if (idx >= 0) await gates[idx].promise;
      await writer.finish({ status: 'completed' });
    });

    const mock = createBullmqTransportMock({ blocked: true });
    const p1 = runWorkflowViaTransport({
      input: createAppChatInput({ runId: 'run-cap-1' }),
      transport: mock.transport,
      stream: false,
      ...createMockReqRes(),
      canReadModerationRecords: false
    });
    const p2 = runWorkflowViaTransport({
      input: createAppChatInput({ runId: 'run-cap-2' }),
      transport: mock.transport,
      stream: false,
      ...createMockReqRes(),
      canReadModerationRecords: false
    });
    await vi.waitFor(() => expect(started).toHaveLength(2));

    // 3rd concurrent fallback hits cap -> 503 + rollback BEFORE releaseLease
    const capOrder: string[] = [];
    await expect(
      runWorkflowViaTransport({
        input: createAppChatInput({ runId: 'run-cap-3' }),
        transport: mock.transport,
        stream: false,
        ...createMockReqRes(),
        canReadModerationRecords: false,
        onCancelUnstartedRound: async () => {
          capOrder.push('rollback');
        },
        releaseLeaseIfCancelled: async () => {
          capOrder.push('release');
          return true;
        }
      })
    ).rejects.toMatchObject({ httpStatus: 503, reason: 'queue_timeout' });
    expect(capOrder).toEqual(['rollback', 'release']);
    expect(started).not.toContain('run-cap-3');

    gates[0].resolve();
    gates[1].resolve();
    await Promise.all([p1, p2]);

    // SIGTERM arriving DURING await shouldFallbackToLocal() -> synchronous draining gate rejects 503 with zero executor start
    const probeGate = Promise.withResolvers<{ blocked: boolean }>();
    const drainingMock = createBullmqTransportMock({
      checkMemoryPressure: () => probeGate.promise
    });
    const drainingSpy = vi.spyOn(dalRuntimeMod, 'isProcessDraining').mockReturnValue(false);
    const drainOrder: string[] = [];
    const midDrainPromise = runWorkflowViaTransport({
      input: createAppChatInput({ runId: 'run-mid-sigterm' }),
      transport: drainingMock.transport,
      stream: false,
      ...createMockReqRes(),
      canReadModerationRecords: false,
      onCancelUnstartedRound: async () => {
        drainOrder.push('rollback');
      },
      releaseLeaseIfCancelled: async () => {
        drainOrder.push('release');
        return true;
      }
    });
    drainingSpy.mockReturnValue(true);
    probeGate.resolve({ blocked: true });
    await expect(midDrainPromise).rejects.toMatchObject({
      httpStatus: 503,
      reason: 'queue_timeout'
    });
    expect(drainOrder).toEqual(['rollback', 'release']);
    expect(started).not.toContain('run-mid-sigterm');
    drainingSpy.mockRestore();

    // Stage A graceful shutdown drains already-admitted local fallback run BEFORE Stage B closes DB
    const drainTimeline: string[] = [];
    const drainStarted = Promise.withResolvers<void>();
    const listeners = new Map<NodeJS.Signals, Set<(s: NodeJS.Signals) => void>>();
    const exited = Promise.withResolvers<number | undefined>();
    const mockProcessRef = {
      on: (s: NodeJS.Signals, fn: (sig: NodeJS.Signals) => void) => {
        const set = listeners.get(s) ?? new Set();
        set.add(fn);
        listeners.set(s, set);
      },
      removeListener: (s: NodeJS.Signals, fn: (sig: NodeJS.Signals) => void) =>
        listeners.get(s)?.delete(fn),
      listeners: (s: NodeJS.Signals) => [...(listeners.get(s) ?? [])],
      exit: (code?: number) => exited.resolve(code)
    };
    const unregisterShutdown = dalRuntimeMod.registerDalRuntimeShutdown({
      processRef: mockProcessRef,
      signals: ['SIGTERM'],
      workflowDrainTimeoutMs: 20,
      workflowShutdownGraceMs: 500,
      closeBullMQRuntime: () => {
        drainTimeline.push('bullmq_closed');
      },
      closeResources: [
        () => {
          drainTimeline.push('db_closed');
        }
      ]
    });
    try {
      registerWorkflowLoopbackExecutor('appChat', async ({ writer }) => {
        await writer.emitStarted();
        drainStarted.resolve();
        await new Promise<void>((r) => {
          const sig = getWorkflowShutdownSignal();
          if (sig.aborted) r();
          else sig.addEventListener('abort', () => r(), { once: true });
        });
        drainTimeline.push('local_committed');
        await writer.finish({ status: 'stopped' });
      });
      const rDrain = createMockReqRes();
      const handle = startLocalFallbackWorkflowRun({
        input: createAppChatInput({ runId: 'run-fb-drain' }),
        stream: false,
        res: rDrain.res,
        canReadModerationRecords: false,
        runInRequestContext: (fn) => fn()
      });
      await drainStarted.promise;

      for (const fn of [...(listeners.get('SIGTERM') ?? [])]) fn('SIGTERM');
      await expect(exited.promise).resolves.toBe(0);
      await handle.promise;
      expect(drainTimeline).toEqual(['local_committed', 'bullmq_closed', 'db_closed']);
    } finally {
      unregisterShutdown();
      dalRuntimeMod.registerDalRuntimeShutdown({ processRef: mockProcessRef, signals: [] })();
      resetWorkflowShutdownStop();
    }
  });

  it('Guardrail 3 & backpressure: pauses on false write, resumes on drain, handles zombie timeout, and enforces intra-frame backpressure', async () => {
    const mock = createBullmqTransportMock();
    const { req, res, resEmitter } = createMockReqRes();
    const onZombieTimeout = vi.fn();
    const receivedItems: WorkflowStreamSseItem[] = [];

    const runPromise = runWorkflowViaTransport({
      input: createAppChatInput({ runId: 'run-bp-http' }),
      transport: mock.transport,
      stream: true,
      req,
      res,
      canReadModerationRecords: false,
      writeSseItem: (item) => {
        receivedItems.push(item);
        return false;
      },
      onZombieTimeout
    });

    await vi.advanceTimersByTimeAsync(0);
    const frame: ParsedWorkflowStreamEntry = {
      id: '1-0',
      seq: 0,
      kind: 'sse',
      payload: { items: [{ event: SseResponseEventEnum.answer, data: '{"t":"hi"}' }] }
    };
    expect(mock.getSubscribeOpts()!.onFrame(frame)).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(receivedItems).toHaveLength(1);
    expect(mock.subHandle.resume).not.toHaveBeenCalled();

    resEmitter.emit('drain');
    await vi.advanceTimersByTimeAsync(0);
    expect(mock.subHandle.resume).toHaveBeenCalledTimes(1);

    await mock.getSubscribeOpts()!.onZombieTimeout?.();
    await expect(runPromise).resolves.toEqual({ kind: 'zombie' });
    expect(onZombieTimeout).toHaveBeenCalledTimes(1);

    // Intra-frame backpressure on Loopback
    vi.useRealTimers();
    const lb = new LoopbackWorkflowRunTransport();
    registerWorkflowLoopbackExecutor('appTest', async ({ writer }) => {
      await writer.emitStarted();
      writer.writeSse({ event: SseResponseEventEnum.answer, data: '{"item":1}' });
      writer.writeSse({ event: SseResponseEventEnum.answer, data: '{"item":2}', immediate: true });
      await writer.flush();
      await writer.finish({ status: 'completed' });
    });
    const written: string[] = [];
    const rLb = createMockReqRes();
    const lbPromise = runWorkflowViaTransport({
      input: {
        ...createAppChatInput({ runId: 'run-true-bp', query: undefined }),
        kind: 'appTest',
        appName: 'BP',
        nodes: [],
        edges: [],
        chatConfig: {},
        resources: [],
        appSandboxEnabled: false,
        isRoot: false
      },
      transport: lb,
      stream: true,
      ...rLb,
      canReadModerationRecords: false,
      writeSseItem: (item) => {
        written.push(item.data);
        return false;
      }
    });
    await vi.waitFor(() => expect(written).toEqual(['{"item":1}']));
    rLb.resEmitter.emit('drain');
    await vi.waitFor(() => expect(written).toEqual(['{"item":1}', '{"item":2}']));
    rLb.resEmitter.emit('drain');
    await expect(lbPromise).resolves.toMatchObject({ kind: 'terminal' });
  });

  it('Guardrail 4: unified v1/v2 disconnect never aborts background Worker, and pure-append SSE handles dirty streamReset explicitly', async () => {
    const setStopSpy = vi.spyOn(stopMod, 'setAgentRuntimeStop').mockResolvedValue(undefined);

    // 1. Pre-enqueue disconnect via clientAbortTracker: still enqueues & hands off lease, skips mux subscription
    const rPre = createMockReqRes();
    const tracker = createClientAbortTracker(rPre);
    rPre.reqEmitter.emit('aborted');
    const preMock = createBullmqTransportMock();
    const handoffPre = vi.fn();
    const relPre = vi.fn().mockResolvedValue(true);
    expect(
      await runWorkflowViaTransport({
        input: createAppChatInput({ runId: 'run-pre-abort', apiVersion: 'v1' }),
        transport: preMock.transport,
        stream: true,
        ...rPre,
        canReadModerationRecords: false,
        clientAbortTracker: tracker,
        handoffLease: handoffPre,
        releaseLeaseIfCancelled: relPre
      })
    ).toEqual({ kind: 'disconnected' });
    tracker.cleanup();
    expect(preMock.mqService.enqueueRun).toHaveBeenCalledTimes(1);
    expect(handoffPre).toHaveBeenCalledTimes(1);
    expect(preMock.subscribe).not.toHaveBeenCalled();
    expect(relPre).not.toHaveBeenCalled();
    expect(setStopSpy).not.toHaveBeenCalled();

    // 2. Disconnect after enqueue / after start -> unsubscribes SSE only, never cancels pending job or writes stop signal
    const mAfter = createBullmqTransportMock({
      mq: { removePendingJob: vi.fn().mockResolvedValue(true) }
    });
    const rAfter = createMockReqRes();
    const relAfter = vi.fn().mockResolvedValue(undefined);
    const pAfter = runWorkflowViaTransport({
      input: createAppChatInput({ runId: 'run-v1-after', apiVersion: 'v1' }),
      transport: mAfter.transport,
      stream: true,
      ...rAfter,
      canReadModerationRecords: false,
      releaseLeaseIfCancelled: relAfter
    });
    await vi.advanceTimersByTimeAsync(0);
    mAfter
      .getSubscribeOpts()!
      .onFrame({ id: '1-0', seq: 0, kind: 'started', payload: { startedAt: Date.now() } });
    await vi.advanceTimersByTimeAsync(0);
    rAfter.reqEmitter.emit('aborted');
    await expect(pAfter).resolves.toEqual({ kind: 'disconnected' });
    expect(mAfter.mqService.removePendingJob).not.toHaveBeenCalled();
    expect(relAfter).not.toHaveBeenCalled();
    expect(setStopSpy).not.toHaveBeenCalled();
    expect(mAfter.subHandle.unsubscribe).toHaveBeenCalledTimes(1);

    // 3. Disconnect during in-flight enqueue -> hands off lease cleanly, skips subscribe, never cancels job
    vi.useRealTimers();
    const enqueueDeferred = Promise.withResolvers<void>();
    const mInflight = createBullmqTransportMock({
      mq: { removePendingJob: vi.fn().mockResolvedValue(true) },
      payload: { setInput: vi.fn(() => enqueueDeferred.promise) }
    });
    const rInflight = createMockReqRes();
    const handoffInflight = vi.fn();
    const relInflight = vi.fn().mockResolvedValue(true);
    const pInflight = runWorkflowViaTransport({
      input: createAppChatInput({ runId: 'run-inflight-abort', apiVersion: 'v1' }),
      transport: mInflight.transport,
      stream: true,
      ...rInflight,
      canReadModerationRecords: false,
      handoffLease: handoffInflight,
      releaseLeaseIfCancelled: relInflight
    });
    await Promise.resolve();
    rInflight.reqEmitter.emit('aborted');
    enqueueDeferred.resolve();
    await expect(pInflight).resolves.toEqual({ kind: 'disconnected' });
    expect(mInflight.mqService.removePendingJob).not.toHaveBeenCalled();
    expect(mInflight.payloadStore.deleteInput).not.toHaveBeenCalled();
    expect(handoffInflight).toHaveBeenCalledTimes(1);
    expect(mInflight.subscribe).not.toHaveBeenCalled();
    expect(relInflight).not.toHaveBeenCalled();

    // 4. Pure-append SSE (supportsStreamReset: false) receiving streamReset -> calls onDirtyStreamReset and unsubscribes without forwarding duplicate chunks
    const mDirty = createBullmqTransportMock();
    const rDirty = createMockReqRes();
    const writtenDirty: WorkflowStreamSseItem[] = [];
    const dirtyResetErrors: unknown[] = [];
    const pDirty = runWorkflowViaTransport({
      input: createAppChatInput({
        runId: 'run-dirty-reset',
        apiVersion: 'v1',
        supportsStreamReset: false
      }),
      transport: mDirty.transport,
      stream: true,
      ...rDirty,
      canReadModerationRecords: false,
      writeSseItem: (item) => {
        writtenDirty.push(item);
        return true;
      },
      onDirtyStreamReset: (err) => {
        dirtyResetErrors.push(err);
      }
    });
    await vi.waitFor(() => expect(mDirty.getSubscribeOpts()).toBeDefined());
    mDirty.getSubscribeOpts()!.onFrame({
      id: '2-0',
      seq: 1,
      kind: 'sse',
      payload: {
        items: [
          { event: SseResponseEventEnum.streamReset, data: JSON.stringify({ epoch: 2 }) },
          { event: SseResponseEventEnum.answer, data: '{"choices":[{"delta":{"content":"dup"}}]}' }
        ]
      }
    });
    await expect(pDirty).resolves.toEqual({ kind: 'disconnected' });
    expect(dirtyResetErrors).toHaveLength(1);
    expect(dirtyResetErrors[0]).toMatchObject({ reason: 'stream_truncated' });
    expect(writtenDirty).toHaveLength(0);
    expect(mDirty.subHandle.unsubscribe).toHaveBeenCalledTimes(1);
    expect(setStopSpy).not.toHaveBeenCalled();

    // 5. streamReset-capable V2 SSE forwards streamReset normally to writeSseItem
    const mV2Reset = createBullmqTransportMock();
    const rV2Reset = createMockReqRes();
    const writtenV2: WorkflowStreamSseItem[] = [];
    const v2DirtyCallback = vi.fn();
    const pV2Reset = runWorkflowViaTransport({
      input: createAppChatInput({
        runId: 'run-v2-reset',
        apiVersion: 'v2',
        supportsStreamReset: true
      }),
      transport: mV2Reset.transport,
      stream: true,
      ...rV2Reset,
      canReadModerationRecords: false,
      writeSseItem: (item) => {
        writtenV2.push(item);
        return true;
      },
      onDirtyStreamReset: v2DirtyCallback
    });
    await vi.waitFor(() => expect(mV2Reset.getSubscribeOpts()).toBeDefined());
    mV2Reset.getSubscribeOpts()!.onFrame({
      id: '3-0',
      seq: 1,
      kind: 'sse',
      payload: {
        items: [
          { event: SseResponseEventEnum.streamReset, data: JSON.stringify({ epoch: 2 }) },
          {
            event: SseResponseEventEnum.answer,
            data: '{"choices":[{"delta":{"content":"clean"}}]}'
          }
        ]
      }
    });
    mV2Reset.getSubscribeOpts()!.onFrame({
      id: '4-0',
      seq: 2,
      kind: 'terminal',
      payload: { status: 'completed' }
    });
    await expect(pV2Reset).resolves.toMatchObject({ kind: 'terminal' });
    expect(v2DirtyCallback).not.toHaveBeenCalled();
    expect(writtenV2.map((i) => i.event)).toEqual([
      SseResponseEventEnum.streamReset,
      SseResponseEventEnum.answer
    ]);
  });

  it('handles lease probes, late unsubscribe cleanup, zombie recovery, lease-fenced rollback, indeterminate enqueue, onGap, and 12MiB limit', async () => {
    vi.useRealTimers();

    // 1. Stateless isRunAlive probe + late subscribeStream cleanup on disconnect
    const subDeferred = Promise.withResolvers<{
      pause: () => void;
      resume: () => void;
      unsubscribe: () => Promise<void>;
    }>();
    const subscribeStarted = Promise.withResolvers<void>();
    let capturedOpts: WorkflowStreamSubscribeOptions | undefined;
    const lateUnsubscribe = vi.fn().mockResolvedValue(undefined);
    const mLate = createBullmqTransportMock({
      subscribe: vi.fn((o: WorkflowStreamSubscribeOptions) => {
        capturedOpts = o;
        subscribeStarted.resolve();
        return subDeferred.promise;
      })
    });
    const rLate = createMockReqRes();
    const pLate = runWorkflowViaTransport({
      input: createAppChatInput({ runId: 'run-late-unsub' }),
      transport: mLate.transport,
      stream: true,
      ...rLate,
      canReadModerationRecords: false
    });
    await subscribeStarted.promise;
    await expect(capturedOpts!.checkLeaseAlive!()).resolves.toBe(true);
    expect(mLate.mqService.isJobAlive).toHaveBeenCalledWith({ runId: 'run-late-unsub', epoch: 1 });
    rLate.reqEmitter.emit('aborted');
    subDeferred.resolve({ pause: vi.fn(), resume: vi.fn(), unsubscribe: lateUnsubscribe });
    await expect(pLate).resolves.toEqual({ kind: 'disconnected' });
    expect(lateUnsubscribe).toHaveBeenCalledTimes(1);

    // 2. Lease probe propagates Redis error (fallbackOnError: false)
    const leaseSpy = vi
      .spyOn(generationLeaseMod, 'getChatGenerationLeaseState')
      .mockRejectedValueOnce(new Error('Redis ETIMEDOUT'));
    const mProbe = createBullmqTransportMock();
    const rProbe = createMockReqRes();
    const pProbe = runWorkflowViaTransport({
      input: createAppChatInput({ runId: 'run-lease-probe' }),
      transport: mProbe.transport,
      stream: true,
      ...rProbe,
      canReadModerationRecords: false,
      leaseTarget: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'app-1',
        chatId: 'chat-1',
        roundToken: 'tok-1'
      }
    });
    await vi.waitFor(() => expect(mProbe.getSubscribeOpts()).toBeDefined());
    await expect(mProbe.getSubscribeOpts()!.checkLeaseAlive!()).rejects.toThrow('Redis ETIMEDOUT');
    expect(leaseSpy).toHaveBeenCalledWith(expect.objectContaining({ fallbackOnError: false }));

    // 2b. 租约过期时复核 wf:run：scheduled(E+1) 或高代 running 保持存活，同代僵死 running 或他轮占租返回 false
    const runStateSpy = vi.spyOn(workflowRunStateStore, 'getState');
    const checkAlive = () => mProbe.getSubscribeOpts()!.checkLeaseAlive!();
    const baseState = {
      scheduledEpoch: 0,
      inFlightVisibleStream: false,
      recoveredWithDirtyVisibleStream: false
    };
    for (const [patch, expected] of [
      [{ phase: 'scheduled' as const, epoch: 1, scheduledEpoch: 2 }, true],
      [{ phase: 'running' as const, epoch: 2 }, true],
      [{ phase: 'running' as const, epoch: 1 }, false]
    ] as const) {
      leaseSpy.mockResolvedValueOnce({ status: ChatGenerateStatusEnum.done });
      runStateSpy.mockResolvedValueOnce({ ...baseState, ...patch });
      expect(await checkAlive()).toBe(expected);
    }
    runStateSpy.mockClear();
    leaseSpy.mockResolvedValueOnce({
      status: ChatGenerateStatusEnum.generating,
      runId: 'other-run'
    });
    expect(await checkAlive()).toBe(false);
    expect(runStateSpy).not.toHaveBeenCalled();
    runStateSpy.mockRestore();

    rProbe.reqEmitter.emit('aborted');
    await pProbe;

    // 3. resolveZombieTimeoutRound & writeZombieTimeoutStreamError
    const findByDataId = vi.fn();
    dalRepoOverrides.chatItem.findByDataId = findByDataId;
    onTestFinished(() => resetDalRepoOverrides(dalRepoOverrides.chatItem));
    const failSpy = vi.spyOn(saveChatMod, 'failChatRound').mockResolvedValue(undefined);
    const zp = {
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-z',
      chatId: 'chat-z',
      responseChatItemId: 'resp-z',
      shouldPersistChatRound: true,
      shouldFinalizePreparedRound: true
    };
    findByDataId.mockRejectedValueOnce(new Error('mongo timeout'));
    expect(await resolveZombieTimeoutRound(zp)).toEqual({ status: 'unknown' });
    findByDataId.mockResolvedValueOnce(null);
    expect(await resolveZombieTimeoutRound(zp)).toEqual({ status: 'unknown' });
    expect(failSpy).not.toHaveBeenCalled();
    findByDataId.mockResolvedValueOnce({
      _id: 'id-1',
      dataId: 'resp-z',
      obj: ChatRoleEnum.AI,
      value: []
    });
    expect(await resolveZombieTimeoutRound(zp)).toEqual({ status: 'failed' });
    expect(failSpy).toHaveBeenCalledTimes(1);
    expect(failSpy).toHaveBeenLastCalledWith(expect.objectContaining({ onlyIfPending: true }));

    // 3a. DAL I2: failChatRound returning already_committed / unknown / superseded
    findByDataId.mockClear();
    findByDataId.mockResolvedValueOnce({
      _id: 'id-1',
      dataId: 'resp-z',
      obj: ChatRoleEnum.AI,
      value: []
    });
    failSpy.mockResolvedValueOnce({
      status: 'already_committed',
      aiItem: {
        _id: 'id-1',
        dataId: 'resp-z',
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: 'raced-commit-answer' } }]
      }
    });
    expect(await resolveZombieTimeoutRound(zp)).toEqual({
      status: 'committed',
      aiItem: {
        dataId: 'resp-z',
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: 'raced-commit-answer' } }]
      }
    });
    // already_committed returns directly without a redundant second DB read
    expect(findByDataId).toHaveBeenCalledTimes(1);

    findByDataId.mockResolvedValueOnce({
      _id: 'id-1',
      dataId: 'resp-z',
      obj: ChatRoleEnum.AI,
      value: []
    });
    failSpy.mockResolvedValueOnce({ status: 'unknown' });
    expect(await resolveZombieTimeoutRound(zp)).toEqual({ status: 'unknown' });

    const claimOkSpy = vi
      .spyOn(workflowRunStateStore, 'claimTerminalIfEpochMatches')
      .mockResolvedValue('ok');
    const deleteInputSpy = vi.spyOn(workflowRunPayloadStore, 'deleteInput').mockResolvedValue(true);

    findByDataId
      .mockResolvedValueOnce({
        _id: 'id-1',
        dataId: 'resp-z',
        obj: ChatRoleEnum.AI,
        value: []
      })
      .mockResolvedValueOnce({
        _id: 'id-1',
        dataId: 'resp-z',
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: 'superseded-commit-answer' } }]
      });
    failSpy.mockResolvedValueOnce({ status: 'superseded' });
    expect(await resolveZombieTimeoutRound({ ...zp, runId: 'run-sup' })).toEqual({
      status: 'committed',
      aiItem: {
        dataId: 'resp-z',
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: 'superseded-commit-answer' } }]
      }
    });
    expect(claimOkSpy).toHaveBeenCalledWith({
      runId: 'run-sup',
      expectedEpoch: 1,
      reason: 'zombie_timeout'
    });
    expect(deleteInputSpy).toHaveBeenCalledWith('run-sup');

    // 3a-bis. Observer CAS conflict / missing / Redis error: MUST NOT delete wf:input and MUST NOT call failChatRound
    for (const casOutcome of ['conflict', 'missing', 'error'] as const) {
      failSpy.mockClear();
      deleteInputSpy.mockClear();
      if (casOutcome === 'error') {
        claimOkSpy.mockRejectedValueOnce(new Error('Redis ETIMEDOUT'));
      } else {
        claimOkSpy.mockResolvedValueOnce(casOutcome);
      }
      findByDataId.mockResolvedValueOnce({
        _id: 'id-1',
        dataId: 'resp-z',
        obj: ChatRoleEnum.AI,
        value: []
      });
      expect(
        await resolveZombieTimeoutRound({ ...zp, runId: `run-${casOutcome}`, epoch: 2 })
      ).toEqual({ status: 'unknown' });
      expect(claimOkSpy).toHaveBeenLastCalledWith({
        runId: `run-${casOutcome}`,
        expectedEpoch: 2,
        reason: 'zombie_timeout'
      });
      expect(deleteInputSpy).not.toHaveBeenCalled();
      expect(failSpy).not.toHaveBeenCalled();
    }
    // Even on CAS conflict, if DB is already committed, read-only inspection still returns committed
    failSpy.mockClear();
    deleteInputSpy.mockClear();
    claimOkSpy.mockResolvedValueOnce('conflict');
    findByDataId.mockResolvedValueOnce({
      _id: 'id-1',
      dataId: 'resp-z',
      obj: ChatRoleEnum.AI,
      value: [{ text: { content: 'e2-already-committed' } }]
    });
    expect(
      await resolveZombieTimeoutRound({ ...zp, runId: 'run-conflict-committed', epoch: 1 })
    ).toEqual({
      status: 'committed',
      aiItem: {
        dataId: 'resp-z',
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: 'e2-already-committed' } }]
      }
    });
    expect(deleteInputSpy).not.toHaveBeenCalled();
    expect(failSpy).not.toHaveBeenCalled();

    // Unanchored settleUnstartedPreparedRound passes onlyIfPending: true
    failSpy.mockClear();
    await settleUnstartedPreparedRound({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-z',
      chatId: 'chat-z',
      responseChatItemId: 'resp-z',
      preparedRound: {
        chatId: 'chat-z',
        responseChatItemId: 'resp-z',
        shouldPersistChatRound: true,
        shouldFinalizePreparedRound: true,
        chatEpochArmed: false
      },
      error: new Error('pre-start failure')
    });
    expect(failSpy).toHaveBeenCalledWith(expect.objectContaining({ onlyIfPending: true }));

    // 3b. 跨代合并流帧遵守 streamReset（仅保留最后一次重置后增量），无重置则正常续接
    const ansEntry = (
      id: string,
      delta: Record<string, string>,
      withReset = false
    ): ParsedWorkflowStreamEntry => ({
      id,
      seq: 0,
      kind: 'sse',
      payload: {
        items: [
          ...(withReset ? [{ event: SseResponseEventEnum.streamReset, data: '{}' }] : []),
          { event: SseResponseEventEnum.answer, data: JSON.stringify({ choices: [{ delta }] }) }
        ]
      }
    });
    const streamFixtures: Record<string, Record<number, ParsedWorkflowStreamEntry[]>> = {
      'run-with-reset': {
        1: [ansEntry('1-0', { reasoning_content: 'OldReason', content: 'Old' })],
        2: [ansEntry('2-0', { content: 'New' }, true)]
      },
      'run-no-reset': {
        1: [ansEntry('1-0', { content: 'Prefix' })],
        2: [ansEntry('2-0', { content: '-Continuation' })]
      }
    };
    const rangeSpy = vi
      .spyOn(workflowStreamStore, 'rangeEntries')
      .mockImplementation(async ({ runId: rid, epoch: ep }) => streamFixtures[rid]?.[ep] ?? []);
    failSpy.mockClear();
    const emptyAi = { _id: 'id-r', dataId: 'resp-z', obj: ChatRoleEnum.AI, value: [] };
    for (const [rid, expectedText] of [
      ['run-with-reset', 'New'],
      ['run-no-reset', 'Prefix-Continuation']
    ] as const) {
      findByDataId.mockResolvedValueOnce(emptyAi);
      await resolveZombieTimeoutRound({ ...zp, runId: rid, epoch: 1 });
      expect(failSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ partialAiValue: [{ text: { content: expectedText } }] })
      );
    }
    rangeSpy.mockRestore();
    // 3b-bis. CE 3 generationGuard: other runId / genEpoch > epoch abort; genEpoch >= 0 uses guard
    const [origGen, findGen] = [dalRepoOverrides.chat.findGenerationStateBySourceChatId, vi.fn()];
    dalRepoOverrides.chat.findGenerationStateBySourceChatId = findGen;
    onTestFinished(() => void (dalRepoOverrides.chat.findGenerationStateBySourceChatId = origGen));
    const gCases = [
      ['other-run', 1, undefined, 'unknown'],
      ['run-gen', 2, undefined, 'unknown'],
      ['run-gen', 1, { status: 'superseded' as const }, 'unknown'],
      ['run-gen', 0, { status: 'settled' as const }, 'failed']
    ] as const;
    const clearActiveRunSpy = vi.fn(async () => undefined);
    dalRepoOverrides.chatCheckpoint.clearActiveRun = clearActiveRunSpy;
    onTestFinished(() => resetDalRepoOverrides(dalRepoOverrides.chatCheckpoint));
    for (const [genRunId, genEpoch, failRes, status] of gCases) {
      failSpy.mockClear();
      clearActiveRunSpy.mockClear();
      findByDataId.mockResolvedValueOnce(emptyAi);
      if (failRes?.status === 'superseded') findByDataId.mockResolvedValueOnce(emptyAi);
      findGen.mockResolvedValueOnce({ genRunId, genEpoch, genFinalized: false });
      if (failRes) failSpy.mockResolvedValueOnce(failRes);
      const r = await resolveZombieTimeoutRound({ ...zp, runId: 'run-gen', epoch: 1 });
      const a = failSpy.mock.lastCall?.[0];
      const got = [r.status, failSpy.mock.calls.length, a?.generationGuard, a?.fenceRunId];
      const guard = failRes ? { genRunId, genEpoch } : undefined;
      expect(got).toEqual([status, failRes ? 1 : 0, guard, undefined]);
      if (status === 'failed') {
        expect(clearActiveRunSpy).toHaveBeenCalledWith({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: 'app-z',
          chatId: 'chat-z',
          runId: 'run-gen'
        });
      } else {
        expect(clearActiveRunSpy).not.toHaveBeenCalled();
      }
    }
    dalRepoOverrides.chat.findGenerationStateBySourceChatId = origGen;
    onTestFinished(() => (claimOkSpy.mockRestore(), deleteInputSpy.mockRestore()));

    // 3c. DAL I3：遇 DbTransactionOutcomeUnknownError (6225) 原样透传、零二次补写，观察者返回 unknown
    const ob6225Cause = Object.assign(new Error('Transaction result is unknown'), { errno: 6225 });
    const unknownTxErr = new DbTransactionOutcomeUnknownError(ob6225Cause);
    failSpy.mockClear();
    const rollbackSpy = vi
      .spyOn(prepareMod, 'rollbackUnstartedQueryInteractiveRound')
      .mockRejectedValueOnce(unknownTxErr);
    const settleCaught = await settleUnstartedPreparedRound({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-z',
      chatId: 'chat-z',
      responseChatItemId: 'resp-z',
      preparedRound: {
        chatId: 'chat-z',
        responseChatItemId: 'resp-z',
        shouldPersistChatRound: true,
        shouldFinalizePreparedRound: true,
        chatEpochArmed: true,
        runId: 'run-6225',
        activeCheckpoint: {
          _id: 'cp-1',
          teamId: 'team-1',
          sourceType: ChatSourceTypeEnum.app,
          sourceId: 'app-z',
          chatId: 'chat-z',
          aiChatItemDataId: 'ai-prev',
          scopes: {},
          pendingInterrupts: [],
          createdAt: new Date(),
          updatedAt: new Date()
        },
        answeringInterrupt: {
          interruptId: 'int-1',
          scopePath: 'root/n1',
          priority: 1,
          rootEntryNodeId: 'n1',
          sourceNodeId: 'n1',
          prompt: { type: 'userSelect', params: { description: 'pick', userSelectOptions: [] } }
        }
      },
      error: new Error('enqueue failed')
    }).catch((e: unknown) => e);
    expect(rollbackSpy).toHaveBeenCalledTimes(1);
    expect(settleCaught).toBe(unknownTxErr);
    expect((settleCaught as DbTransactionOutcomeUnknownError).cause).toBe(ob6225Cause);
    expect(failSpy).not.toHaveBeenCalled();
    rollbackSpy.mockRestore();

    failSpy.mockRejectedValueOnce(unknownTxErr);
    findByDataId.mockResolvedValueOnce(emptyAi).mockResolvedValueOnce(emptyAi);
    expect(await resolveZombieTimeoutRound(zp)).toEqual({ status: 'unknown' });
    expect(failSpy).toHaveBeenCalledTimes(1);

    const streamErrors: unknown[] = [];
    writeZombieTimeoutStreamError({
      ctx: { writeStreamError: (e) => streamErrors.push(e) },
      recovery: {
        status: 'committed',
        aiItem: { dataId: 'resp-z', obj: ChatRoleEnum.AI, value: [{ text: { content: 'a' } }] }
      }
    });
    writeZombieTimeoutStreamError({
      ctx: { writeStreamError: (e) => streamErrors.push(e) },
      recovery: { status: 'unknown' }
    });
    expect(streamErrors[0]).toMatchObject({ reason: 'stream_truncated' });
    expect(streamErrors[1]).toMatchObject({ reason: 'stream_truncated' });

    // 3d. DAL I3 入口级：入队失败与排队超时触发 cancelUnstartedWithLeaseFence 时，回滚抛 6225 必须透传原错、保留租约/载荷并解绑监听
    for (const mode of ['enqueue_fail', 'queue_timeout'] as const) {
      const m = createBullmqTransportMock({
        mq:
          mode === 'enqueue_fail'
            ? { enqueueRun: vi.fn().mockRejectedValueOnce(new Error('redis down')) }
            : { removePendingJob: vi.fn().mockResolvedValueOnce(true) }
      });
      const rr = createMockReqRes();
      const [handoff, release] = [vi.fn(), vi.fn().mockResolvedValue(undefined)];
      const caught = await runWorkflowViaTransport({
        input: createAppChatInput({ runId: `run-6225-${mode}` }),
        transport: m.transport,
        stream: true,
        queueTimeoutMs: mode === 'queue_timeout' ? 5 : 1_000,
        ...rr,
        canReadModerationRecords: false,
        handoffLease: handoff,
        releaseLeaseIfCancelled: release,
        onCancelUnstartedRound: async () => {
          throw unknownTxErr;
        }
      }).catch((e: unknown) => e);
      expect(caught).toBe(unknownTxErr);
      expect((caught as DbTransactionOutcomeUnknownError).cause).toBe(ob6225Cause);
      expect(handoff).toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
      if (mode === 'queue_timeout') {
        expect(m.payloadStore.deleteInput).not.toHaveBeenCalled();
      }
      expect(rr.reqEmitter.listenerCount('aborted')).toBe(0);
    }

    // 3e. DAL I3 本机高水位直跑：执行器抛未知事务异常时须交接租约、零释租、零错误终态帧并原样透传 cause；准入拒绝回滚抛未知异常仍须解绑监听
    for (const streamFlag of [true, false] as const) {
      registerWorkflowLoopbackExecutor('appChat', async () => {
        throw unknownTxErr;
      });
      const rr = createMockReqRes();
      const [releaseLocal, handoffLocal, onTerminalLocal] = [vi.fn(), vi.fn(), vi.fn()];
      const caught = await runWorkflowViaTransport({
        input: createAppChatInput({ runId: `run-local-unknown-${String(streamFlag)}` }),
        transport: createBullmqTransportMock({ blocked: true }).transport,
        stream: streamFlag,
        ...rr,
        canReadModerationRecords: false,
        adoptLocalLease: () => releaseLocal,
        handoffLease: handoffLocal,
        onTerminal: onTerminalLocal
      }).catch((e: unknown) => e);
      expect(caught).toBe(unknownTxErr);
      expect((caught as DbTransactionOutcomeUnknownError).cause).toBe(ob6225Cause);
      expect(handoffLocal).toHaveBeenCalledTimes(1);
      expect(releaseLocal).not.toHaveBeenCalled();
      expect(onTerminalLocal).not.toHaveBeenCalled();
      expect(rr.reqEmitter.listenerCount('aborted')).toBe(0);
      expect(rr.resEmitter.listenerCount('close')).toBe(0);
    }
    setLocalFallbackMaxConcurrencyForTest(0);
    try {
      const rr = createMockReqRes();
      const caught = await runWorkflowViaTransport({
        input: createAppChatInput({ runId: 'run-local-reject-unknown' }),
        transport: createBullmqTransportMock({ blocked: true }).transport,
        stream: true,
        ...rr,
        canReadModerationRecords: false,
        onCancelUnstartedRound: async () => {
          throw unknownTxErr;
        }
      }).catch((e: unknown) => e);
      expect(caught).toBe(unknownTxErr);
      expect(rr.reqEmitter.listenerCount('aborted')).toBe(0);
      expect(rr.resEmitter.listenerCount('close')).toBe(0);
    } finally {
      setLocalFallbackMaxConcurrencyForTest(undefined);
    }

    // 4. Lease-fenced rollback order, lost-lease no-rollback, indeterminate enqueue 503
    const order: string[] = [];
    vi.spyOn(generationLeaseMod, 'getChatGenerationLeaseState').mockResolvedValueOnce({
      status: ChatGenerateStatusEnum.generating,
      token: 'tok-owned'
    });
    await expect(
      runWorkflowViaTransport({
        input: createAppChatInput({ runId: 'run-fence-order' }),
        transport: createBullmqTransportMock({
          mq: { removePendingJob: vi.fn().mockResolvedValue(true) }
        }).transport,
        stream: true,
        queueTimeoutMs: 5,
        ...createMockReqRes(),
        canReadModerationRecords: false,
        leaseTarget: {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: 'app-1',
          chatId: 'chat-1',
          roundToken: 'tok-owned'
        },
        onCancelUnstartedRound: async () => {
          order.push('rollback');
        },
        releaseLeaseIfCancelled: async () => {
          order.push('release');
          return true;
        }
      })
    ).rejects.toMatchObject({ reason: 'queue_timeout' });
    expect(order).toEqual(['rollback', 'release']);

    vi.spyOn(generationLeaseMod, 'getChatGenerationLeaseState').mockResolvedValueOnce({
      status: ChatGenerateStatusEnum.generating,
      token: 'tok-round-b'
    });
    const [handoffLost, rollbackLost, releaseLost] = [
      vi.fn(),
      vi.fn(),
      vi.fn().mockResolvedValue(true)
    ];
    await expect(
      runWorkflowViaTransport({
        input: createAppChatInput({ runId: 'run-fence-lost' }),
        transport: createBullmqTransportMock({
          mq: { enqueueRun: vi.fn().mockRejectedValue(new Error('boom')) }
        }).transport,
        stream: true,
        ...createMockReqRes(),
        canReadModerationRecords: false,
        leaseTarget: {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: 'app-1',
          chatId: 'chat-1',
          roundToken: 'tok-round-a'
        },
        handoffLease: handoffLost,
        onCancelUnstartedRound: rollbackLost,
        releaseLeaseIfCancelled: releaseLost
      })
    ).rejects.toThrow('boom');
    expect(handoffLost).toHaveBeenCalledTimes(1);
    expect(rollbackLost).not.toHaveBeenCalled();
    expect(releaseLost).not.toHaveBeenCalled();

    const mIndet = createBullmqTransportMock({
      mq: {
        enqueueRun: vi.fn().mockRejectedValue(new Error('socket closed')),
        hasJob: vi.fn().mockResolvedValue(true)
      }
    });
    const [handoffIndet, rollbackIndet] = [vi.fn(), vi.fn()];
    await expect(
      runWorkflowViaTransport({
        input: createAppChatInput({ runId: 'run-indet-ack' }),
        transport: mIndet.transport,
        stream: true,
        ...createMockReqRes(),
        canReadModerationRecords: false,
        handoffLease: handoffIndet,
        onCancelUnstartedRound: rollbackIndet
      })
    ).rejects.toMatchObject({ code: 503, reason: 'enqueue_indeterminate' });
    expect(mIndet.payloadStore.deleteInput).not.toHaveBeenCalled();
    expect(handoffIndet).toHaveBeenCalledTimes(1);
    expect(rollbackIndet).not.toHaveBeenCalled();

    // 5. onGap rejects stream_truncated; onZombieTimeout throw propagates; >12MiB rejected
    await expect(
      runWorkflowViaTransport({
        input: createAppChatInput({ runId: 'run-gap-http' }),
        transport: createBullmqTransportMock({
          onSubscribe: (s) => s.onGap?.({ expectedSeq: 0, actualSeq: 5 })
        }).transport,
        stream: true,
        ...createMockReqRes(),
        canReadModerationRecords: false
      })
    ).rejects.toMatchObject({ reason: 'stream_truncated' });

    await expect(
      runWorkflowViaTransport({
        input: createAppChatInput({ runId: 'run-zombie-err' }),
        transport: createBullmqTransportMock({ onSubscribe: (s) => void s.onZombieTimeout?.() })
          .transport,
        stream: true,
        ...createMockReqRes(),
        canReadModerationRecords: false,
        onZombieTimeout: async () => {
          throw new Error('zombie recovery crashed');
        }
      })
    ).rejects.toThrow('zombie recovery crashed');

    // Verify supportsStreamReset, checked info.epoch priority, and fallback to promoted epoch
    const st: Record<string, ParsedWorkflowStreamEntry[]> = {};
    let db: ((d: WorkflowNotifyDoorbell) => void) | undefined;
    const sl = (k: string, c: string) =>
      (st[k] ?? []).filter((e) => c === '-' || c === '0-0' || e.id > c.replace(/^\(/, ''));
    const noop = async () => undefined;
    const subH = { subscribeRun: noop, unsubscribeRun: noop, close: noop };
    const mux = new WorkflowStreamMux({
      store: {
        rangeEntries: async (p) => sl(`${p.runId}:${p.epoch}`, p.start),
        readStreamsNonBlocking: async ({ streams: rs }) =>
          new Map(rs.map((r) => [`${r.runId}:${r.epoch}`, sl(`${r.runId}:${r.epoch}`, r.cursor)])),
        createNotifySubscriber: (h) => ((db = (d) => void h.onDoorbell(d)), subH)
      },
      coalesceReadMs: 1,
      fallbackPollIntervalMs: 15
    });
    onTestFinished(() => mux.close());
    const ok = { status: 'completed' as const };
    const okR = { ...ok, hasResultPayload: true };
    const e3 = { runId: 'ce5', epoch: 3, ...ok, assistantResponses: [{ text: { content: 'e3' } }] };
    const getResult = vi.fn().mockResolvedValue(e3);
    const sub5 = mux.subscribe.bind(mux);
    const m5 = createBullmqTransportMock({ subscribe: sub5, payload: { getResult } });
    type RunP = Parameters<typeof runWorkflowViaTransport>[0];
    const go = (i: Partial<WorkflowAppChatRunInput>, x?: Partial<RunP>) => {
      const b = { input: createAppChatInput(i), transport: m5.transport, stream: i.stream ?? true };
      const args = { ...b, ...createMockReqRes(), canReadModerationRecords: false, ...x };
      return runWorkflowViaTransport(args);
    };
    let [curEp, capSub] = [1, undefined as WorkflowStreamSubscribeOptions | undefined];
    const [zEpochs, getCap] = [[] as number[], () => capSub];
    const onZombieTimeout = ({ epoch: ep }: { epoch: number }) => void zEpochs.push(ep);
    const pMock = createBullmqTransportMock({
      subscribe: vi.fn(async (o: WorkflowStreamSubscribeOptions) => {
        capSub = o;
        const h = { pause: vi.fn(), resume: vi.fn(), unsubscribe: noop, getEpoch: () => curEp };
        return (o.onSubscription?.(h), h);
      })
    });
    const zOpt1 = { transport: pMock.transport, onZombieTimeout };
    for (const info of [undefined, { epoch: 1 }] as const) {
      [capSub, curEp] = [undefined, info ? 2 : 3];
      const p = go({ runId: info ? 'run-z-i' : 'run-z-p', supportsStreamReset: false }, zOpt1);
      await vi.waitFor(() => expect(getCap()).toBeDefined());
      await getCap()!.onZombieTimeout?.(info);
      expect([getCap()?.supportsStreamReset, await p]).toEqual([false, { kind: 'zombie' }]);
    }
    expect(zEpochs).toEqual([3, 1]);

    // CE 3 & CE 5 (real Mux): stale E1 zombie preserves E2; non-stream skips empty E2 -> E3 JSON
    const st0 = { startedAt: 1 };
    const s0: ParsedWorkflowStreamEntry = { id: '1', kind: 'started', seq: 0, payload: st0 };
    const hit = Promise.withResolvers<void>();
    const rel = Promise.withResolvers<{ status: ChatGenerateStatusEnum }>();
    leaseSpy.mockImplementationOnce(() => (hit.resolve(), rel.promise));
    const ce3RunStateSpy = vi.spyOn(workflowRunStateStore, 'getState').mockResolvedValue(undefined);
    onTestFinished(() => ce3RunStateSpy.mockRestore());
    const onZ = vi.fn(async ({ epoch }: { epoch: number }) => {
      await resolveZombieTimeoutRound({ ...zp, runId: 'ce3', epoch });
    });
    for (const s of [claimOkSpy, deleteInputSpy, failSpy]) s.mockClear();
    st['ce3:1'] = [s0];
    const leaseTarget = { ...zp, roundToken: 't' };
    const zOpt = { observerIdleTimeoutMs: 25, leaseTarget, onZombieTimeout: onZ };
    const ce3 = go({ runId: 'ce3' }, zOpt);
    await hit.promise;
    st['ce3:2'] = [{ ...s0, id: '2' }];
    db?.({ runId: 'ce3', epoch: 2, seq: 0, isTerminal: false });
    await new Promise((r) => setTimeout(r, 15));
    rel.resolve({ status: ChatGenerateStatusEnum.done });
    await new Promise((r) => setTimeout(r, 10));
    st['ce3:2'].push({ id: '3', kind: 'terminal', seq: 1, payload: ok });
    db?.({ runId: 'ce3', epoch: 2, seq: 1, isTerminal: true });
    expect(await ce3).toMatchObject({ kind: 'terminal', terminal: ok });
    const zCounts = [onZ, claimOkSpy, deleteInputSpy, failSpy].map((s) => s.mock.calls.length);
    expect(zCounts).toEqual([0, 0, 0, 0]);
    st['ce5:1'] = [s0];
    const t5: ParsedWorkflowStreamEntry = { id: '5', kind: 'terminal', seq: 1, payload: okR };
    st['ce5:3'] = [{ ...s0, id: '4' }, t5];
    const ce5 = await go({ runId: 'ce5', stream: false, supportsStreamReset: false });
    const expCe5 = { kind: 'terminal', terminal: okR, result: e3, resultFetchError: undefined };
    expect([ce5, getResult.mock.calls]).toEqual([expCe5, [['ce5', 3]]]);
    const ce5S = go({ runId: 'ce5', stream: true, supportsStreamReset: false });
    await expect(ce5S).rejects.toMatchObject({ reason: 'stream_truncated' });
    const huge = { text: 'b'.repeat(12 * 1024 * 1024 + 128) };
    expect(() => assertWorkflowInputWithinTransportLimit(huge, 'test')).toThrow(/exceeds max/i);
  });
});

describe('Cross-process context propagation & error/auth contracts', () => {
  afterEach(() => vi.restoreAllMocks());

  it('file manifest, lazy presign, scope enforcement, and private URL stripping without mutation', async () => {
    const scope = {
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app1',
      uid: 'user1',
      chatId: 'chat1'
    };
    const [kQ, kH, kV, kC] = ['query-doc.pdf', 'hist-img.png', 'var-audio.mp3', 'cp-data.csv'].map(
      (n) => `chat/app1/user1/chat1/${n}`
    );
    const rawQuery = [
      {
        file: {
          type: ChatFileTypeEnum.file,
          name: 'query-doc.pdf',
          url: 'https://presigned.example.com/x?token=secret',
          key: kQ
        }
      },
      { file: { type: ChatFileTypeEnum.file, name: 'pub.pdf', url: 'https://example.com/pub.pdf' } }
    ];
    const manifest = exportAuthorizedManifest({
      scope,
      query: rawQuery,
      histories: [
        {
          obj: ChatRoleEnum.Human,
          value: [{ file: { type: ChatFileTypeEnum.image, name: 'hist-img.png', key: kH } }]
        }
      ],
      variables: { audioInput: { type: ChatFileTypeEnum.audio, name: 'var-audio.mp3', key: kV } },
      checkpoint: {
        nested: { savedFile: { key: kC, name: 'cp-data.csv', type: ChatFileTypeEnum.file } }
      }
    });

    expect(JSON.stringify(manifest)).not.toContain('token=secret');
    expect(
      manifest
        .filter((i) => i.sourceType === 'chatObject')
        .map((i) => i.objectKey)
        .sort()
    ).toEqual([kC, kH, kQ, kV].sort());
    expect(manifest.find((i) => i.sourceType === 'externalHttp')).toEqual({
      sourceType: 'externalHttp',
      url: 'https://example.com/pub.pdf',
      name: 'pub.pdf'
    });
    expect(
      manifest.find((i) => i.sourceType === 'chatObject' && i.objectKey === kQ)?.fileType
    ).toBeUndefined();
    expect(
      manifest.find((i) => i.sourceType === 'chatObject' && i.objectKey === kH)?.fileType
    ).toBe(ChatFileTypeEnum.image);
    expect(
      manifest.find((i) => i.sourceType === 'chatObject' && i.objectKey === kV)?.fileType
    ).toBe(ChatFileTypeEnum.audio);

    const getPreviewUrl = vi.fn(async (key: string) => `https://signed.internal/${key}`);
    const { fileContext } = fromAuthorizedManifest({
      manifest,
      scope,
      limits: { maxFileAmount: 10, maxBytesPerFile: 10 * 1024 * 1024 },
      getPreviewUrl
    });
    expect(getPreviewUrl).not.toHaveBeenCalled();
    const ref = await fileContext.register({
      file: { type: ChatFileTypeEnum.file, name: 'query-doc.pdf', key: kQ },
      source: 'query'
    });
    expect(ref?.modelUrl).toBe(`https://signed.internal/${kQ}`);
    expect(getPreviewUrl).toHaveBeenCalledTimes(1);

    expect(() =>
      fromAuthorizedManifest({
        manifest: [{ sourceType: 'chatObject', objectKey: 'chat/other/other/other/stolen.pdf' }],
        scope,
        limits: { maxFileAmount: 10, maxBytesPerFile: 10 * 1024 * 1024 },
        getPreviewUrl
      })
    ).toThrow(/unauthorized object key/i);

    const stripped = stripPrivateFileUrlsForTransport(rawQuery);
    expect(rawQuery[0].file.url).toContain('token=secret');
    expect(stripped[0].file.url).toBe('');
    expect(stripped[1].file.url).toBe('https://example.com/pub.pdf');

    const sanitized = sanitizeWorkflowRunInputForTransport(
      createAppChatInput({
        authorizedFiles: manifest,
        variables: {
          service: { key: 'region', url: 'https://example.org/service' },
          privateFile: { key: kV, url: 'https://signed.internal/v?token=leak' }
        },
        activeCheckpoint: { file: { key: kC, url: 'https://signed.internal/c?token=leak' } },
        answeringInterrupt: { file: { key: kQ, url: 'https://signed.internal/i?token=leak' } }
      })
    );
    expect((sanitized.variables as Record<string, any>).service).toEqual({
      key: 'region',
      url: 'https://example.org/service'
    });
    expect((sanitized.variables as Record<string, any>).privateFile.url).toBe('');
    expect(JSON.stringify(sanitized.activeCheckpoint)).not.toContain('token=leak');
    expect(JSON.stringify(sanitized.answeringInterrupt)).not.toContain('token=leak');
    expect(() => WorkflowRunInputPayloadSchema.parse(sanitized)).not.toThrow();
    expect(() =>
      WorkflowRunInputPayloadSchema.parse(
        createAppChatInput({
          authorizedFiles: [
            {
              sourceType: 'externalHttp',
              url: 'https://example.com/legacy-unknown',
              fileType: ChatFileTypeEnum.unknown
            },
            {
              sourceType: 'externalHttp',
              url: 'https://example.com/legacy-file',
              fileType: ChatFileTypeEnum.file
            }
          ]
        })
      )
    ).not.toThrow();
  });

  it('entry moderation, W3C trace carrier, auxiliary stream, error mapping, and 4-mode auth policy', async () => {
    markEntryModerationChecked({
      chatId: 'chat-mod',
      responseChatItemId: 'resp-mod',
      variablesChecked: false
    });
    expect(
      consumeEntryModerationChecked({
        chatId: 'chat-mod',
        responseChatItemId: 'resp-mod',
        entryModerationChecked: { queryChecked: true, variablesChecked: true }
      })
    ).toEqual({ queryChecked: true, variablesChecked: true });
    expect(
      consumeEntryModerationChecked({ chatId: 'chat-mod', responseChatItemId: 'resp-mod' })
    ).toEqual({
      queryChecked: false,
      variablesChecked: false
    });

    // W3C traceparent
    const als = new AsyncLocalStorage<Context>();
    const manager: ContextManager = {
      active: () => als.getStore() ?? ROOT_CONTEXT,
      with: <A extends unknown[], F extends (...args: A) => ReturnType<F>>(
        ctx: Context,
        fn: F,
        thisArg?: ThisParameterType<F>,
        ...args: A
      ): ReturnType<F> => als.run(ctx, () => fn.apply(thisArg, args)),
      bind: <T>(_ctx: Context, target: T) => target,
      enable: () => manager,
      disable: () => manager
    };
    context.setGlobalContextManager(manager);
    try {
      const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
      const spanId = '00f067aa0ba902b7';
      const res = runWithTraceCarrier(
        { traceparent: `00-${traceId}-${spanId}-01`, tracestate: 'v=1' },
        () => ({
          spanCtx: trace.getSpanContext(context.active()),
          reExtracted: extractCurrentTraceCarrier()
        })
      );
      expect(res.spanCtx?.traceId).toBe(traceId);
      expect(res.reExtracted.traceparent).toBe(`00-${traceId}-${spanId}-01`);
    } finally {
      context.disable();
    }

    // Auxiliary stream
    vi.spyOn(generationLeaseMod, 'getChatGenerationLeaseState').mockResolvedValue({
      status: ChatGenerateStatusEnum.generating,
      token: 'tok-aux-1',
      runId: 'run-aux-1',
      epoch: 2
    });
    vi.spyOn(memoryGuardMod, 'checkWorkflowStreamRedisMemoryPressure').mockResolvedValue({
      blocked: false,
      separateStreamRedis: false
    });
    const emitStartedSpy = vi
      .spyOn(WorkflowStreamWriter.prototype, 'emitStarted')
      .mockResolvedValue(undefined);
    const writeSseSpy = vi
      .spyOn(WorkflowStreamWriter.prototype, 'writeSse')
      .mockImplementation(() => undefined);
    const finishSpy = vi
      .spyOn(WorkflowStreamWriter.prototype, 'finish')
      .mockResolvedValue(undefined);
    const clearSpy = vi
      .spyOn(resumeMod, 'clearStreamResumeUnavailableState')
      .mockResolvedValue(undefined);
    const setUnavailableSpy = vi
      .spyOn(resumeMod, 'setStreamResumeUnavailableState')
      .mockResolvedValue(undefined);

    const rAux = createMockReqRes();
    rAux.req.headers[STREAM_RESUME_REQUEST_HEADER] = '1';
    const ctx = await createAuxiliaryGenerationStream({
      ...rAux,
      teamId: 'team-1',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      chatId: 'chat-aux-1',
      generationToken: 'tok-aux-1'
    });
    ctx.write({ event: AuxiliaryGenerationEventEnum.answer, data: { text: 'hello' } });
    ctx.writeDone();
    await ctx.flushResume();
    ctx.cleanup();
    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(emitStartedSpy).toHaveBeenCalledTimes(1);
    expect(writeSseSpy).toHaveBeenCalledWith({
      event: AuxiliaryGenerationEventEnum.answer,
      data: JSON.stringify({ text: 'hello' })
    });
    expect(finishSpy).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed' }));

    await createAuxiliaryGenerationStream({
      ...createMockReqRes(),
      teamId: 'team-1',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      chatId: 'chat-aux-1'
    });
    expect(setUnavailableSpy).toHaveBeenCalledWith(
      {
        teamId: 'team-1',
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'app-1',
        chatId: 'chat-aux-1'
      },
      { reason: 'mirrorUnavailable', token: 'tok-aux-1' }
    );

    // Error mapping & 4-mode auth policy
    expect(
      processError({
        error: new WorkflowServiceUnavailableError({ reason: 'queue_timeout', message: 'timeout' })
      })
    ).toEqual({
      code: 503,
      httpStatus: 503,
      statusText: 'serviceUnavailable',
      message: getWorkflowServiceUnavailableI18nMessage('queue_timeout'),
      data: { reason: 'queue_timeout' }
    });
    expect(
      processError({
        error: createErrorFromWorkflowTransportPayload({
          code: 400,
          httpStatus: 400,
          statusText: 'invalidConfig',
          message: 'Bad API key',
          isUserError: true,
          data: { field: 'apiKey' }
        })
      })
    ).toMatchObject({ code: 400, httpStatus: 400, message: 'Bad API key' });
    expect(
      processError({
        error: createErrorFromWorkflowTransportPayload({
          code: 503001,
          statusText: 'error',
          message: 'Rate limited'
        })
      })
    ).toMatchObject({ code: 503001, httpStatus: 500 });

    expect(resolveWorkflowRunAuthPolicy({ isRoot: true })).toEqual({
      isRoot: true,
      checkMemberActive: 'skip',
      checkTeamCancellation: false,
      checkUserCancellation: false
    });
    expect(
      resolveWorkflowRunAuthPolicy({
        authType: AuthUserTypeEnum.apikey,
        apiKeyType: ApiKeyTypeEnum.app
      })
    ).toMatchObject({ checkMemberActive: 'skip', checkUserCancellation: false });
    expect(
      resolveWorkflowRunAuthPolicy({
        authType: AuthUserTypeEnum.apikey,
        apiKeyType: ApiKeyTypeEnum.personal
      })
    ).toMatchObject({ checkMemberActive: 'allowPendingLeave', checkUserCancellation: true });
    expect(
      resolveWorkflowRunAuthPolicy({
        authType: AuthUserTypeEnum.outLink,
        isAnonymousShareLink: true
      })
    ).toMatchObject({ checkMemberActive: 'skip', checkUserCancellation: true });
  });

  it('captures HTTP requestOrigins across transport boundary and isolates concurrent async workers', async () => {
    const config = getTestInstanceConfig();
    const prev = [config.site.publicUrl, config.subservice.agentSandbox.proxy.previewUrl];
    onTestFinished(() => {
      [config.site.publicUrl, config.subservice.agentSandbox.proxy.previewUrl] = prev;
    });
    config.site.publicUrl = 'https://app.example.com';
    config.subservice.agentSandbox.proxy.previewUrl = 'https://sandbox.example.com/sub';

    // sanitize 自动捕获当前 HTTP 上下文且不改写 requestOrigin。
    const captured = runWithHttpRequestContext(
      { requestOrigins: ['https://app.example.com', 'http://sandbox.example.com'] },
      () =>
        sanitizeWorkflowRunInputForTransport(
          createAppChatInput({
            requestContext: { lang: 'zh-CN', requestOrigin: 'https://app.example.com' }
          })
        )
    );
    expect(captured.requestContext).toMatchObject({
      requestOrigin: 'https://app.example.com',
      requestOrigins: ['https://app.example.com', 'http://sandbox.example.com']
    });

    const lb = new LoopbackWorkflowRunTransport();
    const observed = new Map<string, { origins?: readonly string[]; mode: string }>();
    let entered = 0;
    const barrier = Promise.withResolvers<void>();
    registerWorkflowLoopbackExecutor('appChat', async ({ input, writer, setResult }) =>
      runRealtimeWorkerLifecycle({
        input,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'app-1',
        writer,
        setResult,
        isLocalExecution: true,
        execute: async () => {
          if (input.runId !== 'run-legacy-origin') {
            if (++entered === 2) barrier.resolve();
            await barrier.promise;
          }
          observed.set(input.runId, {
            origins: getCurrentRequestOrigins(),
            mode: getCurrentSandboxPreviewMode()
          });
          return { terminalPayload: { status: 'completed' } };
        }
      })
    );
    const runChat = (input: WorkflowAppChatRunInput) =>
      runWorkflowViaTransport({
        input,
        transport: lb,
        stream: true,
        ...createMockReqRes(),
        canReadModerationRecords: false,
        writeSseItem: () => true
      });
    await Promise.all([
      runWithHttpRequestContext({ requestOrigins: ['http://app.example.com'] }, () =>
        runChat(createAppChatInput({ runId: 'run-cross', shouldPersistChatRound: false }))
      ),
      runWithHttpRequestContext({ requestOrigins: ['http://sandbox.example.com'] }, () =>
        runChat(createAppChatInput({ runId: 'run-same', shouldPersistChatRound: false }))
      )
    ]);
    // 滚动升级兜底：旧版仅带 requestOrigin 的载荷按单元素 origins 恢复。
    await runChat(
      createAppChatInput({
        runId: 'run-legacy-origin',
        shouldPersistChatRound: false,
        requestContext: { lang: 'zh-CN', requestOrigin: 'https://sandbox.example.com' }
      })
    );
    expect(Object.fromEntries(observed)).toEqual({
      'run-cross': { origins: ['http://app.example.com'], mode: 'preview' },
      'run-same': { origins: ['http://sandbox.example.com'], mode: 'download' },
      'run-legacy-origin': { origins: ['https://sandbox.example.com'], mode: 'download' }
    });
  });
});
