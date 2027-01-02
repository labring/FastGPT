// 同义词开关已接管实例配置（94ae033d7）：API 层 assertDatasetSynonymEnabled 读快照叶子 ?? serviceEnv。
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

const { mockAuthCert, mockCreateDatasetSynonymMutation } = vi.hoisted(() => ({
  mockAuthCert: vi.fn(),
  mockCreateDatasetSynonymMutation: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (handler: unknown) => handler
}));

vi.mock('@fastgpt/service/support/permission/auth/common', () => ({
  authCert: mockAuthCert
}));

vi.mock('@/service/core/dataset/synonym/mutation', () => ({
  createDatasetSynonymMutation: mockCreateDatasetSynonymMutation
}));

import uploadHandler from '@/pages/api/core/dataset/synonym/upload';
import updateHandler from '@/pages/api/core/dataset/synonym/update';

const datasetId = '68ee0bd23d17260b7829b134';
const synonymId = '68ee0bd23d17260b7829b136';
const response = {
  synonymId,
  fileName: 'api-synonyms.csv',
  size: 50,
  uploadTime: new Date('2026-08-18T00:00:00.000Z'),
  fileVersion: 2,
  affectedDataCount: 0
};

describe('dataset synonym JSON mutation APIs', () => {
  beforeEach(() => {
    Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: true });
    vi.clearAllMocks();
    mockAuthCert.mockResolvedValue({
      teamId: '68ee0bd23d17260b7829b132',
      tmbId: '68ee0bd23d17260b7829b133'
    });
    mockCreateDatasetSynonymMutation.mockResolvedValue(response);
  });

  it('rejects non-POST methods with HTTP 405 and disabled feature with HTTP 403', async () => {
    for (const handler of [uploadHandler, updateHandler]) {
      const { req, res } = createNextHttpContext({ method: 'GET', body: {} });
      await expect(handler(req, res)).rejects.toMatchObject({
        statusCode: 405,
        message: 'Method not allowed'
      });
    }

    Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: false });
    for (const handler of [uploadHandler, updateHandler]) {
      const { req, res } = createNextHttpContext({ method: 'POST', body: {} });
      const rejection = handler(req, res);
      await expect(rejection).rejects.toBeInstanceOf(ApiHttpError);
      await expect(rejection).rejects.toMatchObject({
        statusCode: 403,
        message: '知识库同义词功能未启用'
      });
    }
    expect(mockAuthCert).not.toHaveBeenCalled();
    expect(mockCreateDatasetSynonymMutation).not.toHaveBeenCalled();
  });

  it('normalizes JSON mappings and creates an upload snapshot', async () => {
    const { req, res } = createNextHttpContext({
      method: 'POST',
      body: {
        datasetId,
        fileName: 'api-synonyms.csv',
        mappings: [{ standardizedTerm: 'Refund', synonymTerms: ['refund request'] }]
      }
    });

    await expect(uploadHandler(req, res)).resolves.toEqual(response);
    expect(mockCreateDatasetSynonymMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        req,
        datasetId,
        fileName: 'api-synonyms.csv',
        type: DatasetSynonymMutationTypeEnum.upload,
        size: expect.any(Number),
        mappings: [
          expect.objectContaining({
            standardizedTerm: 'Refund',
            normalizedStandardizedTerm: 'refund',
            synonymTerms: ['refund request']
          })
        ]
      })
    );
  });

  it('passes stale-page protection to a JSON update', async () => {
    const { req, res } = createNextHttpContext({
      method: 'POST',
      body: {
        datasetId,
        oldSynonymId: synonymId,
        oldFileVersion: 1,
        mappings: [{ standardizedTerm: 'Order', synonymTerms: ['purchase'] }]
      }
    });

    await expect(updateHandler(req, res)).resolves.toEqual(response);
    expect(mockCreateDatasetSynonymMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedSynonymId: synonymId,
        expectedFileVersion: 1,
        type: DatasetSynonymMutationTypeEnum.update,
        fileName: 'synonyms.csv'
      })
    );
  });
});
