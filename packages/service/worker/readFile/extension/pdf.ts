import { getWorkerLogger } from '../../utils/logger';
import { type ReadRawTextByBuffer, type ReadFileResponse } from '../type';
import { isLiteParseWasmRuntimeError, readPdfByLiteParse } from '../utils/LiteParse';
import { readPdfByPdfJs } from '../utils/pdf/pdfjs';

export { isLiteParseWasmRuntimeError };

const logger = getWorkerLogger();

type PdfReader = (params: ReadRawTextByBuffer) => Promise<ReadFileResponse>;

type PdfFallbackReaders = {
  readByLiteParse: PdfReader;
  readByPdfJs: PdfReader;
  warn?: (message: string, error?: unknown) => void;
};

const LITE_PARSE_WASM_LOAD_ERROR_PATTERNS = [
  /LiteParse WASM initialization failed/i,
  /cannot find (?:module|package) ['"]@llamaindex\/liteparse-wasm/i
];

/**
 * 判断 LiteParse 错误是否属于 WASM 包缺失或初始化失败。
 *
 * 只有部署资源缺失导致的 WASM 初始化错误才回退 PDF.js；
 * PDF 内容解析失败、页码解析失败等业务错误继续抛出，避免 fallback 掩盖真实问题。
 */
export const isLiteParseWasmLoadError = (error: unknown) => {
  const message = (() => {
    if (error instanceof Error) {
      return [error.name, error.message, error.stack].filter(Boolean).join('\n');
    }
    if (typeof error === 'string') return error;
    return '';
  })();

  return LITE_PARSE_WASM_LOAD_ERROR_PATTERNS.some((pattern) => pattern.test(message));
};

/**
 * 解析 PDF 文本，优先使用 LiteParse，在 WASM 依赖缺失或运行时崩溃时回退到 PDF.js。
 *
 * LiteParse WASM 是默认解析内核。PDF.js 作为 WASM 资源加载失败或 WASM 运行时 trap
 * （如 `RuntimeError: unreachable`）时的兼容路径；普通 PDF 内容错误继续抛出。
 */
export const readPdfFileWithFallback = async (
  params: ReadRawTextByBuffer,
  readers: PdfFallbackReaders
): Promise<ReadFileResponse> => {
  try {
    return await readers.readByLiteParse(params);
  } catch (error) {
    if (isLiteParseWasmLoadError(error)) {
      readers.warn?.('LiteParse WASM dependency failed, fallback to PDF.js', error);
      return readers.readByPdfJs(params);
    }

    if (isLiteParseWasmRuntimeError(error)) {
      readers.warn?.('LiteParse WASM runtime error, fallback to PDF.js', error);
      return readers.readByPdfJs(params);
    }

    throw error;
  }
};

/**
 * 使用生产解析器读取 PDF。
 *
 * 默认使用 LiteParse WASM；只有 WASM 包加载失败时才注入 PDF.js 兼容路径。
 * 告警经由当前 worker 任务的 AsyncLocalStorage 上下文转发到主线程 OTel logger。
 */
export const readPdfFile = async (params: ReadRawTextByBuffer): Promise<ReadFileResponse> =>
  readPdfFileWithFallback(params, {
    readByLiteParse: readPdfByLiteParse,
    readByPdfJs: readPdfByPdfJs,
    warn: (message, error) => logger.warn(message, { error })
  });
