import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { AsyncLocalStorage } from 'node:async_hooks';
import type * as DalContainerModule from '@fastgpt/dal/db/container';
import type { ChatItemRepository } from '@fastgpt/dal/db/repos/chatItem/repo.type';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';

const dalRepoOverrides = vi.hoisted(() => ({
  chatItem: {} as Partial<ChatItemRepository>
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof DalContainerModule>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'ChatItemRepository',
    overrides: dalRepoOverrides.chatItem
  });
});

import type { WorkflowAppChatRunInput } from '@fastgpt/dal/redis/workflow/runPayload';
import type {
  ParsedWorkflowStreamEntry,
  WorkflowStreamSseItem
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
import type { WorkflowStreamSubscribeOptions } from '@fastgpt/service/core/workflow/stream/mux';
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
    mock2
      .getSubscribeOpts()!
      .onFrame({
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
    const v1Aborted = Promise.withResolvers<boolean>();
    let observedLeaseLostSignal: AbortSignal | undefined;

    registerWorkflowLoopbackExecutor(
      'appChat',
      async ({
        input,
        writer,
        setResult,
        abortSignal,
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
          await new Promise<void>((r) =>
            abortSignal?.aborted
              ? r()
              : abortSignal?.addEventListener('abort', () => r(), { once: true })
          );
          v1Aborted.resolve(Boolean(abortSignal?.aborted));
          await writer.finish({ status: 'stopped' });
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

    // 3. v2 disconnect: retains lease until detached executor commits; 4. v1 disconnect: aborts in-memory without Redis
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
    expect(await v2Promise).toEqual({ kind: 'disconnected', cancelledBeforeStart: false });
    expect(v2ReleaseFn).not.toHaveBeenCalled();
    detachedDone.resolve();
    await v2Released.promise;
    expect(v2ReleaseFn).toHaveBeenCalledTimes(1);

    const r4 = createMockReqRes();
    const v1Started = Promise.withResolvers<void>();
    const v1Released = Promise.withResolvers<void>();
    const v1Promise = runWorkflowViaTransport({
      input: createAppChatInput({ runId: 'run-fb-v1', apiVersion: 'v1' }),
      transport: mock.transport,
      stream: true,
      ...r4,
      canReadModerationRecords: false,
      isV1AbortOnDisconnect: true,
      stopSignalTarget: { sourceType: ChatSourceTypeEnum.app, sourceId: 'app-1', chatId: 'run:v1' },
      adoptLocalLease: () => () => v1Released.resolve(),
      writeSseItem: () => v1Started.resolve()
    });
    await v1Started.promise;
    r4.reqEmitter.emit('aborted');
    expect(await v1Promise).toEqual({ kind: 'disconnected', cancelledBeforeStart: false });
    expect(await v1Aborted.promise).toBe(true);
    await v1Released.promise;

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

  it('Guardrail 4: v1 disconnect handles pre-enqueue, in-flight enqueue, before-start, after-start, and draining', async () => {
    const setStopSpy = vi.spyOn(stopMod, 'setAgentRuntimeStop').mockResolvedValue(undefined);

    // 1. Pre-enqueue disconnect via clientAbortTracker
    const rPre = createMockReqRes();
    const tracker = createClientAbortTracker(rPre);
    rPre.reqEmitter.emit('aborted');
    const preMock = createBullmqTransportMock();
    const relPre = vi.fn().mockResolvedValue(true);
    expect(
      await runWorkflowViaTransport({
        input: createAppChatInput({ runId: 'run-pre-abort' }),
        transport: preMock.transport,
        stream: true,
        ...rPre,
        canReadModerationRecords: false,
        isV1AbortOnDisconnect: true,
        clientAbortTracker: tracker,
        releaseLeaseIfCancelled: relPre
      })
    ).toEqual({ kind: 'disconnected', cancelledBeforeStart: true });
    tracker.cleanup();
    expect(preMock.payloadStore.setInput).not.toHaveBeenCalled();
    expect(relPre).toHaveBeenCalledTimes(1);

    // 2. Disconnect before start -> removePendingJob + releaseLease
    const mBefore = createBullmqTransportMock({
      mq: { removePendingJob: vi.fn().mockResolvedValue(true) }
    });
    const rBefore = createMockReqRes();
    const relBefore = vi.fn().mockResolvedValue(undefined);
    const pBefore = runWorkflowViaTransport({
      input: createAppChatInput({ runId: 'run-v1-before' }),
      transport: mBefore.transport,
      stream: true,
      ...rBefore,
      canReadModerationRecords: false,
      isV1AbortOnDisconnect: true,
      stopSignalTarget: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'app-1',
        chatId: 'NO_RECORD:before'
      },
      releaseLeaseIfCancelled: relBefore
    });
    await vi.advanceTimersByTimeAsync(0);
    rBefore.reqEmitter.emit('aborted');
    await expect(pBefore).resolves.toEqual({ kind: 'disconnected', cancelledBeforeStart: true });
    expect(relBefore).toHaveBeenCalledTimes(1);
    expect(setStopSpy).not.toHaveBeenCalled();

    // 3. Disconnect after started -> writes isolated stop signal
    const mAfter = createBullmqTransportMock();
    const rAfter = createMockReqRes();
    const pAfter = runWorkflowViaTransport({
      input: createAppChatInput({ runId: 'run-v1-after' }),
      transport: mAfter.transport,
      stream: true,
      ...rAfter,
      canReadModerationRecords: false,
      isV1AbortOnDisconnect: true,
      stopSignalTarget: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'app-1',
        chatId: 'NO_RECORD:after'
      }
    });
    await vi.advanceTimersByTimeAsync(0);
    mAfter
      .getSubscribeOpts()!
      .onFrame({ id: '1-0', seq: 0, kind: 'started', payload: { startedAt: Date.now() } });
    await vi.advanceTimersByTimeAsync(0);
    rAfter.reqEmitter.emit('aborted');
    await expect(pAfter).resolves.toEqual({ kind: 'disconnected', cancelledBeforeStart: false });
    expect(setStopSpy).toHaveBeenCalledWith({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      chatId: 'NO_RECORD:after'
    });

    // 4. Disconnect while isProcessDraining() -> MUST NOT kill Worker or release lease
    setStopSpy.mockClear();
    vi.spyOn(dalRuntimeMod, 'isProcessDraining').mockReturnValue(true);
    const mDrain = createBullmqTransportMock({
      mq: { removePendingJob: vi.fn().mockResolvedValue(true) }
    });
    const rDrain = createMockReqRes();
    const relDrain = vi.fn().mockResolvedValue(undefined);
    const pDrain = runWorkflowViaTransport({
      input: createAppChatInput({ runId: 'run-v1-draining' }),
      transport: mDrain.transport,
      stream: true,
      ...rDrain,
      canReadModerationRecords: false,
      isV1AbortOnDisconnect: true,
      stopSignalTarget: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'app-1',
        chatId: 'NO_RECORD:drain'
      },
      releaseLeaseIfCancelled: relDrain
    });
    await vi.advanceTimersByTimeAsync(0);
    rDrain.reqEmitter.emit('aborted');
    await expect(pDrain).resolves.toEqual({ kind: 'disconnected', cancelledBeforeStart: false });
    expect(mDrain.mqService.removePendingJob).not.toHaveBeenCalled();
    expect(relDrain).not.toHaveBeenCalled();
    expect(setStopSpy).not.toHaveBeenCalled();

    // 5. Disconnect during in-flight enqueue -> defers cancel, never hands off or subscribes
    vi.spyOn(dalRuntimeMod, 'isProcessDraining').mockReturnValue(false);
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
      input: createAppChatInput({ runId: 'run-inflight-abort' }),
      transport: mInflight.transport,
      stream: true,
      ...rInflight,
      canReadModerationRecords: false,
      isV1AbortOnDisconnect: true,
      handoffLease: handoffInflight,
      releaseLeaseIfCancelled: relInflight
    });
    await Promise.resolve();
    rInflight.reqEmitter.emit('aborted');
    enqueueDeferred.resolve();
    await expect(pInflight).resolves.toEqual({ kind: 'disconnected', cancelledBeforeStart: true });
    expect(mInflight.mqService.removePendingJob).toHaveBeenCalledWith({
      runId: 'run-inflight-abort',
      epoch: 1
    });
    expect(mInflight.payloadStore.deleteInput).toHaveBeenCalledWith('run-inflight-abort');
    expect(handoffInflight).not.toHaveBeenCalled();
    expect(mInflight.subscribe).not.toHaveBeenCalled();
    expect(relInflight).toHaveBeenCalledTimes(1);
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
    await expect(pLate).resolves.toEqual({ kind: 'disconnected', cancelledBeforeStart: false });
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

    const streamErrors: unknown[] = [];
    writeZombieTimeoutStreamError({
      ctx: { writeStreamError: (e) => streamErrors.push(e) },
      recovery: {
        status: 'committed',
        aiItem: { dataId: 'resp-z', obj: ChatRoleEnum.AI, value: [{ text: { content: 'a' } }] }
      }
    });
    expect(streamErrors[0]).toMatchObject({ reason: 'stream_truncated' });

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

    expect(() =>
      assertWorkflowInputWithinTransportLimit({ text: 'b'.repeat(12 * 1024 * 1024 + 128) }, 'test')
    ).toThrow(/exceeds max bytes/i);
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
});
