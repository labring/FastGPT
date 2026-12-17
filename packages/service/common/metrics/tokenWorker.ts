import { getMeter } from '@fastgpt-sdk/otel/metrics';
import type { WorkerPoolEvent } from '../../worker/utils';
import {
  tokenCountSources,
  type CountGptMessagesTokensWorkerResult,
  type TokenCountSource
} from '../../worker/countGptMessagesTokens/protocol';
import { getLogger, LogCategories } from '../logger';

const meterName = 'fastgpt.token.worker';
const allowedSources: ReadonlySet<string> = new Set(tokenCountSources);
const metricSource = (source: string) => (allowedSources.has(source) ? source : 'other');
const durationOptions = {
  unit: 'ms',
  // 短任务常低于 1ms，保留亚毫秒分辨率，同时覆盖默认的 60s 执行超时。
  advice: {
    explicitBucketBoundaries: [
      0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 5000, 15000, 60000
    ]
  }
};

const createInstruments = (meter: ReturnType<typeof getMeter>) => ({
  meter,
  workers: meter.createCounter('fastgpt.token.worker.created'),
  tasks: meter.createCounter('fastgpt.token.worker.tasks'),
  queue: meter.createHistogram('fastgpt.token.worker.queue.duration', durationOptions),
  execution: meter.createHistogram('fastgpt.token.worker.execution.duration', durationOptions),
  bytes: meter.createHistogram('fastgpt.token.worker.input.size', {
    unit: 'By',
    advice: {
      explicitBucketBoundaries: [0, 128, 512, 1024, 4096, 16384, 65536, 262144, 1048576, 4194304]
    }
  }),
  items: meter.createHistogram('fastgpt.token.worker.batch.size', {
    advice: { explicitBucketBoundaries: [0, 1, 2, 5, 10, 20, 50, 100, 200, 500] }
  }),
  documents: meter.createCounter('fastgpt.token.rerank.documents')
});

let instruments: ReturnType<typeof createInstruments> | undefined;

/** 启动时可能先拿到 no-op meter，OTel 初始化后重新绑定。上报失败不影响业务结果。 */
const record = (write: (metrics: ReturnType<typeof createInstruments>) => void) => {
  try {
    const meter = getMeter(meterName);
    if (instruments?.meter !== meter) instruments = createInstruments(meter);
    write(instruments);
  } catch (error) {
    getLogger(LogCategories.INFRA.WORKER).warn('Token worker metrics failed', { error });
  }
};

/** 按实际派发的任务统计，按来源聚合耗时，失败路径也只记录一次。 */
export const observeTokenWorker = (event: WorkerPoolEvent) =>
  record((metrics) => {
    if (event.type === 'created') {
      metrics.workers.add(1, { kind: event.replacement ? 'replacement' : 'initial' });
      return;
    }
    const source = metricSource(event.taskType);
    metrics.tasks.add(1, { source, outcome: event.outcome });
    metrics.queue.record(event.queueDurationMs, { source });
    metrics.execution.record(event.executionDurationMs, { source, first_task: event.firstTask });
  });

/** 成功任务的实际分词字节数和文本/消息条数，不采集原文或媒体数据。 */
export const recordTokenWorkerInput = ({
  source,
  engine,
  inputBytes,
  items
}: Pick<CountGptMessagesTokensWorkerResult, 'engine' | 'inputBytes'> & {
  source: TokenCountSource;
  items: number;
}) =>
  record((metrics) => {
    const attributes = { source: metricSource(source), engine };
    metrics.bytes.record(inputBytes, attributes);
    metrics.items.record(items, attributes);
  });

/** 即使整批都跳过分词，也能统计重排的字节上界命中率。 */
export const recordRerankDocumentCounts = (skipped: number, counted: number) =>
  record(({ documents }) => {
    if (skipped) documents.add(skipped, { decision: 'byte_bound' });
    if (counted) documents.add(counted, { decision: 'tokenize' });
  });
