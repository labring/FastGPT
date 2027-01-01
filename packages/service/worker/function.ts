import type { SplitProps, SplitResponse } from '../common/string/textSplitter';
import { getWorkerController, WorkerNameEnum, type WorkerRunHandlers } from './utils';
import type { ReadFileResponse } from './readFile/type';
import { isTestEnv } from '@fastgpt/global/common/system/constants';
import { normalizeDocumentFileExtension } from '@fastgpt/global/common/file/utils';
import { getAbortError, throwIfAborted } from '@fastgpt/global/common/system/utils';
import { raceWithAbortSignal } from '../common/system/abort';
import { uploadImage2S3Bucket } from '../common/s3/utils';
import { createOpaqueS3Filename } from '../common/s3/opaqueKey';
import { normalizeMimeType, resolveMimeExtension, resolveMimeType } from '../common/s3/utils/mime';
import path from 'node:path';
import {
  estimateFileParseMemoryBytes,
  estimateFileMaterializationMemoryBytes,
  fileParseResourceConstants,
  getFileParseMaxWorkers,
  getFileParseMemoryRule,
  getFileParseMemoryState
} from './fileParseResource';
import {
  getReadFileFormat,
  withReadFileMetrics,
  type ReadFileCaller
} from '../common/metrics/readFileWorker';
import type { FileSource } from '../common/file/read/source';
import { resolveFileSourceEncoding } from '../common/file/read/source';
import { isValidFileExtension } from '../common/file/read/sniff';
import { getLightweightWorkerPoolOptions } from './lightweightResource';
import { getSystemInstanceConfig } from '../common/system/systemInstanceConfig/runtime';

const readFileParseErrorBrand = Symbol.for('fastgpt.ReadFileParseError');

/**
 * 标记 readFile worker 在文件物化完成后、解析内容阶段抛出的错误；
 * 优先在原错误对象上附着不可枚举跨 bundle 品牌以保留 RangeError 等原生类型，
 * 仅对非对象或不可扩展对象回退为包装实例。
 */
const markReadFileParseError = (error: unknown): unknown => {
  if (isReadFileParseError(error)) {
    return error;
  }
  if (typeof error === 'object' && error !== null && Object.isExtensible(error)) {
    Object.defineProperty(error, readFileParseErrorBrand, {
      value: true,
      configurable: true
    });
    return error;
  }
  const message = error instanceof Error ? error.message : String(error);
  const wrapped = new Error(message, { cause: error });
  wrapped.name = 'ReadFileParseError';
  Object.defineProperty(wrapped, readFileParseErrorBrand, {
    value: true,
    configurable: true
  });
  return wrapped;
};

/** 判断错误是否来自 readFile worker 完成物化后的内容解析阶段（与 S3/调度/超时等故障隔离）。 */
export const isReadFileParseError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  Reflect.get(error, readFileParseErrorBrand) === true;

export const text2Chunks = async (props: SplitProps) => {
  // Test env, not run worker
  if (isTestEnv) {
    const { splitText2Chunks } = await import('../common/string/textSplitter');
    return splitText2Chunks(props);
  }
  return getWorkerController<SplitProps, SplitResponse>({
    name: WorkerNameEnum.text2Chunks,
    ...getLightweightWorkerPoolOptions<SplitProps>(),
    taskTimeoutMs: 300000,
    // 切块线程常驻 JS 词表，连续建索引时复用词表，空闲线程仍按轻量池策略回收。
    maxTasksPerWorker: 10_000
  }).run(props);
};

type ReadFileWorkerProps = {
  extension: string;
  encoding: string;
  buffer?: ArrayBuffer;
  sharedBuffer?: SharedArrayBuffer;
  bufferSize: number;
  initialResourceBytes?: number;
  sourceKind?: FileSource['kind'] | 'buffer';
  sparseXlsxRows?: boolean;
  getFormatText?: boolean;
  imageKeyOptions?: {
    prefix: string;
    expiredTime?: Date;
  };
};

const READ_FILE_WORKER_RECYCLE_RESOURCE_BYTES = 512 * 1024 * 1024;

