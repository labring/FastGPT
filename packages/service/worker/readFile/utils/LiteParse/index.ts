import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { type ReadFileResponse, type ReadRawTextByBuffer, type ParsedPage } from '../../type';
import { postprocessPdfPages } from '../pdf/pdfTextPostprocess';

const LITE_PARSE_MAX_PAGES = 100000;
const LITE_PARSE_BATCH_PAGES = 100;
const workerRequire = createRequire(path.join(process.cwd(), 'worker', 'readFile.js'));

type LiteParseWasmModule = typeof import('@llamaindex/liteparse-wasm');
type LiteParseInstance = InstanceType<LiteParseWasmModule['LiteParse']>;
type LiteParsePoisonState = {
  // @llamaindex/liteparse-wasm 构造时会将实例注册到 FinalizationRegistry；
  // WASM trap 后跳过显式 free() 若放任 parser 被 GC，终结器仍会在 try/catch 之外调用
  // 受损实例的 wasm.__wbg_liteparse_free。保留相关实例的强引用直至当前 worker 线程被回收。
  retainedParsers: Set<LiteParseInstance>;
};

type ActiveLiteParseRun = {
  parser: LiteParseInstance;
  reject: (error: unknown) => void;
  escapedTrap?: unknown;
};

type EscapedLiteParseWasmTrapOutcome = 'active_parse' | 'background' | 'unhandled';

let liteParseWasmModulePromise: Promise<LiteParseWasmModule> | undefined;
let liteParseWasmLoaded = false;
let liteParsePoisonState: LiteParsePoisonState | undefined;
let activeLiteParseRun: ActiveLiteParseRun | undefined;

/**
 * 判断错误是否为 LiteParse WASM 运行时 trap（如 Rust panic 触发的 `RuntimeError: unreachable`）。
 * 同时兼容当前 realm 的 `WebAssembly.RuntimeError`、跨 realm（`node:vm`）产生的 trap 与序列化后的普通对象。
 */
export const isLiteParseWasmRuntimeError = (error: unknown): boolean => {
  if (error instanceof WebAssembly.RuntimeError) return true;
  if (typeof error !== 'object' || error === null) return false;
  return (
    'name' in error &&
    error.name === 'RuntimeError' &&
    'stack' in error &&
    typeof error.stack === 'string' &&
    /\bwasm:\/\//i.test(error.stack)
  );
};

/** 记录当前 worker 内的 WASM 污染状态，并可选保留触发 trap 的 parser 强引用以阻止 GC 终结器重入受损 WASM。 */
const markLiteParseWasmPoisoned = (parser?: LiteParseInstance) => {
  if (!liteParsePoisonState) {
    liteParsePoisonState = { retainedParsers: new Set() };
  }
  if (parser) {
    liteParsePoisonState.retainedParsers.add(parser);
  }
};

/** 返回当前 worker 内的 LiteParse WASM 实例是否已因 runtime trap 被污染。 */
export const isLiteParseWasmPoisoned = (): boolean => liteParsePoisonState !== undefined;

/**
 * 接管脱离 `parser.parse()` Promise 链逃逸的 LiteParse WASM trap（如 `queueMicrotask`、
 * 未挂接 `.catch` 的内部 Promise 或 `FinalizationRegistry` 回调中的 `RuntimeError: unreachable`）。
 *
 * 仅当当前 worker 已加载或正在执行 LiteParse WASM 且错误属于 WASM runtime trap 时接管，
 * 避免吞掉非 WASM 异常或其他解析模块的未捕获故障。
 */
