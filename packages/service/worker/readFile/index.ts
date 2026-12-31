import { parentPort } from 'worker_threads';
import { readFileRawText } from './extension/rawText';
import type {
  ReadRawTextByBuffer,
  ReadRawTextProps,
  ReadFileResponse,
  UploadFileHandler
} from './type';
import { readHtmlRawText } from './extension/html';
import { readPdfFile } from './extension/pdf';
import { readDocsFile } from './extension/docx';
import { readPptxRawText } from './extension/pptx';
import { readXlsxRawText } from './extension/xlsx';
import { readCsvRawText } from './extension/csv';
import { readOfdFile } from './extension/ofd';
import { isAnydocDocumentExtension, readAnydocRawText } from './extension/anydoc';
import { UserError } from '@fastgpt/global/common/error/utils';
import { documentFileType } from '@fastgpt/global/common/file/constants';
import {
  createWorkerUploadFileHandlerWithListener,
  isWorkerUploadFileResponse
} from '../utils/uploadFile';
import { createWorkerLogger, runWithWorkerLogger } from '../utils/logger';
import { handleEscapedLiteParseWasmTrap, isLiteParseWasmPoisoned } from './utils/LiteParse';

type IncomingMessage = {
  id: string;
  type?: string;
} & Omit<ReadRawTextProps<any>, 'buffer'> & {
    buffer?: ArrayBuffer;
    sharedBuffer?: SharedArrayBuffer;
    bufferSize: number;
    sparseXlsxRows?: boolean;
    getFormatText?: boolean;
    imageKeyOptions?: {
      prefix: string;
      expiredTime?: Date;
    };
  };

type LoadFileResponse = {
  id: string;
  type?: 'loadFileResult' | 'loadFileError';
  requestId?: string;
  data?: MaterializedWorkerFile | unknown;
};

type MaterializedWorkerFile = {
  buffer: ArrayBuffer;
  bufferSize: number;
  metadata?: {
    extension?: string;
    encoding?: string;
  };
};

const isLoadFileResponse = (type?: string) => type === 'loadFileResult' || type === 'loadFileError';

/** 当前 worker 任务向主线程请求延迟物化文件，并按 requestId 隔离回包。 */
const requestMaterializedFile = ({ id }: { id: string }) =>
  new Promise<MaterializedWorkerFile>((resolve, reject) => {
    const requestId = crypto.randomUUID();
    const onMessage = (message: LoadFileResponse) => {
      if (
        message.id !== id ||
        message.requestId !== requestId ||
        !isLoadFileResponse(message.type)
      ) {
        return;
      }

      parentPort?.off('message', onMessage);
      if (message.type === 'loadFileError') {
        reject(message.data);
      } else if (message.data && typeof message.data === 'object' && 'buffer' in message.data) {
        resolve(message.data as MaterializedWorkerFile);
      } else {
        reject(new Error('Read file worker received an empty loadFile result'));
      }
    };

    parentPort?.on('message', onMessage);
    try {
      parentPort?.postMessage({ id, type: 'loadFile', requestId });
    } catch (error) {
      parentPort?.off('message', onMessage);
      reject(error);
    }
  });

const read = (
  params: ReadRawTextByBuffer,
  options: {
    uploadFile?: UploadFileHandler;
    sparseXlsxRows?: boolean;
    getFormatText?: boolean;
  } = {}
): Promise<ReadFileResponse> => {
  if (options.sparseXlsxRows && params.extension !== 'xlsx') {
    throw new Error('Expected an XLSX workbook for structured import');
  }
  switch (params.extension) {
    case 'txt':
    case 'md':
      return readFileRawText(params, {
        uploadFile: options.uploadFile
      });
    case 'html':
      return readHtmlRawText(params, {
        uploadFile: options.uploadFile
      });
    case 'pdf':
      return readPdfFile(params);
    case 'docx':
      return readDocsFile(params, {
        uploadFile: options.uploadFile
      });
    case 'pptx':
      return readPptxRawText(params);
    case 'xlsx':
      return readXlsxRawText(params, { sparseRows: options.sparseXlsxRows });
    case 'csv':
      return readCsvRawText(params, { formatText: options.getFormatText !== false });
    case 'ofd':
      return readOfdFile(params);
    default:
      if (isAnydocDocumentExtension(params.extension)) {
        return readAnydocRawText(params, {
          uploadFile: options.uploadFile
        });
      }

      return Promise.reject(
        new UserError(
          `The current file extension is "${params.extension || '(none)'}". Only the following file types are supported: ${documentFileType}.`
        )
      );
  }
};

