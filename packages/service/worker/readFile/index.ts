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
import {
  createWorkerTaskErrorPayload,
  restoreWorkerTaskError,
  type WorkerErrorMeta
} from '../utils/error';
import { runWithWorkerLogger } from '../utils/logger';
import { ReadFileFormatError } from './error';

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
  errorMeta?: WorkerErrorMeta;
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
        reject(restoreWorkerTaskError({ error: message.data, errorMeta: message.errorMeta }));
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
    throw new ReadFileFormatError('Expected an XLSX workbook for structured import');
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

/**
 * 解析输入缓冲并直接尾返回解析 Promise，避免外层异步帧或闭包在解析等待期间继续持有输入 Buffer。
 */
const startReadTask = async ({
  props,
  state,
  uploadFile
}: {
  props: IncomingMessage;
  state: ReadTaskState;
  uploadFile?: UploadFileHandler;
}): Promise<ReadFileResponse> => {
  const loadedFile =
    props.buffer || props.sharedBuffer
      ? undefined
      : await requestMaterializedFile({ id: props.id });
  const rawBuffer = props.buffer ?? props.sharedBuffer ?? loadedFile?.buffer;
  if (!rawBuffer) throw new Error('Read file worker missing buffer');

  const sourceMetadata = loadedFile?.metadata;
  state.sourceMetadata = sourceMetadata;
  // 解析墙钟时间包含解析器等待图片上传的时间，不含文件加载和 worker 启动。
  state.processingStartedAt = performance.now();

  return read(
    {
      extension: sourceMetadata?.extension ?? props.extension,
      encoding: sourceMetadata?.encoding ?? props.encoding,
      // 优先使用 transfer 进来的 ArrayBuffer；兼容旧的 SharedArrayBuffer 零拷贝路径。
      buffer: Buffer.from(rawBuffer, 0, loadedFile?.bufferSize ?? props.bufferSize)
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
  void taskPromise
    .then((data) => {
      const processingDurationMs =
        state.processingStartedAt === undefined
          ? undefined
          : performance.now() - state.processingStartedAt;
      parentPort?.postMessage({
        id,
        type: 'success',
        processingDurationMs,
        data: state.sourceMetadata ? { ...data, sourceMetadata: state.sourceMetadata } : data
      });
    })
    .catch((error: unknown) => {
      parentPort?.postMessage({
        id,
        type: 'error',
        ...createWorkerTaskErrorPayload(error),
        processingDurationMs:
          state.processingStartedAt === undefined
            ? undefined
            : performance.now() - state.processingStartedAt
      });
    })
    .finally(cleanup);
};

parentPort?.on('message', (props: IncomingMessage) => {
  if (isWorkerUploadFileResponse(props.type) || isLoadFileResponse(props.type)) {
    return;
  }

  const uploadFileHandler = createWorkerUploadFileHandlerWithListener({
    taskId: props.id,
    parentPort,
    enabled: Boolean(props.imageKeyOptions?.prefix)
  });
  const state: ReadTaskState = {};
  const taskPromise = runWithWorkerLogger({ taskId: props.id, parentPort }, () =>
    startReadTask({ props, state, uploadFile: uploadFileHandler.uploadFile })
  );
  finishReadTask({
    id: props.id,
    state,
    cleanup: uploadFileHandler.cleanup,
    taskPromise
  });
});