export const handleEscapedLiteParseWasmTrap = (error: unknown): EscapedLiteParseWasmTrapOutcome => {
  if (!isLiteParseWasmRuntimeError(error)) {
    return 'unhandled';
  }
  if (!liteParseWasmLoaded && !activeLiteParseRun) {
    return 'unhandled';
  }

  const activeRun = activeLiteParseRun;
  markLiteParseWasmPoisoned(activeRun?.parser);
  if (activeRun) {
    activeRun.escapedTrap = error;
    activeLiteParseRun = undefined;
    activeRun.reject(error);
    return 'active_parse';
  }

  return 'background';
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
      liteParseWasmLoaded = true;
      await wasmModule.default({ module_or_path: wasmBytes });
      return wasmModule;
    } catch (error) {
      liteParseWasmModulePromise = undefined;
      if (isLiteParseWasmRuntimeError(error)) {
        markLiteParseWasmPoisoned();
      } else if (!isLiteParseWasmPoisoned()) {
        liteParseWasmLoaded = false;
      }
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
  if (liteParsePoisonState) {
    throw new WebAssembly.RuntimeError('LiteParse WASM instance poisoned after previous trap');
  }

  const { LiteParse } = await loadLiteParseWasm();
  const pages: ParsedPage[] = [];

  for (let pageStart = 1; pageStart <= LITE_PARSE_MAX_PAGES; pageStart += LITE_PARSE_BATCH_PAGES) {
    if (liteParsePoisonState) {
      throw new WebAssembly.RuntimeError('LiteParse WASM instance poisoned after previous trap');
    }

    const pageEnd = pageStart + LITE_PARSE_BATCH_PAGES - 1;
    let parser: LiteParseInstance | undefined;
    const result = await (async () => {
      let parseError: unknown;
      let activeRun: ActiveLiteParseRun | undefined;
      try {
        parser = new LiteParse({
          ocrEnabled: false,
          maxPages: LITE_PARSE_MAX_PAGES,
          targetPages: `${pageStart}-${pageEnd}`,
          quiet: true
        });
        const currentParser = parser;
        const escapedTrapPromise = new Promise<never>((_, reject) => {
          activeRun = {
            parser: currentParser,
            reject
          };
          activeLiteParseRun = activeRun;
        });
        const parsePromise = parser.parse(buffer);
        // 逃逸 trap 提前终止竞争后，原 parsePromise 仍可能延迟 reject；挂接空捕获避免二次 unhandledRejection。
        void Promise.resolve(parsePromise).catch(() => undefined);
        const batchResult = await Promise.race([parsePromise, escapedTrapPromise]);
        // 同一微任务先 resolve parsePromise 再在清理阶段触发 trap 时，Promise.race 胜者已锁定，
        // 必须在此优先传播已接管的 trap，避免吞掉污染结果并跳过 PDF.js 回退。
        if (activeRun?.escapedTrap !== undefined) {
          throw activeRun.escapedTrap;
        }
        return batchResult;
      } catch (error) {
        // 同一微任务先以普通错误 reject parsePromise 再触发 trap 时，同样优先传播本批次 trap。
        const effectiveError = activeRun?.escapedTrap ?? error;
        parseError = effectiveError;
        if (isLiteParseWasmRuntimeError(effectiveError)) {
          // wasm-bindgen 模块内缓存单一 wasm 实例且 Rust panic=abort 不会执行 Drop；
          // trap 后线性内存与锁状态不可信，标记污染并强引用该 parser 阻止 GC 终结器二次进入 WASM。
          markLiteParseWasmPoisoned(parser);
        }
        throw effectiveError;
      } finally {
        if (activeRun && activeLiteParseRun === activeRun) {
          activeLiteParseRun = undefined;
        }
        // WASM 已污染或本次解析抛出 runtime trap 时禁止调用 parser.free()，
        // 强引用当前 parser 阻止终结器重入受损 WASM 并避免二次 trap 覆盖原始 RuntimeError。
        if (parser) {
          if (isLiteParseWasmPoisoned() || isLiteParseWasmRuntimeError(parseError)) {
            markLiteParseWasmPoisoned(parser);
          } else {
            try {
              parser.free();
            } catch (freeError) {
              if (isLiteParseWasmRuntimeError(freeError)) {
                markLiteParseWasmPoisoned(parser);
              }
              if (!parseError) throw freeError;
            }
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
