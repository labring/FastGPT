import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { UserError } from '@fastgpt/global/common/error/utils';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { parseHeaderCert } from '@fastgpt/service/support/permission/auth/common';
import {
  ApiRequestInputParseError,
  getZodParseErrorInputSource
} from '@fastgpt/service/common/zod/requestParseError';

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
  mockLoggerError,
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
  mockLoggerError: vi.fn(),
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

vi.mock('@fastgpt/service/common/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/logger')>();
  return {
    ...actual,
    getLogger: () => ({
      warn: vi.fn(),
      error: mockLoggerError
    })
  };
});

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

  const defaultAuth = {
    teamId: 'team-id',
    tmbId: 'tmb-id',
    userId: 'user-id',
    isRoot: false
  };

  const invokeHandler = async (
    handler:
      | typeof templateHandler
      | typeof templateV2Handler
      | typeof backupHandler
      | typeof backupV2Handler
      | typeof localFileHandler,
    req: Record<string, unknown> = { method: 'POST', auth: defaultAuth }
  ): Promise<unknown> => Reflect.apply(handler, undefined, [req]);

  it.each([
    ['local file', localFileHandler],
    ['backup', backupHandler],
    ['backupV2', backupV2Handler],
    ['template', templateHandler],
    ['templateV2', templateV2Handler]
  ])(
    'rejects non-POST requests with 405 on %s upload without error logging',
    async (_, handler) => {
      await expect(
        invokeHandler(handler, { method: 'GET', auth: defaultAuth })
      ).rejects.toMatchObject({
        name: ApiHttpError.name,
        statusCode: 405,
        message: 'Method not allowed'
      });
      expect(mockResolveFormData).not.toHaveBeenCalled();
      expect(mockAuthDatasetCollectionCreate).not.toHaveBeenCalled();
      expect(mockLoggerError).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['local file', localFileHandler],
    ['backup', backupHandler],
    ['backupV2', backupV2Handler],
    ['template', templateHandler],
    ['templateV2', templateV2Handler]
  ])(
    'rejects unauthenticated POST requests before parsing multipart on %s upload without error logging',
    async (_, handler) => {
      await expect(invokeHandler(handler, { method: 'POST' })).rejects.toThrow('unAuthorization');
      expect(mockResolveFormData).not.toHaveBeenCalled();
      expect(mockAuthDatasetCollectionCreate).not.toHaveBeenCalled();
      expect(mockLoggerError).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['local file', localFileHandler],
    ['backup', backupHandler],
    ['backupV2', backupV2Handler],
    ['template', templateHandler],
    ['templateV2', templateV2Handler]
  ])(
    'propagates 400 missing-file ApiHttpError on %s upload without logging error',
    async (_, handler) => {
      mockResolveFormData.mockRejectedValueOnce(new ApiHttpError(400, 'File not found'));

      await expect(invokeHandler(handler)).rejects.toMatchObject({
        name: ApiHttpError.name,
        statusCode: 400,
        message: 'File not found'
      });
      expect(mockAuthDatasetCollectionCreate).not.toHaveBeenCalled();
      expect(mockUpload).not.toHaveBeenCalled();
      expect(mockLoggerError).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['backup', backupHandler],
    ['backupV2', backupV2Handler],
    ['template', templateHandler],
    ['templateV2', templateV2Handler]
  ])(
    'skips error log for registered 401 API key errors but preserves error log for unregistered UserError 500 on %s upload',
    async (_, handler) => {
      const mockedParseHeaderCert = vi.mocked(parseHeaderCert);

      mockedParseHeaderCert.mockRejectedValueOnce(ERROR_ENUM.unAuthApiKey);
      await expect(invokeHandler(handler)).rejects.toBe(ERROR_ENUM.unAuthApiKey);
      expect(mockResolveFormData).not.toHaveBeenCalled();
      expect(mockLoggerError).not.toHaveBeenCalled();

      const overUsageError = new UserError('API Key is over usage');
      mockedParseHeaderCert.mockRejectedValueOnce(overUsageError);
      await expect(invokeHandler(handler)).rejects.toBe(overUsageError);
      expect(mockResolveFormData).not.toHaveBeenCalled();
      expect(mockLoggerError).toHaveBeenCalledTimes(1);
    }
  );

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
    'rejects invalid %s file before creating collection and leaves S3 upload for TTL cleanup',
    async (_, handler, expectedErr) => {
      mockValidateDatasetImportFile.mockRejectedValueOnce(new Error('invalid headers'));

      await expect(invokeHandler(handler)).rejects.toBe(expectedErr);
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
    'leaves unpromoted %s upload for TTL cleanup and preserves the parse error',
    async (_, handler, error) => {
      mockParseDatasetImportFile.mockRejectedValueOnce(new Error('malformed file'));

      await expect(invokeHandler(handler)).rejects.toBe(error);
      expect(mockRemoveObject).not.toHaveBeenCalled();
      expect(mockCreateCollectionAndInsertData).not.toHaveBeenCalled();
    }
  );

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
