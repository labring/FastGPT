import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { ServerConfigError, UserConfigError } from '@fastgpt/global/common/error/utils';
import { createS3FileSource } from '@fastgpt/service/common/file/read/source';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { DatasetImportFormatError } from '@fastgpt/service/core/dataset/read';
import { ReadFileLimitError } from '@fastgpt/service/worker/readFile/error';
import { WorkerTaskQueueTimeoutError } from '@fastgpt/service/worker/utils';
import {
  ApiRequestInputParseError,
  getZodParseErrorInputSource
} from '@fastgpt/service/common/zod/requestParseError';

vi.unmock('@fastgpt/service/common/response');

const {
  mockResolveFormData,
  mockClearDiskTempFiles,
  mockAuthDatasetCollectionCreate,
  mockCheckDatasetIndexLimit,
  mockUpload,
  mockGetDatasetFileSource,
  mockRemoveObject,
  mockParseDatasetImportFile,
  mockValidateDatasetImportFile,
  mockCreateCollectionAndInsertData,
  mockGetDatasetModelAuthContext,
  mockLoggerInfo,
  mockLoggerWarn,
  mockLoggerError,
  mockWorkerRun,
  modelAuthContext
} = vi.hoisted(() => ({
  mockResolveFormData: vi.fn(),
  mockClearDiskTempFiles: vi.fn(),
  mockAuthDatasetCollectionCreate: vi.fn(),
  mockCheckDatasetIndexLimit: vi.fn(),
  mockUpload: vi.fn(),
  mockGetDatasetFileSource: vi.fn(),
  mockRemoveObject: vi.fn(),
  mockParseDatasetImportFile: vi.fn(),
  mockValidateDatasetImportFile: vi.fn(),
  mockCreateCollectionAndInsertData: vi.fn(),
  mockGetDatasetModelAuthContext: vi.fn(),
  mockLoggerInfo: vi.fn(),
  mockLoggerWarn: vi.fn(),
  mockLoggerError: vi.fn(),
  mockWorkerRun: vi.fn(),
  modelAuthContext: { modelHandle: {}, authorizedIds: new Set<string>() }
}));

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (handler: unknown) => handler
}));

vi.mock('@fastgpt/service/common/file/multer', () => ({
  multer: {
    resolveFormData: mockResolveFormData,
    clearDiskTempFiles: mockClearDiskTempFiles
  }
}));

vi.mock('@fastgpt/service/support/permission/dataset/auth', () => ({
  authDatasetCollectionCreate: mockAuthDatasetCollectionCreate
}));

vi.mock('@fastgpt/service/support/permission/teamLimit', () => ({
  checkDatasetIndexLimit: mockCheckDatasetIndexLimit
}));

vi.mock('@fastgpt/service/common/s3/sources/dataset', () => ({
  getS3DatasetSource: () => ({
    upload: mockUpload,
    getDatasetFileSource: mockGetDatasetFileSource,
    removeObject: mockRemoveObject
  })
}));

vi.mock('@fastgpt/service/core/dataset/importFile', () => ({
  LEGACY_SYNC_IMPORT_MAX_CHUNKS: 50_000,
  parseDatasetImportFile: mockParseDatasetImportFile,
  validateDatasetImportFile: mockValidateDatasetImportFile
}));

vi.mock('@fastgpt/service/core/dataset/collection/controller', () => ({
  createCollectionAndInsertData: mockCreateCollectionAndInsertData
}));

vi.mock('@fastgpt/service/core/dataset/model', () => ({
  getDatasetModelAuthContext: mockGetDatasetModelAuthContext
}));

vi.mock('@fastgpt/global/common/i18n/utils', () => ({
  i18nT: (key: string) => key
}));

vi.mock('@fastgpt/service/common/logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/common/logger')>()),
  getLogger: () => ({
    debug: vi.fn(),
    info: mockLoggerInfo,
    warn: mockLoggerWarn,
    error: mockLoggerError
  })
}));

