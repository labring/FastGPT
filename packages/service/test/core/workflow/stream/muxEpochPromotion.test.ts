import { describe, expect, it, vi } from 'vitest';
import type {
  ParsedWorkflowStreamEntry,
  WorkflowNotifyDoorbell,
  WorkflowStreamFrame
} from '@fastgpt/dal/redis/workflow/stream';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { WorkflowStreamMux } from '@fastgpt/service/core/workflow/stream/mux';
import {
  extractPartialAssistantResponsesFromStreamEntries,
  WorkflowStreamWriter
} from '@fastgpt/service/core/workflow/stream/writer';

const createInMemoryStore = () => {
  const streams = new Map<string, ParsedWorkflowStreamEntry[]>();
  const subscribedRuns = new Set<string>();
  let doorbellHandler: ((d: WorkflowNotifyDoorbell) => Promise<void> | void) | undefined;
  let nextStreamSeq = 1;
  const keyOf = (runId: string, epoch: number) => `${runId}:${epoch}`;

  return {
    streams,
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
          })
        };
      }
    )
  };
};

describe('WorkflowStreamWriter visible-stream gate ordering & WorkflowStreamMux epoch promotion', () => {
  it('invokes onBeforeFirstVisibleStreamWrite strictly before appendFrameAndNotify for visible frames only', async () => {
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
      onBeforeFirstVisibleStreamWrite: beforeVisible
    });

    await writer.emitStarted();
    writer.writeSse({
      event: SseResponseEventEnum.flowNodeStatus,
      data: JSON.stringify({ status: 'running', name: 'Dataset Search' })
    });
    await writer.fence();

    expect(beforeVisible).not.toHaveBeenCalled();
    expect(writer.hasEmittedVisibleStream()).toBe(false);

    // 新建 writer 写可见回答增量：必须先完成 markVisibleGate，再向 Redis 写入流帧。
    order.length = 0;
    const writer2 = new WorkflowStreamWriter({
      runId: 'run-vis-2',
      epoch: 1,
      store,
      batchIntervalMs: 0,
      onBeforeFirstVisibleStreamWrite: beforeVisible
    });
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

    expect(beforeVisible).toHaveBeenCalledTimes(1);
    expect(writer2.hasEmittedVisibleStream()).toBe(true);
    expect(order[0]).toBe('markVisibleGate');
    expect(order[1]).toBe('appendFrameAndNotify');
  });

  it('promotes active WorkflowStreamMux subscriber seamlessly from epoch 1 to epoch 2 without duplicate catchupComplete', async () => {
    const store = createInMemoryStore();
    const mux = new WorkflowStreamMux({
      store,
      coalesceReadMs: 1,
      fallbackPollIntervalMs: 60_000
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

    const sub = await mux.subscribe({
      runId: 'run-promote-1',
      epoch: 1,
      onCatchupComplete: () => {
        catchupCompleteCount += 1;
      },
      onFrame: (frame) => {
        frames.push(frame);
        if (frame.kind === 'terminal') {
          resolveTerminal();
        }
      }
    });

    expect(catchupCompleteCount).toBe(1);
    expect(frames.map((f) => f.kind)).toEqual(['started']);

    // epoch 1 交接后不再写终止帧，epoch 2 接力写出 started + answer + terminal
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
    await terminalPromise;

    expect(catchupCompleteCount).toBe(1);
    expect(frames.map((f) => f.kind)).toEqual(['started', 'started', 'sse', 'terminal']);
    const sseFrame = frames[2];
    expect(sseFrame.kind).toBe('sse');
    if (sseFrame.kind === 'sse') {
      expect(sseFrame.payload.items[0]?.data).toContain('来自 epoch 2 的完整回答');
    }

    await sub.unsubscribe();
    await mux.close();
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
