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

/** 进程内无损模拟 WorkflowStreamStore，便于以假时钟精准验证写批、门铃、XRANGE/XREAD 竞态与防假死。 */
const createInMemoryWorkflowStreamStore = () => {
  const streams = new Map<string, ParsedWorkflowStreamEntry[]>();
  const ttls = new Map<string, number>();
  const subscribedRuns = new Set<string>();
  let doorbellHandler: ((d: WorkflowNotifyDoorbell) => Promise<void> | void) | undefined;
  let reconnectHandler: (() => Promise<void> | void) | undefined;
  let dropNextDoorbell = false;
  let nextStreamSeq = 1;
  let beforeRangeHook: (() => Promise<void> | void) | undefined;

  const streamKeyOf = (runId: string, epoch: number) => `${runId}:${epoch}`;

  const store = {
    streams,
    ttls,
    subscribedRuns,
    setDropNextDoorbell: (drop: boolean) => {
      dropNextDoorbell = drop;
    },
    setBeforeRangeHook: (hook?: () => Promise<void> | void) => {
      beforeRangeHook = hook;
    },
    triggerReconnect: async () => {
      await reconnectHandler?.();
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
        const key = streamKeyOf(runId, epoch);
        const list = streams.get(key) ?? [];
        const id = `${nextStreamSeq++}-0`;
        list.push({ id, ...frame });
        streams.set(key, list);
        if (ttlSeconds > 0) {
          ttls.set(key, ttlSeconds);
        }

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
        ttls.set(streamKeyOf(runId, epoch), ttlSeconds);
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
        const list = streams.get(streamKeyOf(runId, epoch)) ?? [];
        if (start === '-') {
          return list.slice(0, count);
        }
        const exclusive = start.startsWith('(');
        const cursor = exclusive ? start.slice(1) : start;
        const cursorNum = Number(cursor.split('-')[0]);
        return list
          .filter((entry) => {
            const entryNum = Number(entry.id.split('-')[0]);
            return exclusive ? entryNum > cursorNum : entryNum >= cursorNum;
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
          const key = streamKeyOf(req.runId, req.epoch);
          const list = streams.get(key) ?? [];
          const cursorNum = Number(req.cursor.split('-')[0]);
          const matched = list
            .filter((entry) => Number(entry.id.split('-')[0]) > cursorNum)
            .slice(0, count);
          if (matched.length > 0) {
            output.set(key, matched);
          }
        }
        return output;
      }
    ),
    createNotifySubscriber: vi.fn(
      ({
        onDoorbell,
        onReconnect
      }: {
        onDoorbell: (d: WorkflowNotifyDoorbell) => Promise<void> | void;
        onReconnect?: () => Promise<void> | void;
      }) => {
        doorbellHandler = onDoorbell;
        reconnectHandler = onReconnect;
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
            reconnectHandler = undefined;
          })
        };
      }
    )
  };

  return store;
};

