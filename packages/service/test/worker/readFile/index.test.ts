import { MessageChannel, type MessagePort } from 'node:worker_threads';
import v8 from 'node:v8';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';

const {
  mockLiteParseInit,
  mockLiteParseParse,
  mockLiteParseFree,
  mockReadPdfByPdfJs,
  mockParentPortRef
} = vi.hoisted(() => ({
  mockLiteParseInit: vi.fn(),
  mockLiteParseParse: vi.fn(),
  mockLiteParseFree: vi.fn(),
  mockReadPdfByPdfJs: vi.fn(),
  mockParentPortRef: { current: null as MessagePort | null }
}));

vi.mock('worker_threads', async (importOriginal) => {
  const actual = await importOriginal<typeof import('worker_threads')>();
  return {
    ...actual,
    get parentPort() {
      return mockParentPortRef.current;
    }
  };
});

vi.mock('@llamaindex/liteparse-wasm', () => ({
  default: mockLiteParseInit,
  LiteParse: vi.fn(function MockLiteParse() {
    return {
      parse: mockLiteParseParse,
      free: mockLiteParseFree
    };
  })
}));

vi.mock('@fastgpt/service/worker/readFile/utils/pdf/pdfjs', () => ({
  readPdfByPdfJs: mockReadPdfByPdfJs
}));

// 最小有效 WASM 模块：导出单函数 f() 执行 unreachable，触发原生 WebAssembly.RuntimeError。
const WASM_UNREACHABLE_BYTES = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 7, 5, 1, 1, 102, 0, 0, 10, 5, 1, 3, 0,
  0, 11
]);

const triggerRealWasmUnreachable = () => {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(WASM_UNREACHABLE_BYTES));
  const trapFn = instance.exports.f;
  if (typeof trapFn === 'function') {
    trapFn();
  }
};

type WorkerMessage = {
  id: string;
  type: string;
  data?: unknown;
  recycleWorker?: boolean;
};

type WorkerHarness = {
  port: MessagePort;
  messages: WorkerMessage[];
  addedUncaughtListeners: NodeJS.UncaughtExceptionListener[];
  addedUnhandledListeners: NodeJS.UnhandledRejectionListener[];
  waitForResult: () => Promise<WorkerMessage>;
  dispose: () => void;
};

const setupReadFileWorkerHarness = async (): Promise<WorkerHarness> => {
  vi.resetModules();
  vi.clearAllMocks();

  const channel = new MessageChannel();
  mockParentPortRef.current = channel.port2;

  const existingUncaught = process.listeners('uncaughtException');
  const existingUnhandled = process.listeners('unhandledRejection');
  for (const listener of existingUncaught) {
    process.off('uncaughtException', listener);
  }
  for (const listener of existingUnhandled) {
    process.off('unhandledRejection', listener);
  }

  await import('@fastgpt/service/worker/readFile/index');

  const addedUncaughtListeners = process.listeners('uncaughtException');
  const addedUnhandledListeners = process.listeners('unhandledRejection');

  const messages: WorkerMessage[] = [];
  let resolveResult: ((message: WorkerMessage) => void) | undefined;
  const resultPromise = new Promise<WorkerMessage>((resolve) => {
    resolveResult = resolve;
  });

  channel.port1.on('message', (message: WorkerMessage) => {
    messages.push(message);
    if (message.type === 'success' || message.type === 'error') {
      resolveResult?.(message);
    }
  });

  const dispose = () => {
    for (const listener of addedUncaughtListeners) {
      process.off('uncaughtException', listener);
    }
    for (const listener of addedUnhandledListeners) {
      process.off('unhandledRejection', listener);
    }
    for (const listener of existingUncaught) {
      process.on('uncaughtException', listener);
    }
    for (const listener of existingUnhandled) {
      process.on('unhandledRejection', listener);
    }
    channel.port1.close();
    channel.port2.close();
    mockParentPortRef.current = null;
  };

  return {
    port: channel.port1,
    messages,
    addedUncaughtListeners,
    addedUnhandledListeners,
    waitForResult: () => resultPromise,
    dispose
  };
};

