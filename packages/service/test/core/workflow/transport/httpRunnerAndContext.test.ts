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
import {
  ChatFileTypeEnum,
  ChatGenerateStatusEnum,
  ChatRoleEnum,
  ChatSourceTypeEnum,
  STREAM_RESUME_REQUEST_HEADER
} from '@fastgpt/global/core/chat/constants';
import { AuxiliaryGenerationEventEnum } from '@fastgpt/global/core/ai/auxiliaryGeneration/constants';
import {
  SseResponseEventEnum,
  StreamResumeUnavailableReasonEnum
} from '@fastgpt/global/core/workflow/runtime/constants';
import {
  context,
  ROOT_CONTEXT,
  trace,
  type Context,
  type ContextManager
} from '@opentelemetry/api';
import * as dalRuntimeMod from '@fastgpt/service/common/db/dalRuntime';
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
import * as stopMod from '@fastgpt/service/core/chat/stop';
import {
  consumeEntryModerationChecked,
  markEntryModerationChecked
} from '@fastgpt/service/core/plugin/moderation/entry';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import { processError } from '@fastgpt/service/common/response';
import {
  exportAuthorizedManifest,
  fromAuthorizedManifest,
  stripPrivateFileUrlsForTransport
} from '@fastgpt/service/core/workflow/dispatch/context/file';
import * as memoryGuardMod from '@fastgpt/service/core/workflow/stream/memoryGuard';
import type { WorkflowStreamSubscribeOptions } from '@fastgpt/service/core/workflow/stream/mux';
import { WorkflowStreamWriter } from '@fastgpt/service/core/workflow/stream/writer';
import {
  createErrorFromWorkflowTransportPayload,
  getWorkflowServiceUnavailableI18nMessage,
  WorkflowServiceUnavailableError
} from '@fastgpt/service/core/workflow/transport/errors';
import { runWorkflowViaTransport } from '@fastgpt/service/core/workflow/transport/httpRunner';
import {
  BullMQWorkflowRunTransport,
  getLocalFallbackWorkflowRunTransport,
  LoopbackWorkflowRunTransport,
  registerWorkflowLoopbackExecutor,
  sanitizeWorkflowRunInputForTransport
} from '@fastgpt/service/core/workflow/transport/index';
import { createClientAbortTracker } from '@fastgpt/service/core/workflow/dispatch/utils/clientAbort';
import * as resumeMod from '@fastgpt/service/core/chat/resume';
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
  return {
    req,
    res,
    reqEmitter: req,
    resEmitter: res,
    chunks
  };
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
  userContent: {
    obj: ChatRoleEnum.Human,
    value: [{ text: { content: 'hello' } }]
  },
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