type ReadTaskState = {
  processingStartedAt?: number;
  sourceMetadata?: MaterializedWorkerFile['metadata'];
};

type ActiveReadTaskContext = {
  workerId: string;
  extension: string;
  bufferSize: number;
};

let lastWorkerId: string | undefined;
let activeTaskContext: ActiveReadTaskContext | undefined;
let recycleNotificationSent = false;

/**
 * 拦截脱离 `parser.parse()` Promise 链的 LiteParse WASM trap（如 `queueMicrotask`、
 * 未挂接 `.catch` 的内部 Promise 或 `FinalizationRegistry` 回调），将其收敛到活跃任务回退或后台抑制；
 * 非 LiteParse 异常原样重新抛出，保持原有的 `worker.on('error')` 故障上报。
 */
const handleWorkerProcessError = (
  error: unknown,
  origin: 'uncaughtException' | 'unhandledRejection'
) => {
  const stage = handleEscapedLiteParseWasmTrap(error);
  if (stage === 'unhandled') {
    throw error;
  }

  const workerId = activeTaskContext?.workerId ?? lastWorkerId;
  if (workerId && parentPort) {
    const workerLogger = createWorkerLogger({ taskId: workerId, parentPort });
    workerLogger.warn('Intercepted escaped LiteParse WASM runtime trap in readFile worker', {
      eventName: 'worker.read_file.liteparse_escaped_wasm_trap',
      origin,
      stage,
      extension: activeTaskContext?.extension,
      bufferSize: activeTaskContext?.bufferSize,
      error
    });

    // 无在途任务可附带 recycleWorker 标记时（如空闲期终结器触发污染），必须先落告警日志再主动通知线程池回收，
    // 避免受污染空闲线程继续接单，同时确保日志在主线程卸载监听前送达。
    if (!activeTaskContext && !recycleNotificationSent) {
      recycleNotificationSent = true;
      try {
        parentPort.postMessage({
          id: workerId,
          type: 'recycleWorker'
        });
      } catch {
        // 忽略通道已关闭等极端发送异常，避免在进程级异常处理器内抛出二次错误。
      }
    }
  }
};

/**
 * 解析输入缓冲并直接尾返回解析 Promise，避免外层异步帧或闭包在解析等待期间继续持有输入 Buffer。
 */
const startReadTask = async ({
  props,
  state,
  taskContext,
  uploadFile
}: {
  props: IncomingMessage;
  state: ReadTaskState;
  taskContext: ActiveReadTaskContext;
  uploadFile?: UploadFileHandler;
}): Promise<ReadFileResponse> => {
  const loadedFile =
    props.buffer || props.sharedBuffer
      ? undefined
      : await requestMaterializedFile({ id: props.id });
  const rawBuffer = props.buffer ?? props.sharedBuffer ?? loadedFile?.buffer;
  if (!rawBuffer) throw new Error('Read file worker missing buffer');

  const sourceMetadata = loadedFile?.metadata;
  const effectiveExtension = sourceMetadata?.extension ?? props.extension;
  const effectiveBufferSize = loadedFile?.bufferSize ?? props.bufferSize;
  state.sourceMetadata = sourceMetadata;
  taskContext.extension = effectiveExtension;
  taskContext.bufferSize = effectiveBufferSize;
  // 解析墙钟时间包含解析器等待图片上传的时间，不含文件加载和 worker 启动。
  state.processingStartedAt = performance.now();

  return read(
    {
      extension: effectiveExtension,
      encoding: sourceMetadata?.encoding ?? props.encoding,
      // 优先使用 transfer 进来的 ArrayBuffer；兼容旧的 SharedArrayBuffer 零拷贝路径。
      buffer: Buffer.from(rawBuffer, 0, effectiveBufferSize)
    },
    {
      uploadFile,
      sparseXlsxRows: props.sparseXlsxRows,
      getFormatText: props.getFormatText
    }
  );
};

