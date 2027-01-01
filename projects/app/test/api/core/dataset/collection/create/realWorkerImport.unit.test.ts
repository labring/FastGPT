import { build, type Plugin } from 'esbuild';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { createDefaultInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { writeXlsxFixture } from '@test/utils/xlsx';
import { createS3FileSource } from '@fastgpt/service/common/file/read/source';
import { LogCategories } from '@fastgpt/service/common/logger';
import { WorkerNameEnum, type WorkerPool } from '@fastgpt/service/worker/utils';
import zhCnCommon from '@fastgpt/web/i18n/zh-CN/common.json';
import zhCnDataset from '@fastgpt/web/i18n/zh-CN/dataset.json';

type LogEntry = {
  category: string;
  level: 'debug' | 'info' | 'warn' | 'error';
  message: string;
  meta?: Record<string, unknown>;
};

const {
  mockResolveFormData,
  mockClearDiskTempFiles,
  mockAuthDatasetCollectionCreate,
  mockCheckDatasetIndexLimit,
  mockUpload,
  mockGetDatasetFileSource,
  mockCreateCollectionAndInsertData,
  mockGetDatasetModelAuthContext,
  mockAddAuditLog,
  logEntries,
  modelAuthContext
} = vi.hoisted(() => ({
  mockResolveFormData: vi.fn(),
  mockClearDiskTempFiles: vi.fn(),
  mockAuthDatasetCollectionCreate: vi.fn(),
  mockCheckDatasetIndexLimit: vi.fn(),
  mockUpload: vi.fn(),
  mockGetDatasetFileSource: vi.fn(),
  mockCreateCollectionAndInsertData: vi.fn(),
  mockGetDatasetModelAuthContext: vi.fn(),
  mockAddAuditLog: vi.fn(),
  logEntries: [] as LogEntry[],
  modelAuthContext: { modelHandle: {}, authorizedIds: new Set<string>() }
}));

vi.mock('@fastgpt/service/common/file/multer', () => ({
  multer: {
    resolveFormData: mockResolveFormData,
    clearDiskTempFiles: mockClearDiskTempFiles
  }
}));

vi.mock('@fastgpt/service/support/permission/dataset/auth', () => ({
  authDatasetCollectionCreate: mockAuthDatasetCollectionCreate
}));

vi.mock('@fastgpt/service/support/permission/teamLimit', () => ({
  checkDatasetIndexLimit: mockCheckDatasetIndexLimit
}));

vi.mock('@fastgpt/service/common/s3/sources/dataset', () => ({
  getS3DatasetSource: () => ({
    upload: mockUpload,
    getDatasetFileSource: mockGetDatasetFileSource
  })
}));

vi.mock('@fastgpt/service/core/dataset/collection/controller', () => ({
  createCollectionAndInsertData: mockCreateCollectionAndInsertData
}));

vi.mock('@fastgpt/service/core/dataset/model', () => ({
  getDatasetModelAuthContext: mockGetDatasetModelAuthContext
}));

vi.mock('@fastgpt/service/support/user/audit/util', () => ({
  addAuditLog: mockAddAuditLog
}));

vi.mock('@fastgpt/service/common/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/logger')>();
  return {
    ...actual,
    getLogger: (category: readonly string[] | string = []) => {
      const categoryName = Array.isArray(category) ? category.join('.') : String(category);
      const record = (
        level: LogEntry['level'],
        message: string,
        meta?: Record<string, unknown>
      ) => {
        logEntries.push({ category: categoryName, level, message, meta });
      };
      return {
        debug: (message: string, meta?: Record<string, unknown>) => record('debug', message, meta),
        info: (message: string, meta?: Record<string, unknown>) => record('info', message, meta),
        warn: (message: string, meta?: Record<string, unknown>) => record('warn', message, meta),
        error: (message: string, meta?: Record<string, unknown>) => record('error', message, meta)
      };
    }
  };
});

import backupHandler from '@/pages/api/core/dataset/collection/create/backup';
import backupV2Handler from '@/pages/api/core/dataset/collection/create/backupV2';
import templateHandler from '@/pages/api/core/dataset/collection/create/template';
import templateV2Handler from '@/pages/api/core/dataset/collection/create/templateV2';

