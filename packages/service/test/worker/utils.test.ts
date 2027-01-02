import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { z } from 'zod';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { MessageChannel, Worker } from 'node:worker_threads';
import {
  isServerConfigError,
  ServerConfigError,
  UserConfigError,
  UserError
} from '@fastgpt/global/common/error/utils';
import { getLogger as getServiceLogger } from '@fastgpt/service/common/logger/client';
import { LogCategories } from '@fastgpt/service/common/logger/categories';
import type { WorkerPool as WorkerPoolType, WorkerPoolEvent } from '@fastgpt/service/worker/utils';
import {
  createWorkerCallbackErrorSnapshot,
  createWorkerTaskErrorPayload,
  isExpectedWorkerTaskError,
  resolveWorkerTaskFailure,
  restoreWorkerTaskError
} from '@fastgpt/service/worker/utils/error';
import {
  createWorkerUploadFileHandler,
  handleWorkerUploadFileResponse
} from '@fastgpt/service/worker/utils/uploadFile';

const { mockEnv, sdkLoggerRef } = vi.hoisted(() => ({
  mockEnv: {
    MAX_HTML_TRANSFORM_CHARS: 1_000_000,
    XLSX_PARSE_MAX_ROWS: 100_000,
    XLSX_PARSE_MAX_COLUMNS: 1_000,
    XLSX_PARSE_MAX_CELLS: 1_000_000,
    XLSX_PARSE_MAX_MERGED_CELLS: 1_000_000
  },
  sdkLoggerRef: {
    current: undefined as
      | {
          debug: ReturnType<typeof vi.fn>;
          info: ReturnType<typeof vi.fn>;
          warn: ReturnType<typeof vi.fn>;
          warning: ReturnType<typeof vi.fn>;
          error: ReturnType<typeof vi.fn>;
          getChild: ReturnType<typeof vi.fn>;
          with: ReturnType<typeof vi.fn>;
        }
      | undefined
  }
}));

vi.mock('@fastgpt/service/env', () => ({
  serviceEnv: mockEnv
}));

vi.mock('@fastgpt-sdk/otel/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt-sdk/otel/logger')>();
  return {
    ...actual,
    getLogger: (...args: Parameters<typeof actual.getLogger>) =>
      sdkLoggerRef.current ?? actual.getLogger(...args)
  };
});

const { getSafeEnv, getWorkerController, getWorkerResourceLimits, WorkerPool, WorkerNameEnum } =
  await import('@fastgpt/service/worker/utils');

type WorkerErrorFixture =
  | string
  | {
      message: string;
      cause?: unknown;
      stack?: string;
      expectedTaskError?: boolean;
      errorMeta?: ReturnType<typeof createWorkerTaskErrorPayload>['errorMeta'];
    };

const toWorkerErrorFixture = (error: Error): Exclude<WorkerErrorFixture, string> => {
  const payload = createWorkerTaskErrorPayload(error);
  return {
    message: error.message,
    ...(error.cause !== undefined ? { cause: error.cause } : {}),
    ...(error.stack !== undefined ? { stack: error.stack } : {}),
    expectedTaskError: payload.expectedTaskError,
    ...(payload.errorMeta !== undefined ? { errorMeta: payload.errorMeta } : {})
  };
};

const workerScript = `
const { parentPort } = require('worker_threads');

const postWorkerError = (id, spec) => {
  const payload = typeof spec === 'string' ? { message: spec } : spec;
  const err = new Error(
    payload.message,
    payload.cause !== undefined ? { cause: payload.cause } : undefined
  );
  if (payload.stack) {
    err.stack = payload.stack;
  }
  parentPort.postMessage({
    id,
    type: 'error',
    data: err,
    ...(typeof payload.expectedTaskError === 'boolean'
      ? { expectedTaskError: payload.expectedTaskError }
      : {}),
    ...(payload.errorMeta !== undefined ? { errorMeta: payload.errorMeta } : {})
  });
};

parentPort.on('message', (message) => {
  const { id } = message;

  if (/^(loadFile|uploadFile)(Result|Error)$/.test(message.type || '')) return;

  if (message.loadFile) {
    parentPort.once('message', (response) => {
      if (response.type === 'loadFileResult') {
        if (message.waitAfterLoad) return;
        parentPort.postMessage({
          id,
          type: 'success',
          data: {
            bufferSize: response.data.bufferSize,
            firstByte: new Uint8Array(response.data.buffer)[0]
          }
        });
        return;
      }

      if (message.replaceLoadFileError) {
        postWorkerError(id, message.replaceLoadFileError);
        return;
      }

      parentPort.postMessage({ id, type: 'error', data: response.data });
    });
    parentPort.postMessage({ id, type: 'loadFile', requestId: 'load-1' });
    return;
  }

  if (message.workerError) {
    postWorkerError(id, message.workerError);
    return;
  }

  if (message.simple) {
    if (message.oom) {
      // 使用 64 KiB 小分片平稳逼近堆上限，避免单次大对象分配越过 V8 NearHeapLimit 缓冲直接中止进程。
      const chunks = [];
      while (true) chunks.push('x'.repeat(64 * 1024));
    }
    if (message.exit) {
      process.exit(0);
    }
    if (message.protocolError) {
      parentPort.postMessage({ id, type: 'unknown', data: null });
      return;
    }
    if (message.emitLog) {
      parentPort.postMessage({
        id,
        type: 'log',
        data: {
          level: 'warn',
          message: 'LiteParse WASM dependency failed, fallback to PDF.js',
          meta: { reason: 'missing_wasm' }
        }
      });
    }
    setTimeout(() => {
      parentPort.postMessage({
        id,
        type: message.fail ? 'error' : 'success',
        processingDurationMs: message.processingDurationMs,
        data: message.fail ? 'simple failure' : { payload: message.payload }
      });
    }, message.delayMs || 0);
    return;
  }

  parentPort.once('message', (response) => {
    if (response.type === 'uploadFileResult') {
      parentPort.postMessage({
        id,
        type: 'success',
        data: response.data
      });
      return;
    }

    if (message.replaceUploadFileError) {
      postWorkerError(id, message.replaceUploadFileError);
      return;
    }

    parentPort.postMessage({
      id,
      type: 'error',
      data: response.data
    });
  });

  parentPort.postMessage({
    id,
    type: 'uploadFile',
    requestId: 'upload-1',
    data: {
      name: 'image.png',
      mime: 'image/png',
      buffer: new Uint8Array([1, 2, 3]).buffer
    }
  });
});
`;

describe('worker/utils getSafeEnv', () => {
  it('将 XLSX 解析限制透传给 worker', () => {
    expect(getSafeEnv()).toMatchObject({
      XLSX_PARSE_MAX_ROWS: '100000',
      XLSX_PARSE_MAX_COLUMNS: '1000',
      XLSX_PARSE_MAX_CELLS: '1000000',
      XLSX_PARSE_MAX_MERGED_CELLS: '1000000'
    });
  });
});