/** 独立挂接回包与监听器清理，避免与消息对象或输入 Buffer 共享外层闭包上下文。 */
const finishReadTask = ({
  id,
  state,
  cleanup,
  taskPromise
}: {
  id: string;
  state: ReadTaskState;
  cleanup: () => void;
  taskPromise: Promise<ReadFileResponse>;
}) => {
  let cleanedUp = false;
  const runCleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    cleanup();
  };

  const postTaskResult = (
    payload:
      | {
          type: 'success';
          data: ReadFileResponse & { sourceMetadata?: MaterializedWorkerFile['metadata'] };
        }
      | { type: 'error'; data: unknown }
  ) => {
    const processingDurationMs =
      state.processingStartedAt === undefined
        ? undefined
        : performance.now() - state.processingStartedAt;
    const recycleWorker = isLiteParseWasmPoisoned();
    if (recycleWorker) {
      recycleNotificationSent = true;
    }
    // 在发回包前先退出活跃任务上下文：若本次未携带 recycleWorker，紧随其后的微任务或空闲期 trap
    // 才能识别出“已无在途回包”并补发独立回收通知。
    runCleanup();
    parentPort?.postMessage({
      id,
      ...payload,
      processingDurationMs,
      // LiteParse WASM 实例受损后主动请求主线程回收当前 worker，避免残留受损内存或后续 GC 二次 trap。
      ...(recycleWorker ? { recycleWorker: true } : {})
    });
  };

  void taskPromise
    .then((data) => {
      postTaskResult({
        type: 'success',
        data: state.sourceMetadata ? { ...data, sourceMetadata: state.sourceMetadata } : data
      });
    })
    .catch((error: unknown) => {
      postTaskResult({
        type: 'error',
        data: error
      });
    })
    .finally(runCleanup);
};

if (parentPort) {
  process.on('uncaughtException', (error) => {
    handleWorkerProcessError(error, 'uncaughtException');
  });
  process.on('unhandledRejection', (reason) => {
    handleWorkerProcessError(reason, 'unhandledRejection');
  });

  parentPort.on('message', (props: IncomingMessage) => {
    if (isWorkerUploadFileResponse(props.type) || isLoadFileResponse(props.type)) {
      return;
    }

    lastWorkerId = props.id;
    const taskContext: ActiveReadTaskContext = {
      workerId: props.id,
      extension: props.extension,
      bufferSize: props.bufferSize
    };
    activeTaskContext = taskContext;

    const uploadFileHandler = createWorkerUploadFileHandlerWithListener({
      taskId: props.id,
      parentPort,
      enabled: Boolean(props.imageKeyOptions?.prefix)
    });
    const state: ReadTaskState = {};
    const taskPromise = runWithWorkerLogger({ taskId: props.id, parentPort }, () =>
      startReadTask({
        props,
        state,
        taskContext,
        uploadFile: uploadFileHandler.uploadFile
      })
    );
    finishReadTask({
      id: props.id,
      state,
      cleanup: () => {
        if (activeTaskContext === taskContext) {
          activeTaskContext = undefined;
        }
        uploadFileHandler.cleanup();
      },
      taskPromise
    });
  });
}
