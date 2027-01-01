import { createDefaultInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { assert, describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  type getWorkerController,
  getWorkerResourceLimits,
  WorkerNameEnum
} from '@fastgpt/service/worker/utils';
import { countPromptTokensInWorker } from '@fastgpt/service/worker/countGptMessagesTokens/count';
import { availableParallelism } from 'node:os';

(global as any).systemInstanceConfig = createDefaultInstanceConfig();

// hoisted: 这些 mock 必须在 vi.mock 工厂里可见
const { mockRun, mockGetWorkerController, mockUploadImage2S3Bucket, mockEnv } = vi.hoisted(() => {
  const mockRun = vi.fn();
  return {
    mockRun,
    mockGetWorkerController: vi.fn((_options: Parameters<typeof getWorkerController>[0]) => ({
      run: mockRun
    })),
    mockUploadImage2S3Bucket: vi.fn(),
    mockEnv: {
      PARSE_FILE_TIMEOUT_SECONDS: 300
    } as {
      PARSE_FILE_TIMEOUT_SECONDS: number;
    }
  };
});

// 拦截 getWorkerController，保留 WorkerNameEnum 等枚举
vi.mock('@fastgpt/service/worker/utils', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@fastgpt/service/worker/utils')>();
  return {
    ...mod,
    getWorkerController: mockGetWorkerController
  };
});

// 拦截 env，避免每个用例通过修改 process.env 失效（env 在模块加载时已固化）
vi.mock('@fastgpt/service/env', () => ({
  serviceEnv: mockEnv
}));

vi.mock('@fastgpt/service/common/s3/utils', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@fastgpt/service/common/s3/utils')>();
  return {
    ...mod,
    uploadImage2S3Bucket: mockUploadImage2S3Bucket
  };
});

// 必须在 vi.mock 之后再 import 被测模块
const { text2Chunks, readRawContentFromBuffer, readRawContentFromSource, isReadFileParseError } =
  await import('@fastgpt/service/worker/function');
const { htmlToMarkdown } = await import('@fastgpt/service/common/string/utils');

