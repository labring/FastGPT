import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WORKFLOW_STREAM_ACTIVE_TTL_SECONDS,
  WORKFLOW_STREAM_TERMINAL_TTL_SECONDS,
  type ParsedWorkflowStreamEntry,
  type WorkflowNotifyDoorbell,
  type WorkflowStreamFrame
} from '@fastgpt/dal/redis/workflow/stream';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import {
  checkWorkflowStreamRedisMemoryPressure,
  resetWorkflowStreamMemoryGuardForTest,
  WORKFLOW_STREAM_MEMORY_CACHE_MAX_STALE_MS,
  WORKFLOW_STREAM_MEMORY_CHECK_INTERVAL_MS,
  WORKFLOW_STREAM_SEPARATE_MAXMEMORY_RATIO,
  WORKFLOW_STREAM_SHARED_MAXMEMORY_RATIO,
  WORKFLOW_STREAM_SHARED_UNBOUNDED_MAX_BYTES,
  WORKFLOW_STREAM_UNBOUNDED_MAX_BYTES
} from '@fastgpt/service/core/workflow/stream/memoryGuard';
import {
  WorkflowStreamMux,
  WORKFLOW_STREAM_COALESCE_READ_MS,
  WORKFLOW_STREAM_FALLBACK_POLL_MS,
  type WorkflowStreamSubscription
} from '@fastgpt/service/core/workflow/stream/mux';
import {
  WorkflowStreamWriter,
  WORKFLOW_STREAM_BATCH_INTERVAL_MS
} from '@fastgpt/service/core/workflow/stream/writer';

const createInMemoryWorkflowStreamStore = () => {
  const streams = new Map<string, ParsedWorkflowStreamEntry[]>();
  const ttls = new Map<string, number>();
  const subscribedRuns = new Set<string>();
  let doorbellHandler: ((d: WorkflowNotifyDoorbell) => Promise<void> | void) | undefined;
  let dropNextDoorbell = false;
  let nextStreamSeq = 1;
  let beforeRangeHook: (() => Promise<void> | void) | undefined;

  const keyOf = (runId: string, epoch: number) => `${runId}:${epoch}`;

  return {
    streams,
    ttls,
    subscribedRuns,
    setDropNextDoorbell: (drop: boolean) => {
      dropNextDoorbell = drop;
    },
    setBeforeRangeHook: (hook?: () => Promise<void> | void) => {
      beforeRangeHook = hook;
    },
    appendFrameAndNotify: vi.fn(
      async ({
        runId,
        epoch,
        frame,
        ttlSeconds = 0
      }: {
        runId: string;
        epoch: number;
        frame: WorkflowStreamFrame;
        ttlSeconds?: number;
      }) => {
        const key = keyOf(runId, epoch);
        const list = streams.get(key) ?? [];
        const id = `${nextStreamSeq++}-0`;
        list.push({ id, ...frame });
        streams.set(key, list);
        if (ttlSeconds > 0) ttls.set(key, ttlSeconds);
        if (dropNextDoorbell) {
          dropNextDoorbell = false;
        } else if (subscribedRuns.has(runId) && doorbellHandler) {
          void doorbellHandler({
            runId,
            epoch,
            seq: frame.seq,
            isTerminal: frame.kind === 'terminal'
          });
        }
        return id;
      }
    ),
    expireStream: vi.fn(
      async ({
        runId,
        epoch,
        ttlSeconds
      }: {
        runId: string;
        epoch: number;
        ttlSeconds: number;
      }) => {
        ttls.set(keyOf(runId, epoch), ttlSeconds);
      }
    ),
    rangeEntries: vi.fn(
      async ({
        runId,
        epoch,
        start,
        count
      }: {
        runId: string;
        epoch: number;
        start: string;
        count: number;
      }) => {
        if (beforeRangeHook) {
          const hook = beforeRangeHook;
          beforeRangeHook = undefined;
          await hook();
        }
        const list = streams.get(keyOf(runId, epoch)) ?? [];
        if (start === '-') return list.slice(0, count);
        const exclusive = start.startsWith('(');
        const cursorNum = Number((exclusive ? start.slice(1) : start).split('-')[0]);
        return list
          .filter((e) => {
            const n = Number(e.id.split('-')[0]);
            return exclusive ? n > cursorNum : n >= cursorNum;
          })
          .slice(0, count);
      }
    ),
    readStreamsNonBlocking: vi.fn(
      async ({
        streams: requests,
        count
      }: {
        streams: ReadonlyArray<{ runId: string; epoch: number; cursor: string }>;
        count: number;
      }) => {
        const output = new Map<string, ParsedWorkflowStreamEntry[]>();
        for (const req of requests) {
          const key = keyOf(req.runId, req.epoch);
          const cursorNum = Number(req.cursor.split('-')[0]);
          const matched = (streams.get(key) ?? [])
            .filter((e) => Number(e.id.split('-')[0]) > cursorNum)
            .slice(0, count);
          if (matched.length > 0) output.set(key, matched);
        }
        return output;
      }
    ),
    createNotifySubscriber: vi.fn(
      ({ onDoorbell }: { onDoorbell: (d: WorkflowNotifyDoorbell) => Promise<void> | void }) => {
        doorbellHandler = onDoorbell;
        return {
          subscribeRun: vi.fn(async (runId: string) => {
            subscribedRuns.add(runId);
          }),
          unsubscribeRun: vi.fn(async (runId: string) => {
            subscribedRuns.delete(runId);
          }),
          close: vi.fn(async () => {
            subscribedRuns.clear();
            doorbellHandler = undefined;
          })
        };
      }
    )
  };
};