describe('worker/utils WorkerPool', () => {
  let tmpDir: string;
  let cwdSpy: ReturnType<typeof vi.spyOn>;
  const pools: Array<WorkerPoolType<any, any>> = [];

  const createLogger = () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn()
  });

  /** 复用真实 common/logger/client 包装层，验证 UserConfigError 在 WorkerPool 日志中被降为仅本地 info(otel: false)。 */
  const createLocalWrappedLogger = () => {
    const backend = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      warning: vi.fn(),
      error: vi.fn(),
      getChild: vi.fn(),
      with: vi.fn()
    };
    sdkLoggerRef.current = backend;
    try {
      return { logger: getServiceLogger(LogCategories.INFRA.WORKER), backend };
    } finally {
      sdkLoggerRef.current = undefined;
    }
  };

  const createPool = <Props, Response>(
    options: ConstructorParameters<typeof WorkerPool<Props, Response>>[0]
  ) => {
    const pool = new WorkerPool<Props, Response>(options);
    pools.push(pool);
    return pool;
  };

  /** 启动一个占用兜底槽位的阻塞任务，确保测试并发排队时的前置在途条件可预期。 */
  const startBlockingTask = async <
    Props extends Record<string, any> & { loadFile?: true; resourceBytes?: number },
    Response
  >(
    pool: WorkerPoolType<Props, Response>,
    resourceBytes = 0
  ) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const loadFile = vi.fn(async () => {
      await gate;
      return {
        buffer: new Uint8Array([1]).buffer,
        bufferSize: 1,
        metadata: { extension: 'txt' }
      };
    });
    const promise = pool.run({ loadFile: true, resourceBytes } as Props, undefined, { loadFile });
    await vi.waitFor(() => expect(loadFile).toHaveBeenCalledTimes(1));
    return { promise, release };
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fastgpt-worker-test-'));
    fs.mkdirSync(path.join(tmpDir, 'worker'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'worker', 'readFile.js'), workerScript);
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(tmpDir);
  });

  afterEach(async () => {
    await Promise.all(
      pools.flatMap((pool) =>
        pool.workerQueue.map(async (item) => {
          clearTimeout(item.timeoutId);
          clearTimeout(item.idleTimeoutId);
          item.worker.removeAllListeners();
          await item.worker.terminate();
        })
      )
    );
    pools.forEach((pool) => {
      clearTimeout(pool.queuePollTimeoutId);
      pool.waitQueue.forEach((task) => clearTimeout(task.queueTimeoutId));
    });
    pools.length = 0;
    if (global.workerPoll) delete global.workerPoll[WorkerNameEnum.workflowBuilderMermaid];
    cwdSpy.mockRestore();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.useRealTimers();
  });

  it('复用构建后的线程，运行时保持引用，空闲时释放引用', async () => {
    fs.writeFileSync(path.join(tmpDir, 'worker', 'workflowBuilderMermaid.js'), workerScript);
    const ref = vi.spyOn(Worker.prototype, 'ref');
    const unref = vi.spyOn(Worker.prototype, 'unref');
    const options = {
      name: WorkerNameEnum.workflowBuilderMermaid,
      maxReservedThreads: 1,
      logger: createLogger()
    };
    const pool = getWorkerController<{ simple: true; payload: string }, { payload: string }>(
      options
    );
    pools.push(pool);
    expect(getWorkerController(options)).toBe(pool);

    try {
      for (const payload of ['first', 'second']) {
        await expect(pool.run({ simple: true, payload })).resolves.toEqual({ payload });
      }
      expect(pool.workerQueue).toHaveLength(1);
      expect(ref).toHaveBeenCalledTimes(2);
      expect(unref).toHaveBeenCalledTimes(3);
      expect(pool.workerQueue[0].status).toBe('idle');
    } finally {
      ref.mockRestore();
      unref.mockRestore();
    }
  });

  it('忙碌线程在配置版本变化后完成当前任务即回收，不再接单', async () => {
    fs.writeFileSync(path.join(tmpDir, 'worker', 'workflowBuilderMermaid.js'), workerScript);
    const pool = createPool<{ simple: true; delayMs: number }, { payload?: string }>({
      name: WorkerNameEnum.workflowBuilderMermaid,
      maxReservedThreads: 1,
      workerEnvVersion: 'v1'
    });

    const task = pool.run({ simple: true, delayMs: 50 });
    expect(pool.workerQueue[0]?.status).toBe('running');

    // 任务运行期间切换环境版本：不能立刻杀掉任务，但完成后不能继续复用旧线程。
    pool.refreshRuntimeConfig({ workerEnvVersion: 'v2' });
    await expect(task).resolves.toEqual({ payload: undefined });

    expect(pool.workerQueue).toHaveLength(0);
  });

  it('大资源任务完成后立即回收线程，小任务继续复用', async () => {
    fs.writeFileSync(path.join(tmpDir, 'worker', 'workflowBuilderMermaid.js'), workerScript);
    const logger = createLogger();
    const pool = createPool<
      { simple: true; payload: string; resourceBytes: number },
      { payload: string }
    >({
      name: WorkerNameEnum.workflowBuilderMermaid,
      maxReservedThreads: 1,
      logger,
      resourcePolicy: {
        getTaskResourceBytes: ({ resourceBytes }) => resourceBytes,
        getResourceSnapshot: () => ({
          availableResourceBytes: Number.MAX_SAFE_INTEGER,
          maximumTaskResourceBytes: Number.MAX_SAFE_INTEGER
        }),
        queueTimeoutMs: 1000
      },
      shouldRecycleWorkerAfterTask: ({ resourceBytes }) => resourceBytes >= 100
    });

    await expect(pool.run({ simple: true, payload: 'small', resourceBytes: 50 })).resolves.toEqual({
      payload: 'small'
    });
    expect(pool.workerQueue).toHaveLength(1);
    expect(pool.workerQueue[0].status).toBe('idle');

    await expect(pool.run({ simple: true, payload: 'large', resourceBytes: 200 })).resolves.toEqual(
      { payload: 'large' }
    );
    expect(pool.workerQueue).toHaveLength(0);
    expect(logger.debug).toHaveBeenCalledWith(
      'Worker thread deleted',
      expect.objectContaining({ reason: 'resource_recycle' })
    );
  });

  it('回收资源线程时等待终止完成后再派发等待任务并释放预留', async () => {
    fs.writeFileSync(path.join(tmpDir, 'worker', 'workflowBuilderMermaid.js'), workerScript);
    const pool = createPool<
      { simple: true; payload: string; delayMs?: number; resourceBytes: number },
      { payload: string }
    >({
      name: WorkerNameEnum.workflowBuilderMermaid,
      maxReservedThreads: 1,
      logger: createLogger(),
      resourcePolicy: {
        getTaskResourceBytes: ({ resourceBytes }) => resourceBytes,
        getResourceSnapshot: () => ({
          availableResourceBytes: Number.MAX_SAFE_INTEGER,
          maximumTaskResourceBytes: Number.MAX_SAFE_INTEGER
        }),
        queueTimeoutMs: 1000
      },
      shouldRecycleWorkerAfterTask: ({ resourceBytes }) => resourceBytes >= 100
    });

    const large = pool.run({
      simple: true,
      payload: 'large',
      delayMs: 30,
      resourceBytes: 200
    });
    const worker = pool.workerQueue[0]?.worker;
    expect(worker).toBeDefined();
    const originalTerminate = worker!.terminate.bind(worker!);
    let releaseTerminate!: () => void;
    const terminate = vi.spyOn(worker!, 'terminate').mockImplementation(
      () =>
        new Promise<number>((resolve) => {
          releaseTerminate = () => {
            void originalTerminate().then(resolve);
          };
        })
    );

    await expect(large).resolves.toEqual({ payload: 'large' });
    expect(pool.workerQueue).toHaveLength(0);
    expect(pool.reservedResourceBytes).toBe(200);

    const next = pool.run({ simple: true, payload: 'next', resourceBytes: 10 });
    expect(pool.waitQueue).toHaveLength(1);
    expect(pool.workerQueue).toHaveLength(0);

    releaseTerminate();
    await expect(next).resolves.toEqual({ payload: 'next' });
    expect(pool.reservedResourceBytes).toBe(0);
    expect(pool.workerQueue).toHaveLength(1);
    terminate.mockRestore();
  });

  it('回收中线程仍持有预留时，双槽位池不会绕过内存预算提前派发', async () => {
    fs.writeFileSync(path.join(tmpDir, 'worker', 'workflowBuilderMermaid.js'), workerScript);
    const pool = createPool<
      { simple: true; payload: string; delayMs?: number; resourceBytes: number },
      { payload: string }
    >({
      name: WorkerNameEnum.workflowBuilderMermaid,
      maxReservedThreads: 2,
      logger: createLogger(),
      getTaskType: ({ payload }) => payload,
      resourcePolicy: {
        getTaskResourceBytes: ({ resourceBytes }) => resourceBytes,
        getResourceSnapshot: () => ({
          availableResourceBytes: 100,
          maximumTaskResourceBytes: 100
        }),
        queueTimeoutMs: 1000
      },
      shouldRecycleWorkerAfterTask: ({ taskType }) => taskType === 'recycle'
    });

    const first = pool.run({
      simple: true,
      payload: 'recycle',
      delayMs: 30,
      resourceBytes: 80
    });
    const worker = pool.workerQueue[0]?.worker;
    expect(worker).toBeDefined();
    const originalTerminate = worker!.terminate.bind(worker!);
    let releaseTerminate!: () => void;
    const terminate = vi.spyOn(worker!, 'terminate').mockImplementation(
      () =>
        new Promise<number>((resolve) => {
          releaseTerminate = () => {
            void originalTerminate().then(resolve);
          };
        })
    );

    await expect(first).resolves.toEqual({ payload: 'recycle' });
    expect(pool.workerQueue).toHaveLength(0);
    expect(pool.reservedResourceBytes).toBe(80);

    const second = pool.run({ simple: true, payload: 'next', resourceBytes: 80 });
    expect(pool.waitQueue).toHaveLength(1);
    expect(pool.workerQueue).toHaveLength(0);
    expect(pool.reservedResourceBytes).toBe(80);

    releaseTerminate();
    await expect(second).resolves.toEqual({ payload: 'next' });
    expect(pool.reservedResourceBytes).toBe(0);
    expect(pool.workerQueue).toHaveLength(1);
    terminate.mockRestore();
  });

  it('处理 worker 单向 log 中间事件并经由主线程 logger 输出，不提前结束任务', async () => {
    const logger = createLogger();
    const pool = createPool<{ simple: true; emitLog: true; payload: string }, { payload: string }>({
      name: WorkerNameEnum.readFile,
      maxReservedThreads: 1,
      getTaskType: () => 'pdf',
      logger
    });

    await expect(pool.run({ simple: true, emitLog: true, payload: 'ok' })).resolves.toEqual({
      payload: 'ok'
    });
    expect(logger.warn).toHaveBeenCalledWith(
      'LiteParse WASM dependency failed, fallback to PDF.js',
      expect.objectContaining({
        reason: 'missing_wasm',
        workerName: WorkerNameEnum.readFile,
        taskType: 'pdf'
      })
    );
    expect(pool.workerQueue[0]?.status).toBe('idle');
  });

  it('处理 worker 通用 uploadFile 中间事件，不提前结束任务', async () => {
    const pool = createPool<{ payload: string }, { key: string }>({
      name: WorkerNameEnum.readFile,
      maxReservedThreads: 1
    });
    const uploadFile = vi.fn().mockResolvedValue({
      key: 'parsed/image.png'
    });

    const result = await pool.run({ payload: 'run' }, undefined, { uploadFile });

    expect(uploadFile).toHaveBeenCalledWith({
      name: 'image.png',
      mime: 'image/png',
      buffer: expect.any(ArrayBuffer)
    });
    expect(result).toEqual({
      key: 'parsed/image.png'
    });
    expect(pool.workerQueue[0].status).toBe('idle');
  });

  it('uploadFile handler 失败时把错误回传给 worker，并还原预期业务错误类型', async () => {
    const logger = createLogger();
    const postMessageSpy = vi.spyOn(Worker.prototype, 'postMessage');
    const pool = createPool<
      {
        payload: string;
        replaceUploadFileError?: WorkerErrorFixture;
      },
      { key: string; src: string }
    >({
      name: WorkerNameEnum.readFile,
      maxReservedThreads: 1,
      logger
    });
    try {
      const uploadError = new Error('upload failed');
      const uploadFile = vi.fn().mockRejectedValue(uploadError);

      await expect(pool.run({ payload: 'run' }, undefined, { uploadFile })).rejects.toEqual(
        uploadError
      );
      expect(logger.error).toHaveBeenCalledWith(
        'Worker task failed',
        expect.objectContaining({ eventName: 'worker.task.failed', error: uploadError })
      );

      postMessageSpy.mockClear();
      const userUploadError = new UserError('Image upload rejected', '图片大小超限');
      const userUploadFile = vi.fn().mockRejectedValue(userUploadError);
      const rejected = await pool
        .run({ payload: 'run-user-error' }, undefined, { uploadFile: userUploadFile })
        .catch((error: unknown) => error);

      expect(postMessageSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'uploadFileError',
          errorMeta: expect.objectContaining({
            kind: 'UserError',
            message: 'Image upload rejected',
            displayMessage: '图片大小超限'
          })
        })
      );
      expect(rejected).toBeInstanceOf(UserError);
      expect(rejected).toMatchObject({
        name: 'UserError',
        message: 'Image upload rejected',
        displayMessage: '图片大小超限'
      });
      expect(logger.warn).toHaveBeenCalledWith(
        'Worker task failed',
        expect.objectContaining({ eventName: 'worker.task.failed', error: rejected })
      );

      // 前一次 uploadFile 抛预期 UserError，后续 worker 改抛普通 Error 或真实 ServerConfigError（含终态 false）仍须记 error。
      logger.warn.mockClear();
      logger.error.mockClear();
      const serverErr = new ServerConfigError('Default OCR model disabled', '默认模型不可用');
      const replacedServer = await pool
        .run(
          {
            payload: 'run-upload-replaced-server',
            replaceUploadFileError: toWorkerErrorFixture(serverErr)
          },
          undefined,
          { uploadFile: userUploadFile }
        )
        .catch((error: unknown) => error);

      expect(replacedServer).toBeInstanceOf(ServerConfigError);
      expect(isServerConfigError(replacedServer)).toBe(true);
      expect(logger.error).toHaveBeenCalledWith(
        'Worker task failed',
        expect.objectContaining({ eventName: 'worker.task.failed', error: replacedServer })
      );
      expect(logger.warn).not.toHaveBeenCalledWith('Worker task failed', expect.anything());
    } finally {
      postMessageSpy.mockRestore();
    }
  });

  it('worker 线程抛出 UserError / UserConfigError 经结构化克隆回传后记为 warn 并还原实例', async () => {
    const logger = createLogger();
    const pool = createPool<{ workerError: WorkerErrorFixture }, never>({
      name: WorkerNameEnum.readFile,
      maxReservedThreads: 1,
      logger
    });

    const userError = new UserError(
      'The current file extension is "zip". Only the following file types are supported: txt.',
      '不支持的文件类型',
      { cause: { code: 'UNSUPPORTED_EXT' } }
    );
    const rejectedUserError = await pool
      .run({ workerError: toWorkerErrorFixture(userError) })
      .catch((error: unknown) => error);

    expect(rejectedUserError).toBeInstanceOf(UserError);
    expect(rejectedUserError).toMatchObject({
      name: 'UserError',
      message: userError.message,
      displayMessage: '不支持的文件类型',
      cause: { code: 'UNSUPPORTED_EXT' }
    });
    expect((rejectedUserError as Error).stack).toBe(userError.stack);
    expect(logger.warn).toHaveBeenCalledWith(
      'Worker task failed',
      expect.objectContaining({ eventName: 'worker.task.failed', error: rejectedUserError })
    );
    expect(logger.error).not.toHaveBeenCalled();

    const userConfigError = new UserConfigError('Invalid parser endpoint', '解析地址配置错误');
    const rejectedConfigError = await pool
      .run({ workerError: toWorkerErrorFixture(userConfigError) })
      .catch((error: unknown) => error);

    expect(rejectedConfigError).toBeInstanceOf(UserConfigError);
    expect(rejectedConfigError).toMatchObject({
      name: 'UserConfigError',
      message: 'Invalid parser endpoint',
      displayMessage: '解析地址配置错误'
    });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('worker 线程抛出 ServerConfigError、占位符域名异常或普通 Error 保留 error 日志级别', async () => {
    const logger = createLogger();
    const pool = createPool<{ workerError: WorkerErrorFixture }, never>({
      name: WorkerNameEnum.readFile,
      maxReservedThreads: 1,
      logger
    });

    const serverConfigError = new ServerConfigError('Default OCR model disabled', '默认模型不可用');
    const rejectedServerError = await pool
      .run({ workerError: toWorkerErrorFixture(serverConfigError) })
      .catch((error: unknown) => error);

    expect(rejectedServerError).toBeInstanceOf(ServerConfigError);
    expect(isServerConfigError(rejectedServerError)).toBe(true);
    expect(rejectedServerError).toMatchObject({
      name: 'ServerConfigError',
      message: 'Default OCR model disabled',
      displayMessage: '默认模型不可用'
    });

    const placeholderUserError = new UserError(
      'getaddrinfo ENOTFOUND seedream.example.com',
      '下载失败'
    );
    const rejectedPlaceholder = await pool
      .run({ workerError: toWorkerErrorFixture(placeholderUserError) })
      .catch((error: unknown) => error);

    expect(rejectedPlaceholder).toBeInstanceOf(UserError);
    expect(rejectedPlaceholder).toMatchObject({ displayMessage: '下载失败' });

    const plainError = new Error('Unexpected WASM trap');
    const rejectedPlain = await pool
      .run({ workerError: toWorkerErrorFixture(plainError) })
      .catch((error: unknown) => error);

    expect(rejectedPlain).toBeInstanceOf(Error);
    expect(rejectedPlain).not.toBeInstanceOf(UserError);
    expect(logger.error).toHaveBeenCalledTimes(3);
    expect(logger.warn).not.toHaveBeenCalledWith('Worker task failed', expect.anything());
  });

  it('worker 线程抛出 UserConfigError 经真实 logger 仍仅本地记录（info + otel: false）', async () => {
    const { logger, backend } = createLocalWrappedLogger();
    const pool = createPool<{ workerError?: WorkerErrorFixture; loadFile?: true }, never>({
      name: WorkerNameEnum.readFile,
      maxReservedThreads: 1,
      logger
    });
    backend.info.mockClear();

    const workerConfigError = new UserConfigError('Invalid parser endpoint', '解析地址配置错误');
    const rejectedFromWorker = await pool
      .run({ workerError: toWorkerErrorFixture(workerConfigError) })
      .catch((error: unknown) => error);

    expect(rejectedFromWorker).toBeInstanceOf(UserConfigError);
    expect(backend.warn).not.toHaveBeenCalled();
    expect(backend.error).not.toHaveBeenCalled();
    expect(backend.info).toHaveBeenCalledWith(
      'Worker task failed',
      expect.objectContaining({
        eventName: 'worker.task.failed',
        error: rejectedFromWorker,
        otel: false
      })
    );

    backend.info.mockClear();
    const loadConfigError = new UserConfigError('Invalid source URL', '文件地址无效');
    const rejectedFromLoad = await pool
      .run({ loadFile: true }, undefined, { loadFile: vi.fn().mockRejectedValue(loadConfigError) })
      .catch((error: unknown) => error);

    expect(rejectedFromLoad).toBeInstanceOf(UserConfigError);
    expect(backend.warn).not.toHaveBeenCalled();
    expect(backend.error).not.toHaveBeenCalled();
    expect(backend.info).toHaveBeenCalledWith(
      'Worker task failed',
      expect.objectContaining({
        eventName: 'worker.task.failed',
        error: rejectedFromLoad,
        otel: false
      })
    );
  });

  it('loadFile handler 抛出 UserError 经 worker 往返后保留实例与 warn；worker 改抛普通 Error / ServerConfigError 记为 error', async () => {
    const logger = createLogger();
    const postMessageSpy = vi.spyOn(Worker.prototype, 'postMessage');
    const pool = createPool<
      {
        loadFile: true;
        replaceLoadFileError?: WorkerErrorFixture;
      },
      never
    >({
      name: WorkerNameEnum.readFile,
      maxReservedThreads: 1,
      logger
    });

    const sourceError = new UserError('File exceeds maximum allowed size', '文件超过大小限制');
    const loadFile = vi.fn().mockRejectedValue(sourceError);

    try {
      // 1. 原 UserError 原样回传（旧协议缺失终态分类）：回包附带 errorMeta，主线程还原实例并记 warn。
      const rejected = await pool
        .run({ loadFile: true }, undefined, { loadFile })
        .catch((error: unknown) => error);

      expect(postMessageSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'loadFileError',
          errorMeta: expect.objectContaining({
            kind: 'UserError',
            message: 'File exceeds maximum allowed size',
            displayMessage: '文件超过大小限制'
          })
        }),
        undefined
      );
      expect(rejected).toBeInstanceOf(UserError);
      expect(rejected).toMatchObject({
        name: 'UserError',
        message: 'File exceeds maximum allowed size',
        displayMessage: '文件超过大小限制'
      });
      expect(logger.warn).toHaveBeenCalledWith(
        'Worker task failed',
        expect.objectContaining({ eventName: 'worker.task.failed', error: rejected })
      );
      expect(logger.error).not.toHaveBeenCalled();

      // 2. worker 改抛普通 Error（旧协议缺失终态分类）：无法关联回调错误，不继承 warn，记 error。
      logger.warn.mockClear();
      logger.error.mockClear();
      const replacedLegacy = await pool
        .run({ loadFile: true, replaceLoadFileError: 'Worker replaced error' }, undefined, {
          loadFile
        })
        .catch((error: unknown) => error);

      expect(replacedLegacy).toBeInstanceOf(Error);
      expect(replacedLegacy).not.toBeInstanceOf(UserError);
      expect((replacedLegacy as Error).message).toBe('Worker replaced error');
      expect(logger.error).toHaveBeenCalledWith(
        'Worker task failed',
        expect.objectContaining({ eventName: 'worker.task.failed', error: replacedLegacy })
      );
      expect(logger.warn).not.toHaveBeenCalledWith('Worker task failed', expect.anything());

      // 3. worker 改抛普通 Error（终态显式 expectedTaskError: false）：终态 false 优先，记 error。
      logger.warn.mockClear();
      logger.error.mockClear();
      const replacedExplicit = await pool
        .run(
          {
            loadFile: true,
            replaceLoadFileError: {
              message: 'Worker replaced explicit error',
              expectedTaskError: false
            }
          },
          undefined,
          { loadFile }
        )
        .catch((error: unknown) => error);

      expect(replacedExplicit).toBeInstanceOf(Error);
      expect(replacedExplicit).not.toBeInstanceOf(UserError);
      expect(logger.error).toHaveBeenCalledWith(
        'Worker task failed',
        expect.objectContaining({ eventName: 'worker.task.failed', error: replacedExplicit })
      );
      expect(logger.warn).not.toHaveBeenCalledWith('Worker task failed', expect.anything());

      // 4. worker 改抛真实 ServerConfigError（终态 expectedTaskError: false + errorMeta）：还原品牌实例并记 error。
      logger.warn.mockClear();
      logger.error.mockClear();
      const serverConfigError = new ServerConfigError(
        'Default OCR model disabled',
        '默认模型不可用'
      );
      const replacedServer = await pool
        .run(
          {
            loadFile: true,
            replaceLoadFileError: toWorkerErrorFixture(serverConfigError)
          },
          undefined,
          { loadFile }
        )
        .catch((error: unknown) => error);

      expect(replacedServer).toBeInstanceOf(ServerConfigError);
      expect(isServerConfigError(replacedServer)).toBe(true);
      expect(replacedServer).toMatchObject({
        name: 'ServerConfigError',
        message: 'Default OCR model disabled',
        displayMessage: '默认模型不可用'
      });
      expect(logger.error).toHaveBeenCalledWith(
        'Worker task failed',
        expect.objectContaining({ eventName: 'worker.task.failed', error: replacedServer })
      );
      expect(logger.warn).not.toHaveBeenCalledWith('Worker task failed', expect.anything());
    } finally {
      postMessageSpy.mockRestore();
    }
  });

  it('loadFile 抛出仅靠 code 识别的网络错误跨线程丢 code 后仍按同一回调错误记 warn 并保留 code', async () => {
    const logger = createLogger();
    const postMessageSpy = vi.spyOn(Worker.prototype, 'postMessage');
    const pool = createPool<{ loadFile: true }, never>({
      name: WorkerNameEnum.readFile,
      maxReservedThreads: 1,
      logger
    });
    // 消息本身不含错误码（如 Axios 超时/网络异常），跨 postMessage 后结构化克隆会剥离 .code。
    const networkError = Object.assign(new Error('timeout of 30000ms exceeded'), {
      code: 'ECONNABORTED'
    });
    const loadFile = vi.fn().mockRejectedValue(networkError);

    try {
      const rejected = await pool
        .run({ loadFile: true }, undefined, { loadFile })
        .catch((error: unknown) => error);

      expect(postMessageSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'loadFileError',
          errorMeta: expect.objectContaining({
            kind: 'Error',
            message: 'timeout of 30000ms exceeded',
            code: 'ECONNABORTED'
          })
        }),
        undefined
      );
      expect(rejected).toBeInstanceOf(Error);
      expect(rejected).toMatchObject({
        message: 'timeout of 30000ms exceeded',
        code: 'ECONNABORTED'
      });
      expect(logger.warn).toHaveBeenCalledWith(
        'Worker task failed',
        expect.objectContaining({ eventName: 'worker.task.failed', error: rejected })
      );
      expect(logger.error).not.toHaveBeenCalled();
    } finally {
      postMessageSpy.mockRestore();
    }
  });

  it.each([
    [
      '外部 DNS 错误',
      Object.assign(new Error('getaddrinfo ENOTFOUND www.lntour.gov.cn'), { code: 'ENOTFOUND' })
    ],
    ['用户业务错误', new UserError('File exceeds maximum allowed size', '文件过大')]
  ])('loadFile handler 遇%s时使用 warn 记录并不掩盖任务失败', async (_name, error) => {
    const logger = createLogger();
    const pool = createPool<{ loadFile: true }, never>({
      name: WorkerNameEnum.readFile,
      maxReservedThreads: 1,
      logger
    });
    const loadFile = vi.fn().mockRejectedValue(error);

    await expect(pool.run({ loadFile: true }, undefined, { loadFile })).rejects.toThrow(
      error.message
    );

    expect(logger.warn).toHaveBeenCalledWith(
      'Worker task failed',
      expect.objectContaining({ eventName: 'worker.task.failed' })
    );
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('loadFile handler 的网络错误不区分任务来源，内部 S3 同样降级为 warn', async () => {
    const logger = createLogger();
    const pool = createPool<{ loadFile: true; sourceKind: 's3' }, never>({
      name: WorkerNameEnum.readFile,
      maxReservedThreads: 1,
      logger
    });
    // 来源不再参与判定：即使任务来自内部 S3，错误形态相同就同样降级，来源相关的处理交给上游
    const s3Error = Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:9000'), {
      code: 'ECONNREFUSED'
    });
    const loadFile = vi.fn().mockRejectedValue(s3Error);

    await expect(
      pool.run({ loadFile: true, sourceKind: 's3' }, undefined, { loadFile })
    ).rejects.toThrow('connect ECONNREFUSED 10.0.0.5:9000');

    expect(logger.warn).toHaveBeenCalledWith(
      'Worker task failed',
      expect.objectContaining({ eventName: 'worker.task.failed' })
    );
    expect(logger.error).not.toHaveBeenCalled();
  });

  it.each([
    [
      '未配置的占位符域名',
      Object.assign(new Error('getaddrinfo ENOTFOUND seedream.example.com'), { code: 'ENOTFOUND' })
    ],
    [
      '完整 URL 中的占位符域名',
      Object.assign(new Error('Failed to download https://seedream.example.com/file'), {
        code: 'ETIMEDOUT'
      })
    ],
    [
      '带展示文案的占位符异常',
      new UserError('getaddrinfo ENOTFOUND seedream.example.com', 'Download failed')
    ],
    [
      'DNS 内存不足',
      Object.assign(new Error('getaddrinfo EAI_MEMORY files.acme.org'), { code: 'EAI_MEMORY' })
    ]
  ])('loadFile handler 遇%s保留 error 记录', async (_name, error) => {
    const logger = createLogger();
    const pool = createPool<{ loadFile: true }, never>({
      name: WorkerNameEnum.readFile,
      maxReservedThreads: 1,
      logger
    });
    const loadFile = vi.fn().mockRejectedValue(error);

    await expect(pool.run({ loadFile: true }, undefined, { loadFile })).rejects.toThrow(
      error.message
    );

    expect(logger.error).toHaveBeenCalledWith(
      'Worker task failed',
      expect.objectContaining({ eventName: 'worker.task.failed' })
    );
    expect(logger.warn).not.toHaveBeenCalledWith('Worker task failed', expect.anything());
  });

  it('预估资源超过单任务安全上限时立即拒绝且不创建 worker', async () => {
    const pool = createPool<{ resourceBytes: number }, never>({
      name: WorkerNameEnum.readFile,
      maxReservedThreads: 2,
      resourcePolicy: {
        getTaskResourceBytes: (data) => data.resourceBytes,
        getResourceSnapshot: () => ({
          availableResourceBytes: 100,
          maximumTaskResourceBytes: 80
        }),
        queueTimeoutMs: 100
      }
    });

    const onFinished = vi.fn();
    await expect(pool.run({ resourceBytes: 81 }, undefined, { onFinished })).rejects.toMatchObject({
      name: 'WorkerTaskResourceLimitError'
    });
    expect(onFinished).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ outcome: 'resource_limit', executionDurationMs: 0 })
    );
    expect(pool.workerQueue).toHaveLength(0);
    expect(pool.waitQueue).toHaveLength(0);
  });

  it('原子预留运行任务资源，完成后释放并唤醒等待任务', async () => {
    type Task = {
      simple: true;
      payload: string;
      delayMs: number;
      resourceBytes: number;
    };
    const pool = createPool<Task, { payload: string }>({
      name: WorkerNameEnum.readFile,
      maxReservedThreads: 2,
      resourcePolicy: {
        getTaskResourceBytes: (data) => data.resourceBytes,
        getResourceSnapshot: () => ({
          availableResourceBytes: 100,
          maximumTaskResourceBytes: 100
        }),
        queueTimeoutMs: 1000
      }
    });

    const first = pool.run({ simple: true, payload: 'first', delayMs: 40, resourceBytes: 70 });
    const second = pool.run({ simple: true, payload: 'second', delayMs: 1, resourceBytes: 40 });

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(pool.reservedResourceBytes).toBe(70);
    expect(pool.workerQueue).toHaveLength(1);
    expect(pool.waitQueue).toHaveLength(1);

    await expect(Promise.all([first, second])).resolves.toEqual([
      { payload: 'first' },
      { payload: 'second' }
    ]);
    expect(pool.reservedResourceBytes).toBe(0);
    expect(pool.waitQueue).toHaveLength(0);
  });

  it('队首任务暂时放不下时允许更小的后续任务执行', async () => {
    type Task = {
      simple: true;
      payload: string;
      delayMs: number;
      resourceBytes: number;
    };
    const pool = createPool<Task, { payload: string }>({
      name: WorkerNameEnum.readFile,
      maxReservedThreads: 2,
      resourcePolicy: {
        getTaskResourceBytes: (data) => data.resourceBytes,
        getResourceSnapshot: () => ({
          availableResourceBytes: 100,
          maximumTaskResourceBytes: 100
        }),
        queueTimeoutMs: 1000
      }
    });

    const running = pool.run({ simple: true, payload: 'running', delayMs: 50, resourceBytes: 60 });
    const large = pool.run({ simple: true, payload: 'large', delayMs: 1, resourceBytes: 50 });
    const small = pool.run({ simple: true, payload: 'small', delayMs: 1, resourceBytes: 30 });

    await expect(small).resolves.toEqual({ payload: 'small' });
    expect(pool.waitQueue).toHaveLength(1);
    expect(pool.waitQueue[0].data.payload).toBe('large');
    await expect(Promise.all([running, large])).resolves.toEqual([
      { payload: 'running' },
      { payload: 'large' }
    ]);
  });

  it('资源持续不足时保底运行 1 个在途任务，后续排队任务按配置触发排队超时', async () => {
    const logger = createLogger();
    const observe = vi.fn();
    const pool = createPool<
      { loadFile?: true; simple?: true; payload?: string; resourceBytes: number },
      { bufferSize?: number; firstByte?: number; payload?: string }
    >({
      name: WorkerNameEnum.readFile,
      maxReservedThreads: 2,
      logger,
      observe,
      getTaskType: () => 'doc',
      resourcePolicy: {
        getTaskResourceBytes: (data) => data.resourceBytes,
        getResourceSnapshot: () => ({
          availableResourceBytes: 0,
          maximumTaskResourceBytes: 100,
          memoryDetails: {
            constrainedMemoryBytes: 1000,
            availableMemoryBytes: 200,
            safetyReserveBytes: 200,
            maximumSafeTaskMemoryBytes: 800,
            currentlySchedulableMemoryBytes: 0
          }
        }),
        queueTimeoutMs: 20
      }
    });

    const blocker = await startBlockingTask(pool, 1);

    await expect(
      pool.run({ simple: true, payload: 'queued', resourceBytes: 1 })
    ).rejects.toMatchObject({
      name: 'WorkerTaskQueueTimeoutError'
    });
    expect(pool.workerQueue).toHaveLength(1);
    expect(pool.waitQueue).toHaveLength(0);
    expect(logger.error).toHaveBeenCalledWith(
      'Worker task queue timeout',
      expect.objectContaining({
        eventName: 'worker.task.queue_timeout',
        taskType: 'doc',
        queueLength: 0,
        memoryUsedBytes: 800,
        memoryUsedRatio: 0.8
      })
    );

    blocker.release();
    await expect(blocker.promise).resolves.toEqual({ bufferSize: 1, firstByte: 1 });
    expect(observe).toHaveBeenCalledTimes(3);
    expect(observe).toHaveBeenNthCalledWith(2, {
      type: 'finished',
      taskType: 'doc',
      outcome: 'queue_timeout',
      queueDurationMs: expect.any(Number),
      executionDurationMs: 0,
      firstTask: false
    });
    expect(observe.mock.calls[1][0].queueDurationMs).toBeGreaterThan(0);
  });

  it('无在途任务时兜底放行 1 个任务，仅在已有在途任务且额外内存准入不满足时排队等待余量恢复', async () => {
    let availableResourceBytes = 0;
    const pool = createPool<
      { loadFile?: true; simple?: true; payload?: string },
      { bufferSize?: number; firstByte?: number; payload?: string }
    >({
      name: WorkerNameEnum.readFile,
      maxReservedThreads: 2,
      resourcePolicy: {
        getTaskResourceBytes: () => 0,
        getResourceSnapshot: () => ({
          availableResourceBytes,
          maximumTaskResourceBytes: 100
        }),
        canRunTask: ({ resourceSnapshot }) => resourceSnapshot.availableResourceBytes > 0,
        queueTimeoutMs: 1000,
        resourcePollIntervalMs: 5
      }
    });

    // 即使 availableResourceBytes=0 且 canRunTask=false，首个任务仍通过最小 1 兜底启动。
    const first = await startBlockingTask(pool);

    const second = pool.run({ simple: true, payload: 'scheduled' });
    expect(pool.waitQueue).toHaveLength(1);
    expect(pool.workerQueue).toHaveLength(1);

    availableResourceBytes = 1;
    await expect(second).resolves.toEqual({ payload: 'scheduled' });
    expect(pool.waitQueue).toHaveLength(0);

    first.release();
    await expect(first.promise).resolves.toEqual({ bufferSize: 1, firstByte: 1 });
  });

  it('等待队列不设置任务数量或预估资源总量上限', async () => {
    const pool = createPool<
      { loadFile?: true; simple?: true; payload?: string; resourceBytes: number },
      { bufferSize?: number; firstByte?: number; payload?: string }
    >({
      name: WorkerNameEnum.readFile,
      maxReservedThreads: 2,
      resourcePolicy: {
        getTaskResourceBytes: (data) => data.resourceBytes,
        getResourceSnapshot: () => ({
          availableResourceBytes: 0,
          maximumTaskResourceBytes: 100
        }),
        queueTimeoutMs: 1000
      }
    });

    const blocker = await startBlockingTask(pool, 1);

    const queued = Array.from({ length: 20 }, () =>
      pool.run({ simple: true, payload: 'q', resourceBytes: 100 }).catch(() => undefined)
    );
    expect(pool.waitQueue).toHaveLength(20);
    expect(Reflect.apply(Reflect.get(pool, 'getPoolSnapshot'), pool, [])).toMatchObject({
      queuedExecutionResourceBytes: 2000
    });
    pool.waitQueue.forEach((task) => clearTimeout(task.queueTimeoutId));
    blocker.release();
    await Promise.race([Promise.all([blocker.promise, ...queued]), Promise.resolve()]);
  });

  it('资源归零且首任务占满兜底槽位时，后续同类并发任务串行排队并最终全部完成', async () => {
    const pool = createPool<
      { loadFile?: true; simple?: true; payload?: string; resourceBytes: number },
      { bufferSize?: number; firstByte?: number; payload?: string }
    >({
      name: WorkerNameEnum.readFile,
      maxReservedThreads: 2,
      resourcePolicy: {
        getTaskResourceBytes: (data) => data.resourceBytes,
        getResourceSnapshot: () => ({
          availableResourceBytes: 0,
          maximumTaskResourceBytes: 100
        }),
        canRunTask: ({ resourceSnapshot }) => resourceSnapshot.availableResourceBytes > 0,
        queueTimeoutMs: 1000
      }
    });

    const first = await startBlockingTask(pool, 80);

    const second = pool.run({ simple: true, payload: 'serialized', resourceBytes: 80 });
    expect(pool.waitQueue).toHaveLength(1);
    expect(pool.workerQueue).toHaveLength(1);

    first.release();
    await expect(first.promise).resolves.toEqual({ bufferSize: 1, firstByte: 1 });
    await expect(second).resolves.toEqual({ payload: 'serialized' });
    expect(pool.waitQueue).toHaveLength(0);
    expect(pool.reservedResourceBytes).toBe(0);
  });

  it('运行中的外链任务可增长软预留至当前容量以上，并阻止后续任务启动', async () => {
    type Task = { loadFile?: true; simple?: true; payload?: string; resourceBytes: number };
    const pool = createPool<Task, { bufferSize?: number; payload?: string }>({
      name: WorkerNameEnum.readFile,
      maxReservedThreads: 2,
      resourcePolicy: {
        getTaskResourceBytes: (data) => data.resourceBytes,
        getResourceSnapshot: () => ({
          availableResourceBytes: 100,
          maximumTaskResourceBytes: 200
        }),
        queueTimeoutMs: 1000
      }
    });
    let releaseMaterialize!: () => void;
    const materializeGate = new Promise<void>((resolve) => {
      releaseMaterialize = resolve;
    });
    const loadFile = vi.fn(async (controller: { updateResourceBytes: (bytes: number) => void }) => {
      controller.updateResourceBytes(60);
      controller.updateResourceBytes(120);
      await materializeGate;
      return {
        buffer: new Uint8Array([7]).buffer,
        bufferSize: 1,
        metadata: { extension: 'txt' }
      };
    });

    const running = pool.run({ loadFile: true, resourceBytes: 20 }, undefined, { loadFile });
    await vi.waitFor(() => expect(loadFile).toHaveBeenCalledTimes(1));
    expect(pool.reservedResourceBytes).toBe(120);

    const waiting = pool.run({ simple: true, payload: 'later', resourceBytes: 10 });
    expect(pool.waitQueue).toHaveLength(1);
    expect(pool.workerQueue).toHaveLength(1);

    releaseMaterialize();
    await expect(running).resolves.toEqual({ bufferSize: 1, firstByte: 7 });
    await expect(waiting).resolves.toEqual({ payload: 'later' });
    expect(pool.reservedResourceBytes).toBe(0);
  });

  it('运行时软预留超过永久单任务上限会拒绝并释放最终预留', async () => {
    const pool = createPool<{ loadFile: true; resourceBytes: number }, never>({
      name: WorkerNameEnum.readFile,
      maxReservedThreads: 1,
      resourcePolicy: {
        getTaskResourceBytes: (data) => data.resourceBytes,
        getResourceSnapshot: () => ({
          availableResourceBytes: 100,
          maximumTaskResourceBytes: 80
        }),
        queueTimeoutMs: 1000
      }
    });

    await expect(
      pool.run({ loadFile: true, resourceBytes: 20 }, undefined, {
        loadFile: async (controller) => {
          controller.updateResourceBytes(81);
          throw new Error('unreachable');
        }
      })
    ).rejects.toThrow('exceeds the current safe limit');
    expect(pool.reservedResourceBytes).toBe(0);
  });

  it('为每个任务输出可关联的 debug 生命周期和资源快照', async () => {
    const logger = createLogger();
    const pool = createPool<
      { simple: true; payload: string; delayMs: number; resourceBytes: number },
      { payload: string }
    >({
      name: WorkerNameEnum.readFile,
      maxReservedThreads: 1,
      logger,
      getTaskType: () => 'wps',
      resourcePolicy: {
        getTaskResourceBytes: (data) => data.resourceBytes,
        getResourceSnapshot: () => ({
          availableResourceBytes: 100,
          maximumTaskResourceBytes: 100,
          memoryDetails: {
            constrainedMemoryBytes: 1000,
            availableMemoryBytes: 600,
            safetyReserveBytes: 250,
            maximumSafeTaskMemoryBytes: 750,
            currentlySchedulableMemoryBytes: 350
          }
        }),
        queueTimeoutMs: 1000
      }
    });

    await expect(
      pool.run({ simple: true, payload: 'observed', delayMs: 1, resourceBytes: 40 })
    ).resolves.toEqual({ payload: 'observed' });

    const lifecycleCalls = vi
      .mocked(logger.debug)
      .mock.calls.filter(([, body]) => String(body?.eventName).startsWith('worker.task.'));
    const submitted = lifecycleCalls.find(
      ([, body]) => body?.eventName === 'worker.task.submitted'
    );
    const started = lifecycleCalls.find(([, body]) => body?.eventName === 'worker.task.started');
    const finished = lifecycleCalls.find(([, body]) => body?.eventName === 'worker.task.finished');
    expect(submitted?.[1]).toMatchObject({ taskType: 'wps', memoryUsedBytes: 400 });
    expect(started?.[1].taskId).toBe(submitted?.[1].taskId);
    expect(finished?.[1]).toMatchObject({
      taskId: submitted?.[1].taskId,
      taskType: 'wps',
      outcome: 'success',
      reservedResourceBytes: 0
    });
  });

  it('按来源分别观测排队与执行，重建后首个任务可识别，观测异常不阻断调度', async () => {
    const events: WorkerPoolEvent[] = [];
    const logger = createLogger();
    const pool = createPool<
      {
        loadFile?: true;
        simple?: true;
        payload?: string;
        fail?: boolean;
        processingDurationMs?: number;
      },
      { payload?: string }
    >({
      name: WorkerNameEnum.readFile,
      maxReservedThreads: 1,
      maxTasksPerWorker: 2,
      logger,
      getTaskType: (task) => (task.loadFile ? 'load' : 'count'),
      observe: (event) => {
        events.push(event);
        if (event.type === 'created') throw new Error('metrics failed');
      }
    });
    const blocker = await startBlockingTask(pool);
    const onFinished = vi.fn(() => {
      throw new Error('Task metrics failed');
    });
    const queued = pool.run(
      { simple: true, payload: 'private input', fail: true, processingDurationMs: 0.5 },
      undefined,
      {
        onFinished
      }
    );
    blocker.release();
    await blocker.promise;
    await expect(queued).rejects.toBe('simple failure');
    await expect(
      pool.run({ simple: true, payload: 'ok', processingDurationMs: NaN })
    ).resolves.toEqual({ payload: 'ok' });

    const times = { queueDurationMs: expect.any(Number), executionDurationMs: expect.any(Number) };
    expect(events).toEqual([
      { type: 'created', replacement: false },
      { type: 'finished', taskType: 'load', firstTask: true, outcome: 'success', ...times },
      {
        type: 'finished',
        taskType: 'count',
        firstTask: false,
        outcome: 'error',
        processingDurationMs: 0.5,
        ...times
      },
      { type: 'created', replacement: true },
      { type: 'finished', taskType: 'count', firstTask: true, outcome: 'success', ...times }
    ]);
    const failed = events[2];
    expect(onFinished).toHaveBeenCalledExactlyOnceWith(failed);
    if (failed.type !== 'finished') throw new Error('Missing task event');
    expect(failed.queueDurationMs).toBeGreaterThan(0);
    expect(failed.executionDurationMs).toBeGreaterThan(0);
    expect(logger.warn).toHaveBeenCalledWith('Worker observation failed', expect.any(Object));
  });

  it('队列压力只在跨越阈值时 warn，并在排空时输出恢复 info', async () => {
    let availableResourceBytes = 0;
    const logger = createLogger();
    const pool = createPool<
      { loadFile?: true; simple?: true; payload?: string; delayMs?: number; resourceBytes: number },
      { bufferSize?: number; firstByte?: number; payload?: string }
    >({
      name: WorkerNameEnum.readFile,
      maxReservedThreads: 2,
      queueWarningThreshold: 1,
      logger,
      resourcePolicy: {
        getTaskResourceBytes: (data) => data.resourceBytes,
        getResourceSnapshot: () => ({
          availableResourceBytes,
          maximumTaskResourceBytes: 100
        }),
        queueTimeoutMs: 1000,
        resourcePollIntervalMs: 5
      }
    });

    const blocker = await startBlockingTask(pool, 10);

    const result = pool.run({ simple: true, payload: 'pressure', delayMs: 1, resourceBytes: 10 });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      'Worker queue reached warning threshold',
      expect.objectContaining({ eventName: 'worker.queue.pressure', queueLength: 1 })
    );

    availableResourceBytes = 100;
    await expect(result).resolves.toEqual({ payload: 'pressure' });
    expect(logger.info).toHaveBeenCalledWith(
      'Worker queue drained',
      expect.objectContaining({ eventName: 'worker.queue.drained', queueEpisodeMaxLength: 1 })
    );

    blocker.release();
    await expect(blocker.promise).resolves.toEqual({ bufferSize: 1, firstByte: 1 });
  });

  it('没有 worker 完成事件时也会轮询动态内存并唤醒任务', async () => {
    let availableResourceBytes = 0;
    const pool = createPool<
      { loadFile?: true; simple?: true; payload?: string; delayMs?: number; resourceBytes: number },
      { bufferSize?: number; firstByte?: number; payload?: string }
    >({
      name: WorkerNameEnum.readFile,
      maxReservedThreads: 2,
      resourcePolicy: {
        getTaskResourceBytes: (data) => data.resourceBytes,
        getResourceSnapshot: () => ({
          availableResourceBytes,
          maximumTaskResourceBytes: 100
        }),
        queueTimeoutMs: 1000,
        resourcePollIntervalMs: 10
      }
    });

    const blocker = await startBlockingTask(pool, 10);

    const result = pool.run({ simple: true, payload: 'wake', delayMs: 1, resourceBytes: 50 });
    expect(pool.waitQueue).toHaveLength(1);
    expect(pool.queuePollTimeoutId?.hasRef()).toBe(true);
    expect(pool.waitQueue[0].queueTimeoutId?.hasRef()).toBe(true);

    // 不释放 blocker（无 worker 完成事件），仅恢复外部动态内存余量，依赖轮询定时器唤醒。
    availableResourceBytes = 100;
    await expect(result).resolves.toEqual({ payload: 'wake' });
    expect(pool.waitQueue).toHaveLength(0);
    expect(pool.queuePollTimeoutId).toBeUndefined();

    blocker.release();
    await expect(blocker.promise).resolves.toEqual({ bufferSize: 1, firstByte: 1 });
  });

  it('单任务分别限制排队和执行，超时后释放槽位且不修改池的默认时限', async () => {
    vi.useFakeTimers();
    const pool = createPool<{ simple: true; delayMs: number }, unknown>({
      name: WorkerNameEnum.readFile,
      logger: createLogger(),
      maxReservedThreads: 1,
      taskTimeoutMs: 300_000,
      resourcePolicy: {
        getTaskResourceBytes: () => 0,
        getResourceSnapshot: () => ({ availableResourceBytes: 100, maximumTaskResourceBytes: 100 }),
        queueTimeoutMs: 1_800_000
      }
    });
    const slow = { simple: true, delayMs: 360_000 } as const;
    const limits = { queueTimeoutMs: 30_000, taskTimeoutMs: 200_000 };
    const running = expect(pool.run(slow, undefined, limits)).rejects.toMatchObject({
      name: 'WorkerTaskExecutionTimeoutError',
      message: expect.stringContaining('200 seconds')
    });
    const queued = expect(pool.run(slow, undefined, limits)).rejects.toMatchObject({
      name: 'WorkerTaskQueueTimeoutError',
      message: expect.stringContaining('30 seconds')
    });
    const other = expect(pool.run(slow)).rejects.toMatchObject({
      name: 'WorkerTaskExecutionTimeoutError',
      message: expect.stringContaining('300 seconds')
    });
    await vi.advanceTimersByTimeAsync(limits.queueTimeoutMs);
    expect(pool.waitQueue).toHaveLength(1);
    await queued;
    const firstWorker = pool.workerQueue[0];
    await vi.advanceTimersByTimeAsync(limits.taskTimeoutMs - limits.queueTimeoutMs);
    expect(pool.workerQueue[0]).not.toBe(firstWorker);
    await running;
    await vi.advanceTimersByTimeAsync(limits.taskTimeoutMs);
    expect(pool.workerQueue[0].status).toBe('running');
    await vi.advanceTimersByTimeAsync(300_000 - limits.taskTimeoutMs);
    await other;
  });

  it('执行超时销毁 worker 并释放预留资源', async () => {
    vi.useFakeTimers();
    const logger = createLogger();
    const pool = createPool<
      { simple: true; payload: string; delayMs: number; resourceBytes: number },
      never
    >({
      name: WorkerNameEnum.readFile,
      maxReservedThreads: 1,
      taskTimeoutMs: 1000,
      logger,
      resourcePolicy: {
        getTaskResourceBytes: (data) => data.resourceBytes,
        getResourceSnapshot: () => ({
          availableResourceBytes: 100,
          maximumTaskResourceBytes: 100
        }),
        queueTimeoutMs: 1000
      }
    });

    const taskResult = expect(
      pool.run({ simple: true, payload: 'slow', delayMs: 10_000, resourceBytes: 60 })
    ).rejects.toMatchObject({ name: 'WorkerTaskExecutionTimeoutError' });

    try {
      await vi.advanceTimersByTimeAsync(1000);
      await taskResult;
      expect(pool.workerQueue).toHaveLength(0);
      expect(logger.error).toHaveBeenCalledWith(
        'Worker task execution timeout',
        expect.objectContaining({ eventName: 'worker.task.execution_timeout' })
      );
      vi.useRealTimers();
      await vi.waitFor(() => expect(pool.reservedResourceBytes).toBe(0));
    } finally {
      vi.useRealTimers();
    }
  });

  it('取消已经载入文件的解析任务会回收 worker 并派发等待任务', async () => {
    type Task = { loadFile?: true; waitAfterLoad?: true; simple?: true; payload?: string };
    const pool = createPool<Task, { payload: string }>({
      name: WorkerNameEnum.readFile,
      maxReservedThreads: 1,
      logger: createLogger(),
      resourcePolicy: {
        getTaskResourceBytes: () => 60,
        getResourceSnapshot: () => ({ availableResourceBytes: 100, maximumTaskResourceBytes: 100 }),
        queueTimeoutMs: 1000
      }
    });
    const controller = new AbortController();
    const parsing = pool.run({ loadFile: true, waitAfterLoad: true }, undefined, {
      signal: controller.signal,
      loadFile: async () => ({ buffer: new ArrayBuffer(1), bufferSize: 1, metadata: {} })
    });
    const worker = pool.workerQueue[0].worker;
    const postMessage = vi.spyOn(worker, 'postMessage');
    const terminate = vi.spyOn(worker, 'terminate');
    await vi.waitFor(() =>
      expect(postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'loadFileResult' }),
        expect.any(Array)
      )
    );
    expect(pool.reservedResourceBytes).toBe(60);
    const next = pool.run({ simple: true, payload: 'next' });
    expect(pool.waitQueue).toHaveLength(1);

    const error = new Error('Download disconnected');
    const cancelled = parsing.catch((error: unknown) => error);
    controller.abort(error);

    expect(terminate).toHaveBeenCalledOnce();
    await expect(cancelled).resolves.toBe(error);
    await expect(next).resolves.toEqual({ payload: 'next' });
    expect(pool.reservedResourceBytes).toBe(0);
  });

  it('延迟物化期间执行超时会 abort source 并释放增长后的软预留', async () => {
    vi.useFakeTimers();
    const pool = createPool<{ loadFile: true; resourceBytes: number }, never>({
      name: WorkerNameEnum.readFile,
      maxReservedThreads: 1,
      taskTimeoutMs: 1000,
      resourcePolicy: {
        getTaskResourceBytes: (data) => data.resourceBytes,
        getResourceSnapshot: () => ({
          availableResourceBytes: 100,
          maximumTaskResourceBytes: 100
        }),
        queueTimeoutMs: 1000
      }
    });
    let handlerSignal: AbortSignal | undefined;
    let markHandlerStarted: (() => void) | undefined;
    const handlerStarted = new Promise<void>((resolve) => {
      markHandlerStarted = resolve;
    });

    const task = pool.run({ loadFile: true, resourceBytes: 10 }, undefined, {
      loadFile: (controller, signal) => {
        handlerSignal = signal;
        controller.updateResourceBytes(60);
        markHandlerStarted?.();
        return new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      }
    });
    const taskResult = expect(task).rejects.toMatchObject({
      name: 'WorkerTaskExecutionTimeoutError'
    });

    try {
      // 先确认 worker 已请求物化，再推进执行计时器，避免把冷启动耗时误当成被测行为。
      await handlerStarted;
      expect(pool.reservedResourceBytes).toBe(60);
      await vi.advanceTimersByTimeAsync(1000);
      await taskResult;
      expect(handlerSignal?.aborted).toBe(true);
      expect(pool.workerQueue).toHaveLength(0);
      vi.useRealTimers();
      await vi.waitFor(() => expect(pool.reservedResourceBytes).toBe(0));
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['execution_timeout', 'cancelled'] as const)(
    '%s 终止线程时等待 terminate 完成后再释放额度并派发等待任务',
    async (mode) => {
      if (mode === 'execution_timeout') vi.useFakeTimers();
      let terminate: ReturnType<typeof vi.spyOn> | undefined;
      try {
        const pool = createPool<
          { simple: true; payload: string; delayMs?: number; resourceBytes: number },
          { payload: string }
        >({
          name: WorkerNameEnum.readFile,
          maxReservedThreads: 2,
          taskTimeoutMs: mode === 'execution_timeout' ? 30 : 1000,
          logger: createLogger(),
          resourcePolicy: {
            getTaskResourceBytes: ({ resourceBytes }) => resourceBytes,
            getResourceSnapshot: () => ({
              availableResourceBytes: 100,
              maximumTaskResourceBytes: 100
            }),
            queueTimeoutMs: 1000
          }
        });

        const controller = new AbortController();
        const first = pool.run(
          { simple: true, payload: 'first', delayMs: 10_000, resourceBytes: 80 },
          undefined,
          mode === 'cancelled' ? { signal: controller.signal } : undefined
        );
        const worker = pool.workerQueue[0]?.worker;
        expect(worker).toBeDefined();
        const originalTerminate = worker!.terminate.bind(worker!);
        let releaseTerminate!: () => void;
        terminate = vi.spyOn(worker!, 'terminate').mockImplementation(
          () =>
            new Promise<number>((resolve) => {
              releaseTerminate = () => {
                void originalTerminate().then(resolve);
              };
            })
        );

        const second = pool.run({
          simple: true,
          payload: 'second',
          delayMs: 40,
          resourceBytes: 80
        });
        expect(pool.waitQueue).toHaveLength(1);
        expect(pool.workerQueue).toHaveLength(1);

        if (mode === 'cancelled') {
          controller.abort(new Error('cancelled by client'));
          await expect(first).rejects.toThrow('cancelled by client');
        } else {
          const firstResult = expect(first).rejects.toMatchObject({
            name: 'WorkerTaskExecutionTimeoutError'
          });
          await vi.advanceTimersByTimeAsync(30);
          await firstResult;
        }

        // 旧线程尚未退出前，双槽位池不得绕过额度提前派发等待任务。
        expect(pool.workerQueue).toHaveLength(0);
        expect(pool.reservedResourceBytes).toBe(80);
        expect(pool.waitQueue).toHaveLength(1);

        releaseTerminate();
        await expect(second).resolves.toEqual({ payload: 'second' });
        expect(pool.reservedResourceBytes).toBe(0);
        expect(pool.waitQueue).toHaveLength(0);
      } finally {
        terminate?.mockRestore();
        vi.useRealTimers();
      }
    }
  );

  it('worker 提前退出时立即拒绝任务并释放槽位', async () => {
    const logger = createLogger();
    const pool = createPool<
      { simple: true; exit: true; payload: string; resourceBytes: number },
      never
    >({
      name: WorkerNameEnum.readFile,
      maxReservedThreads: 1,
      taskTimeoutMs: 1000,
      logger,
      resourcePolicy: {
        getTaskResourceBytes: (data) => data.resourceBytes,
        getResourceSnapshot: () => ({
          availableResourceBytes: 100,
          maximumTaskResourceBytes: 100
        }),
        queueTimeoutMs: 1000
      }
    });

    await expect(
      pool.run({ simple: true, exit: true, payload: 'exit', resourceBytes: 40 })
    ).rejects.toThrow('Worker exited unexpectedly');
    expect(pool.reservedResourceBytes).toBe(0);
    expect(pool.workerQueue).toHaveLength(0);
    expect(logger.error).toHaveBeenCalledWith(
      'Worker exited unexpectedly',
      expect.objectContaining({ eventName: 'worker.thread.exit', exitCode: 0 })
    );
  });

  it('worker 返回未知协议消息时立即拒绝任务', async () => {
    const logger = createLogger();
    const pool = createPool<{ simple: true; protocolError: true }, never>({
      name: WorkerNameEnum.readFile,
      maxReservedThreads: 1,
      logger
    });

    await expect(pool.run({ simple: true, protocolError: true })).rejects.toThrow(
      'Unknown worker response type'
    );
    expect(pool.workerQueue).toHaveLength(0);
    expect(logger.error).toHaveBeenCalledWith(
      'Worker protocol error',
      expect.objectContaining({ eventName: 'worker.thread.protocol_error' })
    );
  });

  it('回收超过保留数量的空闲 worker，只留下一个 warm worker', async () => {
    vi.useFakeTimers();
    const pool = createPool<
      { simple: true; payload: string; delayMs: number },
      { payload: string }
    >({
      name: WorkerNameEnum.readFile,
      maxReservedThreads: 3,
      idleWorkerTimeoutMs: 20,
      minIdleWorkers: 1
    });

    try {
      await Promise.all(
        ['a', 'b', 'c'].map((payload) => pool.run({ simple: true, payload, delayMs: 20 }))
      );
      expect(pool.workerQueue).toHaveLength(3);

      await vi.advanceTimersByTimeAsync(20);
      expect(pool.workerQueue).toHaveLength(1);
      expect(pool.workerQueue[0].status).toBe('idle');
    } finally {
      vi.useRealTimers();
    }
  });

  it('默认将一半内存 resourceLimits 透传给 worker 线程', async () => {
    const pool = createPool<{ simple: true; payload: string }, { payload: string }>({
      name: WorkerNameEnum.readFile,
      maxReservedThreads: 1
    });

    await expect(pool.run({ simple: true, payload: 'ok' })).resolves.toEqual({ payload: 'ok' });
    expect(pool.workerQueue).toHaveLength(1);
    expect(pool.workerQueue[0].worker.resourceLimits?.maxOldGenerationSizeMb).toBe(
      getWorkerResourceLimits()?.maxOldGenerationSizeMb
    );
  });

  it('getWorkerController 仅在首次建池时求值惰性 resourceLimits 工厂', () => {
    fs.writeFileSync(path.join(tmpDir, 'worker', 'workflowBuilderMermaid.js'), workerScript);
    const factory = vi.fn(() => ({ maxOldGenerationSizeMb: 512 }));
    const first = getWorkerController({
      name: WorkerNameEnum.workflowBuilderMermaid,
      maxReservedThreads: 1,
      resourceLimits: factory,
      logger: createLogger()
    });
    pools.push(first);
    const second = getWorkerController({
      name: WorkerNameEnum.workflowBuilderMermaid,
      maxReservedThreads: 1,
      resourceLimits: factory,
      logger: createLogger()
    });

    expect(second).toBe(first);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(first.resourceLimits).toEqual({
      maxOldGenerationSizeMb: 512,
      maxYoungGenerationSizeMb: 48
    });
  });

  it('WorkerPool 自动按比例补全缺失的 maxYoungGenerationSizeMb，并保留显式配置', () => {
    const autoPool = createPool<{ simple: true }, { payload: string }>({
      name: WorkerNameEnum.readFile,
      maxReservedThreads: 1,
      resourceLimits: { maxOldGenerationSizeMb: 64 },
      logger: createLogger()
    });
    expect(autoPool.resourceLimits).toEqual({
      maxOldGenerationSizeMb: 64,
      maxYoungGenerationSizeMb: 8
    });

    const explicitPool = createPool<{ simple: true }, { payload: string }>({
      name: WorkerNameEnum.readFile,
      maxReservedThreads: 1,
      resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 16 },
      logger: createLogger()
    });
    expect(explicitPool.resourceLimits).toEqual({
      maxOldGenerationSizeMb: 256,
      maxYoungGenerationSizeMb: 16
    });
  });

  it('按真实生产 Dockerfile runner 入口参数启动时，Worker 内实际 V8 heap_size_limit 按 resourceLimits 生效', () => {
    const repoRoot = path.resolve(import.meta.dirname, '../../../../');
    const dockerfiles = [
      path.join(repoRoot, 'projects/app/Dockerfile'),
      path.join(repoRoot, 'pro/admin/Dockerfile')
    ].filter((filePath, index) => index === 0 || fs.existsSync(filePath));

    const parseRunnerNodeLaunch = (dockerfilePath: string) => {
      const content = fs.readFileSync(dockerfilePath, 'utf8');
      // 只解析最终 runner stage（最后一个 FROM 之后）的 ENV NODE_OPTIONS 与 ENTRYPOINT。
      const runnerStage = content.split(/^FROM\s+/m).at(-1) ?? content;
      const nodeOptionsLine = runnerStage
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => /^ENV\s+NODE_OPTIONS=/.test(line))
        .at(-1);
      const nodeOptions = nodeOptionsLine
        ? nodeOptionsLine
            .replace(/^ENV\s+NODE_OPTIONS=/, '')
            .trim()
            .replace(/^["']|["']$/g, '')
        : '';

      const entrypointLine = runnerStage
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.startsWith('ENTRYPOINT '))
        .at(-1);
      if (!entrypointLine) {
        throw new Error(`Missing ENTRYPOINT in ${dockerfilePath}`);
      }
      const args = z
        .array(z.string())
        .parse(JSON.parse(entrypointLine.slice('ENTRYPOINT '.length)) as unknown);
      const tokens =
        args[0] === 'node'
          ? args.slice(1)
          : args[0] === 'sh' && args[1] === '-c'
            ? args[2]
                .trim()
                .split(/\s+/)
                .slice(args[2].trim().startsWith('exec ') ? 2 : 1)
            : [];
      if (tokens.length === 0) {
        throw new Error(`Unexpected ENTRYPOINT format in ${dockerfilePath}: ${entrypointLine}`);
      }
      return { nodeFlags: tokens.slice(0, -1), nodeOptions };
    };

    const script = `
      const { Worker } = require('node:worker_threads');
      const w = new Worker(
        "const v8=require('node:v8');const {parentPort}=require('node:worker_threads');parentPort.postMessage(Math.round(v8.getHeapStatistics().heap_size_limit/1024/1024));",
        { eval: true, resourceLimits: { maxOldGenerationSizeMb: 256 } }
      );
      w.on('message', (mb) => process.stdout.write(String(mb)));
    `;

    for (const dockerfilePath of dockerfiles) {
      const { nodeFlags, nodeOptions } = parseRunnerNodeLaunch(dockerfilePath);
      const output = execFileSync(process.execPath, [...nodeFlags, '-e', script], {
        env: { ...process.env, NODE_OPTIONS: nodeOptions },
        encoding: 'utf8'
      });
      const effectiveHeapLimitMb = Number(output.trim());
      expect(effectiveHeapLimitMb, dockerfilePath).toBeGreaterThanOrEqual(256);
      expect(effectiveHeapLimitMb, dockerfilePath).toBeLessThanOrEqual(512);
    }
  });

  it('worker 触发 resourceLimits 堆上限时只终止当前线程，后续任务继续可用', async () => {
    const logger = createLogger();
    const pool = createPool<{ simple: true; oom?: true; payload?: string }, { payload: string }>({
      name: WorkerNameEnum.readFile,
      maxReservedThreads: 1,
      resourceLimits: { maxOldGenerationSizeMb: 64 },
      logger
    });

    await expect(pool.run({ simple: true, oom: true })).rejects.toMatchObject({
      code: 'ERR_WORKER_OUT_OF_MEMORY'
    });
    expect(pool.workerQueue).toHaveLength(0);
    await expect(pool.run({ simple: true, payload: 'recovered' })).resolves.toEqual({
      payload: 'recovered'
    });
  });
});