describe('WorkflowStreamWriter', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('micro-batches answer tokens on a 25ms window, flushes immediately on 8KB or control events, and honors fence + finish TTL', async () => {
    const store = createInMemoryWorkflowStreamStore();
    const writer = new WorkflowStreamWriter({
      runId: 'run-writer-1',
      epoch: 1,
      store,
      batchMaxBytes: 128
    });

    await writer.emitStarted();
    expect(store.appendFrameAndNotify).toHaveBeenCalledTimes(1);
    expect(store.ttls.get('run-writer-1:1')).toBe(WORKFLOW_STREAM_ACTIVE_TTL_SECONDS);

    // Multiple small answer deltas batch into 1 XADD after 25ms
    writer.writeSse({ event: SseResponseEventEnum.answer, data: '{"t":"a"}' });
    writer.writeSse({ event: SseResponseEventEnum.answer, data: '{"t":"b"}' });
    expect(store.appendFrameAndNotify).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(WORKFLOW_STREAM_BATCH_INTERVAL_MS);
    expect(store.appendFrameAndNotify).toHaveBeenCalledTimes(2);
    expect(store.streams.get('run-writer-1:1')?.[1]).toMatchObject({
      kind: 'sse',
      payload: {
        items: [
          { event: SseResponseEventEnum.answer, data: '{"t":"a"}' },
          { event: SseResponseEventEnum.answer, data: '{"t":"b"}' }
        ]
      }
    });

    // Immediate flush on control events (interactive / flowNodeStatus / error / [DONE])
    writer.writeSse({ event: SseResponseEventEnum.flowNodeStatus, data: '{"status":"running"}' });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.appendFrameAndNotify).toHaveBeenCalledTimes(3);

    // Immediate flush when pendingBytes >= batchMaxBytes (128B)
    writer.writeSse({ event: SseResponseEventEnum.answer, data: 'x'.repeat(140) });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.appendFrameAndNotify).toHaveBeenCalledTimes(4);

    // fence() drops late orphan node writes while allowing writeControlSse() and finish()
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
    expect(store.ttls.get('run-writer-1:1')).toBe(WORKFLOW_STREAM_TERMINAL_TTL_SECONDS);
    expect(store.streams.get('run-writer-1:1')?.at(-1)).toMatchObject({
      kind: 'terminal',
      payload: { status: 'completed', doneEvent: '[DONE]' }
    });
  });

  it('adaptively throttles batch interval by cumulative bytes and enforces hard byte cap without losing control/terminal frames', async () => {
    const store = createInMemoryWorkflowStreamStore();
    const writer = new WorkflowStreamWriter({
      runId: 'run-cap-1',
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
    // At 50ms it has NOT flushed yet (tier1 = 100ms)
    await vi.advanceTimersByTimeAsync(50);
    expect(store.appendFrameAndNotify).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(50);
    expect(store.appendFrameAndNotify).toHaveBeenCalledTimes(2);

    writer.writeSse({ event: SseResponseEventEnum.answer, data: 'b'.repeat(160) });
    expect(writer.getCurrentBatchIntervalMs()).toBe(200);
    await vi.advanceTimersByTimeAsync(200);
    expect(store.appendFrameAndNotify).toHaveBeenCalledTimes(3);

    // Exceeding hard cap (350B) drops normal delta frames
    writer.writeSse({ event: SseResponseEventEnum.answer, data: 'c'.repeat(200) });
    await vi.advanceTimersByTimeAsync(250);
    expect(store.appendFrameAndNotify).toHaveBeenCalledTimes(3);

    // Control and terminal frames still get through despite hard cap
    writer.writeSse({ event: SseResponseEventEnum.interactive, data: '{"type":"confirm"}' });
    await writer.finish({ status: 'completed' });
    expect(store.appendFrameAndNotify).toHaveBeenCalledTimes(5);
  });

  it('absorbs stream Redis write failures without rejecting emitStarted/flush/fence/finish so Worker DB persistence cannot be aborted', async () => {
    const store = createInMemoryWorkflowStreamStore();
    store.appendFrameAndNotify.mockRejectedValue(new Error('OOM command not allowed'));
    const writer = new WorkflowStreamWriter({
      runId: 'run-oom-1',
      epoch: 1,
      store,
      batchIntervalMs: 25
    });

    await expect(writer.emitStarted()).resolves.toBeUndefined();
    writer.writeSse({ event: SseResponseEventEnum.answer, data: '{"t":"a"}' });
    await expect(writer.flush()).resolves.toBeUndefined();
    await expect(writer.fence()).resolves.toBeUndefined();
    await expect(writer.finish({ status: 'completed' })).resolves.toBeUndefined();
  });
});

