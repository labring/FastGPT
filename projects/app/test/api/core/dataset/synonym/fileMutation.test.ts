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
import { DatasetSynonymMutationTypeEnum } from '@fastgpt/global/core/dataset/synonym';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { serviceEnv } from '@fastgpt/service/env';

const {
  mockParseHeaderCert,
  mockResolveFormData,
  mockClearDiskTempFiles,
  mockParseSynonymFile,
  mockCreateDatasetSynonymMutation
} = vi.hoisted(() => ({
  mockParseHeaderCert: vi.fn(),
  mockResolveFormData: vi.fn(),
  mockClearDiskTempFiles: vi.fn(),
  mockParseSynonymFile: vi.fn(),
  mockCreateDatasetSynonymMutation: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({ NextAPI: (handler: unknown) => handler }));
vi.mock('@fastgpt/service/support/permission/auth/common', () => ({
  parseHeaderCert: mockParseHeaderCert
}));
vi.mock('@fastgpt/service/common/file/multer', () => ({
  multer: {
    resolveFormData: mockResolveFormData,
    clearDiskTempFiles: mockClearDiskTempFiles
  }
}));
vi.mock('@fastgpt/service/core/dataset/synonym/utils', () => ({
  parseSynonymFile: mockParseSynonymFile
}));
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

const defaultAuth = {
  teamId: 'team-id',
  tmbId: 'tmb-id',
  userId: 'user-id',
  isRoot: false
};

describe('dataset synonym multipart mutation API', () => {
  beforeEach(() => {
    Reflect.set(serviceEnv, 'DATASET_SYNONYM_ENABLED', true);
    vi.clearAllMocks();
    mockParseHeaderCert.mockImplementation(async ({ req }: { req: Record<string, unknown> }) => {
      if (!req?.auth) {
        return Promise.reject(new Error('unAuthorization'));
      }
      return req.auth;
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

  it.each([
    ['upload', uploadFileHandler],
    ['update', updateFileHandler]
  ])('rejects non-POST requests with 405 before parsing multipart on %s', async (_, handler) => {
    await expect(
      Reflect.apply(handler, undefined, [{ method: 'GET', body: {}, auth: defaultAuth }])
    ).rejects.toMatchObject({
      name: ApiHttpError.name,
      statusCode: 405,
      message: 'Method not allowed'
    });
    expect(mockResolveFormData).not.toHaveBeenCalled();
    expect(mockParseSynonymFile).not.toHaveBeenCalled();
  });

  it.each([
    ['upload', uploadFileHandler],
    ['update', updateFileHandler]
  ])('rejects unauthenticated POST requests before parsing multipart on %s', async (_, handler) => {
    await expect(Reflect.apply(handler, undefined, [{ method: 'POST', body: {} }])).rejects.toThrow(
      'unAuthorization'
    );
    expect(mockResolveFormData).not.toHaveBeenCalled();
    expect(mockParseSynonymFile).not.toHaveBeenCalled();
  });

  it('rejects before reading multipart files when the feature is disabled', async () => {
    Reflect.set(serviceEnv, 'DATASET_SYNONYM_ENABLED', false);

    await expect(
      Reflect.apply(uploadFileHandler, undefined, [{ method: 'POST', body: {}, auth: defaultAuth }])
    ).rejects.toThrow('知识库同义词功能未启用');
    expect(mockResolveFormData).not.toHaveBeenCalled();
    expect(mockParseSynonymFile).not.toHaveBeenCalled();
  });

  it('parses a request-local file and always removes its temp file', async () => {
    const req = { method: 'POST', body: {}, auth: defaultAuth };
    await expect(Reflect.apply(uploadFileHandler, undefined, [req])).resolves.toEqual(response);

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
        cert: defaultAuth,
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

    const req = { method: 'POST', body: {}, auth: defaultAuth };
    await expect(Reflect.apply(updateFileHandler, undefined, [req])).resolves.toEqual(response);

    expect(mockCreateDatasetSynonymMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedSynonymId: response.synonymId,
        expectedFileVersion: 3,
        cert: defaultAuth,
        type: DatasetSynonymMutationTypeEnum.update
      })
    );
    expect(mockClearDiskTempFiles).toHaveBeenCalledWith(['/tmp/synonyms-update.csv']);
  });
});