describe('WorkflowStreamWriter', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('micro-batches deltas, flushes immediately on size/control events, honors fence + finish TTL, and absorbs Redis write errors', async () => {
    const store = createInMemoryWorkflowStreamStore();
    const writer = new WorkflowStreamWriter({
      runId: 'run-w1',
      epoch: 1,
      store,
      batchMaxBytes: 128
    });

    await writer.emitStarted();
    expect(store.appendFrameAndNotify).toHaveBeenCalledTimes(1);
    expect(store.ttls.get('run-w1:1')).toBe(WORKFLOW_STREAM_ACTIVE_TTL_SECONDS);

    writer.writeSse({ event: SseResponseEventEnum.answer, data: '{"t":"a"}' });
    writer.writeSse({ event: SseResponseEventEnum.answer, data: '{"t":"b"}' });
    expect(store.appendFrameAndNotify).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(WORKFLOW_STREAM_BATCH_INTERVAL_MS);
    expect(store.appendFrameAndNotify).toHaveBeenCalledTimes(2);
    expect(store.streams.get('run-w1:1')?.[1]).toMatchObject({
      kind: 'sse',
      payload: {
        items: [
          { event: SseResponseEventEnum.answer, data: '{"t":"a"}' },
          { event: SseResponseEventEnum.answer, data: '{"t":"b"}' }
        ]
      }
    });

    // Immediate flush on control event and batchMaxBytes
    writer.writeSse({ event: SseResponseEventEnum.flowNodeStatus, data: '{"status":"running"}' });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.appendFrameAndNotify).toHaveBeenCalledTimes(3);

    writer.writeSse({ event: SseResponseEventEnum.answer, data: 'x'.repeat(140) });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.appendFrameAndNotify).toHaveBeenCalledTimes(4);

    // fence() drops late orphan writes while allowing writeControlSse() and finish()
    await writer.fence();
    writer.writeSse({ event: SseResponseEventEnum.answer, data: '{"t":"orphan"}' });
    await vi.advanceTimersByTimeAsync(WORKFLOW_STREAM_BATCH_INTERVAL_MS);
    expect(store.appendFrameAndNotify).toHaveBeenCalledTimes(4);

    writer.writeControlSse({
      event: SseResponseEventEnum.answer,
      data: '{"choices":[{"finish_reason":"stop"}]}'
    });
    await writer.finish({ status: 'completed', doneEvent: '[DONE]' });
    expect(store.appendFrameAndNotify).toHaveBeenCalledTimes(6);
    expect(store.ttls.get('run-w1:1')).toBe(WORKFLOW_STREAM_TERMINAL_TTL_SECONDS);
    expect(store.streams.get('run-w1:1')?.at(-1)).toMatchObject({
      kind: 'terminal',
      payload: { status: 'completed', doneEvent: '[DONE]' }
    });

    // Absorbs Redis OOM/write failures without throwing & marks terminal.truncated + retries active TTL on next write
    const errStore = createInMemoryWorkflowStreamStore();
    const origAppend = errStore.appendFrameAndNotify.bind(errStore);
    const seenTtls: (number | undefined)[] = [];
    let calls = 0;
    errStore.appendFrameAndNotify = vi.fn(async (p) => {
      seenTtls.push(p.ttlSeconds);
      return ++calls === 1 ? Promise.reject(new Error('OOM')) : origAppend(p);
    });
    const errWriter = new WorkflowStreamWriter({
      runId: 'run-err',
      epoch: 1,
      store: errStore,
      batchIntervalMs: 0
    });
    await expect(errWriter.emitStarted()).resolves.toBeUndefined();
    errWriter.writeSse({ event: SseResponseEventEnum.answer, data: '{"a":1}', immediate: true });
    await expect(errWriter.finish({ status: 'completed' })).resolves.toBeUndefined();
    expect(seenTtls[1]).toBeGreaterThan(0);
    expect(errStore.streams.get('run-err:1')?.at(-1)).toMatchObject({
      kind: 'terminal',
      payload: { truncated: true }
    });
  });

  it('adaptively throttles by cumulative bytes, enforces hardCap with truncated flag, and keeps control/terminal frames', async () => {
    const store = createInMemoryWorkflowStreamStore();
    const writer = new WorkflowStreamWriter({
      runId: 'run-cap',
      epoch: 1,
      store,
      batchIntervalMs: 25,
      throttleTier1Bytes: 100,
      throttleTier1IntervalMs: 100,
      throttleTier2Bytes: 250,
      throttleTier2IntervalMs: 200,
      hardCapBytes: 350,
      batchMaxBytes: 1024
    });

    await writer.emitStarted();
    expect(writer.getCurrentBatchIntervalMs()).toBe(25);

    writer.writeSse({ event: SseResponseEventEnum.answer, data: 'a'.repeat(120) });
    expect(writer.getCurrentBatchIntervalMs()).toBe(100);
    await vi.advanceTimersByTimeAsync(50);
    expect(store.appendFrameAndNotify).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(50);
    expect(store.appendFrameAndNotify).toHaveBeenCalledTimes(2);

    writer.writeSse({ event: SseResponseEventEnum.answer, data: 'b'.repeat(160) });
    expect(writer.getCurrentBatchIntervalMs()).toBe(200);
    await vi.advanceTimersByTimeAsync(200);
    expect(store.appendFrameAndNotify).toHaveBeenCalledTimes(3);

    // Exceeds hardCap -> drops delta, keeps interactive & terminal with truncated=true
    writer.writeSse({ event: SseResponseEventEnum.answer, data: 'c'.repeat(200) });
    await vi.advanceTimersByTimeAsync(250);
    expect(store.appendFrameAndNotify).toHaveBeenCalledTimes(3);

    writer.writeSse({ event: SseResponseEventEnum.interactive, data: '{"type":"confirm"}' });
    await writer.finish({ status: 'completed' });
    expect(store.appendFrameAndNotify).toHaveBeenCalledTimes(5);
    expect(store.streams.get('run-cap:1')?.at(-1)).toMatchObject({
      kind: 'terminal',
      payload: { truncated: true }
    });
  });
});