const getReadFileWorker = () => {
  const parse = getSystemInstanceConfig().performance.parse;
  // 单任务超时与 worker 内的 XLSX/HTML 限制都来自实例配置 performance.parse（唯一来源）。
  const fileTimeoutSeconds = parse.fileTimeoutSeconds ?? 600;
  const workerEnvVersion = [
    parse.maxHtmlTransformChars ?? 1000000,
    parse.xlsxMaxRows ?? 100000,
    parse.xlsxMaxColumns ?? 1000,
    parse.xlsxMaxCells ?? 1000000,
    parse.xlsxMaxMergedCells ?? 1000000
  ].join(':');

  return getWorkerController<ReadFileWorkerProps, ReadFileResponse>({
    name: WorkerNameEnum.readFile,
    maxReservedThreads: getFileParseMaxWorkers(),
    taskTimeoutMs: fileTimeoutSeconds * 1000,
    // worker 环境只在创建线程时注入，版本变化时回收空闲线程使新配置生效
    workerEnvVersion,
    // mammoth/xlsx/pdf-parse 历史上有 module 级缓存与潜在内存泄漏，定期回收 worker；
    // resourceLimits 复用 WorkerPool 构造器默认值（容器一半内存），避免每次获取池时重复探测系统内存。
    maxTasksPerWorker: 100,
    // 大文件解析会在 worker 堆中留下明显的临时字符串与原生内存，任务结束后回收线程释放整块隔离堆。
    shouldRecycleWorkerAfterTask: ({ resourceBytes }) =>
      resourceBytes >= READ_FILE_WORKER_RECYCLE_RESOURCE_BYTES,
    resourcePolicy: {
      getTaskResourceBytes: ({ extension, bufferSize, initialResourceBytes }) =>
        initialResourceBytes ??
        estimateFileParseMemoryBytes({ extension, fileSizeBytes: bufferSize }),
      getResourceSnapshot: () => {
        const memoryDetails = getFileParseMemoryState();
        return {
          availableResourceBytes: memoryDetails.currentlySchedulableMemoryBytes,
          maximumTaskResourceBytes: memoryDetails.maximumSafeTaskMemoryBytes,
          memoryDetails
        };
      },
      queueTimeoutMs: fileParseResourceConstants.queueTimeoutMs
    },
    getTaskType: ({ extension }) => getReadFileFormat(extension),
    idleWorkerTimeoutMs: fileParseResourceConstants.idleWorkerTimeoutMs,
    minIdleWorkers: fileParseResourceConstants.minIdleWorkers
  });
};

const createUploadFileHandler = (imageKeyOptions?: ReadFileWorkerProps['imageKeyOptions']) =>
  imageKeyOptions?.prefix
    ? async ({ name, mime, buffer }: { name: string; mime: string; buffer: ArrayBuffer }) => {
        const mimetype = normalizeMimeType(mime);
        if (!mimetype.startsWith('image/')) {
          throw new Error(`Unsupported worker uploadFile mime type: ${mimetype}`);
        }
        // uploadFile 是 worker 通用能力，主线程只接受文件名，避免 worker 传入路径片段越过 prefix。
        const filename = path.basename(name);
        const uploadFilename = createOpaqueS3Filename(resolveMimeExtension(mimetype));
        const key = await uploadImage2S3Bucket('private', {
          buffer: Buffer.from(buffer),
          uploadKey: `${imageKeyOptions.prefix}/${uploadFilename}`,
          mimetype: resolveMimeType([uploadFilename], mimetype),
          filename,
          expiredTime: imageKeyOptions.expiredTime
        });

        return { key };
      }
    : undefined;

/**
 * 把轻量 FileSource 提交给 readFile worker；只有任务获得 worker 和初始资源后才在主线程物化。
 *
 * 已知大小的文件一次性预留完整峰值。External HTTP 只按 base 启动，下载过程中执行两个硬限制并单调更新
 * 软预留；当前动态内存不足只会阻止后续任务，不会终止已经启动的下载。
 */