const ROOT_DIR = path.resolve(__dirname, '../../../../../../../..');
const APP_DIR = path.join(ROOT_DIR, 'projects/app');
const WORKER_ENTRY = path.join(ROOT_DIR, 'packages/service/worker/readFile/index.ts');
const OTEL_SDK_DIR = path.join(ROOT_DIR, 'sdk/otel/src');
const require = createRequire(import.meta.url);

const datasetId = '68ad85a7463006c963799439';
const collectionId = '68ad85a7463006c963799440';

const buildReadFileWorkerBundle = async ({
  outfile,
  injectUnexpectedXlsxReadError = false
}: {
  outfile: string;
  injectUnexpectedXlsxReadError?: boolean;
}) => {
  const realXlsxPath = require.resolve('xlsx', { paths: [APP_DIR, ROOT_DIR] });
  const stubUnusedNativeDepsPlugin: Plugin = {
    name: 'stub-unused-worker-native-deps',
    setup(pluginBuild) {
      pluginBuild.onResolve(
        {
          filter:
            /^(@fastgpt-sdk\/anydoc|@llamaindex\/liteparse-wasm|@goliapkg\/tiktoken-wasm|jschardet)$/
        },
        (args) => ({ path: args.path, namespace: 'test-stub' })
      );
      pluginBuild.onLoad({ filter: /.*/, namespace: 'test-stub' }, (args) => {
        if (args.path === '@fastgpt-sdk/anydoc') {
          return {
            contents:
              'exports.formatFromExtension = () => null; exports.toMarkdownBytes = () => { throw new Error("unused"); };',
            loader: 'js'
          };
        }
        return { contents: 'module.exports = {};', loader: 'js' };
      });
    }
  };

  const faultInjectPlugin: Plugin = {
    name: 'inject-unexpected-xlsx-read-error',
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^xlsx$/ }, () => ({
        path: 'xlsx-fault-wrapper',
        namespace: 'xlsx-fault'
      }));
      pluginBuild.onLoad({ filter: /.*/, namespace: 'xlsx-fault' }, () => ({
        contents: `
          const realXlsx = require(${JSON.stringify(realXlsxPath)});
          module.exports = {
            ...realXlsx,
            read() {
              throw new Error('unexpected SheetJS parser crash after materialization');
            }
          };
        `,
        loader: 'js',
        resolveDir: path.dirname(realXlsxPath)
      }));
    }
  };

  await build({
    entryPoints: [WORKER_ENTRY],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    alias: {
      '@fastgpt-sdk/otel': path.join(OTEL_SDK_DIR, 'index.ts'),
      '@fastgpt-sdk/otel/logger': path.join(OTEL_SDK_DIR, 'logger-entry.ts'),
      '@fastgpt-sdk/otel/metrics': path.join(OTEL_SDK_DIR, 'metrics-entry.ts'),
      '@fastgpt-sdk/otel/tracing': path.join(OTEL_SDK_DIR, 'tracing-entry.ts')
    },
    plugins: injectUnexpectedXlsxReadError
      ? [stubUnusedNativeDepsPlugin, faultInjectPlugin]
      : [stubUnusedNativeDepsPlugin]
  });
};

const destroyReadFilePool = async () => {
  const pool = global.workerPoll?.[WorkerNameEnum.readFile] as WorkerPool | undefined;
  if (!pool) return;

  await Promise.all(
    pool.workerQueue.map(async (item) => {
      item.worker.removeAllListeners();
      await item.worker.terminate();
    })
  );
  pool.workerQueue = [];
  pool.waitQueue = [];
  delete global.workerPoll?.[WorkerNameEnum.readFile];
};

const isJsonBody = (
  value: unknown
): value is { code: number; statusText: string; message: string; data: unknown } =>
  typeof value === 'object' &&
  value !== null &&
  'code' in value &&
  typeof value.code === 'number' &&
  'message' in value &&
  typeof value.message === 'string';

const invokeHttpHandler = async (
  handler:
    | typeof templateHandler
    | typeof backupHandler
    | typeof templateV2Handler
    | typeof backupV2Handler,
  url: string
) => {
  const { req, res } = createNextHttpContext({
    method: 'POST',
    url,
    headers: {
      host: 'localhost:3000',
      origin: 'http://localhost:3000',
      cookie: 'NEXT_LOCALE=zh-CN',
      'accept-language': 'zh-CN'
    }
  });
  await handler(req, res);
  const rawBody: unknown = vi.mocked(res.json).mock.calls[0]?.[0];
  if (!isJsonBody(rawBody)) {
    throw new Error(`Expected JSON response body, got: ${String(rawBody)}`);
  }
  return {
    httpStatus: res.statusCode,
    body: rawBody
  };
};

