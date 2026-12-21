import { parentPort } from 'worker_threads';
import {
  decodeRawTextBuffer,
  parseRawTextContent,
  readFileRawText
} from './extension/rawText';
import type { ReadRawTextByBuffer, ReadRawTextProps, UploadFileHandler } from './type';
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
import { runWithWorkerLogger } from '../utils/logger';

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

const read = async (
  params: ReadRawTextByBuffer,
  options: {
    uploadFile?: UploadFileHandler;
    sparseXlsxRows?: boolean;
    getFormatText?: boolean;
  } = {}
) => {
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

parentPort?.on('message', async (props: IncomingMessage) => {
  if (isWorkerUploadFileResponse(props.type) || isLoadFileResponse(props.type)) {
    return;
  }

  const {
    id,
    bufferSize,
    extension,
    encoding,
    imageKeyOptions,
    sparseXlsxRows,
    getFormatText
  } = props;

  await runWithWorkerLogger({ taskId: id, parentPort }, async () => {
    let processingStartedAt: number | undefined;
    // 消息对象会保留到当前异步回调结束，提前清掉 Buffer 引用，便于解码后释放。
    let transferredBuffer = props.buffer;
    let sharedBuffer = props.sharedBuffer;
    props.buffer = undefined;
    props.sharedBuffer = undefined;
    try {
      let loadedFile =
        transferredBuffer || sharedBuffer ? undefined : await requestMaterializedFile({ id });
      let rawBuffer = transferredBuffer ?? sharedBuffer ?? loadedFile?.buffer;
      if (!rawBuffer) throw new Error('Read file worker missing buffer');

      // 优先使用 transfer 进来的 ArrayBuffer；兼容旧的 SharedArrayBuffer 零拷贝路径。
      let buffer: Buffer | undefined = Buffer.from(
        rawBuffer,
        0,
        loadedFile?.bufferSize ?? bufferSize
      );
      const sourceMetadata = loadedFile?.metadata;
      const finalExtension = sourceMetadata?.extension ?? extension;
      const finalEncoding = sourceMetadata?.encoding ?? encoding;
      transferredBuffer = undefined;
      sharedBuffer = undefined;
      rawBuffer = undefined;
      loadedFile = undefined;

      const uploadFileHandler = createWorkerUploadFileHandlerWithListener({
        taskId: id,
        parentPort,
        enabled: Boolean(imageKeyOptions?.prefix)
      });

      try {
        // 解析墙钟时间包含解析器等待图片上传的时间，不含文件加载和 worker 启动。
        processingStartedAt = performance.now();
        let data: Awaited<ReturnType<typeof read>>;
        if (!sparseXlsxRows && (finalExtension === 'txt' || finalExtension === 'md') && buffer) {
          const content = decodeRawTextBuffer({
            extension: finalExtension,
            encoding: finalEncoding,
            buffer
          });
          buffer = undefined;
          data = await parseRawTextContent(content, {
            uploadFile: uploadFileHandler.uploadFile
          });
        } else {
          data = await read(
            { extension: finalExtension, encoding: finalEncoding, buffer: buffer! },
            { uploadFile: uploadFileHandler.uploadFile, sparseXlsxRows, getFormatText }
          );
        }

        parentPort?.postMessage({
          id,
          type: 'success',
          processingDurationMs: performance.now() - processingStartedAt,
          data: sourceMetadata ? { ...data, sourceMetadata } : data
        });
      } finally {
        uploadFileHandler.cleanup();
      }
    } catch (error) {
      parentPort?.postMessage({
        id,
        type: 'error',
        data: error,
        processingDurationMs:
          processingStartedAt === undefined ? undefined : performance.now() - processingStartedAt
      });
    }
  });
});