describe('worker/function', () => {
  beforeEach(() => {
    (global as any).systemInstanceConfig = createDefaultInstanceConfig();
    (global as any).systemInstanceConfig.performance.parse.fileTimeoutSeconds = 300;
    mockRun.mockReset();
    mockGetWorkerController.mockReset();
    mockGetWorkerController.mockImplementation(() => ({ run: mockRun }));
    mockUploadImage2S3Bucket.mockReset();
  });

  describe('text2Chunks', () => {
    it('test 环境下短路调用本地 splitText2Chunks，不创建 worker', async () => {
      const result = await text2Chunks({
        text: 'hello world this is a test',
        chunkSize: 10,
        maxSize: 50
      });

      expect(result).toBeDefined();
      expect(Array.isArray(result.chunks)).toBe(true);
      expect(result.chunks.length).toBeGreaterThan(0);
      expect(result.chunks.join('')).toContain('hello world');

      // 关键：测试环境必须走短路，绝不能调起 worker
      expect(mockGetWorkerController).not.toHaveBeenCalled();
    });

    it('空文本返回空 chunks 列表', async () => {
      const result = await text2Chunks({ text: '', chunkSize: 100, maxSize: 200 });
      expect(result.chunks).toEqual([]);
    });

    it('test 环境下 token 模式按 token 上限切分文本', async () => {
      const text = '𠮷'.repeat(8);

      const result = await text2Chunks({
        text,
        chunkSize: 12,
        maxSize: 12,
        lengthUnit: 'token'
      });

      expect(result.chunks.length).toBeGreaterThan(1);
      expect(result.chunks.every((chunk) => countPromptTokensInWorker(chunk) <= 12)).toBe(true);
      expect(result.chunks.join('')).toBe(text);
      expect(mockGetWorkerController).not.toHaveBeenCalled();
    });

    it('test 环境下 token 模式长文本兜底分割仍不超过 maxSize', async () => {
      const text = '𠮷'.repeat(400);
      const chunkSize = 96;

      const result = await text2Chunks({
        text,
        chunkSize,
        maxSize: chunkSize,
        overlapRatio: 0,
        lengthUnit: 'token'
      });

      expect(countPromptTokensInWorker(text)).toBeGreaterThan(chunkSize * 10);
      expect(result.chunks.length).toBeGreaterThan(10);
      expect(result.chunks.every((chunk) => countPromptTokensInWorker(chunk) <= chunkSize)).toBe(
        true
      );
      expect(result.chunks.join('')).toBe(text);
      expect(mockGetWorkerController).not.toHaveBeenCalled();
    });

    it('token 模式无法放入单个字符时直接报错', async () => {
      await expect(
        text2Chunks({
          text: '𠮷',
          chunkSize: 1,
          maxSize: 1,
          lengthUnit: 'token'
        })
      ).rejects.toThrow('Text contains a character that exceeds the token length limit');
      expect(mockGetWorkerController).not.toHaveBeenCalled();
    });

    it('token 模式拆分 markdown 表格时每个最终分块都包含表头且不超过上限', async () => {
      const header = `| id | payload |
| --- | --- |
`;
      const text = `${header}| 1 | ${'𠮷'.repeat(20)} |
`;
      const result = await text2Chunks({
        text,
        chunkSize: 28,
        maxSize: 28,
        lengthUnit: 'token'
      });

      expect(result.chunks.length).toBeGreaterThan(1);
      expect(result.chunks.every((chunk) => chunk.startsWith(header))).toBe(true);
      expect(result.chunks.every((chunk) => countPromptTokensInWorker(chunk) <= 28)).toBe(true);
      expect(result.chunks.join('\n')).toContain('𠮷');
      expect(mockGetWorkerController).not.toHaveBeenCalled();
    });
  });

  describe('readRawContentFromBuffer', () => {
    afterEach(() => {
      // 防止 env 跨用例污染
      mockEnv.PARSE_FILE_TIMEOUT_SECONDS = 300;
    });

    it('默认 transfer 独占 Buffer 并通过 pool.run 派发', async () => {
      const original = Buffer.allocUnsafeSlow(11);
      original.write('hello world', 'utf-8');
      const sourceArrayBuffer = original.buffer;
      const expected = { rawText: 'parsed-content' };
      mockRun.mockResolvedValueOnce(expected);

      const result = await readRawContentFromBuffer({
        extension: 'txt',
        encoding: 'utf-8',
        buffer: original
      });

      expect(result).toEqual(expected);

      // pool 配置
      expect(mockGetWorkerController).toHaveBeenCalledTimes(1);
      const poolCfg = mockGetWorkerController.mock.calls[0][0];
      expect(poolCfg.name).toBe(WorkerNameEnum.readFile);
      expect(poolCfg.maxReservedThreads).toBe(availableParallelism());
      expect(poolCfg.taskTimeoutMs).toBe(5 * 60 * 1000);
      expect(poolCfg.maxTasksPerWorker).toBe(100);
      expect(poolCfg.resourceLimits).toBeUndefined();
      assert.isDefined(poolCfg.resourcePolicy);
      expect(poolCfg.resourcePolicy.queueTimeoutMs).toBe(30 * 60 * 1000);
      expect(poolCfg.idleWorkerTimeoutMs).toBe(60 * 1000);
      expect(poolCfg.minIdleWorkers).toBe(1);

      // run 入参
      expect(mockRun).toHaveBeenCalledTimes(1);
      const runArg = mockRun.mock.calls[0][0];
      expect(runArg.extension).toBe('txt');
      expect(runArg.encoding).toBe('utf-8');
      expect(runArg.bufferSize).toBe(original.length);
      expect(runArg.buffer).toBe(sourceArrayBuffer);
      expect(runArg.sharedBuffer).toBeUndefined();
      expect(poolCfg.resourcePolicy.getTaskResourceBytes(runArg)).toBe(32 * 1024 * 1024 + 55);
      const resourceSnapshot = poolCfg.resourcePolicy.getResourceSnapshot();
      assert.isDefined(resourceSnapshot.memoryDetails);
      expect(resourceSnapshot.availableResourceBytes).toBe(
        resourceSnapshot.memoryDetails.currentlySchedulableMemoryBytes
      );
      expect(mockRun.mock.calls[0][1]).toEqual([sourceArrayBuffer]);
    });

    it('Buffer 不独占 ArrayBuffer 时回退到 SharedArrayBuffer', async () => {
      const original = Buffer.from('prefix:hello world').subarray('prefix:'.length);
      mockRun.mockResolvedValueOnce({ rawText: 'parsed-content' });

      await readRawContentFromBuffer({
        extension: 'txt',
        encoding: 'utf-8',
        buffer: original
      });

      const runArg = mockRun.mock.calls[0][0];
      expect(runArg.buffer).toBeUndefined();
      expect(runArg.sharedBuffer).toBeInstanceOf(SharedArrayBuffer);
      expect(mockRun.mock.calls[0][1]).toBeUndefined();
      expect(Buffer.from(new Uint8Array(runArg.sharedBuffer)).toString('utf-8')).toBe(
        'hello world'
      );
    });

    it('空 Buffer 也能正常构造（byteLength 为 0）', async () => {
      mockRun.mockResolvedValueOnce({ rawText: '' });

      const result = await readRawContentFromBuffer({
        extension: 'txt',
        encoding: 'utf-8',
        buffer: Buffer.alloc(0)
      });

      expect(result).toEqual({ rawText: '' });
      const runArg = mockRun.mock.calls[0][0];
      expect(runArg.bufferSize).toBe(0);
      expect(runArg.buffer.byteLength).toBe(0);
      expect(runArg.sharedBuffer).toBeUndefined();
      expect(mockRun.mock.calls[0][1]).toEqual([runArg.buffer]);
    });

    it('二进制 Buffer 不应在拷贝过程中失真', async () => {
      const bytes = new Uint8Array([0x00, 0x01, 0xff, 0x80, 0x7f, 0xab, 0xcd]);
      const original = Buffer.from(bytes);
      mockRun.mockResolvedValueOnce({ rawText: '' });

      await readRawContentFromBuffer({
        extension: 'pdf',
        encoding: 'utf-8',
        buffer: original
      });

      const runArg = mockRun.mock.calls[0][0];
      const view = new Uint8Array(runArg.buffer ?? runArg.sharedBuffer);
      expect(Array.from(view)).toEqual(Array.from(bytes));
    });

    it('PARSE_FILE_TIMEOUT_SECONDS 自定义值生效（秒 -> 毫秒）', async () => {
      mockEnv.PARSE_FILE_TIMEOUT_SECONDS = 120;
      (global as any).systemInstanceConfig.performance.parse.fileTimeoutSeconds = 120;
      mockRun.mockResolvedValueOnce({ rawText: '' });

      await readRawContentFromBuffer({
        extension: 'txt',
        encoding: 'utf-8',
        buffer: Buffer.from('x')
      });

      const poolCfg = mockGetWorkerController.mock.calls[0][0];
      expect(poolCfg.taskTimeoutMs).toBe(120 * 1000);
    });

    it('pool.run 的错误必须原样抛出', async () => {
      mockRun.mockRejectedValueOnce(new Error('parse failed'));

      await expect(
        readRawContentFromBuffer({
          extension: 'pdf',
          encoding: 'utf-8',
          buffer: Buffer.from('garbage')
        })
      ).rejects.toThrow('parse failed');
    });

    it('传入 imageKeyOptions 时为 readFile worker 注册通用 uploadFile handler', async () => {
      const expected = { rawText: 'parsed docx' };
      const expiredTime = new Date('2030-01-01T00:00:00.000Z');
      mockRun.mockResolvedValueOnce(expected);
      mockUploadImage2S3Bucket.mockResolvedValueOnce('dataset/ds1/file-parsed/image-key.png');

      const result = await readRawContentFromBuffer({
        extension: 'docx',
        encoding: 'utf-8',
        buffer: Buffer.from('docx'),
        imageKeyOptions: {
          prefix: 'dataset/ds1/file-parsed',
          expiredTime
        }
      });

      expect(result).toEqual(expected);

      const runArg = mockRun.mock.calls[0][0];
      expect(runArg.imageKeyOptions).toEqual({
        prefix: 'dataset/ds1/file-parsed',
        expiredTime
      });

      const handlers = mockRun.mock.calls[0][2];
      expect(handlers?.uploadFile).toBeInstanceOf(Function);

      const uploadResult = await handlers.uploadFile({
        name: '../image.png',
        mime: 'image/png',
        buffer: new Uint8Array([1, 2, 3]).buffer
      });

      expect(uploadResult).toEqual({
        key: 'dataset/ds1/file-parsed/image-key.png'
      });
      expect(mockUploadImage2S3Bucket).toHaveBeenCalledWith('private', {
        buffer: Buffer.from([1, 2, 3]),
        uploadKey: expect.stringMatching(/^dataset\/ds1\/file-parsed\/[0-9a-f]{32}\.png$/),
        mimetype: 'image/png',
        filename: 'image.png',
        expiredTime
      });

      await expect(
        handlers.uploadFile({
          name: 'file.txt',
          mime: 'text/plain',
          buffer: new Uint8Array([1, 2, 3]).buffer
        })
      ).rejects.toThrow('Unsupported worker uploadFile mime type: text/plain');
    });

    it('并发文件解析直接交给资源感知 readFile worker pool', async () => {
      let activeCount = 0;
      let maxActiveCount = 0;
      const callOrder: string[] = [];
      mockRun.mockImplementation(
        async (props: {
          extension: string;
          buffer?: ArrayBuffer;
          sharedBuffer?: SharedArrayBuffer;
        }) => {
          activeCount += 1;
          maxActiveCount = Math.max(maxActiveCount, activeCount);
          const rawBuffer = props.buffer ?? props.sharedBuffer;
          expect(rawBuffer).toBeDefined();
          callOrder.push(Buffer.from(new Uint8Array(rawBuffer!)).toString('utf-8'));

          await new Promise((resolve) => setTimeout(resolve, 20));

          activeCount -= 1;
          return { rawText: 'ok' };
        }
      );

      const results = await Promise.all([
        readRawContentFromBuffer({
          extension: 'pdf',
          encoding: 'utf-8',
          buffer: Buffer.from('pdf-1')
        }),
        readRawContentFromBuffer({
          extension: 'txt',
          encoding: 'utf-8',
          buffer: Buffer.from('txt-1')
        }),
        readRawContentFromBuffer({
          extension: 'md',
          encoding: 'utf-8',
          buffer: Buffer.from('md-1')
        })
      ]);

      expect(results).toEqual([{ rawText: 'ok' }, { rawText: 'ok' }, { rawText: 'ok' }]);
      expect(mockRun).toHaveBeenCalledTimes(3);
      expect(maxActiveCount).toBe(3);
      expect(callOrder).toEqual(expect.arrayContaining(['pdf-1', 'txt-1', 'md-1']));
    });

    it('多次调用每次都通过 getWorkerController 获取池（不在本层缓存）', async () => {
      mockRun.mockResolvedValue({ rawText: 'ok' });

      await readRawContentFromBuffer({
        extension: 'txt',
        encoding: 'utf-8',
        buffer: Buffer.from('a')
      });
      await readRawContentFromBuffer({
        extension: 'txt',
        encoding: 'utf-8',
        buffer: Buffer.from('b')
      });
      await readRawContentFromBuffer({
        extension: 'txt',
        encoding: 'utf-8',
        buffer: Buffer.from('c')
      });

      // 单例由 utils.getWorkerController 内部维护，function.ts 不应自行缓存
      expect(mockGetWorkerController).toHaveBeenCalledTimes(3);
      expect(mockRun).toHaveBeenCalledTimes(3);
    });

    it('fallback 路径每次调用都生成新的 SharedArrayBuffer（避免跨任务串扰）', async () => {
      mockRun.mockResolvedValue({ rawText: 'ok' });

      await readRawContentFromBuffer({
        extension: 'txt',
        encoding: 'utf-8',
        buffer: Buffer.from('xaaa').subarray(1)
      });
      await readRawContentFromBuffer({
        extension: 'txt',
        encoding: 'utf-8',
        buffer: Buffer.from('xbbb').subarray(1)
      });

      const sab1 = mockRun.mock.calls[0][0].sharedBuffer;
      const sab2 = mockRun.mock.calls[1][0].sharedBuffer;
      expect(sab1).not.toBe(sab2);
      expect(new Uint8Array(sab1)[0]).toBe('a'.charCodeAt(0));
      expect(new Uint8Array(sab2)[0]).toBe('b'.charCodeAt(0));
    });
  });

  describe('readRawContentFromSource', () => {
    it('可信 S3 按 HEAD size 一次性预留物化与解析峰值的较大值', async () => {
      mockRun.mockResolvedValueOnce({ rawText: 'ok' });
      const requestSignal = new AbortController().signal;
      const materialize = vi.fn(async () => ({
        buffer: Buffer.from('0123456789'),
        metadata: { filename: 'a.txt', extension: 'txt', encoding: 'utf-8' }
      }));

      await readRawContentFromSource({
        extension: 'txt',
        signal: requestSignal,
        source: {
          kind: 's3',
          sizeBytes: 10,
          metadata: { filename: 'a.txt', extension: 'txt' },
          materialize
        }
      });

      const [runArg, transferList, handlers] = mockRun.mock.calls[0];
      expect(runArg).toMatchObject({
        extension: 'txt',
        bufferSize: 10,
        sourceKind: 's3',
        initialResourceBytes: 32 * 1024 * 1024 + 50
      });
      expect(runArg.buffer).toBeUndefined();
      expect(runArg.sharedBuffer).toBeUndefined();
      expect(transferList).toBeUndefined();
      expect(handlers.signal).toBeUndefined();
      expect(materialize).not.toHaveBeenCalled();

      const updateResourceBytes = vi.fn();
      const loaded = await handlers.loadFile({ updateResourceBytes }, new AbortController().signal);
      expect(materialize).toHaveBeenCalledTimes(1);
      expect(updateResourceBytes).not.toHaveBeenCalled();
      expect(loaded).toMatchObject({
        bufferSize: 10,
        metadata: { extension: 'txt', encoding: 'utf-8' }
      });
      expect(Buffer.from(loaded.buffer).toString()).toBe('0123456789');
    });

    it('空或非法/多段后缀直接拒绝，0 入队、0 物化下载', async () => {
      const materialize = vi.fn();
      for (const extension of [
        '',
        '   ',
        '.',
        '..',
        '..pdf',
        '..doc',
        '..markdown',
        'a.b',
        'a.pdf',
        '../a.pdf',
        'pdf/a.txt',
        'a\\b.pdf',
        'pdf?x=1.txt',
        'pdf\0.txt',
        'php',
        '123'
      ]) {
        await expect(
          readRawContentFromSource({
            extension,
            source: {
              kind: 'externalHttp',
              maxSizeBytes: 1024,
              metadata: { filename: 'notes.txt', extension: 'txt' },
              materialize
            }
          })
        ).rejects.toThrow('Unable to determine a supported file extension');
      }
      expect(mockRun).not.toHaveBeenCalled();
      expect(materialize).not.toHaveBeenCalled();
    });

    it('大体积已确认后缀 S3 任务连通池硬限制与 512 MiB Worker 回收阈值', async () => {
      const fileSizeBytes = 100 * 1024 * 1024;
      const constrainedMemoryBytes = 760 * 1024 * 1024;
      const constrainedMemorySpy = vi
        .spyOn(process, 'constrainedMemory')
        .mockReturnValue(constrainedMemoryBytes);
      const availableMemorySpy = vi
        .spyOn(process, 'availableMemory')
        .mockReturnValue(constrainedMemoryBytes);

      try {
        mockRun.mockResolvedValueOnce({ rawText: 'ok' });
        await readRawContentFromSource({
          extension: 'txt',
          source: {
            kind: 's3',
            sizeBytes: fileSizeBytes,
            metadata: { filename: 'notes.txt', contentType: 'text/plain' },
            materialize: vi.fn()
          }
        });

        const runArg = mockRun.mock.calls[mockRun.mock.calls.length - 1][0];
        const poolCfg =
          mockGetWorkerController.mock.calls[mockGetWorkerController.mock.calls.length - 1][0];
        assert.isDefined(poolCfg.resourcePolicy);
        assert.isDefined(poolCfg.shouldRecycleWorkerAfterTask);
        const expectedResourceBytes = 32 * 1024 * 1024 + fileSizeBytes * 5;
        const resourceBytes = poolCfg.resourcePolicy.getTaskResourceBytes(runArg);
        const snapshot = poolCfg.resourcePolicy.getResourceSnapshot();

        expect(runArg.initialResourceBytes).toBe(expectedResourceBytes);
        expect(resourceBytes).toBe(expectedResourceBytes);
        expect(resourceBytes).toBeGreaterThan(snapshot.maximumTaskResourceBytes);
        expect(
          poolCfg.shouldRecycleWorkerAfterTask({
            taskType: 'txt',
            resourceBytes: 512 * 1024 * 1024
          })
        ).toBe(true);
        expect(
          poolCfg.shouldRecycleWorkerAfterTask({
            taskType: 'txt',
            resourceBytes: 512 * 1024 * 1024 - 1
          })
        ).toBe(false);
      } finally {
        constrainedMemorySpy.mockRestore();
        availableMemorySpy.mockRestore();
      }
    });

    it('passes backup XLSX cancellation to the worker queue', async () => {
      mockRun.mockResolvedValueOnce({ rawText: '' });
      const signal = new AbortController().signal;
      const materialize = vi.fn();
      await readRawContentFromSource({
        extension: 'xlsx',
        signal,
        sparseXlsxRows: true,
        source: {
          kind: 'localFile',
          sizeBytes: 10,
          metadata: { extension: 'xlsx' },
          materialize
        }
      });
      expect(mockRun.mock.calls[0][2].signal).toBe(signal);
      expect(materialize).not.toHaveBeenCalled();
    });

    it('forwards getFormatText: false into the readFile worker payload', async () => {
      mockRun.mockResolvedValueOnce({ rawText: 'q,a\n1,2' });
      await readRawContentFromSource({
        extension: 'csv',
        getFormatText: false,
        source: {
          kind: 's3',
          sizeBytes: 8,
          metadata: { filename: 'large.csv', extension: 'csv' },
          materialize: vi.fn()
        }
      });

      expect(mockRun.mock.calls[0][0]).toMatchObject({
        extension: 'csv',
        getFormatText: false
      });
    });

    it('External 按已确认后缀预留与按实际字节单调更新预算，且下载响应不同文件名不覆盖解析后缀', async () => {
      for (const [rawExt, wantExt, baseBytes, expectedUpdates] of [
        [
          ' .CSV ',
          'csv',
          32 * 1024 * 1024,
          [32 * 1024 * 1024 + 8, 32 * 1024 * 1024 + 20, 32 * 1024 * 1024 + 20]
        ],
        [
          'xlsx',
          'xlsx',
          128 * 1024 * 1024,
          [128 * 1024 * 1024 + 8, 128 * 1024 * 1024 + 20, 128 * 1024 * 1024 + 60]
        ]
      ] as const) {
        mockRun.mockReset().mockResolvedValueOnce({ rawText: 'ok' });
        const materialize = vi.fn(async ({ onReadBytes }) => {
          onReadBytes?.(4);
          onReadBytes?.(10);
          return {
            buffer: Buffer.from('0123456789'),
            metadata: {
              filename: 'other.docx',
              extension: 'docx',
              contentType: 'application/octet-stream; charset=gbk'
            }
          };
        });

        await readRawContentFromSource({
          extension: rawExt,
          source: {
            kind: 'externalHttp',
            maxSizeBytes: 1024,
            metadata: {},
            materialize
          }
        });

        expect(materialize).not.toHaveBeenCalled();
        const [runArg, , handlers] = mockRun.mock.calls[0];
        expect(runArg).toMatchObject({
          extension: wantExt,
          bufferSize: 0,
          sourceKind: 'externalHttp',
          initialResourceBytes: baseBytes
        });

        const updateResourceBytes = vi.fn();
        const loaded = await handlers.loadFile(
          { updateResourceBytes },
          new AbortController().signal
        );
        expect(updateResourceBytes.mock.calls.map(([bytes]) => bytes)).toEqual(expectedUpdates);
        expect(loaded.metadata).toMatchObject({
          filename: 'other.docx',
          extension: wantExt,
          encoding: 'gbk'
        });
      }
    });

    it('External 物化错误原样抛出，不返回 Buffer 给 worker', async () => {
      mockRun.mockResolvedValueOnce({ rawText: 'ok' });
      const sourceError = new Error('download failed');

      await readRawContentFromSource({
        extension: 'txt',
        source: {
          kind: 'externalHttp',
          maxSizeBytes: 100,
          metadata: { filename: 'a.txt' },
          materialize: vi.fn().mockRejectedValue(sourceError)
        }
      });

      const handlers = mockRun.mock.calls[0][2];
      await expect(
        handlers.loadFile({ updateResourceBytes: vi.fn() }, new AbortController().signal)
      ).rejects.toBe(sourceError);
    });

    it('将调用方停止信号透传给 source.materialize 并在已中止时直接拒绝', async () => {
      const preAborted = new AbortController();
      preAborted.abort(new Error('stopped before start'));
      await expect(
        readRawContentFromSource({
          extension: 'txt',
          source: {
            kind: 'externalHttp',
            maxSizeBytes: 100,
            metadata: { filename: 'a.txt' },
            materialize: vi.fn()
          },
          signal: preAborted.signal
        })
      ).rejects.toThrow('stopped before start');
      expect(mockRun).not.toHaveBeenCalled();

      mockRun.mockResolvedValueOnce({ rawText: 'ok' });
      const callerController = new AbortController();
      let capturedSignal: AbortSignal | undefined;
      await readRawContentFromSource({
        extension: 'txt',
        source: {
          kind: 'externalHttp',
          maxSizeBytes: 100,
          metadata: { filename: 'a.txt' },
          materialize: vi.fn(async ({ signal }) => {
            capturedSignal = signal;
            return {
              buffer: Buffer.from('ok'),
              metadata: { filename: 'a.txt', extension: 'txt', encoding: 'utf-8' }
            };
          })
        },
        signal: callerController.signal
      });

      const handlers = mockRun.mock.calls[0][2];
      await handlers.loadFile({ updateResourceBytes: vi.fn() }, new AbortController().signal);
      expect(capturedSignal).toBeDefined();
      expect(capturedSignal?.aborted).toBe(false);
      callerController.abort();
      expect(capturedSignal?.aborted).toBe(true);
    });

    it('在 worker 解析阶段收到停止信号时立即拒绝并脱钩，不阻塞调用方', async () => {
      const pendingWorker = Promise.withResolvers<{ rawText: string }>();
      mockRun.mockReturnValueOnce(pendingWorker.promise);
      const callerController = new AbortController();

      const promise = readRawContentFromSource({
        extension: 'pdf',
        source: {
          kind: 's3',
          sizeBytes: 10,
          metadata: { filename: 'slow.pdf', extension: 'pdf' },
          materialize: vi.fn()
        },
        signal: callerController.signal
      });

      callerController.abort(new Error('stopped during worker parse'));
      await expect(promise).rejects.toThrow('stopped during worker parse');

      // 迟到的 worker 失败不会导致未处理拒绝。
      pendingWorker.reject(new Error('late worker failure'));
      await Promise.resolve();
    });

    it('sparseXlsxRows 仅在 worker 进入解析阶段后失败时标记 parse brand 并保留原错误类型，读取与调度故障保持原样', async () => {
      const xlsxSource = {
        kind: 's3' as const,
        sizeBytes: 64,
        metadata: { filename: 'template.xlsx', extension: 'xlsx' },
        materialize: vi.fn()
      };

      const parseErr = new Error('Excel dataset import requires exactly one worksheet');
      mockRun.mockImplementationOnce((_data, _transfer, handlers) => {
        handlers?.onFinished?.({
          type: 'finished',
          taskType: 'xlsx',
          outcome: 'error',
          firstTask: true,
          queueDurationMs: 1,
          executionDurationMs: 15,
          processingDurationMs: 12
        });
        return Promise.reject(parseErr);
      });

      const marked = await readRawContentFromSource({
        extension: 'xlsx',
        caller: 'dataset_import',
        sparseXlsxRows: true,
        source: xlsxSource
      }).catch((err) => err);

      expect(marked).toBe(parseErr);
      expect(isReadFileParseError(marked)).toBe(true);
      expect(marked).toMatchObject({
        message: 'Excel dataset import requires exactly one worksheet'
      });

      // RangeError（如超出行数/单元格上限）保留原生 RangeError 类型以兼容调用方断言
      const rangeErr = new RangeError('XLSX workbook exceeds the maximum data cell limit of 1');
      mockRun.mockImplementationOnce((_data, _transfer, handlers) => {
        handlers?.onFinished?.({
          type: 'finished',
          taskType: 'xlsx',
          outcome: 'error',
          firstTask: false,
          queueDurationMs: 1,
          executionDurationMs: 10,
          processingDurationMs: 8
        });
        return Promise.reject(rangeErr);
      });
      const markedRange = await readRawContentFromSource({
        extension: 'xlsx',
        caller: 'dataset_import',
        sparseXlsxRows: true,
        source: xlsxSource
      }).catch((err) => err);
      expect(markedRange).toBe(rangeErr);
      expect(markedRange).toBeInstanceOf(RangeError);
      expect(isReadFileParseError(markedRange)).toBe(true);

      // 非对象或冻结错误回退为带 cause 的包装错误
      const frozenErr = Object.freeze(new Error('frozen parse error'));
      mockRun.mockImplementationOnce((_data, _transfer, handlers) => {
        handlers?.onFinished?.({
          type: 'finished',
          taskType: 'xlsx',
          outcome: 'error',
          firstTask: false,
          queueDurationMs: 1,
          executionDurationMs: 10,
          processingDurationMs: 8
        });
        return Promise.reject(frozenErr);
      });
      const wrappedFrozen = await readRawContentFromSource({
        extension: 'xlsx',
        caller: 'dataset_import',
        sparseXlsxRows: true,
        source: xlsxSource
      }).catch((err) => err);
      expect(wrappedFrozen).toBeInstanceOf(Error);
      expect(isReadFileParseError(wrappedFrozen)).toBe(true);
      expect(wrappedFrozen).toMatchObject({
        name: 'ReadFileParseError',
        message: 'frozen parse error',
        cause: frozenErr
      });

      const infraFailures = [
        {
          label: 'S3 loadFile 失败（未进入解析计时）',
          outcome: 'error' as const,
          error: Object.assign(new Error('read ECONNRESET 10.0.0.5:9000'), { code: 'ECONNRESET' })
        },
        {
          label: 'worker 排队超时',
          outcome: 'queue_timeout' as const,
          error: new Error('Worker resources remained busy for 1 minutes. Try again later.')
        },
        {
          label: 'worker 线程异常退出',
          outcome: 'worker_error' as const,
          error: new Error('Worker exited unexpectedly with code 1')
        }
      ];

      for (const item of infraFailures) {
        mockRun.mockImplementationOnce((_data, _transfer, handlers) => {
          handlers?.onFinished?.({
            type: 'finished',
            taskType: 'xlsx',
            outcome: item.outcome,
            firstTask: false,
            queueDurationMs: 5,
            executionDurationMs: 0
          });
          return Promise.reject(item.error);
        });

        const rejected = await readRawContentFromSource({
          extension: 'xlsx',
          caller: 'dataset_import',
          sparseXlsxRows: true,
          source: xlsxSource
        }).catch((err) => err);

        expect(rejected, item.label).toBe(item.error);
        expect(isReadFileParseError(rejected), item.label).toBe(false);
      }

      // 非 sparseXlsxRows 路径保持原错误不变，且兼容返回 undefined 的 mock run
      const plainErr = new Error('csv worker error');
      mockRun.mockImplementationOnce((_data, _transfer, handlers) => {
        handlers?.onFinished?.({
          type: 'finished',
          taskType: 'csv',
          outcome: 'error',
          firstTask: false,
          queueDurationMs: 1,
          executionDurationMs: 10,
          processingDurationMs: 8
        });
        return Promise.reject(plainErr);
      });
      const csvRejected = await readRawContentFromSource({
        extension: 'csv',
        caller: 'dataset_import',
        source: {
          kind: 's3',
          sizeBytes: 16,
          metadata: { filename: 'template.csv', extension: 'csv' },
          materialize: vi.fn()
        }
      }).catch((err) => err);
      expect(csvRejected).toBe(plainErr);
      expect(isReadFileParseError(csvRejected)).toBe(false);

      mockRun.mockReturnValueOnce(undefined);
      expect(
        await readRawContentFromSource({
          extension: 'xlsx',
          caller: 'chat',
          source: xlsxSource
        })
      ).toBeUndefined();
    });
  });

  describe('htmlToMarkdown', () => {
    afterEach(() => {
      mockEnv.PARSE_FILE_TIMEOUT_SECONDS = 300;
    });

    it('通过 htmlStr2Md worker pool 派发并返回 rawText', async () => {
      mockRun.mockResolvedValueOnce({ rawText: '# Title' });

      const result = await htmlToMarkdown('<h1>Title</h1>');

      expect(result).toBe('# Title');
      expect(mockGetWorkerController).toHaveBeenCalledTimes(1);

      const poolCfg = mockGetWorkerController.mock.calls[0][0];
      expect(poolCfg.name).toBe(WorkerNameEnum.htmlStr2Md);
      expect(poolCfg.maxReservedThreads).toBe(Math.min(availableParallelism(), 8));
      assert(typeof poolCfg.resourceLimits === 'function');
      assert.isDefined(poolCfg.resourcePolicy);
      expect(poolCfg.resourceLimits()).toEqual(
        getWorkerResourceLimits({ maxOldGenerationSizeMbCap: 1024 })
      );
      expect(poolCfg.taskTimeoutMs).toBe(5 * 60 * 1000);
      expect(poolCfg.maxTasksPerWorker).toBe(100);
      expect(poolCfg.resourcePolicy.queueTimeoutMs).toBe(30 * 60 * 1000);
      expect(poolCfg.resourcePolicy.resourcePollIntervalMs).toBe(30 * 1000);
      expect(poolCfg.resourcePolicy.getTaskResourceBytes({ html: '<h1>Title</h1>' })).toBe(0);
      expect(poolCfg.idleWorkerTimeoutMs).toBe(60 * 1000);
      expect(poolCfg.minIdleWorkers).toBe(1);

      expect(mockRun).toHaveBeenCalledWith({ html: '<h1>Title</h1>' }, undefined, undefined);
    });

    it('仅向当前 HTML 任务传递调用方的取消信号和时限', async () => {
      mockRun.mockResolvedValueOnce({ rawText: 'page' });
      const options = {
        signal: new AbortController().signal,
        queueTimeoutMs: 30_000,
        taskTimeoutMs: 200_000
      };
      await htmlToMarkdown('page', options);
      expect(mockRun).toHaveBeenCalledWith({ html: 'page' }, undefined, options);
      expect(mockGetWorkerController.mock.calls[0][0].taskTimeoutMs).toBe(300_000);
    });

    it('随 HTML 解析阈值更新 worker 环境版本，保留零值', async () => {
      mockRun.mockResolvedValue({ rawText: 'content' });
      const config = createDefaultInstanceConfig();
      global.systemInstanceConfig = config;

      config.performance.parse.maxHtmlTransformChars = 5;
      await htmlToMarkdown('content');
      await htmlToMarkdown('content');
      config.performance.parse.maxHtmlTransformChars = 0;
      await htmlToMarkdown('content');
      config.performance.parse.maxHtmlTransformChars = 1000;
      await htmlToMarkdown('content');

      expect(mockGetWorkerController).toHaveBeenCalledTimes(4);
      ['5', '5', '0', '1000'].forEach((workerEnvVersion, index) => {
        expect(mockGetWorkerController).toHaveBeenNthCalledWith(
          index + 1,
          expect.objectContaining({ workerEnvVersion })
        );
      });
    });

    it('空 html 统一传空字符串', async () => {
      mockRun.mockResolvedValueOnce({ rawText: '' });

      const result = await htmlToMarkdown(null);

      expect(result).toBe('');
      expect(mockRun).toHaveBeenCalledWith({ html: '' }, undefined, undefined);
    });
  });
});
