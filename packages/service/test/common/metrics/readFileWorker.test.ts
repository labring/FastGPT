import { afterEach, describe, expect, it, vi } from 'vitest';
import { withReadFileMetrics } from '@fastgpt/service/common/metrics/readFileWorker';

const { add, record } = vi.hoisted(() => ({ add: vi.fn(), record: vi.fn() }));
vi.mock('@fastgpt-sdk/otel/metrics', () => ({
  getMeter: () => ({
    createCounter: (name: string) => ({ add: add.bind(null, name) }),
    createHistogram: (name: string) => ({ record: record.bind(null, name) })
  })
}));

const finished = {
  type: 'finished',
  taskType: 'unknown',
  queueDurationMs: 3,
  executionDurationMs: 100,
  firstTask: true,
  outcome: 'success'
} as const;

describe('文件读取 Worker 指标', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('采用实际文件元信息，按任务合并并发上传区间，单独记录解析时间', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const handlers = withReadFileMetrics({
      caller: 'chat',
      source: 'externalHttp',
      extension: '',
      loadFile: async () => {
        now = 15;
        const buffer = new ArrayBuffer(65536);
        return {
          buffer,
          bufferSize: buffer.byteLength,
          metadata: { extension: '.DOCX', filename: 'private.docx' }
        };
      },
      uploadFile: async () => ({ key: 'private-key' })
    });
    await handlers.loadFile!({ updateResourceBytes: vi.fn() }, new AbortController().signal);
    const image = { buffer: new ArrayBuffer(1), name: 'private.png', mime: 'image/png' };
    now = 20;
    const first = handlers.uploadFile!(image);
    now = 25;
    const second = handlers.uploadFile!(image);
    now = 40;
    await Promise.all([first, second]);
    now = 50;
    const third = handlers.uploadFile!(image);
    now = 55;
    await third;
    now = 100;
    handlers.onFinished!({ ...finished, processingDurationMs: 80 });

    const attributes = {
      caller: 'chat',
      source: 'externalHttp',
      format: 'docx',
      size_bucket: '64kib_1mib',
      outcome: 'success'
    };
    expect(add.mock.calls).toEqual([
      ['fastgpt.file.worker.tasks', 1, attributes],
      ['fastgpt.file.worker.uploads', 3, attributes]
    ]);
    expect(record.mock.calls).toEqual([
      ['fastgpt.file.worker.queue.duration', 3, attributes],
      ['fastgpt.file.worker.total.duration', 103, attributes],
      ['fastgpt.file.worker.execution.duration', 100, { ...attributes, first_task: true }],
      ['fastgpt.file.worker.load.duration', 15, attributes],
      ['fastgpt.file.worker.parse.duration', 80, attributes],
      ['fastgpt.file.worker.upload.duration', 25, attributes]
    ]);
  });

  it('超时截断未完成的加载，不上报未执行的解析、图片上传或迟到回包', async () => {
    let now = 10;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const handlers = withReadFileMetrics({
      source: 'externalHttp',
      extension: 'private/path',
      loadFile: async () => ({ buffer: new ArrayBuffer(1), bufferSize: 1, metadata: {} })
    });
    const pending = handlers.loadFile!(
      { updateResourceBytes: vi.fn() },
      new AbortController().signal
    );
    now = 100;
    handlers.onFinished!({ ...finished, outcome: 'execution_timeout' });
    now = 150;
    await pending;
    expect(add).toHaveBeenCalledOnce();
    expect(record).toHaveBeenCalledTimes(4);
    expect(record).toHaveBeenCalledWith('fastgpt.file.worker.load.duration', 90, {
      caller: 'other',
      source: 'externalHttp',
      format: 'other',
      size_bucket: 'unknown',
      outcome: 'execution_timeout'
    });
  });
});