describe('runWorkflowViaTransport guardrails 1-4 and backpressure', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(dalRuntimeMod, 'isProcessDraining').mockReturnValue(false);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('Guardrail 1: removes pending job, deletes wf:input, releases lease, and throws 503 on queue timeout', async () => {
    const mqService = {
      enqueueRun: vi.fn().mockResolvedValue({ id: 'job-1' }),
      removePendingJob: vi.fn().mockResolvedValue(true),
      isJobAlive: vi.fn().mockResolvedValue(true)
    };
    const payloadStore = {
      setInput: vi.fn().mockResolvedValue(undefined),
      deleteInput: vi.fn().mockResolvedValue(true),
      getResult: vi.fn().mockResolvedValue(undefined)
    };
    const unsubscribe = vi.fn().mockResolvedValue(undefined);
    const getMux = () => ({
      subscribe: vi.fn().mockResolvedValue({
        pause: vi.fn(),
        resume: vi.fn(),
        unsubscribe
      })
    });
    const transport = new BullMQWorkflowRunTransport({
      mqService,
      payloadStore,
      getMux,
      checkMemoryPressure: vi.fn().mockResolvedValue({ blocked: false })
    });

    const { req, res } = createMockReqRes();
    const handoffLease = vi.fn();
    const releaseLeaseIfCancelled = vi.fn().mockResolvedValue(undefined);

    const runPromise = runWorkflowViaTransport({
      input: createAppChatInput(),
      transport,
      stream: true,
      req,
      res,
      canReadModerationRecords: false,
      queueTimeoutMs: 1_000,
      handoffLease,
      releaseLeaseIfCancelled
    });

    const rejection = expect(runPromise).rejects.toMatchObject({
      httpStatus: 503,
      reason: 'queue_timeout'
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await rejection;

    expect(handoffLease).toHaveBeenCalledTimes(1);
    expect(mqService.removePendingJob).toHaveBeenCalledWith({ runId: 'run-guard-1', epoch: 1 });
    expect(payloadStore.deleteInput).toHaveBeenCalledWith('run-guard-1');
    expect(releaseLeaseIfCancelled).toHaveBeenCalledTimes(1);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('Guardrail 1 race: continues consuming stream without 503 or lease release when Worker already claimed job', async () => {
    const mqService = {
      enqueueRun: vi.fn().mockResolvedValue({ id: 'job-1' }),
      removePendingJob: vi.fn().mockResolvedValue(false),
      isJobAlive: vi.fn().mockResolvedValue(true)
    };
    const payloadStore = {
      setInput: vi.fn().mockResolvedValue(undefined),
      deleteInput: vi.fn().mockResolvedValue(true),
      getResult: vi.fn().mockResolvedValue(undefined)
    };
    let capturedSubscribeOpts: WorkflowStreamSubscribeOptions | undefined;
    const transport = new BullMQWorkflowRunTransport({
      mqService,
      payloadStore,
      getMux: () => ({
        subscribe: vi.fn(async (opts: WorkflowStreamSubscribeOptions) => {
          capturedSubscribeOpts = opts;
          return {
            pause: vi.fn(),
            resume: vi.fn(),
            unsubscribe: vi.fn().mockResolvedValue(undefined)
          };
        })
      }),
      checkMemoryPressure: vi.fn().mockResolvedValue({ blocked: false })
    });

    const { req, res } = createMockReqRes();
    const releaseLeaseIfCancelled = vi.fn().mockResolvedValue(undefined);
    const onStarted = vi.fn();
    const onTerminal = vi.fn();

    const runPromise = runWorkflowViaTransport({
      input: createAppChatInput({ runId: 'run-race-1' }),
      transport,
      stream: true,
      req,
      res,
      canReadModerationRecords: false,
      queueTimeoutMs: 1_000,
      releaseLeaseIfCancelled,
      onStarted,
      onTerminal
    });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(mqService.removePendingJob).toHaveBeenCalledTimes(1);
    expect(releaseLeaseIfCancelled).not.toHaveBeenCalled();

    // Worker emits started + terminal right after claiming
    capturedSubscribeOpts!.onFrame({
      id: '1-0',
      seq: 0,
      kind: 'started',
      payload: { startedAt: Date.now() }
    });
    capturedSubscribeOpts!.onFrame({
      id: '2-0',
      seq: 1,
      kind: 'terminal',
      payload: { status: 'completed', doneEvent: '[DONE]' }
    });

    const outcome = await runPromise;
    expect(outcome).toMatchObject({ kind: 'terminal', terminal: { status: 'completed' } });
    expect(onStarted).toHaveBeenCalledTimes(1);
    expect(onTerminal).toHaveBeenCalledTimes(1);
    expect(releaseLeaseIfCancelled).not.toHaveBeenCalled();
  });

  it('Guardrail 2: falls back to local Pod execution without 503/Redis writes, preserves stream/non-stream/disconnect/lease invariants, and leaves zero retained frames or maps', async () => {
    vi.useRealTimers();
    const mqService = { enqueueRun: vi.fn(), removePendingJob: vi.fn(), isJobAlive: vi.fn() };
    const payloadStore = { setInput: vi.fn(), deleteInput: vi.fn(), getResult: vi.fn() };
    const muxSubscribe = vi.fn();
    const transport = new BullMQWorkflowRunTransport({
      mqService,
      payloadStore,
      getMux: () => ({ subscribe: muxSubscribe }),
      checkMemoryPressure: vi.fn().mockResolvedValue({ blocked: true })
    });

    const markUnavailableSpy = vi
      .spyOn(resumeMod, 'setStreamResumeUnavailableState')
      .mockRejectedValueOnce(new Error('OOM command not allowed'))
      .mockResolvedValue(undefined);
    const stopSpy = vi.spyOn(stopMod, 'setAgentRuntimeStop').mockResolvedValue(undefined);
    const localTransport = getLocalFallbackWorkflowRunTransport();
    const detachedDone = Promise.withResolvers<void>();
    const v1Aborted = Promise.withResolvers<boolean>();

    registerWorkflowLoopbackExecutor(
      'appChat',
      async ({ input, writer, setResult, abortSignal, isLocalExecution }) => {
        if (input.kind !== 'appChat') return;
        expect(isLocalExecution).toBe(true);
        expect(input.lease).toBeUndefined();
        await writer.emitStarted();

        if (input.runId === 'run-fb-stream') {
          writer.writeSse({ event: SseResponseEventEnum.answer, data: '{"chunk":1}' });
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

    // 1. Streaming persisted fallback: tolerates OOM on markUnavailable, releases API Pod lease before onTerminal
    const events: string[] = [];
    const handoffLease = vi.fn();
    const r1 = createMockReqRes();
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
      transport,
      stream: true,
      req: r1.req,
      res: r1.res,
      canReadModerationRecords: false,
      queueTimeoutMs: 5,
      leaseTarget,
      handoffLease,
      releaseLocalFallbackLease: async () => {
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
    expect(events).toEqual(['sse:{"chunk":1}', 'lease_released', 'on_terminal']);
    expect(handoffLease).not.toHaveBeenCalled();
    expect(markUnavailableSpy).toHaveBeenCalledWith(
      { teamId: 'team-1', sourceType: ChatSourceTypeEnum.app, sourceId: 'app-1', chatId: 'chat-1' },
      { reason: StreamResumeUnavailableReasonEnum.memoryPressure, token: 'tok-fb-1' }
    );
    expect(await localTransport.isRunAlive({ runId: 'run-fb-stream', epoch: 1 })).toBe(false);

    // 2. Non-streaming (stream: false) + detail: true flowResponses: deletes results/runs Maps on unsubscribe
    const r2 = createMockReqRes();
    const out2 = await runWorkflowViaTransport({
      input: createAppChatInput({ runId: 'run-fb-json', stream: false, detail: true }),
      transport,
      stream: false,
      req: r2.req,
      res: r2.res,
      canReadModerationRecords: false
    });
    expect(out2).toMatchObject({
      kind: 'terminal',
      result: {
        assistantResponses: [{ text: { content: 'local-json-ok' } }],
        flowResponses: [{ id: 'n1' }]
      }
    });
    expect(await localTransport.getResult('run-fb-json')).toBeUndefined();
    expect(await localTransport.isRunAlive({ runId: 'run-fb-json', epoch: 1 })).toBe(false);

    // 3. v2 disconnect mid-run: zero frame retention + retains lease until detached local executor settles
    const r3 = createMockReqRes();
    const v2Started = Promise.withResolvers<void>();
    const v2Released = Promise.withResolvers<void>();
    const v2ReleaseFn = vi.fn(() => v2Released.resolve());
    const v2Promise = runWorkflowViaTransport({
      input: createAppChatInput({ runId: 'run-fb-v2', apiVersion: 'v2' }),
      transport,
      stream: true,
      req: r3.req,
      res: r3.res,
      canReadModerationRecords: false,
      leaseTarget,
      retainLeaseForDetachedLocalRun: () => v2ReleaseFn,
      writeSseItem: () => v2Started.resolve()
    });
    await v2Started.promise;
    const lateFrames: ParsedWorkflowStreamEntry[] = [];
    const lateSub = await localTransport.subscribeStream({
      runId: 'run-fb-v2',
      epoch: 1,
      canReadModerationRecords: false,
      onFrame: (f) => {
        lateFrames.push(f);
      }
    });
    expect(lateFrames).toEqual([]);
    await lateSub.unsubscribe();

    r3.resEmitter.emit('close');
    expect(await v2Promise).toEqual({ kind: 'disconnected', cancelledBeforeStart: false });
    expect(v2ReleaseFn).not.toHaveBeenCalled();
    detachedDone.resolve();
    await v2Released.promise;
    expect(v2ReleaseFn).toHaveBeenCalledTimes(1);
    expect(await localTransport.isRunAlive({ runId: 'run-fb-v2', epoch: 1 })).toBe(false);

    // 4. v1 disconnect mid-run: synchronous in-memory abortSignal stop without Redis setAgentRuntimeStop
    const r4 = createMockReqRes();
    const v1Started = Promise.withResolvers<void>();
    const v1Released = Promise.withResolvers<void>();
    const v1Promise = runWorkflowViaTransport({
      input: createAppChatInput({ runId: 'run-fb-v1', apiVersion: 'v1' }),
      transport,
      stream: true,
      req: r4.req,
      res: r4.res,
      canReadModerationRecords: false,
      isV1AbortOnDisconnect: true,
      stopSignalTarget: { sourceType: ChatSourceTypeEnum.app, sourceId: 'app-1', chatId: 'run:v1' },
      retainLeaseForDetachedLocalRun: () => () => v1Released.resolve(),
      writeSseItem: () => v1Started.resolve()
    });
    await v1Started.promise;
    r4.reqEmitter.emit('aborted');
    expect(await v1Promise).toEqual({ kind: 'disconnected', cancelledBeforeStart: false });
    expect(await v1Aborted.promise).toBe(true);
    await v1Released.promise;
    expect(stopSpy).not.toHaveBeenCalled();

    // 5. Stage A graceful shutdown drains active local fallback run and triggers shutdown signal on timeout before Stage B closes DB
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
      await localTransport.enqueue({ input: createAppChatInput({ runId: 'run-fb-drain' }) });
      await drainStarted.promise;

      for (const fn of [...(listeners.get('SIGTERM') ?? [])]) fn('SIGTERM');
      await expect(exited.promise).resolves.toBe(0);
      expect(drainTimeline).toEqual(['local_committed', 'bullmq_closed', 'db_closed']);
    } finally {
      unregisterShutdown();
      // Reset process-global draining flag left true by simulated SIGTERM exit
      dalRuntimeMod.registerDalRuntimeShutdown({ processRef: mockProcessRef, signals: [] })();
      resetWorkflowShutdownStop();
    }

    expect(payloadStore.setInput).not.toHaveBeenCalled();
    expect(mqService.enqueueRun).not.toHaveBeenCalled();
    expect(muxSubscribe).not.toHaveBeenCalled();
  });

  it('Guardrail 3 & backpressure: pauses subscription on writableNeedDrain/false write, resumes on drain, and handles zombie timeout', async () => {
    const pause = vi.fn();
    const resume = vi.fn();
    let capturedSubscribeOpts: WorkflowStreamSubscribeOptions | undefined;
    const transport = new BullMQWorkflowRunTransport({
      mqService: {
        enqueueRun: vi.fn().mockResolvedValue({ id: 'job-bp' }),
        removePendingJob: vi.fn().mockResolvedValue(false),
        isJobAlive: vi.fn().mockResolvedValue(true)
      },
      payloadStore: {
        setInput: vi.fn().mockResolvedValue(undefined),
        deleteInput: vi.fn().mockResolvedValue(true),
        getResult: vi.fn().mockResolvedValue(undefined)
      },
      getMux: () => ({
        subscribe: vi.fn(async (opts: WorkflowStreamSubscribeOptions) => {
          capturedSubscribeOpts = opts;
          return {
            pause,
            resume,
            unsubscribe: vi.fn().mockResolvedValue(undefined)
          };
        })
      }),
      checkMemoryPressure: vi.fn().mockResolvedValue({ blocked: false })
    });

    const { req, res, resEmitter } = createMockReqRes();
    const onZombieTimeout = vi.fn();
    const receivedItems: WorkflowStreamSseItem[] = [];

    const runPromise = runWorkflowViaTransport({
      input: createAppChatInput({ runId: 'run-bp-http' }),
      transport,
      stream: true,
      req,
      res,
      canReadModerationRecords: false,
      writeSseItem: (item) => {
        receivedItems.push(item);
        return false; // Simulate backpressure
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
    expect(capturedSubscribeOpts!.onFrame(frame)).toBe(false);
    await vi.advanceTimersByTimeAsync(0);

    expect(receivedItems).toHaveLength(1);
    expect(resume).not.toHaveBeenCalled();

    resEmitter.emit('drain');
    await vi.advanceTimersByTimeAsync(0);
    expect(resume).toHaveBeenCalledTimes(1);

    // Trigger Guardrail 3 zombie callback from Mux
    await capturedSubscribeOpts!.onZombieTimeout?.();
    const outcome = await runPromise;
    expect(outcome).toEqual({ kind: 'zombie' });
    expect(onZombieTimeout).toHaveBeenCalledTimes(1);
  });

  it('Guardrail 4: v1 disconnect cancels pending job before start, sets isolated stop after start, and does nothing during server draining', async () => {
    const setStopSpy = vi.spyOn(stopMod, 'setAgentRuntimeStop').mockResolvedValue(undefined);

    // Case A: disconnect before start while !isProcessDraining()
    {
      const mqService = {
        enqueueRun: vi.fn().mockResolvedValue({ id: 'job-a' }),
        removePendingJob: vi.fn().mockResolvedValue(true),
        isJobAlive: vi.fn().mockResolvedValue(true)
      };
      const payloadStore = {
        setInput: vi.fn().mockResolvedValue(undefined),
        deleteInput: vi.fn().mockResolvedValue(true),
        getResult: vi.fn().mockResolvedValue(undefined)
      };
      const transport = new BullMQWorkflowRunTransport({
        mqService,
        payloadStore,
        getMux: () => ({
          subscribe: vi.fn().mockResolvedValue({
            pause: vi.fn(),
            resume: vi.fn(),
            unsubscribe: vi.fn().mockResolvedValue(undefined)
          })
        }),
        checkMemoryPressure: vi.fn().mockResolvedValue({ blocked: false })
      });

      const { req, res, reqEmitter } = createMockReqRes();
      const releaseLeaseIfCancelled = vi.fn().mockResolvedValue(undefined);
      const runPromise = runWorkflowViaTransport({
        input: createAppChatInput({ runId: 'run-v1-before' }),
        transport,
        stream: true,
        req,
        res,
        canReadModerationRecords: false,
        isV1AbortOnDisconnect: true,
        stopSignalTarget: {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: 'app-1',
          chatId: 'NO_RECORD_HISTORIES:run-v1-before'
        },
        releaseLeaseIfCancelled
      });

      await vi.advanceTimersByTimeAsync(0);
      reqEmitter.emit('aborted');
      const outcome = await runPromise;

      expect(outcome).toEqual({ kind: 'disconnected', cancelledBeforeStart: true });
      expect(mqService.removePendingJob).toHaveBeenCalledWith({
        runId: 'run-v1-before',
        epoch: 1
      });
      expect(releaseLeaseIfCancelled).toHaveBeenCalledTimes(1);
      expect(setStopSpy).not.toHaveBeenCalled();
    }

    // Case B: disconnect AFTER started while !isProcessDraining() → writes stop signal
    {
      let capturedSubscribeOpts: WorkflowStreamSubscribeOptions | undefined;
      const transport = new BullMQWorkflowRunTransport({
        mqService: {
          enqueueRun: vi.fn().mockResolvedValue({ id: 'job-b' }),
          removePendingJob: vi.fn().mockResolvedValue(false),
          isJobAlive: vi.fn().mockResolvedValue(true)
        },
        payloadStore: {
          setInput: vi.fn().mockResolvedValue(undefined),
          deleteInput: vi.fn().mockResolvedValue(true),
          getResult: vi.fn().mockResolvedValue(undefined)
        },
        getMux: () => ({
          subscribe: vi.fn(async (opts: WorkflowStreamSubscribeOptions) => {
            capturedSubscribeOpts = opts;
            return {
              pause: vi.fn(),
              resume: vi.fn(),
              unsubscribe: vi.fn().mockResolvedValue(undefined)
            };
          })
        }),
        checkMemoryPressure: vi.fn().mockResolvedValue({ blocked: false })
      });

      const { req, res, reqEmitter } = createMockReqRes();
      const runPromise = runWorkflowViaTransport({
        input: createAppChatInput({ runId: 'run-v1-after' }),
        transport,
        stream: true,
        req,
        res,
        canReadModerationRecords: false,
        isV1AbortOnDisconnect: true,
        stopSignalTarget: {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: 'app-1',
          chatId: 'NO_RECORD_HISTORIES:run-v1-after'
        }
      });

      await vi.advanceTimersByTimeAsync(0);
      capturedSubscribeOpts!.onFrame({
        id: '1-0',
        seq: 0,
        kind: 'started',
        payload: { startedAt: Date.now() }
      });
      await vi.advanceTimersByTimeAsync(0);

      reqEmitter.emit('aborted');
      const outcome = await runPromise;

      expect(outcome).toEqual({ kind: 'disconnected', cancelledBeforeStart: false });
      expect(setStopSpy).toHaveBeenCalledWith({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'app-1',
        chatId: 'NO_RECORD_HISTORIES:run-v1-after'
      });
    }

    // Case C: disconnect while isProcessDraining() === true → MUST NOT kill Worker or release lease
    {
      setStopSpy.mockClear();
      vi.spyOn(dalRuntimeMod, 'isProcessDraining').mockReturnValue(true);
      const removePendingJob = vi.fn().mockResolvedValue(true);
      const releaseLeaseIfCancelled = vi.fn().mockResolvedValue(undefined);
      const transport = new BullMQWorkflowRunTransport({
        mqService: {
          enqueueRun: vi.fn().mockResolvedValue({ id: 'job-c' }),
          removePendingJob,
          isJobAlive: vi.fn().mockResolvedValue(true)
        },
        payloadStore: {
          setInput: vi.fn().mockResolvedValue(undefined),
          deleteInput: vi.fn().mockResolvedValue(true),
          getResult: vi.fn().mockResolvedValue(undefined)
        },
        getMux: () => ({
          subscribe: vi.fn().mockResolvedValue({
            pause: vi.fn(),
            resume: vi.fn(),
            unsubscribe: vi.fn().mockResolvedValue(undefined)
          })
        }),
        checkMemoryPressure: vi.fn().mockResolvedValue({ blocked: false })
      });

      const { req, res, reqEmitter } = createMockReqRes();
      const runPromise = runWorkflowViaTransport({
        input: createAppChatInput({ runId: 'run-v1-draining' }),
        transport,
        stream: true,
        req,
        res,
        canReadModerationRecords: false,
        isV1AbortOnDisconnect: true,
        stopSignalTarget: {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: 'app-1',
          chatId: 'NO_RECORD_HISTORIES:run-v1-draining'
        },
        releaseLeaseIfCancelled
      });

      await vi.advanceTimersByTimeAsync(0);
      reqEmitter.emit('aborted');
      const outcome = await runPromise;

      expect(outcome).toEqual({ kind: 'disconnected', cancelledBeforeStart: false });
      expect(removePendingJob).not.toHaveBeenCalled();
      expect(releaseLeaseIfCancelled).not.toHaveBeenCalled();
      expect(setStopSpy).not.toHaveBeenCalled();
    }
  });
});

describe('Cross-process context propagation (File Manifest, Entry Moderation, W3C Trace, Auxiliary Stream)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('exportAuthorizedManifest / fromAuthorizedManifest covers query, histories, variables, and checkpoint with lazy presigning & scope enforcement', async () => {
    const scope = {
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app1',
      uid: 'user1',
      chatId: 'chat1'
    };
    const keyQuery = 'chat/app1/user1/chat1/query-doc.pdf';
    const keyHistory = 'chat/app1/user1/chat1/hist-img.png';
    const keyVar = 'chat/app1/user1/chat1/var-audio.mp3';
    const keyCheckpoint = 'chat/app1/user1/chat1/cp-data.csv';

    const manifest = exportAuthorizedManifest({
      scope,
      query: [
        {
          file: {
            type: ChatFileTypeEnum.file,
            name: 'query-doc.pdf',
            url: 'https://presigned.example.com/should-not-be-serialized?token=secret',
            key: keyQuery
          }
        }
      ],
      histories: [
        {
          obj: ChatRoleEnum.Human,
          value: [
            {
              file: {
                type: ChatFileTypeEnum.image,
                name: 'hist-img.png',
                key: keyHistory
              }
            }
          ]
        }
      ],
      variables: {
        audioInput: {
          type: ChatFileTypeEnum.audio,
          name: 'var-audio.mp3',
          key: keyVar
        }
      },
      checkpoint: {
        nested: {
          savedFile: {
            key: keyCheckpoint,
            name: 'cp-data.csv',
            type: ChatFileTypeEnum.file
          }
        }
      }
    });

    // Zero presigned URLs serialized — only S3 objectKey metadata
    const serialized = JSON.stringify(manifest);
    expect(serialized).not.toContain('presigned.example.com');
    expect(serialized).not.toContain('token=secret');
    expect(
      manifest
        .filter((item) => item.sourceType === 'chatObject')
        .map((item) => item.objectKey)
        .sort()
    ).toEqual([keyCheckpoint, keyHistory, keyQuery, keyVar].sort());

    // Worker rebuilds lazily WITHOUT calling getPreviewUrl upfront
    const getPreviewUrlSpy = vi.fn(async (key: string) => `https://signed.internal/${key}`);
    const { fileContext } = fromAuthorizedManifest({
      manifest,
      scope,
      limits: { maxFileAmount: 10, maxBytesPerFile: 10 * 1024 * 1024 },
      getPreviewUrl: getPreviewUrlSpy
    });
    expect(getPreviewUrlSpy).not.toHaveBeenCalled();

    // Presigning happens lazily on register() and reuses cache
    const ref1 = await fileContext.register({
      file: { type: ChatFileTypeEnum.file, name: 'query-doc.pdf', key: keyQuery },
      source: 'query'
    });
    expect(ref1?.modelUrl).toBe(`https://signed.internal/${keyQuery}`);
    expect(getPreviewUrlSpy).toHaveBeenCalledTimes(1);

    // Rejects unauthorized cross-scope objectKey in manifest
    expect(() =>
      fromAuthorizedManifest({
        manifest: [
          {
            sourceType: 'chatObject',
            objectKey: 'chat/other-app/other-user/other-chat/stolen.pdf'
          }
        ],
        scope,
        limits: { maxFileAmount: 10, maxBytesPerFile: 10 * 1024 * 1024 },
        getPreviewUrl: getPreviewUrlSpy
      })
    ).toThrow(/unauthorized object key/i);

    // sanitizeWorkflowRunInputForTransport preserves ordinary { key, url } variables while stripping private chat URLs in variables & checkpoints
    const sanitized = sanitizeWorkflowRunInputForTransport(
      createAppChatInput({
        authorizedFiles: manifest,
        variables: {
          service: { key: 'region', url: 'https://example.org/service' },
          privateFile: {
            key: keyVar,
            url: 'https://signed.internal/private-var?token=leak'
          }
        },
        activeCheckpoint: {
          scopes: {
            root: {
              file: { key: keyCheckpoint, url: 'https://signed.internal/cp?token=leak' }
            }
          }
        },
        answeringInterrupt: {
          interruptId: 'int-1',
          prompt: {
            file: { key: keyQuery, url: 'https://signed.internal/int?token=leak' }
          }
        }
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

  it('consumeEntryModerationChecked honors cross-process entryModerationChecked state over process-local Map', () => {
    markEntryModerationChecked({
      chatId: 'chat-mod-1',
      responseChatItemId: 'resp-mod-1',
      variablesChecked: false
    });

    expect(
      consumeEntryModerationChecked({
        chatId: 'chat-mod-1',
        responseChatItemId: 'resp-mod-1',
        entryModerationChecked: { queryChecked: true, variablesChecked: true }
      })
    ).toEqual({ queryChecked: true, variablesChecked: true });

    // Local map entry was also cleared on consume
    expect(
      consumeEntryModerationChecked({
        chatId: 'chat-mod-1',
        responseChatItemId: 'resp-mod-1'
      })
    ).toEqual({ queryChecked: false, variablesChecked: false });
  });

  it('extractCurrentTraceCarrier / runWithTraceCarrier propagates W3C traceparent across process boundary', () => {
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
      const incomingTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';
      const incomingSpanId = '00f067aa0ba902b7';
      const carrier = {
        traceparent: `00-${incomingTraceId}-${incomingSpanId}-01`,
        tracestate: 'vendor=value'
      };

      const extractedInside = runWithTraceCarrier(carrier, () => {
        const spanCtx = trace.getSpanContext(context.active());
        return {
          spanCtx,
          reExtracted: extractCurrentTraceCarrier()
        };
      });

      expect(extractedInside.spanCtx?.traceId).toBe(incomingTraceId);
      expect(extractedInside.spanCtx?.spanId).toBe(incomingSpanId);
      expect(extractedInside.reExtracted.traceparent).toBe(
        `00-${incomingTraceId}-${incomingSpanId}-01`
      );
    } finally {
      context.disable();
    }
  });

  it('auxiliaryGeneration/stream routes resume output via WorkflowStreamWriter using lease runId/epoch', async () => {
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

    const { req, res } = createMockReqRes();
    req.headers[STREAM_RESUME_REQUEST_HEADER] = '1';
    const clearUnavailableSpy = vi
      .spyOn(resumeMod, 'clearStreamResumeUnavailableState')
      .mockResolvedValue(undefined);
    const ctx = await createAuxiliaryGenerationStream({
      req,
      res,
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

    expect(clearUnavailableSpy).toHaveBeenCalledTimes(1);
    expect(emitStartedSpy).toHaveBeenCalledTimes(1);
    expect(writeSseSpy).toHaveBeenCalledWith({
      event: AuxiliaryGenerationEventEnum.answer,
      data: JSON.stringify({ text: 'hello' })
    });
    expect(finishSpy).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed' }));

    // When opt-in header is absent and caller omitted generationToken (pro caller),
    // binds unavailable marker to leaseState.token instead of writing a tokenless key.
    const setUnavailableSpy = vi
      .spyOn(resumeMod, 'setStreamResumeUnavailableState')
      .mockResolvedValue(undefined);
    const { req: reqNoHeader, res: resNoHeader } = createMockReqRes();
    await createAuxiliaryGenerationStream({
      req: reqNoHeader,
      res: resNoHeader,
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
  });

  it('stripPrivateFileUrlsForTransport removes presigned private file URLs without mutating caller objects', () => {
    const query = [
      {
        type: 'file',
        file: {
          type: ChatFileTypeEnum.image,
          name: 'secret.png',
          key: 'chat/app-1/uid-1/chat-1/secret.png',
          url: 'https://s3.internal/secret.png?X-Amz-Signature=deadbeef'
        }
      },
      {
        type: 'file',
        file: {
          type: ChatFileTypeEnum.file,
          name: 'public.pdf',
          url: 'https://example.com/public.pdf'
        }
      }
    ];
    const sanitized = stripPrivateFileUrlsForTransport(query);

    // Caller object is NOT mutated
    expect(query[0].file.url).toContain('X-Amz-Signature');
    // Sanitized payload strips private signed URL while preserving key and external URL
    expect(sanitized[0].file.url).toBe('');
    expect(sanitized[0].file.key).toBe('chat/app-1/uid-1/chat-1/secret.png');
    expect(sanitized[1].file.url).toBe('https://example.com/public.pdf');
  });

  it('probes transport.isRunAlive for stateless runs, enforces fallbackOnError=false on lease probes, and cleans up late subscribeStream after settle', async () => {
    // 1. Stateless run (leaseTarget === undefined) delegates checkLeaseAlive to transport.isRunAlive
    let capturedOpts: WorkflowStreamSubscribeOptions | undefined;
    const isJobAlive = vi.fn().mockResolvedValue(true);
    const lateUnsubscribe = vi.fn().mockResolvedValue(undefined);
    const subDeferred = Promise.withResolvers<{
      pause: () => void;
      resume: () => void;
      unsubscribe: () => Promise<void>;
    }>();

    const subscribeStarted = Promise.withResolvers<void>();
    const transport = new BullMQWorkflowRunTransport({
      mqService: {
        enqueueRun: vi.fn().mockResolvedValue({ id: 'job-stateless' }),
        removePendingJob: vi.fn().mockResolvedValue(false),
        isJobAlive
      },
      payloadStore: {
        setInput: vi.fn().mockResolvedValue(undefined),
        deleteInput: vi.fn().mockResolvedValue(true),
        getResult: vi.fn().mockResolvedValue(undefined)
      },
      getMux: () => ({
        subscribe: vi.fn((opts: WorkflowStreamSubscribeOptions) => {
          capturedOpts = opts;
          subscribeStarted.resolve();
          return subDeferred.promise;
        })
      }),
      checkMemoryPressure: vi.fn().mockResolvedValue({ blocked: false })
    });

    const { req, res, reqEmitter } = createMockReqRes();
    const runPromise = runWorkflowViaTransport({
      input: createAppChatInput({ runId: 'run-late-unsub' }),
      transport,
      stream: true,
      req,
      res,
      canReadModerationRecords: false
    });

    await subscribeStarted.promise;
    expect(capturedOpts?.checkLeaseAlive).toBeDefined();
    await expect(capturedOpts!.checkLeaseAlive!()).resolves.toBe(true);
    expect(isJobAlive).toHaveBeenCalledWith({ runId: 'run-late-unsub', epoch: 1 });

    // Disconnect BEFORE subscribeStream resolves → once it resolves, must immediately unsubscribe
    reqEmitter.emit('aborted');
    subDeferred.resolve({
      pause: vi.fn(),
      resume: vi.fn(),
      unsubscribe: lateUnsubscribe
    });
    const outcome = await runPromise;
    expect(outcome).toEqual({ kind: 'disconnected', cancelledBeforeStart: false });
    expect(lateUnsubscribe).toHaveBeenCalledTimes(1);

    // 2. Lease probe uses fallbackOnError: false so transient Redis errors propagate to Mux
    const leaseSpy = vi
      .spyOn(generationLeaseMod, 'getChatGenerationLeaseState')
      .mockRejectedValueOnce(new Error('Redis ETIMEDOUT'));
    let leaseOpts: WorkflowStreamSubscribeOptions | undefined;
    const leaseSubscribeReady = Promise.withResolvers<void>();
    const leaseTransport = new BullMQWorkflowRunTransport({
      mqService: {
        enqueueRun: vi.fn().mockResolvedValue({ id: 'job-lease-probe' }),
        removePendingJob: vi.fn().mockResolvedValue(false),
        isJobAlive: vi.fn().mockResolvedValue(true)
      },
      payloadStore: {
        setInput: vi.fn().mockResolvedValue(undefined),
        deleteInput: vi.fn().mockResolvedValue(true),
        getResult: vi.fn().mockResolvedValue(undefined)
      },
      getMux: () => ({
        subscribe: vi.fn(async (opts: WorkflowStreamSubscribeOptions) => {
          leaseOpts = opts;
          leaseSubscribeReady.resolve();
          return {
            pause: vi.fn(),
            resume: vi.fn(),
            unsubscribe: vi.fn().mockResolvedValue(undefined)
          };
        })
      }),
      checkMemoryPressure: vi.fn().mockResolvedValue({ blocked: false })
    });

    const { req: req2, res: res2, reqEmitter: reqEmitter2 } = createMockReqRes();
    const runPromise2 = runWorkflowViaTransport({
      input: createAppChatInput({ runId: 'run-lease-probe' }),
      transport: leaseTransport,
      stream: true,
      req: req2,
      res: res2,
      canReadModerationRecords: false,
      leaseTarget: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'app-1',
        chatId: 'chat-1',
        roundToken: 'tok-1'
      }
    });
    await leaseSubscribeReady.promise;
    await expect(leaseOpts!.checkLeaseAlive!()).rejects.toThrow('Redis ETIMEDOUT');
    expect(leaseSpy).toHaveBeenCalledWith(expect.objectContaining({ fallbackOnError: false }));
    reqEmitter2.emit('aborted');
    await runPromise2;
  });

  it('maps WorkflowServiceUnavailableError (503) and WorkflowTransportError (400) via processError and resolves 4-mode HTTP auth policy', () => {
    const unavailable = new WorkflowServiceUnavailableError({
      reason: 'queue_timeout',
      message: 'Queue wait timed out'
    });
    expect(processError({ error: unavailable })).toEqual({
      code: 503,
      httpStatus: 503,
      statusText: 'serviceUnavailable',
      message: getWorkflowServiceUnavailableI18nMessage('queue_timeout'),
      data: { reason: 'queue_timeout' }
    });

    const userErr = createErrorFromWorkflowTransportPayload({
      code: 400,
      httpStatus: 400,
      statusText: 'invalidConfig',
      message: 'Bad API key',
      isUserError: true,
      data: { field: 'apiKey' }
    });
    expect(processError({ error: userErr })).toMatchObject({
      code: 400,
      httpStatus: 400,
      statusText: 'invalidConfig',
      message: 'Bad API key',
      data: { field: 'apiKey' }
    });

    // 4-mode HTTP auth parity matrix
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
    ).toEqual({
      isRoot: false,
      checkMemberActive: 'skip',
      checkTeamCancellation: true,
      checkUserCancellation: false
    });
    expect(
      resolveWorkflowRunAuthPolicy({
        authType: AuthUserTypeEnum.apikey,
        apiKeyType: ApiKeyTypeEnum.personal
      })
    ).toEqual({
      isRoot: false,
      checkMemberActive: 'allowPendingLeave',
      checkTeamCancellation: true,
      checkUserCancellation: true
    });
    expect(
      resolveWorkflowRunAuthPolicy({
        authType: AuthUserTypeEnum.outLink,
        isAnonymousShareLink: true
      })
    ).toEqual({
      isRoot: false,
      checkMemberActive: 'skip',
      checkTeamCancellation: true,
      checkUserCancellation: true
    });

    // 6-digit business error code MUST NOT leak into httpStatus
    const businessErr = createErrorFromWorkflowTransportPayload({
      code: 503001,
      statusText: 'error',
      message: 'Rate limited business error'
    });
    expect(processError({ error: businessErr })).toMatchObject({
      code: 503001,
      httpStatus: 500,
      message: 'Rate limited business error'
    });
  });

  it('Guardrail 4 race: aborts before enqueue when clientAbortTracker already tripped, and defers in-flight enqueue disconnect cleanly', async () => {
    // 1. Pre-enqueue disconnect detected by entry clientAbortTracker → skips enqueue completely
    {
      const { req, res, reqEmitter } = createMockReqRes();
      const tracker = createClientAbortTracker({ req, res });
      reqEmitter.emit('aborted');

      const enqueueRun = vi.fn();
      const setInput = vi.fn();
      const releaseLeaseIfCancelled = vi.fn().mockResolvedValue(true);
      const transport = new BullMQWorkflowRunTransport({
        mqService: {
          enqueueRun,
          removePendingJob: vi.fn(),
          isJobAlive: vi.fn().mockResolvedValue(true)
        },
        payloadStore: {
          setInput,
          deleteInput: vi.fn(),
          getResult: vi.fn()
        },
        getMux: () => ({ subscribe: vi.fn() }),
        checkMemoryPressure: vi.fn().mockResolvedValue({ blocked: false })
      });

      const outcome = await runWorkflowViaTransport({
        input: createAppChatInput({ runId: 'run-pre-abort' }),
        transport,
        stream: true,
        req,
        res,
        canReadModerationRecords: false,
        isV1AbortOnDisconnect: true,
        clientAbortTracker: tracker,
        releaseLeaseIfCancelled
      });
      tracker.cleanup();

      expect(outcome).toEqual({ kind: 'disconnected', cancelledBeforeStart: true });
      expect(setInput).not.toHaveBeenCalled();
      expect(enqueueRun).not.toHaveBeenCalled();
      expect(releaseLeaseIfCancelled).toHaveBeenCalledTimes(1);
    }

    // 2. Disconnect during await transport.enqueue → waits for enqueue, cancels pending job, never hands off or subscribes
    {
      const { req, res, reqEmitter } = createMockReqRes();
      const enqueueDeferred = Promise.withResolvers<void>();
      const removePendingJob = vi.fn().mockResolvedValue(true);
      const deleteInput = vi.fn().mockResolvedValue(true);
      const subscribe = vi.fn();
      const handoffLease = vi.fn();
      const releaseLeaseIfCancelled = vi.fn().mockResolvedValue(true);

      const transport = new BullMQWorkflowRunTransport({
        mqService: {
          enqueueRun: vi.fn().mockResolvedValue({ id: 'job-inflight' }),
          removePendingJob,
          isJobAlive: vi.fn().mockResolvedValue(true)
        },
        payloadStore: {
          setInput: vi.fn(() => enqueueDeferred.promise),
          deleteInput,
          getResult: vi.fn()
        },
        getMux: () => ({ subscribe }),
        checkMemoryPressure: vi.fn().mockResolvedValue({ blocked: false })
      });

      const runPromise = runWorkflowViaTransport({
        input: createAppChatInput({ runId: 'run-inflight-abort' }),
        transport,
        stream: true,
        req,
        res,
        canReadModerationRecords: false,
        isV1AbortOnDisconnect: true,
        handoffLease,
        releaseLeaseIfCancelled
      });

      await vi.waitFor(() => {
        expect(removePendingJob).not.toHaveBeenCalled();
      });
      reqEmitter.emit('aborted');
      enqueueDeferred.resolve();

      const outcome = await runPromise;
      expect(outcome).toEqual({ kind: 'disconnected', cancelledBeforeStart: true });
      expect(removePendingJob).toHaveBeenCalledWith({ runId: 'run-inflight-abort', epoch: 1 });
      expect(deleteInput).toHaveBeenCalledWith('run-inflight-abort');
      expect(releaseLeaseIfCancelled).toHaveBeenCalledTimes(1);
      expect(handoffLease).not.toHaveBeenCalled();
      expect(subscribe).not.toHaveBeenCalled();
    }
  });

  it('LoopbackWorkflowRunTransport isolates HTTP AsyncLocalStorage so cross-process ALS leaks cannot mask bugs', async () => {
    const requestAls = new AsyncLocalStorage<string>();
    const observedStore = Promise.withResolvers<string | undefined>();
    const transport = new LoopbackWorkflowRunTransport();
    registerWorkflowLoopbackExecutor('appTest', async ({ writer }) => {
      observedStore.resolve(requestAls.getStore());
      await writer.emitStarted();
      await writer.finish({ status: 'completed' });
    });

    await requestAls.run('http-request-store', async () => {
      await transport.enqueue({
        input: {
          ...createAppChatInput({ runId: 'run-als-iso' }),
          kind: 'appTest',
          appName: 'ALS Test',
          nodes: [],
          edges: [],
          chatConfig: {},
          resources: [],
          appSandboxEnabled: false,
          isRoot: false
        }
      });
    });

    await expect(observedStore.promise).resolves.toBeUndefined();
  });

  it('LoopbackWorkflowRunTransport preserves queued frames across pause/resume and defers onCatchupComplete', async () => {
    const transport = new LoopbackWorkflowRunTransport();
    const runId = 'run-loopback-bp';
    const done = Promise.withResolvers<void>();
    registerWorkflowLoopbackExecutor('appTest', async ({ writer }) => {
      await writer.emitStarted();
      writer.writeSse({ event: SseResponseEventEnum.answer, data: '{"i":1}', immediate: true });
      await writer.flush();
      writer.writeSse({ event: SseResponseEventEnum.answer, data: '{"i":2}', immediate: true });
      await writer.flush();
      await writer.finish({ status: 'completed' });
      done.resolve();
    });

    await transport.enqueue({
      input: {
        ...createAppChatInput({ runId }),
        kind: 'appTest',
        appName: 'Loopback BP',
        nodes: [],
        edges: [],
        chatConfig: {},
        resources: [],
        appSandboxEnabled: false,
        isRoot: false
      }
    });
    await done.promise;

    const events: string[] = [];
    let earlyHandleCalled = false;
    const sub = await transport.subscribeStream({
      runId,
      epoch: 1,
      onSubscription: () => {
        earlyHandleCalled = true;
      },
      onFrame: (frame) => {
        events.push(`${frame.seq}:${frame.kind}`);
        if (frame.seq === 1) return false;
        return true;
      },
      onCatchupComplete: ({ reachedTerminal }) => {
        events.push(`catchup:${reachedTerminal}`);
      }
    });

    expect(earlyHandleCalled).toBe(true);
    expect(events).toEqual(['0:started', '1:sse']);

    sub.resume();
    expect(events).toEqual(['0:started', '1:sse', '2:sse', '3:terminal', 'catchup:true']);
    await sub.unsubscribe();
  });

  it('httpRunner enforces true per-frame and intra-frame drain backpressure without unbounded queueing', async () => {
    const runId = 'run-true-bp';
    const transport = new LoopbackWorkflowRunTransport();
    registerWorkflowLoopbackExecutor('appTest', async ({ writer }) => {
      await writer.emitStarted();
      writer.writeSse({ event: SseResponseEventEnum.answer, data: '{"item":1}' });
      writer.writeSse({ event: SseResponseEventEnum.answer, data: '{"item":2}', immediate: true });
      await writer.flush();
      writer.writeSse({ event: SseResponseEventEnum.answer, data: '{"item":3}', immediate: true });
      await writer.finish({ status: 'completed' });
    });

    const written: string[] = [];
    const { req, res, resEmitter } = createMockReqRes();
    const runPromise = runWorkflowViaTransport({
      input: {
        ...createAppChatInput({ runId, query: undefined }),
        kind: 'appTest',
        appName: 'True BP',
        nodes: [],
        edges: [],
        chatConfig: {},
        resources: [],
        appSandboxEnabled: false,
        isRoot: false
      },
      transport,
      stream: true,
      req,
      res,
      canReadModerationRecords: false,
      writeSseItem: (item) => {
        written.push(item.data);
        return false;
      }
    });

    // Only item 1 writes before first drain; item 2 (same batch) & item 3 (next frame) stay paused
    await vi.waitFor(() => {
      expect(written).toEqual(['{"item":1}']);
    });
    resEmitter.emit('drain');
    await vi.waitFor(() => {
      expect(written).toEqual(['{"item":1}', '{"item":2}']);
    });
    resEmitter.emit('drain');
    await vi.waitFor(() => {
      expect(written).toEqual(['{"item":1}', '{"item":2}', '{"item":3}']);
    });
    resEmitter.emit('drain');

    const outcome = await runPromise;
    expect(outcome.kind).toBe('terminal');
  });

  it('resolveZombieTimeoutRound uses findByDataId safely on DB error/missing, rejects onZombieTimeout throw & onGap, and enforces 12MiB input limit', async () => {
    const saveChatMod = await import('@fastgpt/service/core/chat/saveChat');
    const {
      assertWorkflowInputWithinTransportLimit,
      resolveZombieTimeoutRound,
      writeZombieTimeoutStreamError
    } = await import('@fastgpt/service/core/workflow/transport/httpRunner');

    const findByDataId = vi.fn();
    dalRepoOverrides.chatItem.findByDataId = findByDataId;
    onTestFinished(() => resetDalRepoOverrides(dalRepoOverrides.chatItem));
    const failSpy = vi.spyOn(saveChatMod, 'failChatRound').mockResolvedValue(undefined);
    const zombieParams = {
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-z',
      chatId: 'chat-z',
      responseChatItemId: 'resp-z',
      shouldPersistChatRound: true,
      shouldFinalizePreparedRound: true
    };

    // 1. DB error & missing item return unknown and NEVER call failChatRound; blank placeholder fails cleanly
    findByDataId.mockRejectedValueOnce(new Error('mongo timeout'));
    expect(await resolveZombieTimeoutRound(zombieParams)).toEqual({ status: 'unknown' });
    findByDataId.mockResolvedValueOnce(null);
    expect(await resolveZombieTimeoutRound(zombieParams)).toEqual({ status: 'unknown' });
    expect(failSpy).not.toHaveBeenCalled();

    findByDataId.mockResolvedValueOnce({
      _id: 'id-1',
      dataId: 'resp-z',
      obj: ChatRoleEnum.AI,
      value: []
    });
    expect(await resolveZombieTimeoutRound(zombieParams)).toEqual({ status: 'failed' });
    expect(failSpy).toHaveBeenCalledTimes(1);

    // 1b. writeZombieTimeoutStreamError emits stream_truncated instead of [DONE] when DB committed without terminal frame
    const streamErrors: unknown[] = [];
    writeZombieTimeoutStreamError({
      ctx: { writeStreamError: (e) => streamErrors.push(e) },
      recovery: {
        status: 'committed',
        aiItem: { dataId: 'resp-z', obj: ChatRoleEnum.AI, value: [{ text: { content: 'answer' } }] }
      }
    });
    expect(streamErrors[0]).toMatchObject({ reason: 'stream_truncated' });

    const makeTransport = (opts?: {
      mq?: Partial<
        NonNullable<
          NonNullable<ConstructorParameters<typeof BullMQWorkflowRunTransport>[0]>['mqService']
        >
      >;
      deleteInput?: (runId: string) => Promise<boolean>;
      trigger?: (s: WorkflowStreamSubscribeOptions) => void;
    }) =>
      new BullMQWorkflowRunTransport({
        mqService: {
          enqueueRun: vi.fn().mockResolvedValue({ id: 'j1' }),
          removePendingJob: vi.fn().mockResolvedValue(false),
          isJobAlive: vi.fn().mockResolvedValue(false),
          hasJob: vi.fn().mockResolvedValue(false),
          ...opts?.mq
        },
        payloadStore: {
          setInput: vi.fn().mockResolvedValue(undefined),
          deleteInput: opts?.deleteInput ?? vi.fn().mockResolvedValue(true),
          getResult: vi.fn().mockResolvedValue(undefined)
        },
        getMux: () => ({
          subscribe: vi.fn(async (s: WorkflowStreamSubscribeOptions) => {
            const handle = {
              pause: vi.fn(),
              resume: vi.fn(),
              unsubscribe: vi.fn().mockResolvedValue(undefined)
            };
            s.onSubscription?.(handle);
            if (opts?.trigger) queueMicrotask(() => opts.trigger!(s));
            return handle;
          })
        }),
        checkMemoryPressure: vi.fn().mockResolvedValue({ blocked: false })
      });

    // 1c. Lease-fenced cancel runs rollback BEFORE releaseLease; indeterminate enqueue returns 503 & preserves wf:input + lease
    const order: string[] = [];
    vi.spyOn(generationLeaseMod, 'getChatGenerationLeaseState').mockResolvedValueOnce({
      status: ChatGenerateStatusEnum.generating,
      token: 'tok-owned'
    });
    await expect(
      runWorkflowViaTransport({
        input: createAppChatInput({ runId: 'run-fence-order' }),
        transport: makeTransport({ mq: { removePendingJob: vi.fn().mockResolvedValue(true) } }),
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
        transport: makeTransport({
          mq: { enqueueRun: vi.fn().mockRejectedValue(new Error('boom')) }
        }),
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

    const [delIndet, handoffIndet, rollbackIndet] = [
      vi.fn().mockResolvedValue(true),
      vi.fn(),
      vi.fn()
    ];
    await expect(
      runWorkflowViaTransport({
        input: createAppChatInput({ runId: 'run-indet-ack' }),
        transport: makeTransport({
          mq: {
            enqueueRun: vi.fn().mockRejectedValue(new Error('socket closed after write')),
            isJobAlive: vi.fn().mockResolvedValue(true),
            hasJob: vi.fn().mockResolvedValue(true)
          },
          deleteInput: delIndet
        }),
        stream: true,
        ...createMockReqRes(),
        canReadModerationRecords: false,
        handoffLease: handoffIndet,
        onCancelUnstartedRound: rollbackIndet
      })
    ).rejects.toMatchObject({ code: 503, reason: 'enqueue_indeterminate' });
    expect(delIndet).not.toHaveBeenCalled();
    expect(handoffIndet).toHaveBeenCalledTimes(1);
    expect(rollbackIndet).not.toHaveBeenCalled();

    // 2. onGap rejects with stream_truncated and onZombieTimeout throw rejects cleanly
    const makeTriggerTransport = (trigger: (opts: WorkflowStreamSubscribeOptions) => void) =>
      makeTransport({ trigger });

    await expect(
      runWorkflowViaTransport({
        input: createAppChatInput({ runId: 'run-gap-http' }),
        transport: makeTriggerTransport((opts) => opts.onGap?.({ expectedSeq: 0, actualSeq: 5 })),
        stream: true,
        ...createMockReqRes(),
        canReadModerationRecords: false
      })
    ).rejects.toMatchObject({ reason: 'stream_truncated' });

    await expect(
      runWorkflowViaTransport({
        input: createAppChatInput({ runId: 'run-zombie-err-http' }),
        transport: makeTriggerTransport((opts) => {
          void opts.onZombieTimeout?.();
        }),
        stream: true,
        ...createMockReqRes(),
        canReadModerationRecords: false,
        onZombieTimeout: async () => {
          throw new Error('zombie recovery crashed');
        }
      })
    ).rejects.toThrow('zombie recovery crashed');

    // 3. 2.2 MiB payload without duplicate query passes Loopback; >12 MiB rejected equally by preCheck & Loopback
    const lb = new LoopbackWorkflowRunTransport();
    registerWorkflowLoopbackExecutor('appChat', async ({ writer }) => {
      await writer.emitStarted();
      await writer.finish({ status: 'completed' });
    });
    await expect(
      lb.enqueue({
        input: createAppChatInput({
          runId: 'run-2mb-ok',
          userContent: {
            obj: ChatRoleEnum.Human,
            value: [{ text: { content: 'a'.repeat(2_200_000) } }]
          },
          query: undefined
        })
      })
    ).resolves.toBeUndefined();

    const oversized = 'b'.repeat(12 * 1024 * 1024 + 128);
    expect(() =>
      assertWorkflowInputWithinTransportLimit({ text: oversized }, 'test.preCheck')
    ).toThrow(/exceeds max bytes/i);
    await expect(
      lb.enqueue({
        input: createAppChatInput({
          runId: 'run-12mb-fail',
          userContent: { obj: ChatRoleEnum.Human, value: [{ text: { content: oversized } }] },
          query: undefined
        })
      })
    ).rejects.toThrow(/exceeds max bytes/i);
  });
});