describe('readFile worker escaped LiteParse WASM trap guard', () => {
  let harness: WorkerHarness | undefined;

  afterEach(() => {
    harness?.dispose();
    harness = undefined;
  });

  it('queueMicrotask 逃逸 WASM trap 时不击穿 worker，自动回退 PDF.js 并标记回收线程', async () => {
    harness = await setupReadFileWorkerHarness();
    mockLiteParseParse.mockImplementationOnce(() => {
      queueMicrotask(() => {
        triggerRealWasmUnreachable();
      });
      return new Promise(() => undefined);
    });
    mockReadPdfByPdfJs.mockResolvedValueOnce({ rawText: 'pdfjs fallback via queueMicrotask' });

    const pdfBytes = Buffer.from('%PDF-1.4 broken');
    harness.port.postMessage({
      id: 'worker-microtask',
      extension: 'pdf',
      encoding: 'utf-8',
      buffer: pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength),
      bufferSize: pdfBytes.byteLength
    });

    const result = await harness.waitForResult();
    expect(result).toMatchObject({
      id: 'worker-microtask',
      type: 'success',
      recycleWorker: true,
      data: { rawText: 'pdfjs fallback via queueMicrotask' }
    });
    expect(mockReadPdfByPdfJs).toHaveBeenCalledTimes(1);
    expect(mockLiteParseFree).not.toHaveBeenCalled();

    const logMessages = harness.messages.filter((msg) => msg.type === 'log');
    expect(logMessages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'worker-microtask',
          type: 'log',
          data: expect.objectContaining({
            level: 'warn',
            meta: expect.objectContaining({
              eventName: 'worker.read_file.liteparse_escaped_wasm_trap',
              origin: 'uncaughtException',
              stage: 'active_parse',
              extension: 'pdf',
              bufferSize: pdfBytes.byteLength
            })
          })
        }),
        expect.objectContaining({
          id: 'worker-microtask',
          type: 'log',
          data: expect.objectContaining({
            level: 'warn',
            message: 'LiteParse WASM runtime error, fallback to PDF.js'
          })
        })
      ])
    );
  });

  it('脱离链路 Promise rejection 触发 WASM trap 时通过 unhandledRejection 回退 PDF.js 并回收线程', async () => {
    harness = await setupReadFileWorkerHarness();
    mockLiteParseParse.mockImplementationOnce(() => {
      void Promise.resolve().then(() => {
        triggerRealWasmUnreachable();
      });
      return new Promise(() => undefined);
    });
    mockReadPdfByPdfJs.mockResolvedValueOnce({ rawText: 'pdfjs fallback via detached promise' });

    const pdfBytes = Buffer.from('%PDF-1.4 detached');
    harness.port.postMessage({
      id: 'worker-rejection',
      extension: 'pdf',
      encoding: 'utf-8',
      buffer: pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength),
      bufferSize: pdfBytes.byteLength
    });

    const result = await harness.waitForResult();
    expect(result).toMatchObject({
      id: 'worker-rejection',
      type: 'success',
      recycleWorker: true,
      data: { rawText: 'pdfjs fallback via detached promise' }
    });
    expect(mockReadPdfByPdfJs).toHaveBeenCalledTimes(1);

    const escapedLog = harness.messages.find(
      (msg) =>
        msg.type === 'log' &&
        typeof msg.data === 'object' &&
        msg.data !== null &&
        'meta' in msg.data &&
        typeof msg.data.meta === 'object' &&
        msg.data.meta !== null &&
        'eventName' in msg.data.meta &&
        msg.data.meta.eventName === 'worker.read_file.liteparse_escaped_wasm_trap'
    );
    expect(escapedLog).toMatchObject({
      data: {
        level: 'warn',
        meta: {
          origin: 'unhandledRejection',
          stage: 'active_parse',
          extension: 'pdf',
          bufferSize: pdfBytes.byteLength
        }
      }
    });
  });

  it('PDF.js 回退期间 FinalizationRegistry 触发二次 WASM trap 时仅告警抑制，不中断当前任务', async () => {
    harness = await setupReadFileWorkerHarness();
    v8.setFlagsFromString('--expose_gc');
    const triggerGc = vm.runInNewContext('gc') as () => void;

    const closureRegistry = new FinalizationRegistry(() => {
      triggerRealWasmUnreachable();
    });

    mockLiteParseParse.mockImplementationOnce(async () => {
      (() => {
        const tempClosure = {};
        closureRegistry.register(tempClosure, 'closure-state');
      })();
      triggerRealWasmUnreachable();
    });

    mockReadPdfByPdfJs.mockImplementationOnce(async () => {
      // 在 PDF.js 回退执行期间触发 GC，促使 FinalizationRegistry 回调在 try/catch 之外抛出 WASM trap。
      triggerGc();
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { rawText: 'pdfjs survived finalizer trap' };
    });

    const pdfBytes = Buffer.from('%PDF-1.4 finalizer');
    harness.port.postMessage({
      id: 'worker-finalizer',
      extension: 'pdf',
      encoding: 'utf-8',
      buffer: pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength),
      bufferSize: pdfBytes.byteLength
    });

    const result = await harness.waitForResult();
    expect(result).toMatchObject({
      id: 'worker-finalizer',
      type: 'success',
      recycleWorker: true,
      data: { rawText: 'pdfjs survived finalizer trap' }
    });

    const backgroundLog = harness.messages.find(
      (msg) =>
        msg.type === 'log' &&
        typeof msg.data === 'object' &&
        msg.data !== null &&
        'meta' in msg.data &&
        typeof msg.data.meta === 'object' &&
        msg.data.meta !== null &&
        'stage' in msg.data.meta &&
        msg.data.meta.stage === 'background'
    );
    expect(backgroundLog).toMatchObject({
      data: {
        level: 'warn',
        meta: {
          eventName: 'worker.read_file.liteparse_escaped_wasm_trap',
          origin: 'uncaughtException',
          stage: 'background',
          extension: 'pdf'
        }
      }
    });
  });

  it('非 WASM 异常与未加载 LiteParse 时的异常原样重新抛出，不掩盖真实线程故障', async () => {
    harness = await setupReadFileWorkerHarness();

    expect(harness.addedUncaughtListeners).toHaveLength(1);
    expect(harness.addedUnhandledListeners).toHaveLength(1);

    const uncaughtListener = harness.addedUncaughtListeners[0];
    const unhandledListener = harness.addedUnhandledListeners[0];

    const nonWasmError = new Error('unexpected worker bug');
    expect(() => uncaughtListener(nonWasmError, 'uncaughtException')).toThrow(nonWasmError);
    expect(() => unhandledListener(nonWasmError, Promise.resolve())).toThrow(nonWasmError);

    // 尚未加载 LiteParse WASM 时，WASM RuntimeError 同样不得被静默吞掉
    const unrelatedWasmError = new WebAssembly.RuntimeError('unreachable');
    expect(() => uncaughtListener(unrelatedWasmError, 'uncaughtException')).toThrow(
      unrelatedWasmError
    );
  });
});
