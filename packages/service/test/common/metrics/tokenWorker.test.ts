import { describe, expect, it, vi } from 'vitest';

const { getMeter, add, record } = vi.hoisted(() => {
  const add = vi.fn();
  const record = vi.fn();
  const meter = {
    createCounter: (name: string) => ({ add: add.bind(null, name) }),
    createHistogram: (name: string) => ({ record: record.bind(null, name) })
  };
  return { getMeter: vi.fn(() => meter), add, record };
});
vi.mock('@fastgpt-sdk/otel/metrics', () => ({ getMeter }));

import {
  observeTokenWorker,
  recordRerankDocumentCounts,
  recordTokenWorkerInput
} from '@fastgpt/service/common/metrics/tokenWorker';

describe('Token worker 指标', () => {
  it('按来源拆分等待与执行，分别记录首个任务、实际分词负载和重排预判', () => {
    const source = 'rerank_document';
    const engine = 'wasm';
    observeTokenWorker({ type: 'created', replacement: true });
    observeTokenWorker({
      type: 'finished',
      taskType: source,
      queueDurationMs: 1.3,
      executionDurationMs: 0.15,
      firstTask: true,
      outcome: 'success'
    });
    recordTokenWorkerInput({ source, engine, inputBytes: 1500, items: 3 });
    recordRerankDocumentCounts(97, 3);
    expect(add.mock.calls).toEqual([
      ['fastgpt.token.worker.created', 1, { kind: 'replacement' }],
      ['fastgpt.token.worker.tasks', 1, { source, outcome: 'success' }],
      ['fastgpt.token.rerank.documents', 97, { decision: 'byte_bound' }],
      ['fastgpt.token.rerank.documents', 3, { decision: 'tokenize' }]
    ]);
    expect(record.mock.calls).toEqual([
      ['fastgpt.token.worker.queue.duration', 1.3, { source }],
      ['fastgpt.token.worker.execution.duration', 0.15, { source, first_task: true }],
      ['fastgpt.token.worker.input.size', 1500, { source, engine }],
      ['fastgpt.token.worker.batch.size', 3, { source, engine }]
    ]);
  });

  it('异常来源归入 other，观测组件故障不影响业务', () => {
    observeTokenWorker({
      type: 'finished',
      taskType: 'unknown/private-id',
      queueDurationMs: 10,
      executionDurationMs: 0,
      firstTask: false,
      outcome: 'queue_timeout'
    });
    expect(add).toHaveBeenLastCalledWith('fastgpt.token.worker.tasks', 1, {
      source: 'other',
      outcome: 'queue_timeout'
    });
    getMeter.mockImplementationOnce(() => {
      throw new Error('Meter unavailable');
    });
    expect(() => recordRerankDocumentCounts(1, 0)).not.toThrow();
  });
});