describe('WorkflowStreamMux', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('guarantees zero dropped first frames, strict ordering across concurrent mid-stream tabs, and per-subscriber moderation stripping without DEL', async () => {
    const store = createInMemoryWorkflowStreamStore();
    const mux = new WorkflowStreamMux({ store });
    const writer = new WorkflowStreamWriter({ runId: 'run-mux-1', epoch: 1, store });

    // Frame 1 & 2 written BEFORE any subscriber connects
    await writer.emitStarted();
    writer.writeSse({
      event: SseResponseEventEnum.flowNodeResponse,
      data: JSON.stringify({
        id: 'node-1',
        moduleName: 'LLM',
        moderationRecords: [{ action: 'block', reason: 'secret' }]
      })
    });
    await writer.flush();

    const adminFrames: ParsedWorkflowStreamEntry[] = [];
    const guestFrames: ParsedWorkflowStreamEntry[] = [];

    // Inject a concurrent live write RIGHT WHILE subscriber 2 is inside its initial XRANGE
    store.setBeforeRangeHook(async () => {
      writer.writeSse({
        event: SseResponseEventEnum.answer,
        data: '{"delta":"mid-range-live"}'
      });
      await writer.flush();
    });

    const subAdmin = await mux.subscribe({
      runId: 'run-mux-1',
      epoch: 1,
      canReadModerationRecords: true,
      onFrame: (frame) => {
        adminFrames.push(frame);
      }
    });

    const subGuest = await mux.subscribe({
      runId: 'run-mux-1',
      epoch: 1,
      canReadModerationRecords: false,
      onFrame: (frame) => {
        guestFrames.push(frame);
      }
    });

    await vi.advanceTimersByTimeAsync(WORKFLOW_STREAM_COALESCE_READ_MS * 2);

    // Finalize stream
    await writer.finish({ status: 'completed', doneEvent: '[DONE]' });
    await vi.advanceTimersByTimeAsync(WORKFLOW_STREAM_COALESCE_READ_MS * 2);

    // Both subscribers receive strictly ordered seq [0, 1, 2, 3] with zero gaps/duplicates
    expect(adminFrames.map((f) => f.seq)).toEqual([0, 1, 2, 3]);
    expect(guestFrames.map((f) => f.seq)).toEqual([0, 1, 2, 3]);

    // Admin keeps moderationRecords while Guest gets it stripped dynamically
    const adminNodeData = JSON.parse(
      adminFrames[1].kind === 'sse' ? adminFrames[1].payload.items[0].data : '{}'
    );
    const guestNodeData = JSON.parse(
      guestFrames[1].kind === 'sse' ? guestFrames[1].payload.items[0].data : '{}'
    );
    expect(adminNodeData.moderationRecords).toHaveLength(1);
    expect(guestNodeData.moderationRecords).toBeUndefined();

    // Readers NEVER delete the stream; both tabs cleanly unsubscribe & release channel
    await subAdmin.unsubscribe();
    expect(store.subscribedRuns.has('run-mux-1')).toBe(true);
    await subGuest.unsubscribe();
    expect(store.subscribedRuns.has('run-mux-1')).toBe(false);
    expect(store.streams.get('run-mux-1:1')).toHaveLength(4);

    await mux.close();
  });

  it('broadcasts newly discovered frames to online sibling subscribers when a second subscriber catches up during coalesce window', async () => {
    const store = createInMemoryWorkflowStreamStore();
    const mux = new WorkflowStreamMux({ store });
    const writer = new WorkflowStreamWriter({ runId: 'run-sibling-1', epoch: 1, store });

    await writer.emitStarted();

    const sub1Frames: ParsedWorkflowStreamEntry[] = [];
    const sub2Frames: ParsedWorkflowStreamEntry[] = [];

    const sub1 = await mux.subscribe({
      runId: 'run-sibling-1',
      epoch: 1,
      canReadModerationRecords: true,
      onFrame: (frame) => {
        sub1Frames.push(frame);
      }
    });
    expect(sub1Frames.map((f) => f.seq)).toEqual([0]);

    // Worker writes SSE + terminal; doorbell schedules coalesceReadMs timer, not yet flushed
    writer.writeSse({ event: SseResponseEventEnum.answer, data: '{"delta":"hi"}' });
    await writer.finish({ status: 'completed', doneEvent: '[DONE]' });

    // Before coalesceReadMs fires, sub2 joins and runs catchUpSubscriberRange advancing bucket.cursor
    const sub2 = await mux.subscribe({
      runId: 'run-sibling-1',
      epoch: 1,
      canReadModerationRecords: true,
      onFrame: (frame) => {
        sub2Frames.push(frame);
      }
    });
    await vi.advanceTimersByTimeAsync(WORKFLOW_STREAM_COALESCE_READ_MS * 2);

    // BOTH online sub1 and new sub2 receive strictly ordered [0, 1, 2] including terminal frame
    expect(sub2Frames.map((f) => f.seq)).toEqual([0, 1, 2]);
    expect(sub1Frames.map((f) => f.seq)).toEqual([0, 1, 2]);
    expect(sub1Frames.at(-1)?.kind).toBe('terminal');

    await sub1.unsubscribe();
    await sub2.unsubscribe();
    await mux.close();
  });

  it('recovers missed Pub/Sub doorbells via 1s fallback poll and isolates slow subscriber backpressure', async () => {
    const store = createInMemoryWorkflowStreamStore();
    const mux = new WorkflowStreamMux({
      store,
      maxQueuedFrames: 2
    });
    const writer = new WorkflowStreamWriter({ runId: 'run-bp-1', epoch: 1, store });

    const fastSeqs: number[] = [];
    const slowSeqs: number[] = [];
    const onSlowOverflow = vi.fn();

    const subFast = await mux.subscribe({
      runId: 'run-bp-1',
      epoch: 1,
      onFrame: (frame) => {
        fastSeqs.push(frame.seq);
      }
    });
    const subSlow = await mux.subscribe({
      runId: 'run-bp-1',
      epoch: 1,
      onFrame: (frame) => {
        slowSeqs.push(frame.seq);
        return false; // Trigger backpressure after first frame
      },
      onOverflow: onSlowOverflow
    });

    // Drop doorbell for frame 1 → 1s fallback poll catches it
    store.setDropNextDoorbell(true);
    await writer.emitStarted();
    await vi.advanceTimersByTimeAsync(WORKFLOW_STREAM_COALESCE_READ_MS * 2);
    expect(fastSeqs).toEqual([]);

    await vi.advanceTimersByTimeAsync(WORKFLOW_STREAM_FALLBACK_POLL_MS);
    expect(fastSeqs).toEqual([0]);
    expect(slowSeqs).toEqual([0]);

    // Write 3 more frames while slow subscriber stays paused (> maxSubscriberQueuedFrames = 2)
    for (let i = 0; i < 3; i++) {
      writer.writeSse({ event: SseResponseEventEnum.answer, data: `{"i":${i}}` });
      await writer.flush();
      await vi.advanceTimersByTimeAsync(WORKFLOW_STREAM_COALESCE_READ_MS * 2);
    }

    // Fast subscriber receives all frames uninterrupted; slow subscriber overflows & detaches alone
    expect(fastSeqs).toEqual([0, 1, 2, 3]);
    expect(slowSeqs).toEqual([0]);
    expect(onSlowOverflow).toHaveBeenCalledTimes(1);

    await subFast.unsubscribe();
    await subSlow.unsubscribe();
    await mux.close();
  });

  it('implements Guardrail 3 zombie observer timeout: extends wait while lease alive, does race-free final XRANGE when dead', async () => {
    const store = createInMemoryWorkflowStreamStore();
    const mux = new WorkflowStreamMux({ store });

    let leaseAlive = true;
    const onZombieTimeout = vi.fn();
    const frames: ParsedWorkflowStreamEntry[] = [];

    const sub = await mux.subscribe({
      runId: 'run-zombie-1',
      epoch: 1,
      idleTimeoutMs: 5_000,
      checkLeaseAlive: async () => leaseAlive,
      onFrame: (f) => {
        frames.push(f);
      },
      onZombieTimeout
    });

    // After 5s silence, lease is still alive → no zombie timeout
    await vi.advanceTimersByTimeAsync(5_000 + WORKFLOW_STREAM_FALLBACK_POLL_MS);
    expect(onZombieTimeout).not.toHaveBeenCalled();

    // Now lease dies → after next 5s silence, final XRANGE finds no terminal frame → onZombieTimeout fires
    leaseAlive = false;
    await vi.advanceTimersByTimeAsync(5_000 + WORKFLOW_STREAM_FALLBACK_POLL_MS);
    expect(onZombieTimeout).toHaveBeenCalledTimes(1);

    await sub.unsubscribe();

    // Throwing onZombieTimeout MUST unsubscribe subscriber and forward error to onError without leaking bucket
    const zombieBoom = new Error('db lookup exploded');
    const onError = vi.fn();
    await mux.subscribe({
      runId: 'run-zombie-throw',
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

    await mux.close();
  });

  it('detects seq gaps (start & mid-stream) via onGap and marks terminal.truncated on write error or byte cap', async () => {
    const capStore = createInMemoryWorkflowStreamStore();
    const capWriter = new WorkflowStreamWriter({
      runId: 'run-cap-trunc',
      epoch: 1,
      store: capStore,
      batchIntervalMs: 0,
      hardCapBytes: 32
    });
    await capWriter.emitStarted();
    capWriter.writeSse({
      event: SseResponseEventEnum.answer,
      data: JSON.stringify({ text: 'x'.repeat(80) }),
      immediate: true
    });
    await capWriter.finish({ status: 'completed' });
    const capTerm = (
      await capStore.rangeEntries({ runId: 'run-cap-trunc', epoch: 1, start: '-', count: 50 })
    ).at(-1);
    expect(capTerm?.kind === 'terminal' && capTerm.payload.truncated).toBe(true);

    const errStore = createInMemoryWorkflowStreamStore();
    const origAppend = errStore.appendFrameAndNotify.bind(errStore);
    const seenTtls: (number | undefined)[] = [];
    let calls = 0;
    errStore.appendFrameAndNotify = vi.fn(async (p) => {
      seenTtls.push(p.ttlSeconds);
      return ++calls === 1 ? Promise.reject(new Error('started write blip')) : origAppend(p);
    });
    const errWriter = new WorkflowStreamWriter({
      runId: 'run-err-trunc',
      epoch: 1,
      store: errStore,
      batchIntervalMs: 0
    });
    await errWriter.emitStarted();
    errWriter.writeSse({ event: SseResponseEventEnum.answer, data: '{"a":1}', immediate: true });
    await errWriter.finish({ status: 'completed' });
    const errTerm = (
      await errStore.rangeEntries({ runId: 'run-err-trunc', epoch: 1, start: '-', count: 50 })
    ).at(-1);
    expect(errTerm?.kind === 'terminal' && errTerm.payload.truncated).toBe(true);
    // After started write fails, the very next successful write re-passes active TTL > 0
    expect(seenTtls[1]).toBeGreaterThan(0);

    const gapStore = createInMemoryWorkflowStreamStore();
    await gapStore.appendFrameAndNotify({
      runId: 'run-start-gap',
      epoch: 1,
      frame: { kind: 'sse', seq: 5, payload: { items: [{ event: 'answer', data: 'late' }] } },
      ttlSeconds: 60
    });
    await gapStore.appendFrameAndNotify({
      runId: 'run-mid-gap',
      epoch: 1,
      frame: { kind: 'started', seq: 0, payload: { startedAt: 1 } },
      ttlSeconds: 60
    });
    await gapStore.appendFrameAndNotify({
      runId: 'run-mid-gap',
      epoch: 1,
      frame: { kind: 'terminal', seq: 2, payload: { status: 'completed' } },
      ttlSeconds: 60
    });

    const mux = new WorkflowStreamMux({ store: gapStore });
    const [startGap, midGap, midFrames] = [vi.fn(), vi.fn(), [] as number[]];
    await mux.subscribe({
      runId: 'run-start-gap',
      epoch: 1,
      onFrame: () => undefined,
      onGap: startGap
    });
    await mux.subscribe({
      runId: 'run-mid-gap',
      epoch: 1,
      onFrame: (f) => {
        midFrames.push(f.seq);
      },
      onGap: midGap
    });
    expect(startGap).toHaveBeenCalledWith({ expectedSeq: 0, actualSeq: 5 });
    expect(midFrames).toEqual([0]);
    expect(midGap).toHaveBeenCalledWith({ expectedSeq: 1, actualSeq: 2 });
    expect(mux.getActiveStreamCount()).toBe(0);
    await mux.close();
  });

  it('throttles multi-page XRANGE catchup on backpressure without overflowing maxQueuedFrames, caps liveBuffer via extra pass, and orders onCatchupComplete strictly', async () => {
    const store = createInMemoryWorkflowStreamStore();
    // Small readCount=4 & maxQueuedFrames=3 so 20 catchup frames (>> maxQueuedFrames) prove zero heap burst
    const mux = new WorkflowStreamMux({ store, readCount: 4, maxQueuedFrames: 3 });
    const runId = 'run-multipage-backpressure';
    const writer = new WorkflowStreamWriter({ runId, epoch: 1, store, batchIntervalMs: 0 });

    await writer.emitStarted();
    for (let i = 1; i <= 19; i++) {
      writer.writeSse({ event: SseResponseEventEnum.answer, data: `{"n":${i}}`, immediate: true });
      await writer.flush();
    }

    const timeline: string[] = [];
    const onOverflow = vi.fn();
    let handle: WorkflowStreamSubscription | undefined;
    const catchupDone = Promise.withResolvers<void>();

    const sub = await mux.subscribe({
      runId,
      epoch: 1,
      onSubscription: (h) => {
        handle = h;
      },
      onFrame: (frame) => {
        timeline.push(`frame:${frame.seq}:${frame.kind}`);
        // Pause every 3 frames during catchup (seq 2, 5, 8, 11, 14, 17)
        if (frame.seq < 19 && frame.seq % 3 === 2) {
          return false;
        }
        return true;
      },
      onCatchupComplete: ({ reachedTerminal }) => {
        timeline.push(`catchupComplete:${reachedTerminal}`);
        catchupDone.resolve();
        // Returning false from onCatchupComplete pauses before subsequent live frames
        return false;
      },
      onOverflow
    });

    expect(handle).toBe(sub);
    // Paused immediately at seq 2 without pulling pages 2..5 into queuedFrames (zero overflow!)
    expect(timeline).toEqual(['frame:0:started', 'frame:1:sse', 'frame:2:sse']);
    expect(onOverflow).not.toHaveBeenCalled();

    // While paused at seq 2, emit 5 live frames (> maxQueuedFrames=3) to verify liveBuffer cap + extra XRANGE pass
    for (let j = 20; j <= 24; j++) {
      writer.writeSse({
        event: SseResponseEventEnum.answer,
        data: `{"live":${j}}`,
        immediate: true
      });
      await writer.flush();
    }
    await vi.advanceTimersByTimeAsync(WORKFLOW_STREAM_COALESCE_READ_MS * 2);
    expect(onOverflow).not.toHaveBeenCalled();

    // Resume across all pause points until catchup + extra XRANGE pass complete
    for (let step = 0; step < 10; step++) {
      sub.resume();
      await Promise.resolve();
      await Promise.resolve();
      if (timeline.includes('catchupComplete:false')) break;
    }
    await catchupDone.promise;

    expect(onOverflow).not.toHaveBeenCalled();
    expect(timeline.slice(0, 3)).toEqual(['frame:0:started', 'frame:1:sse', 'frame:2:sse']);
    expect(timeline.at(-2)).toBe('frame:24:sse');
    expect(timeline.at(-1)).toBe('catchupComplete:false');
    expect(timeline).toHaveLength(26); // 25 frames (0..24) + catchupComplete:false

    // Because onCatchupComplete returned false, a subsequent live frame (seq 25) queues until next resume()
    writer.writeSse({
      event: SseResponseEventEnum.answer,
      data: '{"afterLive":25}',
      immediate: true
    });
    await writer.flush();
    await vi.advanceTimersByTimeAsync(WORKFLOW_STREAM_COALESCE_READ_MS * 2);
    expect(timeline.at(-1)).toBe('catchupComplete:false');

    sub.resume();
    expect(timeline.at(-1)).toBe('frame:25:sse');
    await sub.unsubscribe();

    // 2. Catchup containing terminal frame under backpressure:
    // onCatchupComplete MUST wait until terminal is delivered and report reachedTerminal: true
    await writer.finish({ status: 'completed', doneEvent: SseResponseEventEnum.answer });
    const terminalTimeline: string[] = [];
    const terminalCatchup = Promise.withResolvers<void>();
    const sub2 = await mux.subscribe({
      runId,
      epoch: 1,
      onFrame: (frame) => {
        terminalTimeline.push(`${frame.seq}:${frame.kind}`);
        if (frame.seq === 0) return false;
        return true;
      },
      onCatchupComplete: ({ reachedTerminal }) => {
        terminalTimeline.push(`catchupComplete:${reachedTerminal}`);
        terminalCatchup.resolve();
      }
    });

    expect(terminalTimeline).toEqual(['0:started']);
    sub2.resume();
    await terminalCatchup.promise;
    expect(terminalTimeline.at(-2)).toBe('26:terminal');
    expect(terminalTimeline.at(-1)).toBe('catchupComplete:true');
    expect(terminalTimeline).toHaveLength(28); // 27 frames (0..26) + catchupComplete:true

    await sub2.unsubscribe();

    // 3. After going completely idle (0 streams → fallbackTimer stopped), a new subscription MUST re-arm fallbackTimer
    const run2 = 'run-rearm-fallback';
    const writer2 = new WorkflowStreamWriter({ runId: run2, epoch: 1, store, batchIntervalMs: 0 });
    const rearmedSeqs: number[] = [];
    const sub3 = await mux.subscribe({
      runId: run2,
      epoch: 1,
      onFrame: (f) => {
        rearmedSeqs.push(f.seq);
      }
    });
    store.setDropNextDoorbell(true);
    await writer2.emitStarted();
    await vi.advanceTimersByTimeAsync(
      WORKFLOW_STREAM_FALLBACK_POLL_MS + WORKFLOW_STREAM_COALESCE_READ_MS * 2
    );
    expect(rearmedSeqs).toEqual([0]);

    await sub3.unsubscribe();
    await mux.close();
  });

  it('tracks backpressure stall duration orthogonally via pausedSince: preserves active draining clients and detaches blackhole clients despite low-frequency upstream frames', async () => {
    const store = createInMemoryWorkflowStreamStore();
    const mux = new WorkflowStreamMux({ store });

    // Case 1: Active draining client in live mode with NO new upstream frames survives past idleTimeoutMs
    const runDrain = 'run-active-drain';
    const writer1 = new WorkflowStreamWriter({
      runId: runDrain,
      epoch: 1,
      store,
      batchIntervalMs: 0
    });
    const received1: number[] = [];
    const onOverflow1 = vi.fn();

    const sub1 = await mux.subscribe({
      runId: runDrain,
      epoch: 1,
      idleTimeoutMs: 5_000,
      onFrame: (frame) => {
        received1.push(frame.seq);
        if (frame.kind !== 'terminal') {
          return false; // Pause after each frame to force steady multi-step draining
        }
        return true;
      },
      onOverflow: onOverflow1
    });

    // Producer writes 4 frames + terminal upfront and goes completely silent
    await writer1.emitStarted();
    for (let i = 1; i <= 3; i++) {
      writer1.writeSse({ event: SseResponseEventEnum.answer, data: `{"i":${i}}`, immediate: true });
      await writer1.flush();
    }
    await writer1.finish({ status: 'completed', doneEvent: SseResponseEventEnum.answer });
    await vi.advanceTimersByTimeAsync(WORKFLOW_STREAM_COALESCE_READ_MS * 2);
    expect(received1).toEqual([0]);

    // Drain 1 frame every 3s (total 12s >> 5s idleTimeoutMs) with ZERO new upstream frames
    for (let step = 0; step < 4; step++) {
      await vi.advanceTimersByTimeAsync(3_000);
      sub1.resume();
    }
    expect(onOverflow1).not.toHaveBeenCalled();
    expect(received1).toEqual([0, 1, 2, 3, 4]);
    await sub1.unsubscribe();

    // Case 2: Blackhole paused client with ZERO drain MUST be detached at idleTimeoutMs
    // even when upstream keeps writing periodic low-frequency frames (< idleTimeoutMs apart)
    const runBlackhole = 'run-blackhole';
    const writer2 = new WorkflowStreamWriter({
      runId: runBlackhole,
      epoch: 1,
      store,
      batchIntervalMs: 0
    });
    const onOverflow2 = vi.fn();
    const sub2 = await mux.subscribe({
      runId: runBlackhole,
      epoch: 1,
      idleTimeoutMs: 5_000,
      onFrame: () => false, // Always pauses immediately and never drains
      onOverflow: onOverflow2
    });

    await writer2.emitStarted();
    await vi.advanceTimersByTimeAsync(WORKFLOW_STREAM_COALESCE_READ_MS * 2);

    // Upstream writes 1 low-frequency frame every 2s for 6s (> 5s idleTimeoutMs) while client never resumes
    for (let i = 1; i <= 3; i++) {
      await vi.advanceTimersByTimeAsync(2_000);
      writer2.writeSse({
        event: SseResponseEventEnum.answer,
        data: `{"tick":${i}}`,
        immediate: true
      });
      await writer2.flush();
      await vi.advanceTimersByTimeAsync(WORKFLOW_STREAM_COALESCE_READ_MS * 2);
    }

    expect(onOverflow2).toHaveBeenCalledTimes(1);
    await sub2.unsubscribe();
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

  it('applies 50% threshold for shared Redis, 85% for separate STREAM_REDIS_URL, and 4GiB/1GiB fallback when maxmemory=0', async () => {
    expect(WORKFLOW_STREAM_SHARED_MAXMEMORY_RATIO).toBe(0.5);
    expect(WORKFLOW_STREAM_SEPARATE_MAXMEMORY_RATIO).toBe(0.85);

    // Shared Redis: 49% allowed, 50% blocked (triggers local Pod fallback)
    const sharedStore = {
      getMemoryInfo: vi
        .fn()
        .mockResolvedValueOnce({ usedMemory: 490, maxMemory: 1000 })
        .mockResolvedValueOnce({ usedMemory: 500, maxMemory: 1000 })
    };
    await expect(
      checkWorkflowStreamRedisMemoryPressure({
        store: sharedStore,
        separateStreamRedis: false,
        bypassCache: true
      })
    ).resolves.toMatchObject({ blocked: false, thresholdRatio: 0.5, separateStreamRedis: false });
    await expect(
      checkWorkflowStreamRedisMemoryPressure({
        store: sharedStore,
        separateStreamRedis: false,
        bypassCache: true
      })
    ).resolves.toMatchObject({ blocked: true, thresholdRatio: 0.5, separateStreamRedis: false });

    // Separate STREAM_REDIS_URL: 84% allowed, 85% blocked
    const separateStore = {
      getMemoryInfo: vi
        .fn()
        .mockResolvedValueOnce({ usedMemory: 840, maxMemory: 1000 })
        .mockResolvedValueOnce({ usedMemory: 850, maxMemory: 1000 })
    };
    await expect(
      checkWorkflowStreamRedisMemoryPressure({
        store: separateStore,
        separateStreamRedis: true,
        bypassCache: true
      })
    ).resolves.toMatchObject({ blocked: false, thresholdRatio: 0.85, separateStreamRedis: true });
    await expect(
      checkWorkflowStreamRedisMemoryPressure({
        store: separateStore,
        separateStreamRedis: true,
        bypassCache: true
      })
    ).resolves.toMatchObject({ blocked: true, thresholdRatio: 0.85, separateStreamRedis: true });

    // maxmemory === 0 → 1GiB absolute fallback on separate Redis
    const unboundedStore = {
      getMemoryInfo: vi.fn().mockResolvedValue({
        usedMemory: WORKFLOW_STREAM_UNBOUNDED_MAX_BYTES,
        maxMemory: 0
      })
    };
    await expect(
      checkWorkflowStreamRedisMemoryPressure({
        store: unboundedStore,
        separateStreamRedis: true,
        bypassCache: true
      })
    ).resolves.toMatchObject({
      blocked: true,
      absoluteBytesLimit: WORKFLOW_STREAM_UNBOUNDED_MAX_BYTES
    });
  });

  it('caches probe results for 5s and deduplicates concurrent in-flight probes', async () => {
    const deferred = Promise.withResolvers<{ usedMemory: number; maxMemory: number }>();
    const store = {
      getMemoryInfo: vi.fn().mockReturnValueOnce(deferred.promise)
    };

    const p1 = checkWorkflowStreamRedisMemoryPressure({ store, separateStreamRedis: false });
    const p2 = checkWorkflowStreamRedisMemoryPressure({ store, separateStreamRedis: false });
    deferred.resolve({ usedMemory: 200, maxMemory: 1000 });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.blocked).toBe(false);
    expect(r2.blocked).toBe(false);
    expect(store.getMemoryInfo).toHaveBeenCalledTimes(1);

    // Within 5s cache window, still 1 probe
    await vi.advanceTimersByTimeAsync(WORKFLOW_STREAM_MEMORY_CHECK_INTERVAL_MS - 500);
    await checkWorkflowStreamRedisMemoryPressure({ store, separateStreamRedis: false });
    expect(store.getMemoryInfo).toHaveBeenCalledTimes(1);

    // After 5s cache expires, refreshes probe
    store.getMemoryInfo.mockResolvedValueOnce({ usedMemory: 800, maxMemory: 1000 });
    await vi.advanceTimersByTimeAsync(600);
    const refreshed = await checkWorkflowStreamRedisMemoryPressure({
      store,
      separateStreamRedis: false
    });
    expect(refreshed.blocked).toBe(true);
    expect(store.getMemoryInfo).toHaveBeenCalledTimes(2);

    // Sustained INFO MEMORY failure fails open after maxStaleMs instead of pinning 503 forever
    store.getMemoryInfo.mockRejectedValue(new Error('INFO MEMORY timeout'));
    await vi.advanceTimersByTimeAsync(WORKFLOW_STREAM_MEMORY_CHECK_INTERVAL_MS + 100);
    const withinStale = await checkWorkflowStreamRedisMemoryPressure({
      store,
      separateStreamRedis: false
    });
    expect(withinStale.blocked).toBe(true);

    await vi.advanceTimersByTimeAsync(WORKFLOW_STREAM_MEMORY_CACHE_MAX_STALE_MS + 100);
    const afterMaxStale = await checkWorkflowStreamRedisMemoryPressure({
      store,
      separateStreamRedis: false
    });
    expect(afterMaxStale.blocked).toBe(false);
  });

  it('uses higher 4GiB default for shared unbounded Redis and disables unbounded guard when unboundedMaxBytes=0', async () => {
    const store = {
      getMemoryInfo: vi.fn().mockResolvedValue({
        usedMemory: 2 * 1024 * 1024 * 1024, // 2 GiB
        maxMemory: 0
      })
    };

    // Shared Redis defaults to 4GiB → 2GiB is allowed (does not break existing deployments), 4GiB blocked
    expect(WORKFLOW_STREAM_SHARED_UNBOUNDED_MAX_BYTES).toBeGreaterThan(
      WORKFLOW_STREAM_UNBOUNDED_MAX_BYTES
    );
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

    store.getMemoryInfo.mockResolvedValueOnce({
      usedMemory: WORKFLOW_STREAM_SHARED_UNBOUNDED_MAX_BYTES,
      maxMemory: 0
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

    // Explicit unboundedMaxBytes: 0 disables maxmemory=0 fixed cap even above 4GiB
    store.getMemoryInfo.mockResolvedValueOnce({
      usedMemory: 8 * 1024 * 1024 * 1024,
      maxMemory: 0
    });
    await expect(
      checkWorkflowStreamRedisMemoryPressure({
        store,
        separateStreamRedis: true,
        unboundedMaxBytes: 0,
        bypassCache: true
      })
    ).resolves.toMatchObject({ blocked: false });
  });
});
