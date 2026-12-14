import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { type ReadFileResponse, type ReadRawTextByBuffer, type ParsedPage } from '../../type';
import { postprocessPdfPages } from '../pdf/pdfTextPostprocess';

const LITE_PARSE_MAX_PAGES = 100000;
const LITE_PARSE_BATCH_PAGES = 100;
const workerRequire = createRequire(path.join(process.cwd(), 'worker', 'readFile.js'));

type LiteParseWasmModule = typeof import('@llamaindex/liteparse-wasm');
let liteParseWasmModulePromise: Promise<LiteParseWasmModule> | undefined;
let liteParseWasmPoisoned = false;

/**
 * 判断错误是否为 LiteParse WASM 运行时 trap（如 Rust panic 触发的 `RuntimeError: unreachable`）。
 * 兼容真实 `WebAssembly.RuntimeError` 与跨 realm / 序列化后保留 `wasm://` 调用栈的 `RuntimeError`。
 */
export const isLiteParseWasmRuntimeError = (error: unknown): boolean => {
  if (error instanceof WebAssembly.RuntimeError) return true;
  if (error instanceof Error) {
    return error.name === 'RuntimeError' && /\bwasm:\/\//i.test(error.stack ?? '');
  }
  return false;
};

/**
 * 在当前 worker 内初始化并复用一份 LiteParse WASM 实例。
 *
 * 官方包默认通过 fetch 加载相邻的 wasm 文件，Node 不支持直接 fetch file URL，因此显式
 * 从 worker 运行时依赖目录读取字节。每个 worker_thread 有独立的模块实例和线性内存，
 * 避免多个线程共享 native PDFium 全局状态。
 */
const loadLiteParseWasm = () => {
  if (liteParseWasmModulePromise) return liteParseWasmModulePromise;

  liteParseWasmModulePromise = (async () => {
    try {
      const wasmModule = await import('@llamaindex/liteparse-wasm');
      const wasmPath = workerRequire.resolve('@llamaindex/liteparse-wasm/liteparse_wasm_bg.wasm');
      const wasmBytes = await readFile(wasmPath);
      await wasmModule.default({ module_or_path: wasmBytes });
      return wasmModule;
    } catch (error) {
      liteParseWasmModulePromise = undefined;
      throw new Error('LiteParse WASM initialization failed', { cause: error });
    }
  })();

  return liteParseWasmModulePromise;
};

/**
 * 使用 LiteParse WASM 解析普通 PDF 文本。
 *
 * OCR 默认关闭，避免普通系统解析路径产生额外耗时和 OCR 资源依赖；LiteParse 只输出文本
 * 和 textItems，本路径不会返回图片或 Markdown。PDF 按页分批解析，降低 PDFium/WASM
 * 一次性持有大量页面结构的内存峰值；最后仍统一后处理全部 pages，保持现有文本清理行为。
 */
export const readPdfByLiteParse = async ({
  buffer
}: ReadRawTextByBuffer): Promise<ReadFileResponse> => {
  if (liteParseWasmPoisoned) {
    throw new WebAssembly.RuntimeError('LiteParse WASM instance poisoned after previous trap');
  }

  const { LiteParse } = await loadLiteParseWasm();
  const pages: ParsedPage[] = [];

  for (let pageStart = 1; pageStart <= LITE_PARSE_MAX_PAGES; pageStart += LITE_PARSE_BATCH_PAGES) {
    const pageEnd = pageStart + LITE_PARSE_BATCH_PAGES - 1;
    let parser: InstanceType<LiteParseWasmModule['LiteParse']> | undefined;
    const result = await (async () => {
      let parseError: unknown;
      try {
        parser = new LiteParse({
          ocrEnabled: false,
          maxPages: LITE_PARSE_MAX_PAGES,
          targetPages: `${pageStart}-${pageEnd}`,
          quiet: true
        });
        return await parser.parse(buffer);
      } catch (error) {
        parseError = error;
        if (isLiteParseWasmRuntimeError(error)) {
          // wasm-bindgen 模块内缓存单一 wasm 实例且 Rust panic=abort 不会执行 Drop；
          // trap 后线性内存与锁状态不可信，标记污染后由上层回退到 PDF.js，直至 worker 回收。
          liteParseWasmPoisoned = true;
        }
        throw error;
      } finally {
        // WASM trap 后跳过 parser.free()，避免二次 trap 覆盖原始 RuntimeError。
        if (parser && !isLiteParseWasmRuntimeError(parseError)) {
          try {
            parser.free();
          } catch (freeError) {
            if (isLiteParseWasmRuntimeError(freeError)) {
              liteParseWasmPoisoned = true;
            }
            if (!parseError) throw freeError;
          }
        }
      }
    })();

    if (!result.pages.length) break;

    pages.push(...result.pages);
  }

  const rawText = postprocessPdfPages(pages);

  return {
    rawText
  };
};
