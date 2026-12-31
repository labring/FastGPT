import { parentPort } from 'worker_threads';
import { html2md } from './utils';
import {
  createWorkerUploadFileHandler,
  handleWorkerUploadFileResponse,
  isWorkerUploadFileResponse
} from '../utils/uploadFile';
import { createWorkerTaskErrorPayload, type WorkerErrorMeta } from '../utils/error';
import { runWithWorkerLogger } from '../utils/logger';

type IncomingMessage = {
  id: string;
  html: string;
  uploadImages?: boolean;
  type?: 'uploadFileResult' | 'uploadFileError';
  requestId?: string;
  data?: any;
  errorMeta?: WorkerErrorMeta;
};

parentPort?.on('message', async (params: IncomingMessage) => {
  const { id, html, requestId, data, type, errorMeta } = params;

  if (isWorkerUploadFileResponse(type)) {
    handleWorkerUploadFileResponse({
      taskId: id,
      type,
      requestId,
      data,
      errorMeta
    });
    return;
  }

  await runWithWorkerLogger({ taskId: id, parentPort }, async () => {
    const uploadFileHandler = createWorkerUploadFileHandler({
      taskId: id,
      parentPort
    });

    try {
      const md = await html2md(html || '', {
        uploadFile: params.uploadImages ? uploadFileHandler.uploadFile : undefined
      });

      parentPort?.postMessage({ id, type: 'success', data: md });
    } catch (error) {
      parentPort?.postMessage({
        id,
        type: 'error',
        ...createWorkerTaskErrorPayload(error)
      });
    } finally {
      uploadFileHandler.cleanup();
    }
  });
});