export const readRawContentFromSource = ({
  source,
  extension: rawExtension,
  caller,
  imageKeyOptions,
  sparseXlsxRows,
  getFormatText,
  signal: callerSignal
}: {
  source: FileSource;
  extension: string;
  caller?: ReadFileCaller;
  imageKeyOptions?: ReadFileWorkerProps['imageKeyOptions'];
  sparseXlsxRows?: boolean;
  getFormatText?: boolean;
  signal?: AbortSignal;
}) => {
  if (callerSignal?.aborted) {
    return Promise.reject(getAbortError(callerSignal));
  }

  const extension = normalizeDocumentFileExtension(rawExtension);
  if (!isValidFileExtension(extension)) {
    return Promise.reject(
      new Error('Unable to determine a supported file extension from source metadata')
    );
  }

  const initialResourceBytes =
    source.kind !== 'externalHttp'
      ? Math.max(
          estimateFileParseMemoryBytes({
            extension,
            fileSizeBytes: source.sizeBytes
          }),
          estimateFileMaterializationMemoryBytes({
            extension,
            fileSizeBytes: source.sizeBytes
          })
        )
      : getFileParseMemoryRule(extension).baseBytes;

  const metricsHandlers = withReadFileMetrics({
    source: source.kind,
    caller,
    extension,
    sizeBytes: source.kind === 'externalHttp' ? undefined : source.sizeBytes,
    signal: sparseXlsxRows ? callerSignal : undefined,
    uploadFile: createUploadFileHandler(imageKeyOptions),
    loadFile: async ({ controller, signal: workerSignal, onMaterialized }) => {
      // 同时监听 worker 超时信号与调用方停止信号，用户停止时可立即中止远端/S3 下载并释放 worker。
      const effectiveSignal = callerSignal
        ? AbortSignal.any([workerSignal, callerSignal])
        : workerSignal;
      throwIfAborted(effectiveSignal);
      const materialized = await source.materialize({
        signal: effectiveSignal,
        onReadBytes:
          source.kind === 'externalHttp'
            ? (readBytes) => {
                controller.updateResourceBytes(
                  estimateFileMaterializationMemoryBytes({
                    extension,
                    fileSizeBytes: readBytes
                  })
                );
              }
            : undefined
      });
      // 文件已完整读取。后续即使解析预算超限，终态指标也要保留已确认格式与实际字节大小。
      onMaterialized({ extension, sizeBytes: materialized.buffer.length });
      const finalEncoding = resolveFileSourceEncoding(materialized);

      if (source.kind === 'externalHttp') {
        const materializeBytes = estimateFileMaterializationMemoryBytes({
          extension,
          fileSizeBytes: materialized.buffer.length
        });
        const parseBytes = estimateFileParseMemoryBytes({
          extension,
          fileSizeBytes: materialized.buffer.length
        });
        controller.updateResourceBytes(Math.max(materializeBytes, parseBytes));
      }

      const sourceArrayBuffer = materialized.buffer.buffer;
      const transferableBuffer =
        materialized.buffer.byteOffset === 0 &&
        materialized.buffer.byteLength === sourceArrayBuffer.byteLength &&
        sourceArrayBuffer instanceof ArrayBuffer
          ? sourceArrayBuffer
          : Uint8Array.from(materialized.buffer).buffer;

      return {
        buffer: transferableBuffer,
        bufferSize: materialized.buffer.length,
        metadata: {
          ...materialized.metadata,
          extension,
          encoding: finalEncoding
        }
      };
    }
  });
  let failedDuringParse = false;
  const handlers: WorkerRunHandlers = sparseXlsxRows
    ? {
        ...metricsHandlers,
        onFinished: (event) => {
          // 仅 worker 在完成 loadFile 物化并进入解析阶段后返回的业务错误才带 processingDurationMs；
          // 排队/执行超时、资源上限、线程异常及 S3 读取失败均无该计时，避免误判为文件格式错误。
          failedDuringParse = event.outcome === 'error' && event.processingDurationMs !== undefined;
          metricsHandlers.onFinished?.(event);
        }
      }
    : metricsHandlers;

  const rawRunPromise = getReadFileWorker().run(
    {
      extension,
      encoding: source.metadata.encoding ?? '',
      bufferSize: source.kind === 'externalHttp' ? 0 : source.sizeBytes,
      initialResourceBytes,
      sourceKind: source.kind,
      imageKeyOptions,
      ...(sparseXlsxRows ? { sparseXlsxRows } : {}),
      ...(getFormatText === false ? { getFormatText: false } : {})
    },
    undefined,
    handlers
  );
  const runPromise =
    sparseXlsxRows && typeof rawRunPromise?.catch === 'function'
      ? rawRunPromise.catch((error) => {
          if (failedDuringParse) {
            throw markReadFileParseError(error);
          }
          throw error;
        })
      : rawRunPromise;

  if (!callerSignal) {
    return runPromise;
  }

  // 下载完成后进入 worker 排队/线程解析阶段仍需响应调用方停止，及时脱钩并托管后台迟到拒绝。
  return raceWithAbortSignal(runPromise, callerSignal).then((result) => {
    if (result.aborted) {
      throw getAbortError(callerSignal);
    }
    return result.value;
  });
};

export const readRawContentFromBuffer = (props: {
  extension: string;
  encoding: string;
  buffer: Buffer;
  getFormatText?: boolean;
  imageKeyOptions?: {
    prefix: string;
    expiredTime?: Date;
  };
}) => {
  const bufferSize = props.buffer.length;
  const sourceArrayBuffer = props.buffer.buffer;
  const canTransferBuffer =
    props.buffer.byteOffset === 0 &&
    props.buffer.byteLength === sourceArrayBuffer.byteLength &&
    sourceArrayBuffer instanceof ArrayBuffer;

  const handlers = withReadFileMetrics({
    source: 'buffer',
    extension: props.extension,
    sizeBytes: bufferSize,
    uploadFile: createUploadFileHandler(props.imageKeyOptions)
  });

  if (canTransferBuffer) {
    /**
     * 大文件解析时优先 transfer 独占 ArrayBuffer，避免再复制一份 SharedArrayBuffer。
     * readFile worker 会消费输入 buffer，调用方不应在提交解析后继续复用该 buffer。
     */
    return getReadFileWorker().run(
      {
        extension: props.extension,
        encoding: props.encoding,
        buffer: sourceArrayBuffer,
        bufferSize,
        imageKeyOptions: props.imageKeyOptions,
        ...(props.getFormatText === false ? { getFormatText: false } : {})
      },
      [sourceArrayBuffer],
      handlers
    );
  }

  const sharedBuffer = new SharedArrayBuffer(bufferSize);
  const sharedArray = new Uint8Array(sharedBuffer);
  sharedArray.set(props.buffer);

  return getReadFileWorker().run(
    {
      extension: props.extension,
      encoding: props.encoding,
      sharedBuffer,
      bufferSize,
      imageKeyOptions: props.imageKeyOptions,
      ...(props.getFormatText === false ? { getFormatText: false } : {})
    },
    undefined,
    handlers
  );
};
