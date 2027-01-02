// 同义词开关已接管实例配置（94ae033d7）：API handler 内 assertDatasetSynonymEnabled 读快照叶子 ?? serviceEnv。
// 本文件通过改写 serviceEnv.DATASET_SYNONYM_ENABLED 驱动，预置"域存在、叶子缺省"种子快照走兜底分支。
(global as any).systemInstanceConfig = {
  site: {},
  auth: {},
  security: {},
  feature: {},
  commercial: {},
  resource: {},
  performance: {
    workflow: {},
    parse: {},
    dataset: {},
    chat: {},
    streamResume: {},
    tracking: {},
    task: {},
    channel: {}
  },
  storage: {},
  vector: {},
  providers: {
    documentParse: { customPdf: {}, sangfor: {} },
    dataSource: {},
    externalProviderWorkflowVariables: []
  },
  subservice: {
    plugin: {},
    codeSandbox: {},
    aiProxy: {},
    mcp: {},
    agentSandbox: { provider: '', common: {}, sealosdevbox: {}, opensandbox: {}, proxy: {} }
  }
};

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { DatasetSynonymMutationTypeEnum } from '@fastgpt/global/core/dataset/synonym';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { serviceEnv } from '@fastgpt/service/env';

const {
  mockAuthCert,
  mockResolveFormData,
  mockClearDiskTempFiles,
  mockParseSynonymFile,
  mockCreateDatasetSynonymMutation
} = vi.hoisted(() => ({
  mockAuthCert: vi.fn(),
  mockResolveFormData: vi.fn(),
  mockClearDiskTempFiles: vi.fn(),
  mockParseSynonymFile: vi.fn(),
  mockCreateDatasetSynonymMutation: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({ NextAPI: (handler: unknown) => handler }));
vi.mock('@fastgpt/service/support/permission/auth/common', () => ({
  authCert: mockAuthCert
}));
vi.mock('@fastgpt/service/common/file/multer', () => ({
  multer: {
    resolveFormData: mockResolveFormData,
    clearDiskTempFiles: mockClearDiskTempFiles
  }
}));
vi.mock('@fastgpt/service/core/dataset/synonym/utils', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@fastgpt/service/core/dataset/synonym/utils')>();
  return {
    ...actual,
    parseSynonymFile: mockParseSynonymFile
  };
});
vi.mock('@/service/core/dataset/synonym/mutation', () => ({
  createDatasetSynonymMutation: mockCreateDatasetSynonymMutation
}));

import uploadFileHandler from '@/pages/api/core/dataset/synonym/uploadFile';
import updateFileHandler from '@/pages/api/core/dataset/synonym/updateFile';

const datasetId = '68ee0bd23d17260b7829b134';
const mappings = [{ standardizedTerm: 'Refund', synonymTerms: ['refund request'] }];
const response = {
  synonymId: '68ee0bd23d17260b7829b136',
  fileName: 'synonyms.csv',
  size: 48,
  uploadTime: new Date('2026-08-18T00:00:00.000Z'),
  fileVersion: 1,
  affectedDataCount: 0
};

describe('dataset synonym multipart mutation API', () => {
  beforeEach(() => {
    Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: true });
    vi.clearAllMocks();
    mockAuthCert.mockResolvedValue({
      teamId: '68ee0bd23d17260b7829b132',
      tmbId: '68ee0bd23d17260b7829b133'
    });
    mockResolveFormData.mockResolvedValue({
      data: { datasetId },
      fileMetadata: {
        path: '/tmp/synonyms-upload.csv',
        originalname: encodeURIComponent('folder/\u540c\u4e49\u8bcd.csv'),
        size: 48
      },
      getBuffer: () => Buffer.from('standard,synonym\nRefund,refund request')
    });
    mockParseSynonymFile.mockReturnValue(mappings);
    mockCreateDatasetSynonymMutation.mockResolvedValue(response);
  });

  it('rejects non-POST methods with HTTP 405 before auth and multipart parsing', async () => {
    for (const handler of [uploadFileHandler, updateFileHandler]) {
      const { req, res } = createNextHttpContext({ method: 'GET', body: {} });
      await expect(handler(req, res)).rejects.toMatchObject({
        statusCode: 405,
        message: 'Method not allowed'
      });
    }
    expect(mockAuthCert).not.toHaveBeenCalled();
    expect(mockResolveFormData).not.toHaveBeenCalled();
  });

  it('rejects with HTTP 403 before auth and multipart parsing when the feature is disabled', async () => {
    Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: false });

    const { req, res } = createNextHttpContext({ method: 'POST', body: {} });
    const rejection = uploadFileHandler(req, res);
    await expect(rejection).rejects.toBeInstanceOf(ApiHttpError);
    await expect(rejection).rejects.toMatchObject({
      statusCode: 403,
      message: '知识库同义词功能未启用'
    });
    expect(mockAuthCert).not.toHaveBeenCalled();
    expect(mockResolveFormData).not.toHaveBeenCalled();
    expect(mockParseSynonymFile).not.toHaveBeenCalled();
  });

  it('rejects unauthenticated requests before reading multipart files when enabled', async () => {
    mockAuthCert.mockRejectedValueOnce(new Error('unAuthorization'));

    const { req, res } = createNextHttpContext({ method: 'POST', body: {} });
    await expect(uploadFileHandler(req, res)).rejects.toThrow('unAuthorization');
    expect(mockResolveFormData).not.toHaveBeenCalled();
    expect(mockParseSynonymFile).not.toHaveBeenCalled();
  });

  it('parses a request-local file and always removes its temp file', async () => {
    const { req, res } = createNextHttpContext({ method: 'POST', body: {} });
    await expect(uploadFileHandler(req, res)).resolves.toEqual(response);

    expect(mockAuthCert).toHaveBeenCalledWith({
      req,
      authToken: true,
      authApiKey: true
    });
    expect(mockParseSynonymFile).toHaveBeenCalledWith({
      buffer: expect.any(Buffer),
      extension: '.csv'
    });
    expect(mockCreateDatasetSynonymMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        req,
        datasetId,
        fileName: '\u540c\u4e49\u8bcd.csv',
        mappings,
        type: DatasetSynonymMutationTypeEnum.upload
      })
    );
    expect(mockClearDiskTempFiles).toHaveBeenCalledWith(['/tmp/synonyms-upload.csv']);
  });

  it('passes the current file version through a multipart update', async () => {
    mockResolveFormData.mockResolvedValueOnce({
      data: {
        datasetId,
        oldSynonymId: response.synonymId,
        oldFileVersion: 3
      },
      fileMetadata: {
        path: '/tmp/synonyms-update.csv',
        originalname: encodeURIComponent('synonyms.csv'),
        size: 48
      },
      getBuffer: () => Buffer.from('standard,synonym\nRefund,refund request')
    });

    const { req, res } = createNextHttpContext({ method: 'POST', body: {} });
    await expect(updateFileHandler(req, res)).resolves.toEqual(response);

    expect(mockCreateDatasetSynonymMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedSynonymId: response.synonymId,
        expectedFileVersion: 3,
        type: DatasetSynonymMutationTypeEnum.update
      })
    );
    expect(mockClearDiskTempFiles).toHaveBeenCalledWith(['/tmp/synonyms-update.csv']);
  });
});