describe('worker/utils getWorkerResourceLimits', () => {
  const GIB = 1024 * 1024 * 1024;

  it('默认按容器内存一半设置 maxOldGenerationSizeMb，支持固定封顶、小容器退让与新生代收敛', () => {
    expect(getWorkerResourceLimits({ constrainedMemoryBytes: 8 * GIB })).toEqual({
      maxOldGenerationSizeMb: 4096,
      maxYoungGenerationSizeMb: 48
    });
    expect(
      getWorkerResourceLimits({ constrainedMemoryBytes: 8 * GIB, maxOldGenerationSizeMbCap: 1024 })
    ).toEqual({
      maxOldGenerationSizeMb: 1024,
      maxYoungGenerationSizeMb: 48
    });
    expect(
      getWorkerResourceLimits({ constrainedMemoryBytes: GIB, maxOldGenerationSizeMbCap: 1024 })
    ).toEqual({
      maxOldGenerationSizeMb: 512,
      maxYoungGenerationSizeMb: 48
    });
    expect(getWorkerResourceLimits({ constrainedMemoryBytes: 512 * 1024 * 1024 })).toEqual({
      maxOldGenerationSizeMb: 256,
      maxYoungGenerationSizeMb: 32
    });
    expect(getWorkerResourceLimits({ constrainedMemoryBytes: 128 * 1024 * 1024 })).toEqual({
      maxOldGenerationSizeMb: 128,
      maxYoungGenerationSizeMb: 16
    });
  });

  it('无配额 cgroup 返回 UINT64_MAX 时按物理内存兜底，真实小配额仍按 cgroup 生效', () => {
    const constrainedSpy = vi
      .spyOn(process, 'constrainedMemory')
      .mockReturnValue(18_446_744_073_709_552_000);
    const expectedFromTotal = Math.max(128, Math.floor((os.totalmem() / (1024 * 1024)) * 0.5));
    const expectedYoungFromTotal = Math.min(48, Math.max(8, Math.floor(expectedFromTotal / 8)));
    try {
      expect(getWorkerResourceLimits()).toEqual({
        maxOldGenerationSizeMb: expectedFromTotal,
        maxYoungGenerationSizeMb: expectedYoungFromTotal
      });

      constrainedSpy.mockReturnValue(2 * GIB);
      expect(getWorkerResourceLimits()).toEqual({
        maxOldGenerationSizeMb: 1024,
        maxYoungGenerationSizeMb: 48
      });
    } finally {
      constrainedSpy.mockRestore();
    }
  });

  it('内存上限无效时返回 undefined', () => {
    expect(getWorkerResourceLimits({ constrainedMemoryBytes: 0 })).toBeUndefined();
    expect(getWorkerResourceLimits({ constrainedMemoryBytes: Number.NaN })).toBeUndefined();
  });
});

