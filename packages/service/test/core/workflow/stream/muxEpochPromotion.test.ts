import { describe, expect, it, vi } from 'vitest';
import type {
  ParsedWorkflowStreamEntry,
  WorkflowNotifyDoorbell,
  WorkflowStreamFrame,
  WorkflowStreamStore
} from '@fastgpt/dal/redis/workflow/stream';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import {
  WORKFLOW_STREAM_MAX_TERMINAL_ERROR_PROBE_RETRIES,
  WorkflowStreamMux,
  type WorkflowStreamSubscribeOptions
} from '@fastgpt/service/core/workflow/stream/mux';
import {
  extractPartialAssistantResponsesFromStreamEntries,
  WorkflowStreamWriter
} from '@fastgpt/service/core/workflow/stream/writer';

const createInMemoryStore = () => {
  const streams = new Map<string, ParsedWorkflowStreamEntry[]>();
  const subscribedRuns = new Set<string>();
  let doorbellHandler: ((d: WorkflowNotifyDoorbell) => Promise<void> | void) | undefined;
  let reconnectHandler: (() => void) | undefined;
  let nextStreamSeq = 1;
  const keyOf = (runId: string, epoch: number) => `${runId}:${epoch}`;

  return {
    streams,
    emitDoorbell: (runId: string, epoch: number, seq: number) =>
      void doorbellHandler?.({ runId, epoch, seq, isTerminal: false }),
    triggerReconnect: () => reconnectHandler?.(),
    appendFrameAndNotify: vi.fn(
      async ({
        runId,
        epoch,
        frame
      }: {
        runId: string;
        epoch: number;
        frame: WorkflowStreamFrame;
      }) => {
        const key = keyOf(runId, epoch);
        const list = streams.get(key) ?? [];
        const id = `${nextStreamSeq++}-0`;
        list.push({ id, ...frame });
        streams.set(key, list);
        if (subscribedRuns.has(runId) && doorbellHandler) {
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
    expireStream: vi.fn(async () => undefined),
    rangeEntries: vi.fn(
      async ({ runId, epoch, start }: { runId: string; epoch: number; start: string }) => {
        const list = streams.get(keyOf(runId, epoch)) ?? [];
        if (start === '-') return [...list];
        const exclusive = start.startsWith('(');
        const startId = exclusive ? start.slice(1) : start;
        const idx = list.findIndex((item) => item.id === startId);
        if (idx < 0) return [...list];
        return list.slice(exclusive ? idx + 1 : idx);
      }
    ),
    readStreamsNonBlocking: vi.fn(
      async ({
        streams: reqs
      }: {
        streams: readonly { runId: string; epoch: number; cursor: string }[];
      }) => {
        const out = new Map<string, ParsedWorkflowStreamEntry[]>();
        for (const req of reqs) {
          const key = keyOf(req.runId, req.epoch);
          const list = streams.get(key) ?? [];
          if (req.cursor === '0-0') {
            if (list.length > 0) out.set(key, [...list]);
          } else {
            const idx = list.findIndex((item) => item.id === req.cursor);
            const slice = idx >= 0 ? list.slice(idx + 1) : [];
            if (slice.length > 0) out.set(key, slice);
          }
        }
        return out;
      }
    ),
    createNotifySubscriber: vi.fn(
      (h: Parameters<WorkflowStreamStore['createNotifySubscriber']>[0]) => {
        [doorbellHandler, reconnectHandler] = [h.onDoorbell, h.onReconnect];
        return {
          subscribeRun: vi.fn(async (runId: string) => {
            subscribedRuns.add(runId);
          }),
          unsubscribeRun: vi.fn(async (runId: string) => {
            subscribedRuns.delete(runId);
          }),
          close: vi.fn(async () => {
            subscribedRuns.clear();
          })
        };
      }
    )
  };
};

describe('WorkflowStreamWriter visible-stream gate ordering & WorkflowStreamMux epoch promotion', () => {
  it('invokes onBeforeVisibleStreamWrite strictly before appendFrameAndNotify for visible frames only and supports late hook attachment', async () => {
    const order: string[] = [];
    const store = {
      appendFrameAndNotify: vi.fn(async () => {
        order.push('appendFrameAndNotify');
        return '1-0';
      }),
      expireStream: vi.fn(async () => undefined)
    };
    const beforeVisible = vi.fn(async () => {
      order.push('markVisibleGate');
    });

    const writer = new WorkflowStreamWriter({
      runId: 'run-vis-1',
      epoch: 1,
      store,
      batchIntervalMs: 0,
      onBeforeVisibleStreamWrite: beforeVisible
    });

    await writer.emitStarted();
    writer.writeSse({
      event: SseResponseEventEnum.flowNodeStatus,
      data: JSON.stringify({ status: 'running', name: 'Dataset Search' })
    });
    await writer.fence();

    expect(beforeVisible).not.toHaveBeenCalled();

    // 新建 writer 经 setBeforeVisibleStreamWriteHook 动态挂接钩子并写可见回答增量：必须先完成 markVisibleGate，再向 Redis 写入流帧。
    order.length = 0;
    const writer2 = new WorkflowStreamWriter({
      runId: 'run-vis-2',
      epoch: 1,
      store,
      batchIntervalMs: 0
    });
    writer2.setBeforeVisibleStreamWriteHook(beforeVisible);
    writer2.writeSse({
      event: SseResponseEventEnum.answer,
      data: JSON.stringify({
        choices: [{ delta: { content: '第一句可见内容' }, finish_reason: null }]
      })
    });
    writer2.writeSse({
      event: SseResponseEventEnum.answer,
      data: JSON.stringify({ choices: [{ delta: { content: '第二句' }, finish_reason: null }] })
    });
    await writer2.fence();

    expect(beforeVisible).toHaveBeenCalledTimes(2);
    expect(order[0]).toBe('markVisibleGate');
    expect(order[1]).toBe('appendFrameAndNotify');

    // 主 Redis 置位失败必须严格 fail-closed：阻断当前与后续所有可见流帧下发，绝不放行未置位流
    const failStore = {
      appendFrameAndNotify: vi.fn(async () => '1-0'),
      expireStream: vi.fn(async () => undefined)
    };
    const failWriter = new WorkflowStreamWriter({
      runId: 'run-vis-fail',
      epoch: 1,
      store: failStore,
      batchIntervalMs: 0,
      onBeforeVisibleStreamWrite: vi.fn(async () => {
        throw new Error('primary redis timeout');
      })
    });
    failWriter.writeSse({
      event: SseResponseEventEnum.answer,
      data: JSON.stringify({ choices: [{ delta: { content: 'first' }, finish_reason: null }] })
    });
    failWriter.writeSse({
      event: SseResponseEventEnum.answer,
      data: JSON.stringify({ choices: [{ delta: { content: 'second' }, finish_reason: null }] })
    });
    await failWriter.fence();
    expect(failStore.appendFrameAndNotify).not.toHaveBeenCalled();
  });

  it('promotes active WorkflowStreamMux subscriber seamlessly from epoch 1 to epoch 2 (with lossless drain and doorbell-less fallback)', async () => {
    const store = createInMemoryStore();
    const mux = new WorkflowStreamMux({
      store,
      coalesceReadMs: 1,
      fallbackPollIntervalMs: 20
    });

    const frames: ParsedWorkflowStreamEntry[] = [];
    let catchupCompleteCount = 0;
    let resolveTerminal!: () => void;
    const terminalPromise = new Promise<void>((resolve) => {
      resolveTerminal = resolve;
    });

    const writerEpoch1 = new WorkflowStreamWriter({
      runId: 'run-promote-1',
      epoch: 1,
      store,
      batchIntervalMs: 0
    });
    await writerEpoch1.emitStarted();
    writerEpoch1.writeSse({
      event: SseResponseEventEnum.chatTitle,
      data: JSON.stringify({ title: 'Epoch 1 Title' })
    });
    await writerEpoch1.fence();

    let subHandle: Awaited<ReturnType<WorkflowStreamMux['subscribe']>> | undefined;
    let pausedOnce = false;
    const sub = await mux.subscribe({
      runId: 'run-promote-1',
      epoch: 1,
      onSubscription: (h) => {
        subHandle = h;
      },
      onCatchupComplete: () => {
        catchupCompleteCount += 1;
      },
      onFrame: (frame) => {
        frames.push(frame);
        if (frame.kind === 'terminal') {
          resolveTerminal();
        }
        // 模拟 httpRunner 异步背压暂停：确认升代前绝不清空 epoch=1 未排空的 chatTitle 帧
        if (frame.kind === 'started' && !pausedOnce) {
          pausedOnce = true;
          return false;
        }
      }
    });

    // epoch 1 交接后不再写终止帧，epoch 2 接力写出 started + answer + terminal（此时订阅者正处于背压暂停态）
    const writerEpoch2 = new WorkflowStreamWriter({
      runId: 'run-promote-1',
      epoch: 2,
      store,
      batchIntervalMs: 0
    });
    await writerEpoch2.emitStarted();
    writerEpoch2.writeSse({
      event: SseResponseEventEnum.answer,
      data: JSON.stringify({
        choices: [{ delta: { content: '来自 epoch 2 的完整回答' }, finish_reason: null }]
      })
    });
    await writerEpoch2.finish({ status: 'completed' });

    // 恢复消费：必须先完整交付 epoch 1 的 chatTitle，再无丢帧切换至 epoch 2 交付回答与终止帧
    subHandle?.resume();
    await terminalPromise;
    // terminalPromise 在 onFrame 内同步 resolve，等待当前追平微任务收尾触发 onCatchupComplete
    await Promise.resolve();
    await Promise.resolve();

    expect(catchupCompleteCount).toBe(1);
    const ssePayloads = frames
      .filter((f): f is Extract<ParsedWorkflowStreamEntry, { kind: 'sse' }> => f.kind === 'sse')
      .flatMap((f) => f.payload.items.map((i) => i.data));
    expect(ssePayloads).toContain(JSON.stringify({ title: 'Epoch 1 Title' }));
    expect(ssePayloads.some((d) => d.includes('来自 epoch 2 的完整回答'))).toBe(true);
    expect(sub.getEpoch?.()).toBe(2);
    expect(frames.at(-1)?.kind).toBe('terminal');

    await sub.unsubscribe();

    // 验证无门铃多代次倒序跳跃：epoch=1 落错、epoch=2 缺失、epoch=4 已存在时一步直达最高存活代次 epoch=4
    const writerStaleE1 = new WorkflowStreamWriter({
      runId: 'run-silent-promote',
      epoch: 1,
      store,
      batchIntervalMs: 0
    });
    await writerStaleE1.finish({ status: 'error', error: { message: 'stale-epoch-1-error' } });
    const writerSilentE4 = new WorkflowStreamWriter({
      runId: 'run-silent-promote',
      epoch: 4,
      store,
      batchIntervalMs: 0
    });
    writerSilentE4.writeSse({
      event: SseResponseEventEnum.streamReset,
      data: JSON.stringify({ epoch: 4, reason: 'stall' })
    });
    await writerSilentE4.finish({ status: 'completed', hasResultPayload: true });
    const silentFrames: ParsedWorkflowStreamEntry[] = [];
    const subSilent = await mux.subscribe({
      runId: 'run-silent-promote',
      epoch: 1,
      onFrame: (f) => {
        silentFrames.push(f);
      }
    });
    expect(subSilent.getEpoch?.()).toBe(4);
    expect(
      silentFrames.some(
        (f) =>
          f.kind === 'sse' &&
          f.payload.items.some((item) => item.event === SseResponseEventEnum.streamReset)
      )
    ).toBe(true);
    expect(
      silentFrames.at(-1)?.kind === 'terminal'
        ? (silentFrames.at(-1) as Extract<ParsedWorkflowStreamEntry, { kind: 'terminal' }>).payload
            .status
        : undefined
    ).toBe('completed');
    await subSilent.unsubscribe();

    // 验证第 4 次 stall 终态落盘到 epoch=5（MAX_WORKFLOW_TERMINAL_STREAM_EPOCH）时，无门铃订阅者仍能从 epoch=4 自动探到并交付 epoch=5 终态错误帧
    const e4Writer = new WorkflowStreamWriter({
      runId: 'run-epoch5-terminal',
      epoch: 4,
      store,
      batchIntervalMs: 0
    });
    await e4Writer.emitStarted();
    const e5Frames: ParsedWorkflowStreamEntry[] = [];
    let resolveE5Terminal!: () => void;
    const e5TerminalDone = new Promise<void>((resolve) => {
      resolveE5Terminal = resolve;
    });
    const subE4 = await mux.subscribe({
      runId: 'run-epoch5-terminal',
      epoch: 4,
      onFrame: (f) => {
        e5Frames.push(f);
        if (f.kind === 'terminal') {
          resolveE5Terminal();
        }
      }
    });
    // 绕过门铃直接写入 epoch=5 终态帧（seq=0，与 WorkflowStreamWriter.finish 首帧对齐），模拟 Pub/Sub 丢失后由 fallback 探测 MAX_WORKFLOW_TERMINAL_STREAM_EPOCH=5
    store.streams.set('run-epoch5-terminal:5', [
      {
        id: '999-0',
        kind: 'terminal',
        seq: 0,
        payload: { status: 'error', error: { message: 'stall-exhausted-e5' } }
      }
    ]);
    await e5TerminalDone;
    expect(subE4.getEpoch?.()).toBe(5);
    expect(e5Frames.filter((f) => f.kind === 'terminal').map((f) => f.payload)).toEqual([
      { status: 'error', error: { message: 'stall-exhausted-e5' } }
    ]);
    await subE4.unsubscribe();
    await mux.close();
  });

  it('enforces sequential epoch catchup for pure-append (supportsStreamReset=false): steps E1->E2->E3, delivers E2 dirty streamReset, drains E2 started-only, triggers onGap on missing E2, retries transient Redis error, and drains E4->E5', async () => {
    const store = createInMemoryStore();
    const mux = new WorkflowStreamMux({ store, coalesceReadMs: 1, fallbackPollIntervalMs: 15 });
    const started = (id: string, startedAt = 1): ParsedWorkflowStreamEntry => ({
      id,
      kind: 'started',
      seq: 0,
      payload: { startedAt }
    });
    const sse = (
      id: string,
      seq: number,
      event: SseResponseEventEnum,
      data: unknown
    ): ParsedWorkflowStreamEntry => ({
      id,
      kind: 'sse',
      seq,
      payload: { items: [{ event, data: JSON.stringify(data) }] }
    });
    const term = (
      id: string,
      seq: number,
      payload: Extract<ParsedWorkflowStreamEntry, { kind: 'terminal' }>['payload']
    ): ParsedWorkflowStreamEntry => ({ id, kind: 'terminal', seq, payload });
    const writeEpoch = async (runId: string, epoch: number, text?: string, finish?: boolean) => {
      const w = new WorkflowStreamWriter({ runId, epoch, store, batchIntervalMs: 0 });
      await w.emitStarted();
      if (text) {
        w.writeSse({
          event: SseResponseEventEnum.answer,
          data: JSON.stringify({ choices: [{ delta: { content: text } }] })
        });
      }
      await (finish ? w.finish({ status: 'completed' }) : w.fence());
    };
    const subscribePure = async (runId: string, epoch: number, stopOnReset = false) => {
      const epochs: number[] = [];
      const seen: Array<{
        epoch: number;
        kind: string;
        status?: string;
        event?: string;
        data?: string;
      }> = [];
      const [gap, onError, done] = [vi.fn(), vi.fn(), Promise.withResolvers<void>()];
      let ref: Awaited<ReturnType<WorkflowStreamMux['subscribe']>> | undefined;
      const sub = await mux.subscribe({
        runId,
        epoch,
        supportsStreamReset: false,
        onSubscription: (h) => {
          ref = h;
        },
        onGap: gap,
        onError,
        onFrame: (f) => {
          const ep = ref?.getEpoch?.() ?? epoch;
          if (epochs.at(-1) !== ep) epochs.push(ep);
          if (f.kind !== 'sse') {
            const status = f.kind === 'terminal' ? f.payload.status : undefined;
            seen.push({ epoch: ep, kind: f.kind, ...(status ? { status } : {}) });
            if (f.kind === 'terminal') done.resolve();
            return;
          }
          for (const item of f.payload.items) {
            seen.push({ epoch: ep, kind: 'sse', event: item.event, data: item.data });
            if (stopOnReset && item.event === SseResponseEventEnum.streamReset) {
              done.resolve();
              void ref?.unsubscribe();
            }
          }
        }
      });
      return { sub, epochs, seen, gap, onError, done };
    };

    try {
      // 1. E2 dirty streamReset + E3 present while subscribed at E1: steps E1->E2 and delivers E2 streamReset
      const runDirty = 'run-pure-append-dirty-e2';
      await writeEpoch(runDirty, 1, 'E1-partial');
      store.streams.set(`${runDirty}:2`, [
        started('201-0', 2),
        sse('202-0', 1, SseResponseEventEnum.streamReset, { epoch: 2, reason: 'stall' })
      ]);
      store.streams.set(`${runDirty}:3`, [
        started('301-0', 3),
        sse('302-0', 1, SseResponseEventEnum.answer, {
          choices: [{ delta: { content: 'E3-clean' } }]
        }),
        term('303-0', 2, { status: 'completed' })
      ]);
      const dirty = await subscribePure(runDirty, 1, true);
      await dirty.done.promise;
      await dirty.sub.unsubscribe();
      expect(dirty.seen).toContainEqual(
        expect.objectContaining({ epoch: 2, kind: 'sse', event: SseResponseEventEnum.streamReset })
      );
      expect(dirty.seen.some((o) => o.epoch === 3)).toBe(false);

      // 2. Live E3 doorbell while on E1 with started-only E2: steps E1->E2->E3 and delivers E3 answer + terminal
      const runSeq = 'run-pure-append-seq-doorbell';
      await writeEpoch(runSeq, 1, 'E1-text');
      const seq = await subscribePure(runSeq, 1);
      store.streams.set(`${runSeq}:2`, [started('401-0', 20)]);
      await writeEpoch(runSeq, 3, 'E3-tail', true);
      await seq.done.promise;
      await seq.sub.unsubscribe();
      expect(seq.gap).not.toHaveBeenCalled();
      expect(seq.epochs).toEqual([1, 2, 3]);
      expect(
        seq.seen.some((s) => s.data?.includes('E1-text')) &&
          seq.seen.some((s) => s.data?.includes('E3-tail'))
      ).toBe(true);

      // 3. E2 confirmed empty/expired while E3 has entries -> triggers onGap immediately
      const runGap = 'run-pure-append-missing-e2';
      store.streams.set(`${runGap}:1`, [started('501-0', 1)]);
      store.streams.set(`${runGap}:3`, [
        started('502-0', 3),
        term('503-0', 1, { status: 'completed' })
      ]);
      const missing = await subscribePure(runGap, 1);
      await missing.sub.unsubscribe();
      expect(missing.gap).toHaveBeenCalledTimes(1);
      expect(missing.seen.some((f) => f.kind === 'terminal')).toBe(false);

      // 4. Transient Redis read error on E2 probe does NOT trigger onGap and retries on next fallback tick
      const runRetry = 'run-pure-append-transient-err';
      store.streams.set(`${runRetry}:1`, [started('601-0', 1)]);
      const retry = await subscribePure(runRetry, 1);
      let failedE2Once = false;
      const origRange = store.rangeEntries.getMockImplementation()!;
      store.rangeEntries.mockImplementation(async (args) => {
        if (args.runId === runRetry && args.epoch === 2 && !failedE2Once) {
          failedE2Once = true;
          throw new Error('Redis ETIMEDOUT transient');
        }
        return origRange(args);
      });
      store.streams.set(`${runRetry}:2`, [started('602-0', 2)]);
      await writeEpoch(runRetry, 3, undefined, true);
      await retry.done.promise;
      expect([failedE2Once, retry.gap.mock.calls.length, retry.sub.getEpoch?.()]).toEqual([
        true,
        0,
        3
      ]);
      store.rangeEntries.mockImplementation(origRange);
      await retry.sub.unsubscribe();

      // 5. E4 fused -> drains E4 and advances sequentially to E5 terminal
      const runE4E5 = 'run-pure-append-e4-e5';
      store.streams.set(`${runE4E5}:4`, [started('701-0', 4)]);
      const e4e5 = await subscribePure(runE4E5, 4);
      store.streams.set(`${runE4E5}:5`, [
        term('702-0', 0, { status: 'error', error: { message: 'pure-append-e5-fused' } })
      ]);
      await e4e5.done.promise;
      expect([
        e4e5.gap.mock.calls.length,
        e4e5.sub.getEpoch?.(),
        e4e5.seen.filter((s) => s.kind === 'terminal').length
      ]).toEqual([0, 5, 1]);
      await e4e5.sub.unsubscribe();

      // 6. E1 (A + error) with E2 (B + ok) & E3 present: transient probe error holds E1 error without busy-loop, then promotes to E2
      const seedE1Err = (id: string, msg: string) =>
        store.streams.set(`${id}:1`, [
          started('801-0', 1),
          sse('802-0', 1, SseResponseEventEnum.answer, { choices: [{ delta: { content: 'A' } }] }),
          term('803-0', 2, { status: 'error', error: { message: msg } })
        ]);
      const runHold = 'run-pure-append-err-term-probe-retry';
      seedE1Err(runHold, 'stale-e1-err');
      await writeEpoch(runHold, 2, 'B', true);
      await writeEpoch(runHold, 3, 'C', true);
      let probes = 0;
      store.rangeEntries.mockImplementation(async (a) => {
        if (a.runId === runHold && a.epoch === 2 && ++probes === 1) throw new Error('probe err');
        return origRange(a);
      });
      const hold = await subscribePure(runHold, 1);
      const hasTxt = (txt: string) => hold.seen.some((x) => x.data?.includes(txt));
      expect([probes, hasTxt('"A"'), hold.seen.some((s) => s.kind === 'terminal')]).toEqual([
        1,
        true,
        false
      ]);
      await hold.done.promise;
      expect([
        hold.gap.mock.calls.length,
        hold.onError.mock.calls.length,
        hold.sub.getEpoch?.(),
        hasTxt('"B"'),
        hasTxt('"C"'),
        hold.seen.filter((s) => s.kind === 'terminal')
      ]).toEqual([0, 0, 2, true, false, [{ epoch: 2, kind: 'terminal', status: 'completed' }]]);
      store.rangeEntries.mockImplementation(origRange);
      await hold.sub.unsubscribe();

      // 7. Permanent probe failure past bound detaches via onError (pure-append) or onZombieTimeout (reset-capable) without E1 error
      for (const isReset of [false, true]) {
        const runPerm = `run-probe-perm-fail-${isReset}`;
        seedE1Err(runPerm, 'unconfirmed-e1-err');
        const permErr = new Error(`Redis down (${isReset})`);
        let permProbes = 0;
        store.rangeEntries.mockImplementation(async (a) => {
          if (a.runId === runPerm && a.epoch > 1) {
            permProbes += 1;
            throw permErr;
          }
          return origRange(a);
        });
        const detached = Promise.withResolvers<void>();
        const frames: ParsedWorkflowStreamEntry[] = [];
        const onErr = vi.fn(() => detached.resolve());
        const onZombie = vi.fn(() => detached.resolve());
        const sub = await mux.subscribe({
          runId: runPerm,
          epoch: 1,
          supportsStreamReset: isReset,
          onFrame: (f) => void frames.push(f),
          onError: onErr,
          ...(isReset ? { onZombieTimeout: onZombie } : {})
        });
        await detached.promise;
        expect([
          frames.some((f) => f.kind === 'terminal'),
          frames.some((f) => f.kind === 'sse')
        ]).toEqual([false, true]);
        expect(
          isReset
            ? [onZombie.mock.calls.length, onErr.mock.calls.length]
            : [onErr.mock.lastCall, permProbes]
        ).toEqual(
          isReset ? [1, 0] : [[permErr], WORKFLOW_STREAM_MAX_TERMINAL_ERROR_PROBE_RETRIES + 1]
        );
        store.rangeEntries.mockImplementation(origRange);
        await sub.unsubscribe();
      }
    } finally {
      await mux.close();
    }
  });

  it('probes unconfirmed live error terminals without blocking peers and bounds doorbell storms', async () => {
    vi.useFakeTimers();
    type E = ParsedWorkflowStreamEntry;
    const store = createInMemoryStore();
    const mux = new WorkflowStreamMux({ store });
    const origRange = store.rangeEntries.getMockImplementation()!;
    const range = (fn: typeof origRange) => store.rangeEntries.mockImplementation(fn);
    const ok = { status: 'completed' as const };
    const errOf = (message: string) => ({ status: 'error' as const, error: { message } });
    const sse = (data: string) => ({ items: [{ event: SseResponseEventEnum.answer, data }] });
    let seqId = 1;
    const push = (k: string, ...items: string[]) => {
      const list = store.streams.get(k) ?? [];
      for (const x of items) {
        const [id, seq] = [`${seqId++}-0`, list.length];
        if (x === 'start') list.push({ id, kind: 'started', seq, payload: { startedAt: 1 } });
        else if (x === 'ok') list.push({ id, kind: 'terminal', seq, payload: ok });
        else if (x[0] === '!') list.push({ id, kind: 'terminal', seq, payload: errOf(x.slice(1)) });
        else list.push({ id, kind: 'sse', seq, payload: sse(x) });
      }
      store.streams.set(k, list);
    };
    const subTo = async (runId: string, opts?: Partial<WorkflowStreamSubscribeOptions>) => {
      const fs: E[] = [];
      const onFrame = (f: E) => void fs.push(f);
      return { sub: await mux.subscribe({ runId, epoch: 1, onFrame, ...opts }), fs };
    };
    const terms = (fs: E[]) => fs.filter((f) => f.kind === 'terminal').map((f) => f.payload);
    const reads = store.readStreamsNonBlocking.mock.calls;
    const xreads = (id: string) =>
      reads.filter(([a]) => a.streams.some((s) => s.runId === id && s.epoch === 1)).length;

    try {
      // 1. Live E1 error via XREAD while E2 probe is delayed 5ms + fails transiently -> promotes to E2
      for (const isReset of [false, true]) {
        const id = `live-drop-${isReset}`;
        push(`${id}:1`, 'start', 'A');
        let [catchups, e2Fails] = [0, 0];
        const onCatchupComplete = () => void ++catchups;
        const { sub, fs } = await subTo(id, { supportsStreamReset: isReset, onCatchupComplete });
        expect([catchups, fs.length]).toEqual([1, 2]);
        push(`${id}:1`, '!stale-e1');
        push(`${id}:2`, 'start', 'B', 'ok');
        range(async (a) => {
          if (a.runId !== id || a.epoch <= 1) return origRange(a);
          if (!xreads(id)) await new Promise<void>((r) => setTimeout(r, 5));
          if (e2Fails < 2) throw (a.epoch === 2 && ++e2Fails, new Error('transient-e2'));
          return origRange(a);
        });
        await vi.advanceTimersByTimeAsync(2_100);
        const sseTxt = fs.filter((f) => f.kind === 'sse').map((f) => f.payload.items[0]?.data);
        const got = [xreads(id) > 0, catchups, sub.getEpoch?.(), sseTxt, terms(fs)];
        expect(got).toEqual([true, 1, 2, ['A', 'B'], [ok]]);
        range(origRange);
        await sub.unsubscribe();
      }
      // 2. Control: no E2 -> live subscriber confirms none and delivers E1 error once
      push('live-err:1', 'start', 'A');
      const liveErr = await subTo('live-err', { supportsStreamReset: false });
      push('live-err:1', '!real-e1');
      await vi.advanceTimersByTimeAsync(1_100);
      expect(terms(liveErr.fs)).toEqual([errOf('real-e1')]);
      await liveErr.sub.unsubscribe();
      // 3. Control: dual-subscriber peer liveness; lone retrying bucket skips wasted XREAD on reconnect & ticks
      push('peer:1', 'start');
      const p2 = await subTo('peer', { supportsStreamReset: true });
      push('peer:1', 'A', '!peer-e1');
      push('peer:3', 'start', 'E3', 'ok');
      range(async (a) =>
        a.runId === 'peer' && a.epoch === 2 ? Promise.reject(new Error('e2')) : origRange(a)
      );
      const p1 = await subTo('peer', { supportsStreamReset: false, onError: vi.fn() });
      await vi.advanceTimersByTimeAsync(1_050);
      const peerRes = [xreads('peer'), p2.sub.getEpoch?.(), terms(p2.fs), terms(p1.fs).length];
      expect(peerRes).toEqual([1, 3, [ok], 0]);
      store.triggerReconnect();
      await vi.advanceTimersByTimeAsync(2_100);
      expect(xreads('peer')).toBe(1);
      await Promise.all([p1.sub.unsubscribe(), p2.sub.unsubscribe()]);
      // 4. Continuous 100ms E2 doorbells (incl. in-flight 1st-probe race) stay bounded at 6 probes (~5s)
      const maxProbes = WORKFLOW_STREAM_MAX_TERMINAL_ERROR_PROBE_RETRIES + 1;
      for (const isReset of [false, true]) {
        const id = `storm-${isReset}`;
        push(`${id}:1`, 'start', 'A', '!storm-e1');
        let e2Probes = 0;
        range(async (a) => {
          if (a.runId !== id || a.epoch <= 1) return origRange(a);
          if (a.epoch === 2 && ++e2Probes === 1) store.emitDoorbell(id, 2, 0);
          throw new Error('redis-down');
        });
        const [onError, onZombie] = [vi.fn(), vi.fn()];
        const extra = isReset ? { onZombieTimeout: onZombie } : {};
        const storm = await subTo(id, { supportsStreamReset: isReset, onError, ...extra });
        for (let i = 1; i <= 60; i++) {
          await vi.advanceTimersByTimeAsync(100);
          store.emitDoorbell(id, 2, i);
        }
        const [z, e] = [onZombie.mock.calls.length, onError.mock.calls.length];
        const [ez, ee] = isReset ? [1, 0] : [0, 1];
        expect([e2Probes, terms(storm.fs).length, z, e]).toEqual([maxProbes, 0, ez, ee]);
        await storm.sub.unsubscribe();
      }
      // 5. Paused across 30s Redis TTL (31s < 65s idle): buffers error/ok terminals (live, catchup mid-batch & tail), handles re-pause, doorbells, async mid-probe pause/retry & backpressure
      const sseTxt = (fs: E[]) =>
        fs.filter((f) => f.kind === 'sse').map((f) => f.payload.items[0]?.data);
      const e1Ranges = (id: string) =>
        store.rangeEntries.mock.calls.filter(([a]) => a.runId === id && a.epoch === 1).length;
      const runPaused = async (cfg: {
        id: string;
        tail: string[];
        waitMs: number;
        isReset?: boolean;
        m?: WorkflowStreamMux;
        pauseAt?: string[];
        seedAll?: boolean;
      }) => {
        const pauseSet = new Set(cfg.pauseAt ?? ['A']);
        push(`${cfg.id}:1`, 'start', ...(cfg.seedAll ? ['A', ...cfg.tail] : []));
        const fs: E[] = [];
        const [onOverflow, onZombie, onError, onGap, onCatchup] = [
          vi.fn(),
          vi.fn(),
          vi.fn(),
          vi.fn(),
          vi.fn()
        ];
        const sub = await (cfg.m ?? mux).subscribe({
          runId: cfg.id,
          epoch: 1,
          supportsStreamReset: cfg.isReset ?? false,
          onFrame: (f) => {
            fs.push(f);
            return f.kind === 'sse' && pauseSet.has(f.payload.items[0]?.data ?? '')
              ? false
              : undefined;
          },
          onOverflow,
          onZombieTimeout: onZombie,
          onError,
          onGap,
          onCatchupComplete: onCatchup
        });
        if (!cfg.seedAll) {
          push(`${cfg.id}:1`, 'A', ...cfg.tail);
          store.emitDoorbell(cfg.id, 1, cfg.tail.length + 1);
          await vi.advanceTimersByTimeAsync(10);
        }
        if (cfg.waitMs > 30_000) store.streams.delete(`${cfg.id}:1`);
        if (cfg.waitMs > 0) await vi.advanceTimersByTimeAsync(cfg.waitMs);
        return { sub, fs, onOverflow, onZombie, onError, onGap, onCatchup };
      };
      for (const isReset of [false, true]) {
        // 5a. Live pause across 31s TTL + re-pause on A2 drain: 1st resume drains A2 only, 2nd resolves buffered E1 error
        const id = `pause-ttl-${isReset}`;
        const h = await runPaused({
          id,
          tail: ['A2', '!ttl-e1'],
          waitMs: 31_000,
          isReset,
          pauseAt: ['A', 'A2']
        });
        const rangesBefore = e1Ranges(id);
        expect([terms(h.fs).length, h.onOverflow.mock.calls.length]).toEqual([0, 0]);
        h.sub.resume();
        await vi.advanceTimersByTimeAsync(10);
        expect([sseTxt(h.fs), terms(h.fs).length]).toEqual([['A', 'A2'], 0]);
        h.sub.resume();
        await vi.advanceTimersByTimeAsync(10);
        expect([sseTxt(h.fs), terms(h.fs), e1Ranges(id) - rangesBefore]).toEqual([
          ['A', 'A2'],
          [errOf('ttl-e1')],
          0
        ]);
        expect([h.onZombie.mock.calls.length, h.onError.mock.calls.length]).toEqual([0, 0]);
        await h.sub.unsubscribe();

        // 5b. E2 appears before resume -> clears buffered E1 error, promotes to E2
        const pid = `pause-promote-${isReset}`;
        const p = await runPaused({ id: pid, tail: ['A2', '!stale-e1'], waitMs: 31_000, isReset });
        push(`${pid}:2`, 'start', 'B', 'ok');
        p.sub.resume();
        await vi.advanceTimersByTimeAsync(10);
        expect([p.sub.getEpoch?.(), sseTxt(p.fs), terms(p.fs)]).toEqual([
          2,
          ['A', 'A2', 'B'],
          [ok]
        ]);
        await p.sub.unsubscribe();
      }
      // 5c. Catchup mid-batch & tail pause across 31s TTL (error & ok terminals + onCatchupComplete) + short pause control
      for (const [id, tail, waitMs, seedAll, exp] of [
        ['pause-short', '!short-e1', 5_000, false, errOf('short-e1')],
        ['pause-ok', 'ok', 31_000, false, ok],
        ['catchup-err', '!cu-e1', 31_000, true, errOf('cu-e1')],
        ['catchup-ok', 'ok', 31_000, true, ok]
      ] as const) {
        const h = await runPaused({ id, tail: [tail], waitMs, seedAll });
        const before = e1Ranges(id);
        h.sub.resume();
        await vi.advanceTimersByTimeAsync(10);
        expect([terms(h.fs), e1Ranges(id) - before, h.onZombie.mock.calls.length]).toEqual([
          [exp],
          0,
          0
        ]);
        if (seedAll) expect(h.onCatchup).toHaveBeenCalledWith({ reachedTerminal: true });
        await h.sub.unsubscribe();
      }
      // 5d. Catchup tail pause (paused on A before !tail arrives via XREAD) + E2 doorbells while paused (missing E2 -> onGap; expired E2 -> E1 error)
      const tailId = 'catchup-tail';
      const tailH = await runPaused({ id: tailId, tail: [], waitMs: 0, seedAll: true });
      push(`${tailId}:1`, '!tail-e1');
      store.emitDoorbell(tailId, 1, 2);
      await vi.advanceTimersByTimeAsync(10);
      store.streams.delete(`${tailId}:1`);
      await vi.advanceTimersByTimeAsync(31_000);
      const tailBefore = e1Ranges(tailId);
      tailH.sub.resume();
      await vi.advanceTimersByTimeAsync(10);
      expect([terms(tailH.fs), e1Ranges(tailId) - tailBefore]).toEqual([[errOf('tail-e1')], 0]);
      expect(tailH.onCatchup).toHaveBeenCalledWith({ reachedTerminal: true });
      await tailH.sub.unsubscribe();

      for (const [id, hasE3] of [
        ['doorbell-gap', true],
        ['doorbell-expired-e2', false]
      ] as const) {
        const h = await runPaused({ id, tail: ['!db-e1'], waitMs: 31_000 });
        if (hasE3) push(`${id}:3`, 'start', 'C', 'ok');
        store.emitDoorbell(id, 2, 0);
        h.sub.resume();
        await vi.advanceTimersByTimeAsync(10);
        expect([h.onGap.mock.calls.length, terms(h.fs)]).toEqual(
          hasE3 ? [1, []] : [0, [errOf('db-e1')]]
        );
        await h.sub.unsubscribe();
      }
      // 5e. Pause during async await probeNextEpoch + transient probe retry across 31s E1 TTL expiry
      const midId = 'mid-probe-pause';
      push(`${midId}:1`, 'start', '!mid-e1');
      let midProbes = 0;
      let midHandle: { pause: () => void; resume: () => void } | undefined;
      const gate = Promise.withResolvers<void>();
      range(async (a) => {
        if (a.runId !== midId || a.epoch <= 1) return origRange(a);
        if (a.epoch !== 2) return [];
        if (++midProbes === 1) {
          midHandle?.pause();
          await gate.promise;
          return [];
        }
        if (midProbes === 2) throw new Error('transient-after-ttl');
        return [];
      });
      const midFs: E[] = [];
      const midSubP = mux.subscribe({
        runId: midId,
        epoch: 1,
        supportsStreamReset: false,
        onSubscription: (s) => {
          midHandle = s;
        },
        onFrame: (f) => void midFs.push(f)
      });
      await Promise.resolve();
      gate.resolve();
      const midSub = await midSubP;
      store.streams.delete(`${midId}:1`);
      const midBefore = e1Ranges(midId);
      await vi.advanceTimersByTimeAsync(31_000);
      expect(terms(midFs).length).toBe(0);
      midSub.resume();
      await vi.advanceTimersByTimeAsync(1_100);
      expect([midProbes, terms(midFs), e1Ranges(midId) - midBefore]).toEqual([
        3,
        [errOf('mid-e1')],
        0
      ]);
      range(origRange);
      await midSub.unsubscribe();
      // 5f. CE 3: zombie check paused on lease/probe while E2 promotes -> never fires; real E1 passes { epoch: 1 }
      const [tick, noLease] = [(ms = 10) => vi.advanceTimersByTimeAsync(ms), async () => false];
      for (const mode of ['lease', 'probe', 'real'] as const) {
        const [id, onZombieTimeout, supportsStreamReset] = [`z-${mode}`, vi.fn(), mode !== 'probe'];
        push(`${id}:1`, 'start');
        const [hit, g] = [Promise.withResolvers<void>(), Promise.withResolvers<boolean>()];
        let [arm, n] = [false, 0];
        const onP: typeof origRange = async (a) => {
          if (!arm || a.runId !== id || a.epoch !== 2) return origRange(a);
          if (++n >= 2) {
            arm = false;
            hit.resolve();
          }
          await g.promise;
          return [];
        };
        if (mode === 'probe') range(onP);
        const checkLeaseAlive = mode === 'lease' ? () => (hit.resolve(), g.promise) : noLease;
        const o = { supportsStreamReset, idleTimeoutMs: 2_000, checkLeaseAlive, onZombieTimeout };
        const { sub, fs } = await subTo(id, o);
        arm = mode === 'probe';
        await tick(2_100);
        if (mode !== 'real') {
          await hit.promise;
          const emit = store.emitDoorbell;
          const e2 = (s: number, x: string) => (push(`${id}:2`, x), emit(id, 2, s), tick());
          await e2(0, 'start');
          g.resolve(false);
          await tick();
          await e2(1, 'ok');
        }
        const expZ = mode === 'real' ? [[[{ epoch: 1 }]], 1, []] : [[], 2, [ok]];
        expect([onZombieTimeout.mock.calls, sub.getEpoch?.(), terms(fs)]).toEqual(expZ);
        range(origRange);
        await sub.unsubscribe();
      }
      // 5g. CE 4 + onReconnect guard: evicted pure-append E2 -> onGap (immediate & later tick); in-flight reconnect -> no onGap
      for (const mode of ['immediate', 'later', 'reconnect'] as const) {
        const [id, onGap, isRec] = [`ev-${mode}`, vi.fn(), mode === 'reconnect'];
        const [hit, g] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
        for (const e of [1, 2]) push(`${id}:${e}`, 'start');
        if (mode !== 'later') push(`${id}:3`, 'start', 'ok');
        let n = 0;
        range(async (a) => {
          if (a.runId !== id || a.epoch !== 2) return origRange(a);
          if (isRec && ++n === 2) {
            hit.resolve();
            await g.promise;
          }
          const res = await origRange(a);
          if (!isRec && ++n === 1) store.streams.delete(`${id}:2`);
          return res;
        });
        const subP = subTo(id, { supportsStreamReset: false, onGap });
        if (isRec) {
          await hit.promise;
          store.triggerReconnect();
          await tick(0);
          expect(onGap).not.toHaveBeenCalled();
          g.resolve();
        }
        const { sub, fs } = await subP;
        if (mode === 'later') {
          expect([sub.getEpoch?.(), onGap.mock.calls.length]).toEqual([2, 0]);
          push(`${id}:3`, 'start', 'ok');
          await tick(1_100);
        }
        const c = onGap.mock.calls;
        const exp = isRec ? [0, 3, 1, undefined] : [1, 2, 0, { expectedSeq: 0, actualSeq: -1 }];
        expect([c.length, sub.getEpoch?.(), terms(fs).length, c[0]?.[0]]).toEqual(exp);
        range(origRange);
        await sub.unsubscribe();
      }
      // 5h. Concurrent XREAD advancing shared bucket cursor during async probeNextEpoch still delivers current-epoch tail/terminal
      for (const isReset of [false, true]) {
        for (const hasE3 of [false, true]) {
          const id = `probe-race-${isReset}-${hasE3}`;
          push(`${id}:2`, 'start');
          const [hit, gate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
          let armed = true;
          range(async (a) => {
            if (armed && a.runId === id && a.epoch === 3) {
              armed = false;
              hit.resolve();
              await gate.promise;
            }
            return origRange(a);
          });
          const subP = subTo(id, { epoch: 2, supportsStreamReset: isReset });
          await hit.promise;
          push(`${id}:2`, 'E2-TAIL', ...(hasE3 ? [] : ['ok']));
          store.emitDoorbell(id, 2, hasE3 ? 1 : 2);
          await tick(10);
          expect(reads.some(([a]) => a.streams.some((s) => s.runId === id && s.epoch === 2))).toBe(
            true
          );
          if (hasE3) push(`${id}:3`, 'start', 'E3-OK', 'ok');
          gate.resolve();
          const { sub, fs } = await subP;
          const expTxt = hasE3 ? ['E2-TAIL', 'E3-OK'] : ['E2-TAIL'];
          expect([sub.getEpoch?.(), sseTxt(fs), terms(fs)]).toEqual([hasE3 ? 3 : 2, expTxt, [ok]]);
          range(origRange);
          await sub.unsubscribe();
        }
      }
      // 5i. Backpressure byte & frame bounds account for pendingErrorTerminal
      for (const [id, opts] of [
        ['bp-bytes', { maxQueuedBytes: 300 }],
        ['bp-frames', { maxQueuedFrames: 1 }]
      ] as const) {
        const bm = new WorkflowStreamMux({ store, ...opts });
        try {
          const h = await runPaused({ m: bm, id, tail: ['A2', '!bp-e1'], waitMs: 0 });
          expect([h.onOverflow.mock.calls.length, terms(h.fs).length]).toEqual([1, 0]);
          await h.sub.unsubscribe();
        } finally {
          await bm.close();
        }
      }
    } finally {
      range(origRange);
      await mux.close();
      vi.useRealTimers();
    }
  });

  it('extracts approved partial reasoning and answer text from stream entries for hard-crash redline preservation', () => {
    const entries: ParsedWorkflowStreamEntry[] = [
      { id: '1-0', kind: 'started', seq: 0, payload: { startedAt: 1 } },
      {
        id: '2-0',
        kind: 'sse',
        seq: 1,
        payload: {
          items: [
            {
              event: SseResponseEventEnum.flowNodeStatus,
              data: JSON.stringify({ status: 'running', name: 'Chat' })
            },
            {
              event: SseResponseEventEnum.answer,
              data: JSON.stringify({ choices: [{ delta: { reasoning_content: '先思考' } }] })
            },
            {
              event: SseResponseEventEnum.answer,
              data: JSON.stringify({ choices: [{ delta: { content: '已过审前50字' } }] })
            },
            {
              event: SseResponseEventEnum.answer,
              data: JSON.stringify({ choices: [{ delta: { content: '补充片段' } }] })
            }
          ]
        }
      }
    ];

    expect(extractPartialAssistantResponsesFromStreamEntries(entries)).toEqual([
      {
        reasoning: { content: '先思考' },
        text: { content: '已过审前50字补充片段' }
      }
    ]);
  });
});