describe('WorkflowStreamMux', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('guarantees zero dropped first frames, sibling catchup broadcast, per-subscriber moderation stripping, and never DELs stream', async () => {
    const store = createInMemoryWorkflowStreamStore();
    const mux = new WorkflowStreamMux({ store });
    const writer = new WorkflowStreamWriter({ runId: 'run-mux-1', epoch: 1, store });

    await writer.emitStarted();
    writer.writeSse({
      event: SseResponseEventEnum.flowNodeResponse,
      data: JSON.stringify({ id: 'n1', moderationRecords: [{ action: 'block' }] })
    });
    await writer.flush();

    const adminFrames: ParsedWorkflowStreamEntry[] = [];
    const guestFrames: ParsedWorkflowStreamEntry[] = [];
    store.setBeforeRangeHook(async () => {
      writer.writeSse({ event: SseResponseEventEnum.answer, data: '{"delta":"mid"}' });
      await writer.flush();
    });

    const subAdmin = await mux.subscribe({
      runId: 'run-mux-1',
      epoch: 1,
      canReadModerationRecords: true,
      onFrame: (f) => {
        adminFrames.push(f);
      }
    });
    const subGuest = await mux.subscribe({
      runId: 'run-mux-1',
      epoch: 1,
      canReadModerationRecords: false,
      onFrame: (f) => {
        guestFrames.push(f);
      }
    });
    await vi.advanceTimersByTimeAsync(WORKFLOW_STREAM_COALESCE_READ_MS * 2);
    await writer.finish({ status: 'completed', doneEvent: '[DONE]' });
    await vi.advanceTimersByTimeAsync(WORKFLOW_STREAM_COALESCE_READ_MS * 2);

    expect(adminFrames.map((f) => f.seq)).toEqual([0, 1, 2, 3]);
    expect(guestFrames.map((f) => f.seq)).toEqual([0, 1, 2, 3]);
    expect(
      JSON.parse(adminFrames[1].kind === 'sse' ? adminFrames[1].payload.items[0].data : '{}')
        .moderationRecords
    ).toHaveLength(1);
    expect(
      JSON.parse(guestFrames[1].kind === 'sse' ? guestFrames[1].payload.items[0].data : '{}')
        .moderationRecords
    ).toBeUndefined();

    await subAdmin.unsubscribe();
    expect(store.subscribedRuns.has('run-mux-1')).toBe(true);
    await subGuest.unsubscribe();
    expect(store.subscribedRuns.has('run-mux-1')).toBe(false);
    expect(store.streams.get('run-mux-1:1')).toHaveLength(4);

    // Sibling broadcast when new subscriber catches up before coalesceReadMs timer fires
    const w2 = new WorkflowStreamWriter({ runId: 'run-sib', epoch: 1, store });
    await w2.emitStarted();
    const s1Frames: number[] = [];
    const s2Frames: number[] = [];
    const s1 = await mux.subscribe({
      runId: 'run-sib',
      epoch: 1,
      onFrame: (f) => {
        s1Frames.push(f.seq);
      }
    });
    w2.writeSse({ event: SseResponseEventEnum.answer, data: '{"hi":1}' });
    await w2.finish({ status: 'completed', doneEvent: '[DONE]' });
    const s2 = await mux.subscribe({
      runId: 'run-sib',
      epoch: 1,
      onFrame: (f) => {
        s2Frames.push(f.seq);
      }
    });
    await vi.advanceTimersByTimeAsync(WORKFLOW_STREAM_COALESCE_READ_MS * 2);
    expect(s1Frames).toEqual([0, 1, 2]);
    expect(s2Frames).toEqual([0, 1, 2]);
    await s1.unsubscribe();
    await s2.unsubscribe();

    // Concurrent dual-subscriber race: A gets [0] & B gets [0,1] in the same microtask batch -> A MUST re-check needExtraCatchupPass before leaving catchingUp
    const w3 = new WorkflowStreamWriter({ runId: 'run-race-batch', epoch: 1, store });
    await w3.emitStarted();
    w3.writeSse({ event: SseResponseEventEnum.answer, data: '{"delta":1}' });
    await w3.flush();
    const fullList = store.streams.get('run-race-batch:1')!;
    const origRange = store.rangeEntries.getMockImplementation()!;
    const defA = Promise.withResolvers<ParsedWorkflowStreamEntry[]>();
    const defB = Promise.withResolvers<ParsedWorkflowStreamEntry[]>();
    let raceCalls = 0;
    store.rangeEntries.mockImplementation((args) => {
      if (args.runId === 'run-race-batch' && args.start === '-') {
        raceCalls++;
        if (raceCalls === 1) return defA.promise;
        if (raceCalls === 2) return defB.promise;
      }
      return origRange(args);
    });
    const [aSeqs, bSeqs, onGapA, onGapB] = [[] as number[], [] as number[], vi.fn(), vi.fn()];
    const pA = mux.subscribe({
      runId: 'run-race-batch',
      epoch: 1,
      onFrame: (f) => {
        aSeqs.push(f.seq);
      },
      onGap: onGapA
    });
    const pB = mux.subscribe({
      runId: 'run-race-batch',
      epoch: 1,
      onFrame: (f) => {
        bSeqs.push(f.seq);
      },
      onGap: onGapB
    });
    await Promise.resolve();
    defA.resolve([fullList[0]]);
    defB.resolve([fullList[0], fullList[1]]);
    const [subA, subB] = await Promise.all([pA, pB]);

    await w3.finish({ status: 'completed', doneEvent: '[DONE]' });
    await vi.advanceTimersByTimeAsync(WORKFLOW_STREAM_COALESCE_READ_MS * 2);
    expect(onGapA).not.toHaveBeenCalled();
    expect(onGapB).not.toHaveBeenCalled();
    expect(aSeqs).toEqual([0, 1, 2]);
    expect(bSeqs).toEqual([0, 1, 2]);
    await subA.unsubscribe();
    await subB.unsubscribe();

    await mux.close();
  });

  it('recovers missed doorbells via 1s fallback poll, isolates slow subscriber overflow, throttles multi-page catchup, and re-arms poll after idle', async () => {
    const store = createInMemoryWorkflowStreamStore();
    const mux = new WorkflowStreamMux({ store, readCount: 4, maxQueuedFrames: 3 });

    // 1. Missed doorbell recovery + isolated slow-subscriber overflow
    const w1 = new WorkflowStreamWriter({ runId: 'run-bp', epoch: 1, store });
    const fastSeqs: number[] = [];
    const slowSeqs: number[] = [];
    const onSlowOverflow = vi.fn();
    const subFast = await mux.subscribe({
      runId: 'run-bp',
      epoch: 1,
      onFrame: (f) => {
        fastSeqs.push(f.seq);
      }
    });
    const subSlow = await mux.subscribe({
      runId: 'run-bp',
      epoch: 1,
      onFrame: (f) => {
        slowSeqs.push(f.seq);
        return false;
      },
      onOverflow: onSlowOverflow
    });
    store.setDropNextDoorbell(true);
    await w1.emitStarted();
    await vi.advanceTimersByTimeAsync(WORKFLOW_STREAM_COALESCE_READ_MS * 2);
    expect(fastSeqs).toEqual([]);
    await vi.advanceTimersByTimeAsync(WORKFLOW_STREAM_FALLBACK_POLL_MS);
    expect(fastSeqs).toEqual([0]);
    expect(slowSeqs).toEqual([0]);

    for (let i = 0; i < 4; i++) {
      w1.writeSse({ event: SseResponseEventEnum.answer, data: `{"i":${i}}` });
      await w1.flush();
      await vi.advanceTimersByTimeAsync(WORKFLOW_STREAM_COALESCE_READ_MS * 2);
    }
    expect(fastSeqs).toEqual([0, 1, 2, 3, 4]);
    expect(slowSeqs).toEqual([0]);
    expect(onSlowOverflow).toHaveBeenCalledTimes(1);
    await subFast.unsubscribe();
    await subSlow.unsubscribe();

    // 2. Multi-page XRANGE backpressure + extra catchup pass on live writes + strict onCatchupComplete ordering
    const run2 = 'run-multipage';
    const w2 = new WorkflowStreamWriter({ runId: run2, epoch: 1, store, batchIntervalMs: 0 });
    await w2.emitStarted();
    for (let i = 1; i <= 11; i++) {
      w2.writeSse({ event: SseResponseEventEnum.answer, data: `{"n":${i}}`, immediate: true });
      await w2.flush();
    }
    const timeline: string[] = [];
    const onOverflow = vi.fn();
    let handle: WorkflowStreamSubscription | undefined;
    const catchupDone = Promise.withResolvers<void>();
    const subMp = await mux.subscribe({
      runId: run2,
      epoch: 1,
      onSubscription: (h) => {
        handle = h;
      },
      onFrame: (f) => {
        timeline.push(`${f.seq}:${f.kind}`);
        return f.seq < 11 && f.seq % 3 === 2 ? false : true;
      },
      onCatchupComplete: ({ reachedTerminal }) => {
        timeline.push(`catchup:${reachedTerminal}`);
        catchupDone.resolve();
        return false;
      },
      onOverflow
    });
    expect(handle).toBe(subMp);
    expect(timeline).toEqual(['0:started', '1:sse', '2:sse']);

    // Emit live frames while paused during catchup -> extra XRANGE pass delivers all without heap burst
    for (let j = 12; j <= 16; j++) {
      w2.writeSse({ event: SseResponseEventEnum.answer, data: `{"live":${j}}`, immediate: true });
      await w2.flush();
    }
    await vi.advanceTimersByTimeAsync(WORKFLOW_STREAM_COALESCE_READ_MS * 2);
    expect(onOverflow).not.toHaveBeenCalled();

    for (let step = 0; step < 10; step++) {
      subMp.resume();
      await Promise.resolve();
      await Promise.resolve();
      if (timeline.includes('catchup:false')) break;
    }
    await catchupDone.promise;
    expect(onOverflow).not.toHaveBeenCalled();
    expect(timeline.at(-2)).toBe('16:sse');
    expect(timeline.at(-1)).toBe('catchup:false');
    expect(timeline).toHaveLength(18);

    // Pause returned by onCatchupComplete defers next live frame until resume()
    w2.writeSse({ event: SseResponseEventEnum.answer, data: '{"after":17}', immediate: true });
    await w2.flush();
    await vi.advanceTimersByTimeAsync(WORKFLOW_STREAM_COALESCE_READ_MS * 2);
    expect(timeline.at(-1)).toBe('catchup:false');
    subMp.resume();
    expect(timeline.at(-1)).toBe('17:sse');
    await subMp.unsubscribe();

    // Terminal catchup under backpressure waits for terminal before firing onCatchupComplete(true)
    await w2.finish({ status: 'completed', doneEvent: SseResponseEventEnum.answer });
    const termTimeline: string[] = [];
    const termDone = Promise.withResolvers<void>();
    const subTerm = await mux.subscribe({
      runId: run2,
      epoch: 1,
      onFrame: (f) => {
        termTimeline.push(`${f.seq}:${f.kind}`);
        return f.seq === 0 ? false : true;
      },
      onCatchupComplete: ({ reachedTerminal }) => {
        termTimeline.push(`catchup:${reachedTerminal}`);
        termDone.resolve();
      }
    });
    expect(termTimeline).toEqual(['0:started']);
    subTerm.resume();
    await termDone.promise;
    expect(termTimeline.at(-2)).toBe('18:terminal');
    expect(termTimeline.at(-1)).toBe('catchup:true');
    await subTerm.unsubscribe();

    // 3. Re-arms fallbackTimer after dropping to 0 active streams
    const w3 = new WorkflowStreamWriter({
      runId: 'run-rearm',
      epoch: 1,
      store,
      batchIntervalMs: 0
    });
    const rearmed: number[] = [];
    const sub3 = await mux.subscribe({
      runId: 'run-rearm',
      epoch: 1,
      onFrame: (f) => {
        rearmed.push(f.seq);
      }
    });
    store.setDropNextDoorbell(true);
    await w3.emitStarted();
    await vi.advanceTimersByTimeAsync(
      WORKFLOW_STREAM_FALLBACK_POLL_MS + WORKFLOW_STREAM_COALESCE_READ_MS * 2
    );
    expect(rearmed).toEqual([0]);
    await sub3.unsubscribe();
    await mux.close();
  });

  it('enforces Guardrail 3 zombie timeout, detects seq gaps via onGap, and tracks backpressure stall orthogonally via pausedSince', async () => {
    const store = createInMemoryWorkflowStreamStore();
    const mux = new WorkflowStreamMux({ store });

    // 1. Guardrail 3 zombie timeout: extends while lease alive, fires when dead; throwing callback forwards to onError
    let leaseAlive = true;
    const onZombie = vi.fn();
    const subZ = await mux.subscribe({
      runId: 'run-z1',
      epoch: 1,
      idleTimeoutMs: 5_000,
      checkLeaseAlive: async () => leaseAlive,
      onFrame: () => undefined,
      onZombieTimeout: onZombie
    });
    await vi.advanceTimersByTimeAsync(5_000 + WORKFLOW_STREAM_FALLBACK_POLL_MS);
    expect(onZombie).not.toHaveBeenCalled();
    leaseAlive = false;
    await vi.advanceTimersByTimeAsync(5_000 + WORKFLOW_STREAM_FALLBACK_POLL_MS);
    expect(onZombie).toHaveBeenCalledTimes(1);
    await subZ.unsubscribe();

    const zombieBoom = new Error('db lookup exploded');
    const onError = vi.fn();
    await mux.subscribe({
      runId: 'run-z-throw',
      epoch: 1,
      idleTimeoutMs: 5_000,
      checkLeaseAlive: async () => false,
      onFrame: () => undefined,
      onZombieTimeout: async () => {
        throw zombieBoom;
      },
      onError
    });
    await vi.advanceTimersByTimeAsync(5_000 + WORKFLOW_STREAM_FALLBACK_POLL_MS);
    expect(onError).toHaveBeenCalledWith(zombieBoom);
    expect(mux.getActiveStreamCount()).toBe(0);

    // 2. Seq gaps (start & mid-stream)
    await store.appendFrameAndNotify({
      runId: 'gap-start',
      epoch: 1,
      frame: { kind: 'sse', seq: 5, payload: { items: [{ event: 'answer', data: 'x' }] } },
      ttlSeconds: 60
    });
    await store.appendFrameAndNotify({
      runId: 'gap-mid',
      epoch: 1,
      frame: { kind: 'started', seq: 0, payload: { startedAt: 1 } },
      ttlSeconds: 60
    });
    await store.appendFrameAndNotify({
      runId: 'gap-mid',
      epoch: 1,
      frame: { kind: 'terminal', seq: 2, payload: { status: 'completed' } },
      ttlSeconds: 60
    });
    const [startGap, midGap, midFrames] = [vi.fn(), vi.fn(), [] as number[]];
    await mux.subscribe({
      runId: 'gap-start',
      epoch: 1,
      onFrame: () => undefined,
      onGap: startGap
    });
    await mux.subscribe({
      runId: 'gap-mid',
      epoch: 1,
      onFrame: (f) => {
        midFrames.push(f.seq);
      },
      onGap: midGap
    });
    expect(startGap).toHaveBeenCalledWith({ expectedSeq: 0, actualSeq: 5 });
    expect(midFrames).toEqual([0]);
    expect(midGap).toHaveBeenCalledWith({ expectedSeq: 1, actualSeq: 2 });

    // 3. pausedSince: active draining client survives > idleTimeoutMs; blackhole client detaches despite periodic upstream frames
    const wDrain = new WorkflowStreamWriter({
      runId: 'run-drain',
      epoch: 1,
      store,
      batchIntervalMs: 0
    });
    const rec: number[] = [];
    const ov1 = vi.fn();
    const sDrain = await mux.subscribe({
      runId: 'run-drain',
      epoch: 1,
      idleTimeoutMs: 5_000,
      onFrame: (f) => {
        rec.push(f.seq);
        return f.kind === 'terminal';
      },
      onOverflow: ov1
    });
    await wDrain.emitStarted();
    for (let i = 1; i <= 3; i++) {
      wDrain.writeSse({ event: SseResponseEventEnum.answer, data: `{"i":${i}}`, immediate: true });
      await wDrain.flush();
    }
    await wDrain.finish({ status: 'completed', doneEvent: SseResponseEventEnum.answer });
    await vi.advanceTimersByTimeAsync(WORKFLOW_STREAM_COALESCE_READ_MS * 2);
    for (let step = 0; step < 4; step++) {
      await vi.advanceTimersByTimeAsync(3_000);
      sDrain.resume();
    }
    expect(ov1).not.toHaveBeenCalled();
    expect(rec).toEqual([0, 1, 2, 3, 4]);
    await sDrain.unsubscribe();

    const wHole = new WorkflowStreamWriter({
      runId: 'run-hole',
      epoch: 1,
      store,
      batchIntervalMs: 0
    });
    const ov2 = vi.fn();
    const sHole = await mux.subscribe({
      runId: 'run-hole',
      epoch: 1,
      idleTimeoutMs: 5_000,
      onFrame: () => false,
      onOverflow: ov2
    });
    await wHole.emitStarted();
    await vi.advanceTimersByTimeAsync(WORKFLOW_STREAM_COALESCE_READ_MS * 2);
    for (let i = 1; i <= 3; i++) {
      await vi.advanceTimersByTimeAsync(2_000);
      wHole.writeSse({
        event: SseResponseEventEnum.answer,
        data: `{"tick":${i}}`,
        immediate: true
      });
      await wHole.flush();
      await vi.advanceTimersByTimeAsync(WORKFLOW_STREAM_COALESCE_READ_MS * 2);
    }
    expect(ov2).toHaveBeenCalledTimes(1);
    await sHole.unsubscribe();
    await mux.close();
  });
});