vi.mock('@fastgpt/service/worker/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/worker/utils')>()),
  getWorkerController: () => ({ run: mockWorkerRun })
}));

import { processError } from '@fastgpt/service/common/response';
import backupHandler from '@/pages/api/core/dataset/collection/create/backup';
import backupV2Handler from '@/pages/api/core/dataset/collection/create/backupV2';
import localFileHandler from '@/pages/api/core/dataset/collection/create/localFile';
import templateHandler from '@/pages/api/core/dataset/collection/create/template';
import templateV2Handler from '@/pages/api/core/dataset/collection/create/templateV2';

const datasetId = '68ad85a7463006c963799439';
const fileId = `dataset/${datasetId}/pending-file.csv`;
const source = {
  kind: 's3' as const,
  metadata: {
    filename: 'source.csv',
    extension: 'csv',
    encoding: 'utf8',
    contentLength: 128
  },
  materialize: vi.fn()
};

describe('dataset multipart file source lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockWorkerRun.mockReset();
    source.materialize.mockReset();
    mockResolveFormData.mockResolvedValue({
      data: { datasetId, tags: [{ tag: 'score', value: 10 }] },
      fileMetadata: {
        path: '/tmp/source.csv',
        originalname: 'source.csv',
        size: 128
      },
      getReadStream: vi.fn(() => 'local-upload-stream')
    });
    mockAuthDatasetCollectionCreate.mockResolvedValue({
      teamId: 'team-id',
      tmbId: 'tmb-id',
      isRoot: false,
      dataset: { _id: datasetId }
    });
    mockGetDatasetModelAuthContext.mockResolvedValue(modelAuthContext);
    mockUpload.mockResolvedValue(fileId);
    mockGetDatasetFileSource.mockResolvedValue(source);
    mockRemoveObject.mockResolvedValue(undefined);
    mockParseDatasetImportFile.mockResolvedValue({ rawText: 'q,a\nquestion,answer' });
    mockValidateDatasetImportFile.mockResolvedValue({ chunkCount: 100 });
    mockCreateCollectionAndInsertData.mockResolvedValue({
      collectionId: '68ad85a7463006c963799440',
      results: { insertLen: 1 }
    });
  });

  const invokeHandler = async (
    handler:
      | typeof templateHandler
      | typeof templateV2Handler
      | typeof backupHandler
      | typeof backupV2Handler
      | typeof localFileHandler
  ): Promise<unknown> => Reflect.apply(handler, undefined, [{}]);

  it.each([
    ['file name.csv', 'file name.csv'],
    ['file%20name.csv', 'file%20name.csv'],
    ['中文%20.csv', '中文%20.csv'],
    ['100%.csv', '100%.csv']
  ])('preserves the template filename %s', async (encoded, filename) => {
    mockResolveFormData.mockResolvedValueOnce({
      data: { datasetId },
      fileMetadata: { path: '/tmp/source.csv', originalname: encoded, size: 128 },
      getReadStream: vi.fn(() => 'local-upload-stream')
    });

    await invokeHandler(templateHandler);

    expect(mockResolveFormData).toHaveBeenCalledWith(
      expect.objectContaining({ defParamCharset: 'utf8' })
    );
    expect(mockUpload).toHaveBeenCalledWith(expect.objectContaining({ filename }));
    expect(mockCreateCollectionAndInsertData).toHaveBeenCalledWith(
      expect.objectContaining({
        createCollectionParams: expect.objectContaining({ name: filename })
      })
    );
  });

  it.each([
    ['template', templateHandler],
    ['backup', backupHandler]
  ])('uploads %s XLSX files before parsing and forwards the parsed chunks', async (_, handler) => {
    const filename = 'source.xlsx';
    const xlsxSource = { ...source, metadata: { ...source.metadata, filename, extension: 'xlsx' } };
    const xlsxFileId = fileId.replace('.csv', '.xlsx');
    const importedTable = {
      chunks: [{ q: 'question', a: 'answer', indexes: ['index'], metadata: { rank: 1 } }],
      rawTextLength: 28
    };
    mockResolveFormData.mockResolvedValueOnce({
      data: { datasetId, tags: [{ tag: 'score', value: 10 }] },
      fileMetadata: { path: '/tmp/source.xlsx', originalname: filename, size: 128 },
      getReadStream: () => 'local-upload-stream'
    });
    mockUpload.mockResolvedValueOnce(xlsxFileId);
    mockGetDatasetFileSource.mockResolvedValueOnce(xlsxSource);
    mockParseDatasetImportFile.mockResolvedValueOnce({ importedTable });

    await invokeHandler(handler);

    expect(mockUpload).toHaveBeenCalledWith({
      datasetId,
      stream: 'local-upload-stream',
      size: 128,
      filename
    });
    expect(mockGetDatasetFileSource).toHaveBeenCalledWith({ fileId: xlsxFileId, datasetId });
    expect(mockParseDatasetImportFile).toHaveBeenCalledWith({
      teamId: 'team-id',
      tmbId: 'tmb-id',
      source: xlsxSource,
      filename
    });
    expect(mockClearDiskTempFiles).toHaveBeenCalledWith(['/tmp/source.xlsx']);
    expect(mockClearDiskTempFiles.mock.invocationCallOrder[0]).toBeLessThan(
      mockParseDatasetImportFile.mock.invocationCallOrder[0]
    );
    expect(mockRemoveObject).not.toHaveBeenCalled();
    expect(mockCreateCollectionAndInsertData).toHaveBeenCalledWith(
      expect.objectContaining({
        modelAuthContext,
        importedTable,
        maxChunks: 50_000,
        createCollectionParams: expect.objectContaining({
          tags: [{ tag: 'score', value: 10 }]
        })
      })
    );
  });

  it.each([
    ['templateV2', templateV2Handler, { datasetId, autoIndexes: true }],
    ['backupV2', backupV2Handler, { datasetId }]
  ])(
    'validates %s asynchronously, passes estimatedChunkCount, and returns only collectionId without insertLen',
    async (_, handler, formData) => {
      mockResolveFormData.mockResolvedValueOnce({
        data: formData,
        fileMetadata: { path: '/tmp/large.csv', originalname: 'large.csv', size: 1024 },
        getReadStream: () => 'local-upload-stream'
      });

      const response = await invokeHandler(handler);

      expect(response).toEqual({ collectionId: '68ad85a7463006c963799440' });
      expect(mockParseDatasetImportFile).not.toHaveBeenCalled();
      expect(mockValidateDatasetImportFile).toHaveBeenCalledWith({
        teamId: 'team-id',
        tmbId: 'tmb-id',
        source,
        filename: 'large.csv'
      });
      expect(mockClearDiskTempFiles).toHaveBeenCalledWith(['/tmp/large.csv']);
      expect(mockClearDiskTempFiles.mock.invocationCallOrder[0]).toBeLessThan(
        mockValidateDatasetImportFile.mock.invocationCallOrder[0]
      );
      expect(mockCreateCollectionAndInsertData).toHaveBeenCalledWith(
        expect.objectContaining({
          modelAuthContext,
          estimatedChunkCount: 100
        })
      );
      const createCall = mockCreateCollectionAndInsertData.mock.calls[0]?.[0];
      expect(createCall.rawText).toBeUndefined();
      expect(createCall.importedTable).toBeUndefined();
      expect(createCall.maxChunks).toBeUndefined();
    }
  );

  it.each([
    ['templateV2', templateV2Handler, 'dataset:template_file_invalid'],
    ['backupV2', backupV2Handler, 'dataset:backup_template_invalid']
  ])(
    'rejects invalid %s file with UserConfigError (HTTP 400) before creating collection without error logs',
    async (_, handler, expectedErr) => {
      const validationError = new DatasetImportFormatError('Invalid dataset import headers');
      mockValidateDatasetImportFile.mockRejectedValueOnce(validationError);

      const error = await invokeHandler(handler).catch((err) => err);
      expect(error).toBeInstanceOf(UserConfigError);
      expect(error).toMatchObject({
        message: expectedErr,
        cause: validationError
      });
      expect(processError({ error, defaultCode: 500 })).toMatchObject({
        code: 400,
        httpStatus: 400,
        message: expectedErr
      });
      expect(mockLoggerWarn).toHaveBeenCalledTimes(1);
      expect(mockLoggerInfo).toHaveBeenCalledTimes(1);
      expect(mockLoggerError).not.toHaveBeenCalled();
      expect(mockRemoveObject).not.toHaveBeenCalled();
      expect(mockCreateCollectionAndInsertData).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['template', templateHandler],
    ['backup', backupHandler],
    ['local file', localFileHandler]
  ])('rejects unauthorized embedding before uploading %s', async (_, handler) => {
    const error = new Error('embedding model is not authorized');
    mockGetDatasetModelAuthContext.mockRejectedValueOnce(error);

    await expect(invokeHandler(handler)).rejects.toBe(error);

    expect(mockUpload).not.toHaveBeenCalled();
    expect(mockGetDatasetFileSource).not.toHaveBeenCalled();
    expect(mockParseDatasetImportFile).not.toHaveBeenCalled();
    expect(mockCreateCollectionAndInsertData).not.toHaveBeenCalled();
  });

  it.each([
    ['template', templateHandler, 'dataset:template_file_invalid'],
    ['backup', backupHandler, 'dataset:backup_template_invalid']
  ])(
    'leaves unpromoted %s upload for TTL cleanup and wraps parse failures as UserConfigError (HTTP 400)',
    async (_, handler, expectedErr) => {
      const parseError = new DatasetImportFormatError('Invalid dataset import content');
      mockParseDatasetImportFile.mockRejectedValueOnce(parseError);

      const error = await invokeHandler(handler).catch((err) => err);
      expect(error).toBeInstanceOf(UserConfigError);
      expect(error).toMatchObject({
        message: expectedErr,
        cause: parseError
      });
      expect(processError({ error, defaultCode: 500 })).toMatchObject({
        code: 400,
        httpStatus: 400,
        message: expectedErr
      });
      expect(mockLoggerWarn).toHaveBeenCalledTimes(1);
      expect(mockLoggerInfo).toHaveBeenCalledTimes(1);
      expect(mockLoggerError).not.toHaveBeenCalled();
      expect(mockRemoveObject).not.toHaveBeenCalled();
      expect(mockCreateCollectionAndInsertData).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['template', templateHandler, 'dataset:template_file_invalid'],
    ['backup', backupHandler, 'dataset:backup_template_invalid'],
    ['templateV2', templateV2Handler, 'dataset:template_file_invalid'],
    ['backupV2', backupV2Handler, 'dataset:backup_template_invalid']
  ])(
    'keeps S3 read failure and worker queue timeout as HTTP 500 while returning HTTP 400 for invalid headers on %s',
    async (_, handler, expectedInvalidKey) => {
      const actualImportFile = await vi.importActual<
        typeof import('@fastgpt/service/core/dataset/importFile')
      >('@fastgpt/service/core/dataset/importFile');
      mockParseDatasetImportFile.mockImplementation(actualImportFile.parseDatasetImportFile);
      mockValidateDatasetImportFile.mockImplementation(actualImportFile.validateDatasetImportFile);

      const validCsv = 'q,a,index,metadata\nquestion,answer,,{}\n';
      const invalidHeaderCsv = 'bad,header\nquestion,answer\n';
      const createCsvSource = (getStream: () => Promise<Readable>, sizeBytes: number) =>
        createS3FileSource({
          sizeBytes,
          metadata: { filename: 'source.csv', extension: 'csv', encoding: 'utf-8' },
          getStream: () => getStream()
        });

      // 1. 同一份合法 CSV 在 S3 读取阶段遇到 ECONNRESET（模拟跨 worker 结构化克隆丢失 code）
      const s3ReadError = Object.assign(new Error('read ECONNRESET 10.0.0.5:9000'), {
        code: 'ECONNRESET'
      });
      mockGetDatasetFileSource.mockResolvedValueOnce(
        createCsvSource(() => Promise.reject(s3ReadError), Buffer.byteLength(validCsv))
      );
      mockWorkerRun.mockImplementationOnce(async (_data, _transfer, handlers) => {
        try {
          await handlers?.loadFile?.(
            { updateResourceBytes: vi.fn() },
            new AbortController().signal
          );
        } catch (err) {
          handlers?.onFinished?.({
            type: 'finished',
            taskType: 'csv',
            outcome: 'error',
            firstTask: false,
            queueDurationMs: 1,
            executionDurationMs: 2
          });
          throw structuredClone(err);
        }
      });

      const readErr = await invokeHandler(handler).catch((err) => err);
      expect(readErr).toBeInstanceOf(Error);
      expect(readErr).not.toBeInstanceOf(UserConfigError);
      expect(readErr).toMatchObject({
        message: 'common:api_error.request_failed',
        cause: expect.objectContaining({ message: 'read ECONNRESET 10.0.0.5:9000' })
      });
      expect(mockLoggerWarn).not.toHaveBeenCalled();
      expect(mockLoggerInfo).not.toHaveBeenCalled();
      expect(mockLoggerError).toHaveBeenCalledTimes(1);
      expect(processError({ error: readErr, defaultCode: 500 })).toMatchObject({
        code: 500,
        httpStatus: 500,
        message: 'common:api_error.request_failed'
      });
      expect(mockLoggerError).toHaveBeenCalledTimes(2);
      expect(mockRemoveObject).not.toHaveBeenCalled();
      expect(mockCreateCollectionAndInsertData).not.toHaveBeenCalled();

      // 2. 同一份合法 CSV 在 Worker 排队阶段超时
      mockLoggerInfo.mockClear();
      mockLoggerWarn.mockClear();
      mockLoggerError.mockClear();
      const queueTimeoutError = new WorkerTaskQueueTimeoutError(60_000);
      mockGetDatasetFileSource.mockResolvedValueOnce(
        createCsvSource(
          async () => Readable.from([Buffer.from(validCsv)]),
          Buffer.byteLength(validCsv)
        )
      );
      mockWorkerRun.mockImplementationOnce(async (_data, _transfer, handlers) => {
        handlers?.onFinished?.({
          type: 'finished',
          taskType: 'csv',
          outcome: 'queue_timeout',
          firstTask: false,
          queueDurationMs: 60_000,
          executionDurationMs: 0
        });
        throw queueTimeoutError;
      });

      const queueErr = await invokeHandler(handler).catch((err) => err);
      expect(queueErr).toBeInstanceOf(Error);
      expect(queueErr).not.toBeInstanceOf(UserConfigError);
      expect(queueErr).toMatchObject({
        message: 'common:api_error.request_failed',
        cause: queueTimeoutError
      });
      expect(mockLoggerWarn).not.toHaveBeenCalled();
      expect(mockLoggerInfo).not.toHaveBeenCalled();
      expect(mockLoggerError).toHaveBeenCalledTimes(1);
      expect(processError({ error: queueErr, defaultCode: 500 })).toMatchObject({
        code: 500,
        httpStatus: 500,
        message: 'common:api_error.request_failed'
      });
      expect(mockLoggerError).toHaveBeenCalledTimes(2);
      expect(mockRemoveObject).not.toHaveBeenCalled();
      expect(mockCreateCollectionAndInsertData).not.toHaveBeenCalled();

      // 3. 对照：表头非法的 CSV 经真实解析链返回 400 UserConfigError 且不记 error
      mockLoggerInfo.mockClear();
      mockLoggerWarn.mockClear();
      mockLoggerError.mockClear();
      mockGetDatasetFileSource.mockResolvedValueOnce(
        createCsvSource(
          async () => Readable.from([Buffer.from(invalidHeaderCsv)]),
          Buffer.byteLength(invalidHeaderCsv)
        )
      );
      mockWorkerRun.mockImplementationOnce(async (_data, _transfer, handlers) => {
        const loaded = await handlers?.loadFile?.(
          { updateResourceBytes: vi.fn() },
          new AbortController().signal
        );
        handlers?.onFinished?.({
          type: 'finished',
          taskType: 'csv',
          outcome: 'success',
          firstTask: false,
          queueDurationMs: 1,
          executionDurationMs: 3,
          processingDurationMs: 1
        });
        return {
          rawText: Buffer.from(loaded!.buffer).toString('utf-8'),
          sourceMetadata: loaded?.metadata
        };
      });

      const formatErr = await invokeHandler(handler).catch((err) => err);
      expect(formatErr).toBeInstanceOf(UserConfigError);
      expect(formatErr).toMatchObject({ message: expectedInvalidKey });
      expect(processError({ error: formatErr, defaultCode: 500 })).toMatchObject({
        code: 400,
        httpStatus: 400,
        message: expectedInvalidKey
      });
      expect(mockLoggerWarn).toHaveBeenCalledTimes(1);
      expect(mockLoggerInfo).toHaveBeenCalledTimes(1);
      expect(mockLoggerError).not.toHaveBeenCalled();
      expect(mockCreateCollectionAndInsertData).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['template', templateHandler, true],
    ['backup', backupHandler, true],
    ['templateV2', templateV2Handler, false],
    ['backupV2', backupV2Handler, false]
  ])(
    'maps active parse budget rejections (ReadFileLimitError) to dedicated 400 limit hint on %s',
    async (_, handler, isV1) => {
      const limitError = new ReadFileLimitError(
        'XLSX workbook exceeds the maximum data cell limit of 1000'
      );
      if (isV1) {
        mockParseDatasetImportFile.mockRejectedValueOnce(limitError);
      } else {
        mockValidateDatasetImportFile.mockRejectedValueOnce(limitError);
      }

      const error = await invokeHandler(handler).catch((err) => err);
      expect(error).toBeInstanceOf(UserConfigError);
      expect(error).toMatchObject({
        message: limitError.message,
        displayMessage: 'dataset:import_file_limit_exceeded',
        cause: limitError
      });
      expect(processError({ error, defaultCode: 500 })).toMatchObject({
        code: 400,
        httpStatus: 400,
        message: 'dataset:import_file_limit_exceeded'
      });
      expect(mockLoggerWarn).toHaveBeenCalledTimes(1);
      expect(mockLoggerInfo).toHaveBeenCalledTimes(1);
      expect(mockLoggerError).not.toHaveBeenCalled();
      expect(mockCreateCollectionAndInsertData).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['template', templateHandler],
    ['backup', backupHandler],
    ['templateV2', templateV2Handler],
    ['backupV2', backupV2Handler]
  ])(
    'downgrades expected business errors (datasetSizeNotEnough, 4xx ApiHttpError) to info logs on %s',
    async (_, handler) => {
      mockCheckDatasetIndexLimit.mockRejectedValueOnce(TeamErrEnum.datasetSizeNotEnough);

      const quotaError = await invokeHandler(handler).catch((err) => err);
      expect(quotaError).toBe(TeamErrEnum.datasetSizeNotEnough);
      expect(processError({ error: quotaError, defaultCode: 500 }).httpStatus).toBe(403);
      expect(mockLoggerError).not.toHaveBeenCalled();
      expect(mockLoggerInfo).toHaveBeenCalled();

      mockLoggerInfo.mockClear();
      mockLoggerError.mockClear();

      const clientHttpError = new ApiHttpError(400, 'invalid import state');
      mockCreateCollectionAndInsertData.mockRejectedValueOnce(clientHttpError);

      await expect(invokeHandler(handler)).rejects.toBe(clientHttpError);
      expect(mockLoggerInfo).toHaveBeenCalledTimes(1);
      expect(mockLoggerError).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['template', templateHandler],
    ['templateV2', templateV2Handler]
  ])('keeps ServerConfigError and 5xx ApiHttpError at error level on %s', async (_, handler) => {
    const serverConfigError = new ServerConfigError('default embedding model disabled');
    mockGetDatasetModelAuthContext.mockRejectedValueOnce(serverConfigError);

    await expect(invokeHandler(handler)).rejects.toBe(serverConfigError);
    expect(mockLoggerError).toHaveBeenCalledTimes(1);
    expect(mockLoggerInfo).not.toHaveBeenCalled();

    mockLoggerError.mockClear();

    const serverHttpError = new ApiHttpError(503, 'storage unavailable');
    mockCreateCollectionAndInsertData.mockRejectedValueOnce(serverHttpError);

    await expect(invokeHandler(handler)).rejects.toBe(serverHttpError);
    expect(mockLoggerError).toHaveBeenCalledTimes(1);
    expect(mockLoggerInfo).not.toHaveBeenCalled();
  });

  it('leaves template upload for TTL cleanup when collection creation fails', async () => {
    const createError = new Error('collection insert failed');
    mockCreateCollectionAndInsertData.mockRejectedValueOnce(createError);

    await expect(invokeHandler(templateHandler)).rejects.toBe(createError);
    expect(mockRemoveObject).not.toHaveBeenCalled();
    expect(mockLoggerError).toHaveBeenCalledTimes(1);
  });

  it('keeps a successfully promoted local-file upload', async () => {
    await invokeHandler(localFileHandler);

    expect(mockUpload).toHaveBeenCalledOnce();
    expect(mockCreateCollectionAndInsertData).toHaveBeenCalledOnce();
    expect(mockRemoveObject).not.toHaveBeenCalled();
    expect(mockClearDiskTempFiles).toHaveBeenCalledWith(['/tmp/source.csv']);
  });

  it('leaves local-file upload for TTL cleanup when collection creation fails', async () => {
    const createError = new Error('collection insert failed');
    mockCreateCollectionAndInsertData.mockRejectedValueOnce(createError);

    await expect(invokeHandler(localFileHandler)).rejects.toBe(createError);
    expect(mockRemoveObject).not.toHaveBeenCalled();
    expect(mockClearDiskTempFiles).toHaveBeenCalledWith(['/tmp/source.csv']);
  });

  it.each([
    ['local file', localFileHandler],
    ['backup', backupHandler],
    ['backupV2', backupV2Handler],
    ['template', templateHandler],
    ['templateV2', templateV2Handler]
  ])('classifies missing datasetId as a 400 body input error on %s upload', async (_, handler) => {
    mockResolveFormData.mockResolvedValueOnce({
      data: {},
      fileMetadata: {
        path: '/tmp/source.csv',
        originalname: 'source.csv',
        encoding: '7bit'
      }
    });

    const error = await invokeHandler(handler).catch((err) => err);
    expect(error).toBeInstanceOf(ApiRequestInputParseError);
    expect(getZodParseErrorInputSource(error)).toEqual({ inputSource: 'body' });
    expect(mockAuthDatasetCollectionCreate).not.toHaveBeenCalled();
    expect(mockUpload).not.toHaveBeenCalled();
    expect(mockClearDiskTempFiles).toHaveBeenCalledWith(['/tmp/source.csv']);
    expect(mockLoggerError).not.toHaveBeenCalled();
  });
});