describe('worker/utils isExpectedWorkerTaskError', () => {
  it('正确识别网络和 DNS 故障为预期错误', () => {
    expect(isExpectedWorkerTaskError({ code: 'ENOTFOUND' })).toBe(true);
    expect(isExpectedWorkerTaskError({ code: 'ECONNREFUSED' })).toBe(true);
    expect(isExpectedWorkerTaskError({ code: 'ETIMEDOUT' })).toBe(true);
    expect(isExpectedWorkerTaskError({ code: 'ECONNRESET' })).toBe(true);
    expect(isExpectedWorkerTaskError({ code: 'EAI_AGAIN' })).toBe(true);
    expect(isExpectedWorkerTaskError({ code: 'EHOSTUNREACH' })).toBe(true);
    expect(isExpectedWorkerTaskError({ code: 'ENETUNREACH' })).toBe(true);
    expect(isExpectedWorkerTaskError({ code: 'ECONNABORTED' })).toBe(true);
    expect(isExpectedWorkerTaskError({ code: 'ERR_NETWORK' })).toBe(true);
    expect(isExpectedWorkerTaskError({ code: 'ERR_NAME_NOT_RESOLVED' })).toBe(true);
    expect(isExpectedWorkerTaskError(new Error('getaddrinfo ENOTFOUND www.lntour.gov.cn'))).toBe(
      true
    );
    expect(isExpectedWorkerTaskError(new Error('connect ECONNREFUSED 127.0.0.1:80'))).toBe(true);
    expect(isExpectedWorkerTaskError(new Error('file exceeded maximum allowed size'))).toBe(true);
    expect(
      isExpectedWorkerTaskError(new Error('fetch failed', { cause: { code: 'ENOTFOUND' } }))
    ).toBe(true);
    // notexample.com 是正常的外部域名，不应被占位符规则误杀
    expect(isExpectedWorkerTaskError(new Error('getaddrinfo ENOTFOUND notexample.com'))).toBe(true);
  });

  it('占位符域名 example.com 不降级，保留为非预期错误', () => {
    expect(
      isExpectedWorkerTaskError(
        Object.assign(new Error('getaddrinfo ENOTFOUND seedream.example.com'), {
          code: 'ENOTFOUND'
        })
      )
    ).toBe(false);
    expect(
      isExpectedWorkerTaskError(
        Object.assign(new Error('getaddrinfo ENOTFOUND api.example.com'), {
          code: 'ENOTFOUND'
        })
      )
    ).toBe(false);
  });

  it('普通代码异常或内部崩溃不降级', () => {
    expect(isExpectedWorkerTaskError(new Error('Cannot read properties of undefined'))).toBe(false);
    expect(isExpectedWorkerTaskError(new Error('upload failed'))).toBe(false);
  });

  it.each([
    {
      name: 'message 非字符串但错误码有效',
      error: { message: 123, code: 'ENOTFOUND' },
      expected: true
    },
    {
      name: '包装错误下 cause 的网络错误码',
      error: { code: 'ERR_BAD_RESPONSE', cause: { code: 'ENOTFOUND' } },
      expected: true
    },
    {
      name: 'DNS 内存不足',
      error: { code: 'EAI_MEMORY', message: 'getaddrinfo EAI_MEMORY files.acme.org' },
      expected: false
    },
    {
      name: '未知错误码不受网络文案影响',
      error: { code: 'EAI_MEMORY', message: 'getaddrinfo ENOTFOUND files.acme.org' },
      expected: false
    }
  ])('优先按结构化错误码判断：$name', ({ error, expected }) => {
    expect(isExpectedWorkerTaskError(error)).toBe(expected);
  });

  it.each([
    {
      name: '字符串中的网络错误码',
      error: 'getaddrinfo ENOTFOUND files.acme.org',
      expected: true
    },
    {
      name: '字符串 cause 中的网络错误码',
      error: new Error('fetch failed', { cause: 'connect ECONNRESET files.acme.org' }),
      expected: true
    },
    {
      name: '缺少错误码的 DNS 内存不足',
      error: new Error('getaddrinfo EAI_MEMORY files.acme.org'),
      expected: false
    },
    {
      name: '其他标识符包含网络错误码片段',
      error: new Error('Unexpected SOME_ENOTFOUND_SUFFIX'),
      expected: false
    }
  ])('无结构化错误码时使用有限文案兼容：$name', ({ error, expected }) => {
    expect(isExpectedWorkerTaskError(error)).toBe(expected);
  });

  it('对脏输入不抛错（否则会让任务 Promise 悬挂）', () => {
    // 主线程 handler 可以拒绝任意值；分类器必须安全返回，让失败继续回传给 worker
    expect(() => isExpectedWorkerTaskError({ message: 123 })).not.toThrow();
    expect(isExpectedWorkerTaskError({ message: 123 })).toBe(false);
    expect(isExpectedWorkerTaskError({ message: null, code: 42 })).toBe(false);
    expect(isExpectedWorkerTaskError({ cause: 'not-an-object' })).toBe(false);
    expect(isExpectedWorkerTaskError(123)).toBe(false);
    expect(isExpectedWorkerTaskError(null)).toBe(false);
    expect(isExpectedWorkerTaskError(undefined)).toBe(false);
  });

  it('读取错误属性失败时保守返回非预期错误', () => {
    const error = {
      get message() {
        throw new Error('Cannot read error message');
      }
    };
    expect(isExpectedWorkerTaskError(error)).toBe(false);
  });

  it('占位符保护覆盖 cause 中的域名', () => {
    // cause 参与分类（cause.code），因此 cause 里的占位域名也必须阻断降级
    expect(
      isExpectedWorkerTaskError(
        new Error('fetch failed', {
          cause: { code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND seedream.example.com' }
        })
      )
    ).toBe(false);
    expect(
      isExpectedWorkerTaskError(
        new Error('fetch failed', {
          cause: { code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND real.example.org' }
        })
      )
    ).toBe(true);
  });

  it('识别 UserError（仅在未跨线程的原始对象上有效）', () => {
    expect(isExpectedWorkerTaskError(new UserError('modelUnExist'))).toBe(true);
    expect(isExpectedWorkerTaskError({ name: 'UserError', message: 'Invalid file' })).toBe(true);
  });

  it('识别 UserConfigError 及其序列化记录', () => {
    const error = new UserConfigError('Invalid file source');

    expect(isExpectedWorkerTaskError(error)).toBe(true);
    expect(isExpectedWorkerTaskError(JSON.parse(JSON.stringify(error)))).toBe(true);
  });

  it('ServerConfigError 即使继承自 UserError 也保留为非预期服务端故障', () => {
    expect(isExpectedWorkerTaskError(new ServerConfigError('Default model disabled'))).toBe(false);
    expect(
      isExpectedWorkerTaskError({ name: 'ServerConfigError', message: 'Default model disabled' })
    ).toBe(false);
  });
});

describe('worker/utils/error 跨线程错误序列化与还原', () => {
  it('经 structuredClone 压平后仍可还原 UserError / UserConfigError / ServerConfigError 及其属性', () => {
    const userErr = new UserError('unsupported extension', '不支持的文件类型', {
      cause: { ext: 'zip' }
    });
    const userPayload = createWorkerTaskErrorPayload(userErr);
    const clonedUser = structuredClone(userPayload);
    expect(clonedUser.data).not.toBeInstanceOf(UserError);
    expect(clonedUser.expectedTaskError).toBe(true);

    const restoredUser = restoreWorkerTaskError({
      error: clonedUser.data,
      errorMeta: clonedUser.errorMeta
    });
    expect(restoredUser).toBeInstanceOf(UserError);
    expect(restoredUser).toMatchObject({
      name: 'UserError',
      message: 'unsupported extension',
      displayMessage: '不支持的文件类型',
      cause: { ext: 'zip' }
    });
    expect((restoredUser as Error).stack).toBe(userErr.stack);

    const configErr = new UserConfigError('bad config', '配置无效');
    const configPayload = createWorkerTaskErrorPayload(configErr);
    const restoredConfig = restoreWorkerTaskError({
      error: structuredClone(configPayload.data),
      errorMeta: structuredClone(configPayload.errorMeta)
    });
    expect(restoredConfig).toBeInstanceOf(UserConfigError);
    expect(restoredConfig).toMatchObject({ name: 'UserConfigError', displayMessage: '配置无效' });

    const serverErr = new ServerConfigError('missing key', '服务端未配置');
    const serverPayload = createWorkerTaskErrorPayload(serverErr);
    expect(serverPayload.expectedTaskError).toBe(false);
    const restoredServer = restoreWorkerTaskError({
      error: structuredClone(serverPayload.data),
      errorMeta: structuredClone(serverPayload.errorMeta)
    });
    expect(restoredServer).toBeInstanceOf(ServerConfigError);
    expect(isServerConfigError(restoredServer)).toBe(true);
    expect(restoredServer).toMatchObject({
      name: 'ServerConfigError',
      displayMessage: '服务端未配置'
    });
  });

  it('普通对象伪造 ServerConfigError、非业务错误与异常 getter 均安全处理', () => {
    const forged = { name: 'ServerConfigError', message: 'fake' };
    const forgedPayload = createWorkerTaskErrorPayload(forged);
    expect(forgedPayload.expectedTaskError).toBe(false);
    expect(forgedPayload.errorMeta).toBeUndefined();

    const plainPayload = createWorkerTaskErrorPayload(new Error('boom'));
    expect(plainPayload.expectedTaskError).toBe(false);
    expect(plainPayload.errorMeta).toBeUndefined();
    expect(
      restoreWorkerTaskError({ error: plainPayload.data, errorMeta: { kind: 'Unknown' } })
    ).toBe(plainPayload.data);

    const throwingError = {
      get name() {
        throw new Error('getter failed');
      }
    };
    expect(createWorkerTaskErrorPayload(throwingError)).toEqual({
      data: throwingError,
      expectedTaskError: false
    });
  });

  it('跨线程保留 Error 的 code 与 cause.code，维持网络错误与系统错误码分类语义', () => {
    const timeoutErr = Object.assign(new Error('timeout of 30000ms exceeded'), {
      code: 'ECONNABORTED'
    });
    const timeoutPayload = createWorkerTaskErrorPayload(timeoutErr);
    const clonedTimeout = structuredClone(timeoutPayload);
    expect('code' in (clonedTimeout.data as Record<string, unknown>)).toBe(false);

    const restoredTimeout = restoreWorkerTaskError({
      error: clonedTimeout.data,
      errorMeta: clonedTimeout.errorMeta
    });
    expect(restoredTimeout).toBeInstanceOf(Error);
    expect(restoredTimeout).toMatchObject({
      message: 'timeout of 30000ms exceeded',
      code: 'ECONNABORTED'
    });
    expect(isExpectedWorkerTaskError(restoredTimeout)).toBe(true);

    const fetchErr = new TypeError('fetch failed', {
      cause: Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' })
    });
    const fetchPayload = createWorkerTaskErrorPayload(fetchErr);
    const restoredFetch = restoreWorkerTaskError({
      error: structuredClone(fetchPayload.data),
      errorMeta: structuredClone(fetchPayload.errorMeta)
    });
    expect(restoredFetch).toBeInstanceOf(TypeError);
    expect(isExpectedWorkerTaskError(restoredFetch)).toBe(true);

    // 结构化非网络错误码（EAI_MEMORY）跨线程保留后，不会被消息里的 ENOTFOUND 误降级。
    const memoryErr = Object.assign(new Error('getaddrinfo ENOTFOUND files.acme.org'), {
      code: 'EAI_MEMORY'
    });
    const memoryPayload = createWorkerTaskErrorPayload(memoryErr);
    expect(memoryPayload.expectedTaskError).toBe(false);
    const restoredMemory = restoreWorkerTaskError({
      error: structuredClone(memoryPayload.data),
      errorMeta: structuredClone(memoryPayload.errorMeta)
    });
    expect(isExpectedWorkerTaskError(restoredMemory)).toBe(false);
  });

  it('resolveWorkerTaskFailure 以终态布尔分类优先，缺失分类时仅对同一次回调错误兜底', () => {
    const callbackUserErr = new UserError('File too large', '文件过大');
    const callbackSnapshot = createWorkerCallbackErrorSnapshot(callbackUserErr);
    const clonedCallbackErr = structuredClone(callbackUserErr);

    // 1. 终态显式 false 优先，即使错误本身与回调一致也不继承旧 true 或旧 errorMeta。
    const explicitFalse = resolveWorkerTaskFailure({
      error: clonedCallbackErr,
      expectedTaskError: false,
      callbackError: callbackSnapshot
    });
    expect(explicitFalse.isExpected).toBe(false);
    expect(explicitFalse.error).not.toBeInstanceOf(UserError);

    // 2. 终态缺失分类 + 同一回调错误 → 复用回调快照的分类与元数据。
    const legacyMatched = resolveWorkerTaskFailure({
      error: clonedCallbackErr,
      callbackError: callbackSnapshot
    });
    expect(legacyMatched.isExpected).toBe(true);
    expect(legacyMatched.error).toBeInstanceOf(UserError);

    // 3. 终态缺失分类 + 同文案但不同调用栈的新 Error → 不误关联，归类为非预期错误。
    const sameMessageDifferentStack = new Error(callbackUserErr.message);
    const legacyUnmatched = resolveWorkerTaskFailure({
      error: sameMessageDifferentStack,
      callbackError: callbackSnapshot
    });
    expect(legacyUnmatched.isExpected).toBe(false);
    expect(legacyUnmatched.error).toBe(sameMessageDifferentStack);
  });

  it('uploadFileError 回包携带 errorMeta 时，worker 接收端还原 UserError 与网络错误码', async () => {
    const { port1, port2 } = new MessageChannel();
    const { uploadFile, cleanup } = createWorkerUploadFileHandler({
      taskId: 'task-upload-meta',
      parentPort: port1
    });

    const expectUploadError = async (sourceError: Error) => {
      const requestIdPromise = new Promise<string>((resolve) => {
        port2.once('message', (msg: { requestId: string }) => resolve(msg.requestId));
      });
      const snapshot = createWorkerCallbackErrorSnapshot(sourceError);
      const pending = uploadFile({
        name: 'a.png',
        mime: 'image/png',
        buffer: new Uint8Array([1]).buffer
      }).catch((error: unknown) => error);
      const requestId = await requestIdPromise;
      handleWorkerUploadFileResponse({
        taskId: 'task-upload-meta',
        type: 'uploadFileError',
        requestId,
        data: structuredClone(sourceError),
        errorMeta: structuredClone(snapshot.errorMeta)
      });
      return pending;
    };

    try {
      const restoredUser = await expectUploadError(
        new UserError('Image upload rejected', '图片大小超限')
      );
      expect(restoredUser).toBeInstanceOf(UserError);
      expect(restoredUser).toMatchObject({
        message: 'Image upload rejected',
        displayMessage: '图片大小超限'
      });

      const restoredTimeout = await expectUploadError(
        Object.assign(new Error('timeout of 30000ms exceeded'), { code: 'ECONNABORTED' })
      );
      expect(restoredTimeout).toBeInstanceOf(Error);
      expect(restoredTimeout).toMatchObject({
        message: 'timeout of 30000ms exceeded',
        code: 'ECONNABORTED'
      });
    } finally {
      cleanup();
      port1.close();
      port2.close();
    }
  });
});
