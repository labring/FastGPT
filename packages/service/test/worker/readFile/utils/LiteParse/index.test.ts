import vm from 'node:vm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockLiteParseInit, mockLiteParseParse, mockLiteParseFree, mockLiteParseConstructor } =
  vi.hoisted(() => ({
    mockLiteParseInit: vi.fn(),
    mockLiteParseParse: vi.fn(),
    mockLiteParseFree: vi.fn(),
    mockLiteParseConstructor: vi.fn()
  }));

vi.mock('@llamaindex/liteparse-wasm', () => ({
  default: mockLiteParseInit,
  LiteParse: vi.fn(function MockLiteParse(config) {
    mockLiteParseConstructor(config);
    return {
      parse: mockLiteParseParse,
      free: mockLiteParseFree
    };
  })
}));

import { readPdfByLiteParse } from '@fastgpt/service/worker/readFile/utils/LiteParse';

describe('readPdfByLiteParse', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('分批使用 LiteParse，并对全部 textItems 做统一后处理', async () => {
    mockLiteParseParse
      .mockResolvedValueOnce({
        text: 'fallback text 1',
        pages: [
          {
            pageNum: 1,
            width: 1000,
            height: 1000,
            text: '',
            textItems: [
              {
                text: '人工智能正在快速发展并进入规模化落地阶段',
                x: 80,
                y: 100,
                width: 240,
                height: 12
              }
            ]
          }
        ]
      })
      .mockResolvedValueOnce({
        text: 'fallback text 2',
        pages: [
          {
            pageNum: 101,
            width: 1000,
            height: 1000,
            text: '',
            textItems: [{ text: '并推动产业升级。', x: 80, y: 120, width: 96, height: 12 }]
          }
        ]
      })
      .mockResolvedValueOnce({
        text: '',
        pages: []
      });

    const result = await readPdfByLiteParse({
      extension: 'pdf',
      encoding: 'utf-8',
      buffer: Buffer.from('pdf')
    });

    expect(result.rawText).toBe('人工智能正在快速发展并进入规模化落地阶段并推动产业升级。\n');
    expect(mockLiteParseParse).toHaveBeenCalledTimes(3);
    expect(mockLiteParseInit).toHaveBeenCalledTimes(1);
    expect(mockLiteParseFree).toHaveBeenCalledTimes(3);
    expect(mockLiteParseConstructor.mock.calls.map(([config]) => config.targetPages)).toEqual([
      '1-100',
      '101-200',
      '201-300'
    ]);
  });

  it('WASM 解析失败时仍释放 parser', async () => {
    const error = new Error('invalid PDF');
    mockLiteParseParse.mockRejectedValueOnce(error);

    await expect(
      readPdfByLiteParse({
        extension: 'pdf',
        encoding: 'utf-8',
        buffer: Buffer.from('invalid pdf')
      })
    ).rejects.toThrow(error);

    expect(mockLiteParseFree).toHaveBeenCalledTimes(1);
  });

  it('WASM 运行时 trap 时跳过 free 且后续调用直接短路报错以回退 PDF.js', async () => {
    const trapError = new WebAssembly.RuntimeError('unreachable');
    mockLiteParseParse.mockRejectedValueOnce(trapError);

    await expect(
      readPdfByLiteParse({
        extension: 'pdf',
        encoding: 'utf-8',
        buffer: Buffer.from('corrupt pdf')
      })
    ).rejects.toBe(trapError);

    expect(mockLiteParseFree).not.toHaveBeenCalled();

    // 同一 worker 内的后续解析不再调用已污染的 WASM 实例
    await expect(
      readPdfByLiteParse({
        extension: 'pdf',
        encoding: 'utf-8',
        buffer: Buffer.from('next pdf')
      })
    ).rejects.toBeInstanceOf(WebAssembly.RuntimeError);

    expect(mockLiteParseConstructor).toHaveBeenCalledTimes(1);
    expect(mockLiteParseParse).toHaveBeenCalledTimes(1);
  });

  it('跨 realm WASM trap 与序列化对象同样跳过 free 并短路后续调用', async () => {
    const crossRealmTrap: unknown = vm.runInNewContext(`(() => {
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

    for (const trapError of [
      crossRealmTrap,
      JSON.parse(
        JSON.stringify({
          name: 'RuntimeError',
          message: 'unreachable',
          stack: 'RuntimeError: unreachable\n    at wasm://wasm/00f8e1a2:wasm-function[1]'
        })
      )
    ]) {
      vi.resetModules();
      vi.clearAllMocks();
      const { readPdfByLiteParse: freshReadPdfByLiteParse } =
        await import('@fastgpt/service/worker/readFile/utils/LiteParse');

      mockLiteParseParse.mockRejectedValueOnce(trapError);

      await expect(
        freshReadPdfByLiteParse({
          extension: 'pdf',
          encoding: 'utf-8',
          buffer: Buffer.from('corrupt pdf')
        })
      ).rejects.toBe(trapError);

      expect(mockLiteParseFree).not.toHaveBeenCalled();

      await expect(
        freshReadPdfByLiteParse({
          extension: 'pdf',
          encoding: 'utf-8',
          buffer: Buffer.from('next pdf')
        })
      ).rejects.toBeInstanceOf(WebAssembly.RuntimeError);

      expect(mockLiteParseConstructor).toHaveBeenCalledTimes(1);
      expect(mockLiteParseParse).toHaveBeenCalledTimes(1);
    }
  });

  it('构造阶段触发 WASM trap 时无需 parser 实例也能标记污染并短路后续调用', async () => {
    vi.resetModules();
    vi.clearAllMocks();
    const { readPdfByLiteParse: freshReadPdfByLiteParse } =
      await import('@fastgpt/service/worker/readFile/utils/LiteParse');
    const ctorTrap = new WebAssembly.RuntimeError('unreachable');
    mockLiteParseConstructor.mockImplementationOnce(() => {
      throw ctorTrap;
    });

    await expect(
      freshReadPdfByLiteParse({
        extension: 'pdf',
        encoding: 'utf-8',
        buffer: Buffer.from('corrupt pdf')
      })
    ).rejects.toBe(ctorTrap);

    expect(mockLiteParseFree).not.toHaveBeenCalled();

    await expect(
      freshReadPdfByLiteParse({
        extension: 'pdf',
        encoding: 'utf-8',
        buffer: Buffer.from('next pdf')
      })
    ).rejects.toBeInstanceOf(WebAssembly.RuntimeError);

    expect(mockLiteParseConstructor).toHaveBeenCalledTimes(1);
  });

  it('逃逸 WASM trap 发生时立即拒绝活跃解析、标记污染且忽略原 Promise 迟到拒绝', async () => {
    vi.resetModules();
    vi.clearAllMocks();
    const {
      handleEscapedLiteParseWasmTrap: freshHandleEscapedTrap,
      isLiteParseWasmPoisoned: freshIsPoisoned,
      readPdfByLiteParse: freshReadPdfByLiteParse
    } = await import('@fastgpt/service/worker/readFile/utils/LiteParse');

    // 未加载 LiteParse WASM 时，即使收到 WASM RuntimeError 也不应误吞或标记污染
    expect(freshHandleEscapedTrap(new WebAssembly.RuntimeError('unreachable'))).toBe('unhandled');
    expect(freshIsPoisoned()).toBe(false);

    let rejectOriginal!: (error: unknown) => void;
    mockLiteParseParse.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectOriginal = reject;
        })
    );

    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const parseTask = freshReadPdfByLiteParse({
        extension: 'pdf',
        encoding: 'utf-8',
        buffer: Buffer.from('corrupt pdf')
      });

      await vi.waitFor(() => expect(mockLiteParseParse).toHaveBeenCalledTimes(1));

      // 非 WASM 异常保持 unhandled，不污染状态
      expect(freshHandleEscapedTrap(new Error('non-wasm error'))).toBe('unhandled');
      expect(freshIsPoisoned()).toBe(false);

      const escapedTrap = new WebAssembly.RuntimeError('unreachable');
      expect(freshHandleEscapedTrap(escapedTrap)).toBe('active_parse');
      expect(freshIsPoisoned()).toBe(true);
      await expect(parseTask).rejects.toBe(escapedTrap);
      expect(mockLiteParseFree).not.toHaveBeenCalled();

      // 后台终结器或二次微任务再次触发 trap 时只抑制并返回 background
      expect(freshHandleEscapedTrap(new WebAssembly.RuntimeError('unreachable'))).toBe(
        'background'
      );
      expect(freshIsPoisoned()).toBe(true);

      // 原 parse Promise 迟到 reject 不应泄露为 unhandledRejection
      rejectOriginal(new Error('late rejection'));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandledRejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('分批解析间隙被后台 trap 污染后，下一批直接短路不再构造新 LiteParse 实例', async () => {
    vi.resetModules();
    vi.clearAllMocks();
    const {
      handleEscapedLiteParseWasmTrap: freshHandleEscapedTrap,
      readPdfByLiteParse: freshReadPdfByLiteParse
    } = await import('@fastgpt/service/worker/readFile/utils/LiteParse');

    mockLiteParseParse.mockImplementationOnce(async () => ({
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
    }));
    mockLiteParseFree.mockImplementationOnce(() => {
      // 模拟第一批释放期间外部终结器触发后台 trap 标记污染
      expect(freshHandleEscapedTrap(new WebAssembly.RuntimeError('unreachable'))).toBe(
        'background'
      );
    });

    await expect(
      freshReadPdfByLiteParse({
        extension: 'pdf',
        encoding: 'utf-8',
        buffer: Buffer.from('multi-batch pdf')
      })
    ).rejects.toBeInstanceOf(WebAssembly.RuntimeError);

    expect(mockLiteParseConstructor).toHaveBeenCalledTimes(1);
    expect(mockLiteParseParse).toHaveBeenCalledTimes(1);
  });

  it('同一微任务先 resolve 解析结果再触发逃逸 trap 时，优先传播 trap 且跳过 free', async () => {
    vi.resetModules();
    vi.clearAllMocks();
    const {
      handleEscapedLiteParseWasmTrap: freshHandleEscapedTrap,
      isLiteParseWasmPoisoned: freshIsPoisoned,
      readPdfByLiteParse: freshReadPdfByLiteParse
    } = await import('@fastgpt/service/worker/readFile/utils/LiteParse');

    const escapedTrap = new WebAssembly.RuntimeError('unreachable');
    mockLiteParseParse.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          queueMicrotask(() => {
            resolve({ text: '', pages: [] });
            expect(freshHandleEscapedTrap(escapedTrap)).toBe('active_parse');
          });
        })
    );

    await expect(
      freshReadPdfByLiteParse({
        extension: 'pdf',
        encoding: 'utf-8',
        buffer: Buffer.from('pdf-resolve-then-trap')
      })
    ).rejects.toBe(escapedTrap);

    expect(mockLiteParseFree).not.toHaveBeenCalled();
    expect(freshIsPoisoned()).toBe(true);

    await expect(
      freshReadPdfByLiteParse({
        extension: 'pdf',
        encoding: 'utf-8',
        buffer: Buffer.from('next pdf')
      })
    ).rejects.toBeInstanceOf(WebAssembly.RuntimeError);
    expect(mockLiteParseConstructor).toHaveBeenCalledTimes(1);
  });

  it('同一微任务先以普通错误 reject 再触发逃逸 trap 时，优先传播 trap 且跳过 free', async () => {
    vi.resetModules();
    vi.clearAllMocks();
    const {
      handleEscapedLiteParseWasmTrap: freshHandleEscapedTrap,
      isLiteParseWasmPoisoned: freshIsPoisoned,
      readPdfByLiteParse: freshReadPdfByLiteParse
    } = await import('@fastgpt/service/worker/readFile/utils/LiteParse');

    const escapedTrap = new WebAssembly.RuntimeError('unreachable');
    mockLiteParseParse.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          queueMicrotask(() => {
            reject(new Error('parse rejected'));
            expect(freshHandleEscapedTrap(escapedTrap)).toBe('active_parse');
          });
        })
    );

    await expect(
      freshReadPdfByLiteParse({
        extension: 'pdf',
        encoding: 'utf-8',
        buffer: Buffer.from('pdf-reject-then-trap')
      })
    ).rejects.toBe(escapedTrap);

    expect(mockLiteParseFree).not.toHaveBeenCalled();
    expect(freshIsPoisoned()).toBe(true);
  });

  it('WASM 初始化抛出非 RuntimeError 失败时复位已加载标记，不误吞后续无关 WASM 异常', async () => {
    vi.resetModules();
    vi.clearAllMocks();
    const {
      handleEscapedLiteParseWasmTrap: freshHandleEscapedTrap,
      isLiteParseWasmPoisoned: freshIsPoisoned,
      readPdfByLiteParse: freshReadPdfByLiteParse
    } = await import('@fastgpt/service/worker/readFile/utils/LiteParse');

    mockLiteParseInit.mockRejectedValueOnce(new WebAssembly.CompileError('invalid wasm'));

    await expect(
      freshReadPdfByLiteParse({
        extension: 'pdf',
        encoding: 'utf-8',
        buffer: Buffer.from('pdf')
      })
    ).rejects.toThrow('LiteParse WASM initialization failed');

    expect(freshIsPoisoned()).toBe(false);
    expect(freshHandleEscapedTrap(new WebAssembly.RuntimeError('unreachable'))).toBe('unhandled');
  });
});