describe('Workflow Stream Redis memory guard (Guardrail 2)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetWorkflowStreamMemoryGuardForTest();
  });
  afterEach(() => {
    vi.useRealTimers();
    resetWorkflowStreamMemoryGuardForTest();
  });

  it('enforces shared (50%/4GiB) vs separate (85%/1GiB) thresholds, unboundedMaxBytes=0, 5s cache dedup, and maxStale fail-open', async () => {
    expect(WORKFLOW_STREAM_SHARED_MAXMEMORY_RATIO).toBe(0.5);
    expect(WORKFLOW_STREAM_SEPARATE_MAXMEMORY_RATIO).toBe(0.85);
    expect(WORKFLOW_STREAM_SHARED_UNBOUNDED_MAX_BYTES).toBeGreaterThan(
      WORKFLOW_STREAM_UNBOUNDED_MAX_BYTES
    );

    const store = {
      getMemoryInfo: vi
        .fn()
        .mockResolvedValueOnce({ usedMemory: 490, maxMemory: 1000 })
        .mockResolvedValueOnce({ usedMemory: 500, maxMemory: 1000 })
        .mockResolvedValueOnce({ usedMemory: 840, maxMemory: 1000 })
        .mockResolvedValueOnce({ usedMemory: 850, maxMemory: 1000 })
        .mockResolvedValueOnce({ usedMemory: WORKFLOW_STREAM_UNBOUNDED_MAX_BYTES, maxMemory: 0 })
        .mockResolvedValueOnce({ usedMemory: 2 * 1024 * 1024 * 1024, maxMemory: 0 })
        .mockResolvedValueOnce({
          usedMemory: WORKFLOW_STREAM_SHARED_UNBOUNDED_MAX_BYTES,
          maxMemory: 0
        })
        .mockResolvedValueOnce({ usedMemory: 8 * 1024 * 1024 * 1024, maxMemory: 0 })
    };

    await expect(
      checkWorkflowStreamRedisMemoryPressure({
        store,
        separateStreamRedis: false,
        bypassCache: true
      })
    ).resolves.toMatchObject({ blocked: false, thresholdRatio: 0.5 });
    await expect(
      checkWorkflowStreamRedisMemoryPressure({
        store,
        separateStreamRedis: false,
        bypassCache: true
      })
    ).resolves.toMatchObject({ blocked: true, thresholdRatio: 0.5 });
    await expect(
      checkWorkflowStreamRedisMemoryPressure({
        store,
        separateStreamRedis: true,
        bypassCache: true
      })
    ).resolves.toMatchObject({ blocked: false, thresholdRatio: 0.85 });
    await expect(
      checkWorkflowStreamRedisMemoryPressure({
        store,
        separateStreamRedis: true,
        bypassCache: true
      })
    ).resolves.toMatchObject({ blocked: true, thresholdRatio: 0.85 });
    await expect(
      checkWorkflowStreamRedisMemoryPressure({
        store,
        separateStreamRedis: true,
        bypassCache: true
      })
    ).resolves.toMatchObject({
      blocked: true,
      absoluteBytesLimit: WORKFLOW_STREAM_UNBOUNDED_MAX_BYTES
    });
    await expect(
      checkWorkflowStreamRedisMemoryPressure({
        store,
        separateStreamRedis: false,
        bypassCache: true
      })
    ).resolves.toMatchObject({
      blocked: false,
      absoluteBytesLimit: WORKFLOW_STREAM_SHARED_UNBOUNDED_MAX_BYTES
    });
    await expect(
      checkWorkflowStreamRedisMemoryPressure({
        store,
        separateStreamRedis: false,
        bypassCache: true
      })
    ).resolves.toMatchObject({
      blocked: true,
      absoluteBytesLimit: WORKFLOW_STREAM_SHARED_UNBOUNDED_MAX_BYTES
    });
    await expect(
      checkWorkflowStreamRedisMemoryPressure({
        store,
        separateStreamRedis: true,
        unboundedMaxBytes: 0,
        bypassCache: true
      })
    ).resolves.toMatchObject({ blocked: false });

    // 5s cache dedup + sustained failure fail-open after maxStaleMs
    resetWorkflowStreamMemoryGuardForTest();
    const deferred = Promise.withResolvers<{ usedMemory: number; maxMemory: number }>();
    const cacheStore = { getMemoryInfo: vi.fn().mockReturnValueOnce(deferred.promise) };
    const p1 = checkWorkflowStreamRedisMemoryPressure({
      store: cacheStore,
      separateStreamRedis: false
    });
    const p2 = checkWorkflowStreamRedisMemoryPressure({
      store: cacheStore,
      separateStreamRedis: false
    });
    deferred.resolve({ usedMemory: 200, maxMemory: 1000 });
    expect((await Promise.all([p1, p2])).map((r) => r.blocked)).toEqual([false, false]);
    expect(cacheStore.getMemoryInfo).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(WORKFLOW_STREAM_MEMORY_CHECK_INTERVAL_MS - 500);
    await checkWorkflowStreamRedisMemoryPressure({ store: cacheStore, separateStreamRedis: false });
    expect(cacheStore.getMemoryInfo).toHaveBeenCalledTimes(1);

    cacheStore.getMemoryInfo.mockResolvedValueOnce({ usedMemory: 800, maxMemory: 1000 });
    await vi.advanceTimersByTimeAsync(600);
    expect(
      (
        await checkWorkflowStreamRedisMemoryPressure({
          store: cacheStore,
          separateStreamRedis: false
        })
      ).blocked
    ).toBe(true);

    cacheStore.getMemoryInfo.mockRejectedValue(new Error('INFO MEMORY timeout'));
    await vi.advanceTimersByTimeAsync(WORKFLOW_STREAM_MEMORY_CHECK_INTERVAL_MS + 100);
    expect(
      (
        await checkWorkflowStreamRedisMemoryPressure({
          store: cacheStore,
          separateStreamRedis: false
        })
      ).blocked
    ).toBe(true);

    await vi.advanceTimersByTimeAsync(WORKFLOW_STREAM_MEMORY_CACHE_MAX_STALE_MS + 100);
    expect(
      (
        await checkWorkflowStreamRedisMemoryPressure({
          store: cacheStore,
          separateStreamRedis: false
        })
      ).blocked
    ).toBe(false);
  });
});
