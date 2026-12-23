import vm from 'node:vm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  isLiteParseWasmLoadError,
  readPdfFileWithFallback
} from '@fastgpt/service/worker/readFile/extension/pdf';
import { isLiteParseWasmRuntimeError } from '@fastgpt/service/worker/readFile/utils/LiteParse';
import {
  createWorkerLogger,
  getWorkerLogger,
  runWithWorkerLogger,
  type WorkerLogPort
} from '@fastgpt/service/worker/utils/logger';

describe('readPdfFile', () => {
  const mockReadPdfByLiteParse = vi.fn();
  const mockReadPdfByPdfJs = vi.fn();
  const mockWarn = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('优先使用 LiteParse 解析 PDF', async () => {
    const expected = { rawText: 'liteparse text' };
    mockReadPdfByLiteParse.mockResolvedValue(expected);

    const params = {
      extension: 'pdf',
      encoding: 'utf-8',
      buffer: Buffer.from('pdf')
    };
    const result = await readPdfFileWithFallback(params, {
      readByLiteParse: mockReadPdfByLiteParse,
      readByPdfJs: mockReadPdfByPdfJs,
      warn: mockWarn
    });

    expect(result).toBe(expected);
    expect(mockReadPdfByLiteParse).toHaveBeenCalledWith(params);
    expect(mockReadPdfByPdfJs).not.toHaveBeenCalled();
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('LiteParse WASM 初始化失败时回退到 PDF.js', async () => {
    const error = new Error('LiteParse WASM initialization failed');
    const expected = { rawText: 'pdfjs text' };
    mockReadPdfByLiteParse.mockRejectedValue(error);
    mockReadPdfByPdfJs.mockResolvedValue(expected);

    const params = {
      extension: 'pdf',
      encoding: 'utf-8',
      buffer: Buffer.from('pdf')
    };
    const result = await readPdfFileWithFallback(params, {
      readByLiteParse: mockReadPdfByLiteParse,
      readByPdfJs: mockReadPdfByPdfJs,
      warn: mockWarn
    });

    expect(result).toBe(expected);
    expect(mockReadPdfByLiteParse).toHaveBeenCalledWith(params);
    expect(mockReadPdfByPdfJs).toHaveBeenCalledWith(params);
    expect(mockWarn).toHaveBeenCalledWith(
      'LiteParse WASM dependency failed, fallback to PDF.js',
      error
    );
  });

  it('LiteParse WASM 运行时 trap（RuntimeError: unreachable）时回退到 PDF.js', async () => {
    const error = new WebAssembly.RuntimeError('unreachable');
    const expected = { rawText: 'pdfjs fallback text' };
    mockReadPdfByLiteParse.mockRejectedValue(error);
    mockReadPdfByPdfJs.mockResolvedValue(expected);

    const params = {
      extension: 'pdf',
      encoding: 'utf-8',
      buffer: Buffer.from('pdf')
    };
    const result = await readPdfFileWithFallback(params, {
      readByLiteParse: mockReadPdfByLiteParse,
      readByPdfJs: mockReadPdfByPdfJs,
      warn: mockWarn
    });

    expect(result).toBe(expected);
    expect(mockReadPdfByLiteParse).toHaveBeenCalledWith(params);
    expect(mockReadPdfByPdfJs).toHaveBeenCalledWith(params);
    expect(mockWarn).toHaveBeenCalledWith(
      'LiteParse WASM runtime error, fallback to PDF.js',
      error
    );
  });

  it('LiteParse 普通解析失败时直接抛出错误', async () => {
    const error = new Error('Invalid PDF structure');
    mockReadPdfByLiteParse.mockRejectedValue(error);

    await expect(
      readPdfFileWithFallback(
        {
          extension: 'pdf',
          encoding: 'utf-8',
          buffer: Buffer.from('pdf')
        },
        {
          readByLiteParse: mockReadPdfByLiteParse,
          readByPdfJs: mockReadPdfByPdfJs,
          warn: mockWarn
        }
      )
    ).rejects.toThrow(error);
    expect(mockReadPdfByPdfJs).not.toHaveBeenCalled();
    expect(mockWarn).not.toHaveBeenCalled();
  });
});

describe('isLiteParseWasmLoadError', () => {
  it('识别 LiteParse WASM 包缺失和初始化错误', () => {
    expect(isLiteParseWasmLoadError(new Error('LiteParse WASM initialization failed'))).toBe(true);
    expect(
      isLiteParseWasmLoadError(
        new Error(
          "Cannot find package '@llamaindex/liteparse-wasm' imported from worker/readFile.js"
        )
      )
    ).toBe(true);
  });

  it('不把普通 PDF 解析错误识别为 WASM 加载错误', () => {
    expect(isLiteParseWasmLoadError(new Error('Invalid PDF structure'))).toBe(false);
  });
});

const createCrossRealmWasmTrapError = (): unknown =>
  vm.runInNewContext(`(() => {
    const bytes = new Uint8Array([
      0, 97, 115, 109, 1, 0, 0, 0,
      1, 4, 1, 96, 0, 0,
      3, 2, 1, 0,
      7, 5, 1, 1, 102, 0, 0,
      10, 5, 1, 3, 0, 0, 11
    ]);
    try {
      new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports.f();
    } catch (error) {
      return error;
    }
  })()`);

describe('isLiteParseWasmRuntimeError', () => {
  it('识别原生 WebAssembly.RuntimeError、跨 realm WASM trap 与序列化普通对象', () => {
    expect(isLiteParseWasmRuntimeError(new WebAssembly.RuntimeError('unreachable'))).toBe(true);

    const crossRealmTrap = createCrossRealmWasmTrapError();
    expect(crossRealmTrap instanceof Error).toBe(false);
    expect(crossRealmTrap instanceof WebAssembly.RuntimeError).toBe(false);
    expect(isLiteParseWasmRuntimeError(crossRealmTrap)).toBe(true);

    const serializedObject = JSON.parse(
      JSON.stringify({
        name: 'RuntimeError',
        message: 'unreachable',
        stack: 'RuntimeError: unreachable\n    at wasm://wasm/00f8e1a2:wasm-function[1]'
      })
    );
    expect(serializedObject instanceof Error).toBe(false);
    expect(isLiteParseWasmRuntimeError(serializedObject)).toBe(true);
  });

  it('跨 realm trap 与序列化对象在 readPdfFileWithFallback 中同样回退 PDF.js', async () => {
    const expected = { rawText: 'pdfjs fallback text' };
    const params = {
      extension: 'pdf',
      encoding: 'utf-8',
      buffer: Buffer.from('pdf')
    };

    for (const trapError of [
      createCrossRealmWasmTrapError(),
      JSON.parse(
        JSON.stringify({
          name: 'RuntimeError',
          message: 'unreachable',
          stack: 'RuntimeError: unreachable\n    at wasm://wasm/00f8e1a2:wasm-function[1]'
        })
      )
    ]) {
      const readByLiteParse = vi.fn().mockRejectedValueOnce(trapError);
      const readByPdfJs = vi.fn().mockResolvedValueOnce(expected);
      const warn = vi.fn();

      const result = await readPdfFileWithFallback(params, {
        readByLiteParse,
        readByPdfJs,
        warn
      });

      expect(result).toBe(expected);
      expect(readByPdfJs).toHaveBeenCalledWith(params);
      expect(warn).toHaveBeenCalledWith(
        'LiteParse WASM runtime error, fallback to PDF.js',
        trapError
      );
    }
  });

  it('不把普通 PDF 解析错误或非 wasm 调用栈的 RuntimeError 识别为 WASM 运行时错误', () => {
    expect(isLiteParseWasmRuntimeError(new Error('Invalid PDF structure'))).toBe(false);
    expect(isLiteParseWasmRuntimeError(null)).toBe(false);
    expect(isLiteParseWasmRuntimeError('RuntimeError: unreachable')).toBe(false);
    const nonWasmRuntimeError = {
      name: 'RuntimeError',
      stack: 'RuntimeError: boom\n    at parsePdf (/app/pdf.js:10:1)'
    };
    expect(isLiteParseWasmRuntimeError(nonWasmRuntimeError)).toBe(false);
  });
});

describe('createWorkerLogger & runWithWorkerLogger', () => {
  it('通过 parentPort 转发结构化日志，并在不可克隆载荷时降级为安全快照', () => {
    const postMessage = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('DataCloneError');
      })
      .mockImplementationOnce(() => undefined);
    const port: WorkerLogPort = { postMessage };
    const workerLogger = createWorkerLogger({
      taskId: 'worker-1',
      parentPort: port
    });
    const err = new Error('wasm load failed');

    workerLogger.warn('LiteParse WASM dependency failed, fallback to PDF.js', {
      error: err,
      uncloneable: () => {}
    });

    expect(postMessage).toHaveBeenCalledTimes(2);
    expect(postMessage).toHaveBeenNthCalledWith(2, {
      id: 'worker-1',
      type: 'log',
      data: {
        level: 'warn',
        message: 'LiteParse WASM dependency failed, fallback to PDF.js',
        meta: {
          error: expect.objectContaining({
            name: 'Error',
            message: 'wasm load failed'
          }),
          uncloneable: expect.any(String)
        }
      }
    });
  });

  it('通过 AsyncLocalStorage 上下文跨异步链转发日志，脱离上下文时安全 no-op', async () => {
    const topLevelLogger = getWorkerLogger();
    expect(() => topLevelLogger.warn('outside context')).not.toThrow();

    const postMessage = vi.fn();
    const port: WorkerLogPort = { postMessage };
    await runWithWorkerLogger({ taskId: 'task-async', parentPort: port }, async () => {
      await Promise.resolve();
      topLevelLogger.error('Failed to parse docx file', { reason: 'corrupt' });
    });

    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledWith({
      id: 'task-async',
      type: 'log',
      data: {
        level: 'error',
        message: 'Failed to parse docx file',
        meta: { reason: 'corrupt' }
      }
    });
  });
});
