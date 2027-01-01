import { afterEach, describe, expect, it, vi } from 'vitest';
import { readRawContentFromSource } from '@fastgpt/service/worker/function';
import {
  WorkerTaskResourceLimitError,
  type WorkerRunHandlers
} from '@fastgpt/service/worker/utils';
import { withReadFileMetrics } from '@fastgpt/service/common/metrics/readFileWorker';

const { add, record, run } = vi.hoisted(() => ({
  add: vi.fn(),
  record: vi.fn(),
  run: vi.fn().mockResolvedValue({ rawText: '' })
}));
vi.mock('@fastgpt/service/worker/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/worker/utils')>()),
  getWorkerController: () => ({ run })
}));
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
      loadFile: async ({ onMaterialized }) => {
        now = 15;
        const buffer = new ArrayBuffer(65536);
        onMaterialized({ extension: '.DOCX', sizeBytes: buffer.byteLength });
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

  it('空后缀拒绝入队不产生指标，外链下载成功后最终解析预算超限保留已确认格式与实际大小', async () => {
    await expect(
      readRawContentFromSource({
        caller: 'chat',
        extension: '',
        source: { kind: 'externalHttp', metadata: {}, maxSizeBytes: 1024, materialize: vi.fn() }
      })
    ).rejects.toThrow('Unable to determine a supported file extension');
    expect([run.mock.calls.length, add.mock.calls.length]).toEqual([0, 0]);

    const mib = 1024 * 1024;
    const size = 24 * mib;
    await readRawContentFromSource({
      caller: 'chat',
      extension: 'xlsx',
      source: {
        kind: 'externalHttp',
        metadata: {},
        maxSizeBytes: size,
        materialize: async ({ onReadBytes }) => {
          onReadBytes?.(size);
          return {
            buffer: Buffer.alloc(size),
            metadata: { filename: 'other.docx', encoding: 'utf-8' }
          };
        }
      }
    });
    const handlers: WorkerRunHandlers = run.mock.calls[0][2];
    const updateResourceBytes = (requiredBytes: number) => {
      const maximumBytes = 256 * mib;
      if (requiredBytes > maximumBytes) {
        throw new WorkerTaskResourceLimitError({ requiredBytes, maximumBytes });
      }
    };
    await expect(
      handlers.loadFile!({ updateResourceBytes }, new AbortController().signal)
    ).rejects.toThrow(WorkerTaskResourceLimitError);
    handlers.onFinished!({ ...finished, outcome: 'error' });
    const attributes = {
      caller: 'chat',
      source: 'externalHttp',
      format: 'xlsx',
      size_bucket: '10mib_50mib',
      outcome: 'error'
    };
    expect(add).toHaveBeenCalledExactlyOnceWith('fastgpt.file.worker.tasks', 1, attributes);
    expect(record).toHaveBeenCalledWith(
      'fastgpt.file.worker.load.duration',
      expect.any(Number),
      attributes
    );
    expect(record).not.toHaveBeenCalledWith(
      'fastgpt.file.worker.parse.duration',
      expect.anything(),
      expect.anything()
    );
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
