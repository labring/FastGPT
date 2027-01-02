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
  requestId?: string;
  data?: unknown;
  recycleWorker?: boolean;
};

const exposeTriggerGc = (): (() => void) => {
  v8.setFlagsFromString('--expose_gc');
  const maybeGc: unknown = vm.runInNewContext('gc');
  if (typeof maybeGc !== 'function') {
    throw new Error('Expected V8 gc function to be exposed');
  }
  return () => {
    maybeGc();
  };
};

const isEscapedTrapLog = (msg: WorkerMessage, stage?: 'active_parse' | 'background'): boolean => {
  if (msg.type !== 'log' || typeof msg.data !== 'object' || msg.data === null) return false;
  if (!('meta' in msg.data) || typeof msg.data.meta !== 'object' || msg.data.meta === null) {
    return false;
  }
  const meta = msg.data.meta;
  if (!('eventName' in meta) || meta.eventName !== 'worker.read_file.liteparse_escaped_wasm_trap') {
    return false;
  }
  if (!stage) return true;
  return 'stage' in meta && meta.stage === stage;
};

type WorkerHarness = {
  port: MessagePort;
  dispatchWorkerMessage: (message: unknown) => void;
  messages: WorkerMessage[];
  addedUncaughtListeners: NodeJS.UncaughtExceptionListener[];
  addedUnhandledListeners: NodeJS.UnhandledRejectionListener[];
  waitForResult: () => Promise<WorkerMessage>;
  waitForMessage: (predicate: (message: WorkerMessage) => boolean) => Promise<WorkerMessage>;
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
  const waiters: Array<{
    predicate: (message: WorkerMessage) => boolean;
    resolve: (message: WorkerMessage) => void;
  }> = [];

  channel.port1.on('message', (message: WorkerMessage) => {
    messages.push(message);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (waiters[i].predicate(message)) {
        const [{ resolve }] = waiters.splice(i, 1);
        resolve(message);
      }
    }
  });

  const waitForMessage = (predicate: (message: WorkerMessage) => boolean) => {
    const matched = messages.find(predicate);
    if (matched) return Promise.resolve(matched);

    return new Promise<WorkerMessage>((resolve) => {
      waiters.push({ predicate, resolve });
    });
  };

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
    dispatchWorkerMessage: (message: unknown) => {
      channel.port2.emit('message', message);
    },
    messages,
    addedUncaughtListeners,
    addedUnhandledListeners,
    waitForResult: () => waitForMessage((msg) => msg.type === 'success' || msg.type === 'error'),
    waitForMessage,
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
    const activeHarness = await setupReadFileWorkerHarness();
    harness = activeHarness;
    const triggerGc = exposeTriggerGc();

    let resolveFinalizerRan!: () => void;
    const finalizerRan = new Promise<void>((resolve) => {
      resolveFinalizerRan = resolve;
    });
    const closureRegistry = new FinalizationRegistry(() => {
      resolveFinalizerRan();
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
      // 在 PDF.js 回退执行期间触发 GC，由终结器信号与后台告警确认触发后再结束任务，避免固定延时抖动。
      triggerGc();
      await finalizerRan;
      await activeHarness.waitForMessage((msg) => isEscapedTrapLog(msg, 'background'));
      return { rawText: 'pdfjs survived finalizer trap' };
    });

    const pdfBytes = Buffer.from('%PDF-1.4 finalizer');
    activeHarness.port.postMessage({
      id: 'worker-finalizer',
      extension: 'pdf',
      encoding: 'utf-8',
      buffer: pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength),
      bufferSize: pdfBytes.byteLength
    });

    const result = await activeHarness.waitForResult();
    expect(result).toMatchObject({
      id: 'worker-finalizer',
      type: 'success',
      recycleWorker: true,
      data: { rawText: 'pdfjs survived finalizer trap' }
    });

    const backgroundLog = activeHarness.messages.find((msg) => isEscapedTrapLog(msg, 'background'));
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

  it('同一微任务先 resolve 末批空页再触发 WASM trap 时，禁止污染后 free、仅回退一次并请求回收', async () => {
    harness = await setupReadFileWorkerHarness();
    mockLiteParseParse
      .mockResolvedValueOnce({
        text: 'page 1',
        pages: [
          {
            pageNum: 1,
            width: 1000,
            height: 1000,
            text: '',
            textItems: [{ text: 'page 1', x: 10, y: 10, width: 50, height: 12 }]
          }
        ]
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            queueMicrotask(() => {
              resolve({ text: '', pages: [] });
              triggerRealWasmUnreachable();
            });
          })
      );
    mockReadPdfByPdfJs.mockResolvedValueOnce({
      rawText: 'pdfjs fallback after same-microtask resolve'
    });

    const pdfBytes = Buffer.from('%PDF-1.4 resolve-then-trap');
    harness.port.postMessage({
      id: 'worker-resolve-trap',
      extension: 'pdf',
      encoding: 'utf-8',
      buffer: pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength),
      bufferSize: pdfBytes.byteLength
    });

    const result = await harness.waitForResult();
    expect(result).toMatchObject({
      id: 'worker-resolve-trap',
      type: 'success',
      recycleWorker: true,
      data: { rawText: 'pdfjs fallback after same-microtask resolve' }
    });
    expect(mockReadPdfByPdfJs).toHaveBeenCalledTimes(1);
    // 仅第 1 批健康解析调用过 1 次 free()；第 2 批污染后禁止再调用 free()。
    expect(mockLiteParseFree).toHaveBeenCalledTimes(1);
    expect(harness.messages.some((msg) => isEscapedTrapLog(msg, 'active_parse'))).toBe(true);
  });

  it('同一微任务先 reject 普通错误再触发 WASM trap 时，禁止污染后 free、仅回退一次并请求回收', async () => {
    harness = await setupReadFileWorkerHarness();
    mockLiteParseParse.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          queueMicrotask(() => {
            reject(new Error('parse rejected'));
            triggerRealWasmUnreachable();
          });
        })
    );
    mockReadPdfByPdfJs.mockResolvedValueOnce({
      rawText: 'pdfjs fallback after same-microtask reject'
    });

    const pdfBytes = Buffer.from('%PDF-1.4 reject-then-trap');
    harness.port.postMessage({
      id: 'worker-reject-trap',
      extension: 'pdf',
      encoding: 'utf-8',
      buffer: pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength),
      bufferSize: pdfBytes.byteLength
    });

    const result = await harness.waitForResult();
    expect(result).toMatchObject({
      id: 'worker-reject-trap',
      type: 'success',
      recycleWorker: true,
      data: { rawText: 'pdfjs fallback after same-microtask reject' }
    });
    expect(mockReadPdfByPdfJs).toHaveBeenCalledTimes(1);
    expect(mockLiteParseFree).not.toHaveBeenCalled();
    expect(harness.messages.some((msg) => isEscapedTrapLog(msg, 'active_parse'))).toBe(true);
  });

  it('空闲期触发后台 WASM trap 时，先输出告警再单独发送 recycleWorker 且不重复通知', async () => {
    harness = await setupReadFileWorkerHarness();
    mockLiteParseParse
      .mockResolvedValueOnce({
        text: 'healthy page',
        pages: [
          {
            pageNum: 1,
            width: 1000,
            height: 1000,
            text: '',
            textItems: [{ text: 'healthy page', x: 10, y: 10, width: 80, height: 12 }]
          }
        ]
      })
      .mockResolvedValueOnce({
        text: '',
        pages: []
      });

    const pdfBytes = Buffer.from('%PDF-1.4 healthy');
    harness.port.postMessage({
      id: 'worker-idle-trap',
      extension: 'pdf',
      encoding: 'utf-8',
      buffer: pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength),
      bufferSize: pdfBytes.byteLength
    });

    const firstResult = await harness.waitForResult();
    expect(firstResult).toMatchObject({
      id: 'worker-idle-trap',
      type: 'success',
      data: { rawText: 'healthy page\n' }
    });
    expect(firstResult.recycleWorker).toBeUndefined();

    // 任务已回包、worker 处于空闲期时触发后台 trap，应先发告警日志再单独发 recycleWorker。
    queueMicrotask(() => {
      triggerRealWasmUnreachable();
    });

    const recycleMsg = await harness.waitForMessage((msg) => msg.type === 'recycleWorker');
    expect(recycleMsg).toEqual({
      id: 'worker-idle-trap',
      type: 'recycleWorker'
    });

    const backgroundLogIndex = harness.messages.findIndex((msg) =>
      isEscapedTrapLog(msg, 'background')
    );
    const recycleMsgIndex = harness.messages.findIndex((msg) => msg.type === 'recycleWorker');
    expect(backgroundLogIndex).toBeGreaterThanOrEqual(0);
    expect(backgroundLogIndex).toBeLessThan(recycleMsgIndex);

    // 再次触发后台 trap 时仅记录告警，不重复发送 recycleWorker。
    const backgroundCountBefore = harness.messages.filter((msg) =>
      isEscapedTrapLog(msg, 'background')
    ).length;
    queueMicrotask(() => {
      triggerRealWasmUnreachable();
    });
    await vi.waitFor(() => {
      const count = harness!.messages.filter((msg) => isEscapedTrapLog(msg, 'background')).length;
      expect(count).toBe(backgroundCountBefore + 1);
    });
    expect(harness.messages.filter((msg) => msg.type === 'recycleWorker')).toHaveLength(1);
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

  it('finishReadTask 挂接清理时不得通过外层闭包滞留输入 Buffer', async () => {
    const activeHarness = await setupReadFileWorkerHarness();
    harness = activeHarness;
    const triggerGc = exposeTriggerGc();

    // 1x1 透明 PNG base64，用于在 decodeRawTextBuffer 完成后暂停在图片上传阶段。
    const tinyPngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
    let bufferRef!: WeakRef<ArrayBuffer>;
    (() => {
      const mdBytes = Buffer.from(`before ![img](data:image/png;base64,${tinyPngBase64}) after`);
      const inputBuffer = mdBytes.buffer.slice(
        mdBytes.byteOffset,
        mdBytes.byteOffset + mdBytes.byteLength
      );
      bufferRef = new WeakRef(inputBuffer);
      activeHarness.dispatchWorkerMessage({
        id: 'worker-gc-buffer',
        extension: 'md',
        encoding: 'utf-8',
        buffer: inputBuffer,
        bufferSize: inputBuffer.byteLength,
        imageKeyOptions: { prefix: 'test-prefix' }
      });
    })();

    const uploadMsg = await activeHarness.waitForMessage((msg) => msg.type === 'uploadFile');
    expect(uploadMsg.requestId).toBeTruthy();

    // 跨事件循环 turn 后多次触发 GC：输入 Buffer 已完成解码且任务仍在等待图片上传，
    // 若 parentPort message 回调内存在存活内联闭包则会共享 FunctionContext 导致无法回收。
    for (let i = 0; i < 5 && bufferRef.deref() !== undefined; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      triggerGc();
    }
    expect(bufferRef.deref()).toBeUndefined();

    activeHarness.port.postMessage({
      id: 'worker-gc-buffer',
      type: 'uploadFileResult',
      requestId: uploadMsg.requestId,
      data: { key: 'uploaded/image.png', previewUrl: 'https://example.com/image.png' }
    });

    const result = await activeHarness.waitForResult();
    expect(result).toMatchObject({
      id: 'worker-gc-buffer',
      type: 'success'
    });
  });
});