const createValidXlsxBuffer = () =>
  writeXlsxFixture([
    {
      name: 'Dataset',
      rows: [
        ['q', 'a', 'index', 'metadata'],
        ['问题一', '答案一', '索引一', '{"rank":1}']
      ]
    }
  ]);

const endpoints = [
  {
    name: 'template',
    url: '/api/core/dataset/collection/create/template',
    handler: templateHandler,
    expectedInvalidMessage: zhCnDataset.template_file_invalid
  },
  {
    name: 'backup',
    url: '/api/core/dataset/collection/create/backup',
    handler: backupHandler,
    expectedInvalidMessage: zhCnDataset.backup_template_invalid
  },
  {
    name: 'templateV2',
    url: '/api/core/dataset/collection/create/templateV2',
    handler: templateV2Handler,
    expectedInvalidMessage: zhCnDataset.template_file_invalid
  },
  {
    name: 'backupV2',
    url: '/api/core/dataset/collection/create/backupV2',
    handler: backupV2Handler,
    expectedInvalidMessage: zhCnDataset.backup_template_invalid
  }
] as const;

describe('structured dataset import with real readFile worker and HTTP entry', () => {
  let normalWorkerRoot = '';
  let faultyWorkerRoot = '';
  let activeWorkerRoot = '';
  let cwdSpy: ReturnType<typeof vi.spyOn>;
  let availableMemorySpy: ReturnType<typeof vi.spyOn>;

  beforeAll(async () => {
    normalWorkerRoot = mkdtempSync(path.join(tmpdir(), 'fastgpt-readfile-worker-normal-'));
    faultyWorkerRoot = mkdtempSync(path.join(tmpdir(), 'fastgpt-readfile-worker-faulty-'));
    mkdirSync(path.join(normalWorkerRoot, 'worker'), { recursive: true });
    mkdirSync(path.join(faultyWorkerRoot, 'worker'), { recursive: true });

    await Promise.all([
      buildReadFileWorkerBundle({
        outfile: path.join(normalWorkerRoot, 'worker/readFile.js')
      }),
      buildReadFileWorkerBundle({
        outfile: path.join(faultyWorkerRoot, 'worker/readFile.js'),
        injectUnexpectedXlsxReadError: true
      })
    ]);

    activeWorkerRoot = normalWorkerRoot;
    cwdSpy = vi.spyOn(process, 'cwd').mockImplementation(() => activeWorkerRoot);
    const availableMemoryBytes = Math.max(process.availableMemory(), 2 * 1024 * 1024 * 1024);
    availableMemorySpy = vi.spyOn(process, 'availableMemory').mockReturnValue(availableMemoryBytes);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    logEntries.length = 0;
    activeWorkerRoot = normalWorkerRoot;

    const config = createDefaultInstanceConfig();
    config.security.csrfEnabled = false;
    global.systemInstanceConfig = config;

    mockAuthDatasetCollectionCreate.mockResolvedValue({
      teamId: 'team-id',
      tmbId: 'tmb-id',
      isRoot: false,
      authType: 'token',
      dataset: { _id: datasetId }
    });
    mockGetDatasetModelAuthContext.mockResolvedValue(modelAuthContext);
    mockCheckDatasetIndexLimit.mockResolvedValue(undefined);
    mockUpload.mockResolvedValue(`dataset/${datasetId}/import.xlsx`);
    mockCreateCollectionAndInsertData.mockResolvedValue({
      collectionId,
      results: { insertLen: 1 }
    });
  });

  afterEach(async () => {
    await destroyReadFilePool();
  });

  afterAll(() => {
    availableMemorySpy?.mockRestore();
    cwdSpy?.mockRestore();
    if (normalWorkerRoot) rmSync(normalWorkerRoot, { recursive: true, force: true });
    if (faultyWorkerRoot) rmSync(faultyWorkerRoot, { recursive: true, force: true });
  });

  const setupXlsxUpload = ({
    buffer,
    filename = 'import.xlsx',
    getStream
  }: {
    buffer: Buffer;
    filename?: string;
    getStream?: () => Promise<Readable>;
  }) => {
    mockResolveFormData.mockResolvedValueOnce({
      data: { datasetId },
      fileMetadata: {
        path: `/tmp/${filename}`,
        originalname: filename,
        size: buffer.length
      },
      getReadStream: () => Readable.from([buffer])
    });
    mockGetDatasetFileSource.mockResolvedValueOnce(
      createS3FileSource({
        sizeBytes: buffer.length,
        metadata: { filename, extension: 'xlsx' },
        getStream: getStream ?? (async () => Readable.from([buffer]))
      })
    );
  };

  it.each(endpoints)(
    'returns HTTP 200 for valid XLSX through real worker on $name',
    async ({ handler, url }) => {
      setupXlsxUpload({ buffer: createValidXlsxBuffer() });

      const { httpStatus, body } = await invokeHttpHandler(handler, url);

      expect(httpStatus).toBe(200);
      expect(body.code).toBe(200);
      expect(mockCreateCollectionAndInsertData).toHaveBeenCalledOnce();
      expect(logEntries.filter((entry) => entry.level === 'error')).toEqual([]);
    }
  );

  it.each(endpoints)(
    'returns HTTP 400 with translated format message and zero error logs for invalid XLSX formats on $name',
    async ({ handler, url, expectedInvalidMessage }) => {
      const invalidCases = [
        {
          label: 'multi-sheet XLSX',
          buffer: writeXlsxFixture([
            {
              name: 'Sheet1',
              rows: [
                ['q', 'a'],
                ['Q1', 'A1']
              ]
            },
            { name: 'Sheet2', rows: [['extra']] }
          ])
        },
        {
          label: 'merged-cell XLSX',
          buffer: writeXlsxFixture([
            {
              name: 'Sheet1',
              rows: [
                ['q', 'a'],
                ['Q1', 'A1']
              ],
              merges: ['A2:B2']
            }
          ])
        },
        {
          label: 'corrupted non-ZIP XLSX',
          buffer: Buffer.from('not-a-valid-xlsx-archive', 'utf8')
        },
        {
          label: 'invalid-header XLSX',
          buffer: writeXlsxFixture([
            {
              name: 'Sheet1',
              rows: [
                ['wrong', 'header'],
                ['Q1', 'A1']
              ]
            }
          ])
        }
      ];

      for (const testCase of invalidCases) {
        logEntries.length = 0;
        mockCreateCollectionAndInsertData.mockClear();
        setupXlsxUpload({ buffer: testCase.buffer });

        const { httpStatus, body } = await invokeHttpHandler(handler, url);

        expect(httpStatus, testCase.label).toBe(400);
        expect(body.code, testCase.label).toBe(400);
        expect(body.message, testCase.label).toBe(expectedInvalidMessage);
        expect(mockCreateCollectionAndInsertData, testCase.label).not.toHaveBeenCalled();
        expect(
          logEntries.filter((entry) => entry.level === 'error'),
          testCase.label
        ).toEqual([]);
      }
    }
  );

  it.each([endpoints[0], endpoints[3]])(
    'returns HTTP 400 with dedicated limit message (not format hint) when XLSX exceeds data cell budget on $name',
    async ({ handler, url, expectedInvalidMessage }) => {
      const config = createDefaultInstanceConfig();
      config.security.csrfEnabled = false;
      config.performance.parse.xlsxMaxCells = 1;
      global.systemInstanceConfig = config;
      setupXlsxUpload({ buffer: createValidXlsxBuffer() });

      const { httpStatus, body } = await invokeHttpHandler(handler, url);

      expect(httpStatus).toBe(400);
      expect(body.code).toBe(400);
      expect(body.message).toBe(zhCnDataset.import_file_limit_exceeded);
      expect(body.message).not.toBe(expectedInvalidMessage);
      expect(mockCreateCollectionAndInsertData).not.toHaveBeenCalled();
      expect(logEntries.filter((entry) => entry.level === 'error')).toEqual([]);
    }
  );

  it.each(endpoints)(
    'returns HTTP 500 with generic message and operational error logs when unexpected plain Error occurs after valid XLSX materialization on $name',
    async ({ handler, url, expectedInvalidMessage }) => {
      activeWorkerRoot = faultyWorkerRoot;
      let materializedCount = 0;
      const validXlsx = createValidXlsxBuffer();
      setupXlsxUpload({
        buffer: validXlsx,
        getStream: async () => {
          materializedCount += 1;
          return Readable.from([validXlsx]);
        }
      });

      const { httpStatus, body } = await invokeHttpHandler(handler, url);

      expect(materializedCount).toBe(1);
      expect(httpStatus).toBe(500);
      expect(body.code).toBe(500);
      expect(body.message).toBe(zhCnCommon['api_error.request_failed']);
      expect(body.message).not.toBe(expectedInvalidMessage);
      expect(body.message).not.toContain('unexpected SheetJS parser crash');
      expect(mockCreateCollectionAndInsertData).not.toHaveBeenCalled();

      const errorLogs = logEntries.filter((entry) => entry.level === 'error');
      const workerCategory = LogCategories.INFRA.WORKER.join('.');
      const collectionCategory = LogCategories.MODULE.DATASET.COLLECTION.join('.');
      expect(
        errorLogs.some(
          (entry) => entry.category === workerCategory && entry.message === 'Worker task failed'
        )
      ).toBe(true);
      expect(errorLogs.some((entry) => entry.category === collectionCategory)).toBe(true);
      expect(errorLogs.some((entry) => entry.message === 'System unexpected error')).toBe(true);
    }
  );

  it('keeps S3 read failure and real worker queue timeout as HTTP 500 with generic message and error logs for valid XLSX', async () => {
    const validXlsx = createValidXlsxBuffer();

    // 1. S3 读取阶段失败（ECONNRESET 经真实 Worker loadFileError 往返）
    setupXlsxUpload({
      buffer: validXlsx,
      getStream: () =>
        Promise.reject(
          Object.assign(new Error('read ECONNRESET 10.0.0.5:9000'), { code: 'ECONNRESET' })
        )
    });
    const readFailure = await invokeHttpHandler(endpoints[3].handler, endpoints[3].url);
    expect(readFailure.httpStatus).toBe(500);
    expect(readFailure.body.message).toBe(zhCnCommon['api_error.request_failed']);
    expect(readFailure.body.message).not.toContain('10.0.0.5');
    expect(mockCreateCollectionAndInsertData).not.toHaveBeenCalled();
    expect(
      logEntries.filter(
        (entry) =>
          entry.level === 'error' &&
          entry.category === LogCategories.MODULE.DATASET.COLLECTION.join('.')
      )
    ).toHaveLength(1);
    expect(
      logEntries.filter(
        (entry) => entry.level === 'error' && entry.message === 'System unexpected error'
      )
    ).toHaveLength(1);

    // 2. 真实单线程 Worker 占槽触发排队超时
    logEntries.length = 0;
    const pool = global.workerPoll?.[WorkerNameEnum.readFile] as WorkerPool | undefined;
    expect(pool).toBeDefined();
    pool!.maxReservedThreads = 1;
    pool!.resourcePolicy!.queueTimeoutMs = 50;

    const blockerRelease = Promise.withResolvers<Readable>();
    setupXlsxUpload({
      buffer: validXlsx,
      getStream: () => blockerRelease.promise
    });
    const blockerRequest = invokeHttpHandler(endpoints[3].handler, endpoints[3].url);

    // 等待首个任务进入运行态占用唯一槽位，再提交第二个合法 XLSX 请求触发真实 queue_timeout
    await vi.waitFor(() => {
      expect(pool!.workerQueue.some((item) => item.status === 'running')).toBe(true);
    });

    setupXlsxUpload({ buffer: validXlsx });
    const queuedResult = await invokeHttpHandler(endpoints[3].handler, endpoints[3].url);

    expect(queuedResult.httpStatus).toBe(500);
    expect(queuedResult.body.message).toBe(zhCnCommon['api_error.request_failed']);
    expect(
      logEntries.some(
        (entry) =>
          entry.level === 'error' &&
          entry.category === LogCategories.INFRA.WORKER.join('.') &&
          entry.message === 'Worker task queue timeout'
      )
    ).toBe(true);
    expect(
      logEntries.some(
        (entry) =>
          entry.level === 'error' &&
          entry.category === LogCategories.MODULE.DATASET.COLLECTION.join('.')
      )
    ).toBe(true);

    blockerRelease.resolve(Readable.from([validXlsx]));
    const blockerResult = await blockerRequest;
    expect(blockerResult.httpStatus).toBe(200);
  });
});
