import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { createDefaultInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { serviceEnv } from '@fastgpt/service/env';

const mocks = vi.hoisted(() => ({
  loggerError: vi.fn(),
  loggerWarn: vi.fn(),
  loggerInfo: vi.fn(),
  authCert: vi.fn(),
  authDataset: vi.fn(),
  getConfig: vi.fn(),
  getConfigById: vi.fn(),
  resolveFormData: vi.fn(),
  clearDiskTempFiles: vi.fn(),
  getTeamModelHandle: vi.fn(),
  runInTransaction: vi.fn()
}));

vi.mock('@fastgpt/service/common/logger', () => ({
  getLogger: () => ({
    log: vi.fn(),
    debug: vi.fn(),
    info: mocks.loggerInfo,
    warn: mocks.loggerWarn,
    error: mocks.loggerError
  }),
  withContext: <T>(_ctx: unknown, fn: () => T) => fn(),
  LogCategories: new Proxy(
    {},
    {
      get: (_target, prop) =>
        new Proxy(
          {},
          {
            get: (_t, p) =>
              new Proxy({}, { get: (_t2, p2) => `${String(prop)}.${String(p)}.${String(p2)}` })
          }
        )
    }
  )
}));

vi.mock('@fastgpt/service/support/permission/auth/common', () => ({
  authCert: mocks.authCert
}));
vi.mock('@fastgpt/service/support/permission/dataset/auth', () => ({
  authDataset: mocks.authDataset
}));
vi.mock('@fastgpt/service/common/file/multer', () => ({
  multer: {
    resolveFormData: mocks.resolveFormData,
    clearDiskTempFiles: mocks.clearDiskTempFiles
  }
}));
vi.mock('@fastgpt/service/core/ai/model/catalog/service', () => ({
  getTeamModelHandle: mocks.getTeamModelHandle
}));
vi.mock('@fastgpt/dal/db/transaction', () => ({
  runInTransaction: mocks.runInTransaction
}));
vi.mock('@fastgpt/service/core/dataset/synonym/service', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@fastgpt/service/core/dataset/synonym/service')>();
  return {
    ...actual,
    datasetSynonymService: {
      ...actual.datasetSynonymService,
      getConfig: mocks.getConfig,
      getConfigById: mocks.getConfigById
    }
  };
});

import deleteHandler from '@/pages/api/core/dataset/synonym/delete';
import detailHandler from '@/pages/api/core/dataset/synonym/detail';
import downloadHandler from '@/pages/api/core/dataset/synonym/download';
import getDownloadTicketHandler from '@/pages/api/core/dataset/synonym/download/getDownloadTicket';
import mappingsHandler from '@/pages/api/core/dataset/synonym/mappings';
import updateHandler from '@/pages/api/core/dataset/synonym/update';
import updateFileHandler from '@/pages/api/core/dataset/synonym/updateFile';
import uploadHandler from '@/pages/api/core/dataset/synonym/upload';
import uploadFileHandler from '@/pages/api/core/dataset/synonym/uploadFile';

const originalDatasetSynonymEnabled = serviceEnv.DATASET_SYNONYM_ENABLED;
const teamA = '68ee0bd23d17260b7829b132';
const teamB = '68ee0bd23d17260b7829b199';
const datasetId = '68ee0bd23d17260b7829b134';
const synonymId = '68ee0bd23d17260b7829b136';

const invokeThroughNextApi = async (
  handler: typeof deleteHandler,
  options: Parameters<typeof createNextHttpContext>[0]
) => {
  const { req, res } = createNextHttpContext(options);
  const jsonSpy = vi.mocked(res.json);
  jsonSpy.mockImplementation((body: unknown) => {
    res.end(JSON.stringify(body));
    return res;
  });

  await handler(req, res);

  return {
    statusCode: res.statusCode,
    payload: jsonSpy.mock.calls.at(-1)?.[0] as
      | { code?: number; message?: string; statusText?: string }
      | undefined
  };
};

describe('dataset synonym API routes HTTP status & auth boundaries through real NextAPI', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: false });
    const config = createDefaultInstanceConfig();
    config.security.csrfEnabled = false;
    (global as { systemInstanceConfig?: unknown }).systemInstanceConfig = config;
    mocks.authCert.mockResolvedValue({ teamId: teamA, tmbId: teamA });
    mocks.authDataset.mockResolvedValue({
      teamId: teamA,
      tmbId: teamA,
      dataset: { _id: datasetId, teamId: teamA }
    });
    mocks.runInTransaction.mockRejectedValue(new Error('Unexpected write transaction'));
    mocks.getTeamModelHandle.mockRejectedValue(new Error('Unexpected model lookup'));
  });

  afterAll(() => {
    Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: originalDatasetSynonymEnabled });
  });

  it.each([
    ['upload', uploadHandler, 'POST', '/api/core/dataset/synonym/upload'],
    ['uploadFile', uploadFileHandler, 'POST', '/api/core/dataset/synonym/uploadFile'],
    ['update', updateHandler, 'POST', '/api/core/dataset/synonym/update'],
    ['updateFile', updateFileHandler, 'POST', '/api/core/dataset/synonym/updateFile'],
    ['detail', detailHandler, 'GET', '/api/core/dataset/synonym/detail'],
    ['delete', deleteHandler, 'DELETE', '/api/core/dataset/synonym/delete'],
    ['mappings', mappingsHandler, 'POST', '/api/core/dataset/synonym/mappings'],
    [
      'download/getDownloadTicket',
      getDownloadTicketHandler,
      'POST',
      '/api/core/dataset/synonym/download/getDownloadTicket'
    ]
  ])(
    'returns HTTP 403 without System unexpected error when disabled for %s',
    async (_name, handler, method, url) => {
      const { statusCode, payload } = await invokeThroughNextApi(handler, {
        method,
        url,
        body: {},
        query: {}
      });

      expect(statusCode).toBe(403);
      expect(payload).toMatchObject({
        code: 403,
        message: '知识库同义词功能未启用'
      });
      expect(mocks.authCert).not.toHaveBeenCalled();
      expect(mocks.authDataset).not.toHaveBeenCalled();
      expect(mocks.getConfig).not.toHaveBeenCalled();
      expect(mocks.getConfigById).not.toHaveBeenCalled();
      expect(mocks.resolveFormData).not.toHaveBeenCalled();
      expect(mocks.runInTransaction).not.toHaveBeenCalled();
      expect(mocks.loggerError).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['upload', uploadHandler, 'GET', '/api/core/dataset/synonym/upload'],
    ['uploadFile', uploadFileHandler, 'GET', '/api/core/dataset/synonym/uploadFile'],
    ['update', updateHandler, 'GET', '/api/core/dataset/synonym/update'],
    ['updateFile', updateFileHandler, 'GET', '/api/core/dataset/synonym/updateFile'],
    ['detail', detailHandler, 'POST', '/api/core/dataset/synonym/detail'],
    ['delete', deleteHandler, 'POST', '/api/core/dataset/synonym/delete'],
    ['mappings', mappingsHandler, 'GET', '/api/core/dataset/synonym/mappings'],
    ['download', downloadHandler, 'POST', '/api/core/dataset/synonym/download'],
    [
      'download/getDownloadTicket',
      getDownloadTicketHandler,
      'GET',
      '/api/core/dataset/synonym/download/getDownloadTicket'
    ]
  ])(
    'returns HTTP 405 without System unexpected error for disallowed method on %s',
    async (_name, handler, wrongMethod, url) => {
      const { statusCode, payload } = await invokeThroughNextApi(handler, {
        method: wrongMethod,
        url,
        body: {},
        query: {}
      });

      expect(statusCode).toBe(405);
      expect(payload).toMatchObject({
        code: 405,
        message: 'Method not allowed'
      });
      expect(mocks.authCert).not.toHaveBeenCalled();
      expect(mocks.resolveFormData).not.toHaveBeenCalled();
      expect(mocks.runInTransaction).not.toHaveBeenCalled();
      expect(mocks.loggerError).not.toHaveBeenCalled();
    }
  );

  it('returns HTTP 401 and skips DB lookup for unauthenticated delete and download ticket requests', async () => {
    Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: true });
    mocks.authCert.mockRejectedValue(ERROR_ENUM.unAuthorization);

    const deleteRes = await invokeThroughNextApi(deleteHandler, {
      method: 'DELETE',
      url: '/api/core/dataset/synonym/delete',
      query: { id: synonymId, oldFileVersion: '1' }
    });
    const downloadTicketRes = await invokeThroughNextApi(getDownloadTicketHandler, {
      method: 'POST',
      url: '/api/core/dataset/synonym/download/getDownloadTicket',
      body: { id: synonymId }
    });

    expect(deleteRes.statusCode).toBe(401);
    expect(downloadTicketRes.statusCode).toBe(401);
    expect(mocks.getConfigById).not.toHaveBeenCalled();
    expect(mocks.authDataset).not.toHaveBeenCalled();
    expect(mocks.runInTransaction).not.toHaveBeenCalled();
    expect(mocks.loggerError).not.toHaveBeenCalled();
  });

  it('returns identical HTTP 404 for missing and cross-team configs on delete and download ticket', async () => {
    Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: true });

    for (const storedConfig of [
      null,
      { _id: synonymId, teamId: teamB, datasetId, version: 1, enabled: true }
    ]) {
      mocks.getConfigById.mockResolvedValueOnce(storedConfig);
      const deleteRes = await invokeThroughNextApi(deleteHandler, {
        method: 'DELETE',
        url: '/api/core/dataset/synonym/delete',
        query: { id: synonymId, oldFileVersion: '1' }
      });

      mocks.getConfigById.mockResolvedValueOnce(storedConfig);
      const ticketRes = await invokeThroughNextApi(getDownloadTicketHandler, {
        method: 'POST',
        url: '/api/core/dataset/synonym/download/getDownloadTicket',
        body: { id: synonymId }
      });

      expect(deleteRes.statusCode).toBe(404);
      expect(deleteRes.payload).toMatchObject({ code: 404, message: '同义词配置不存在' });
      expect(ticketRes.statusCode).toBe(404);
      expect(ticketRes.payload).toMatchObject({ code: 404, message: '同义词配置不存在' });
    }

    expect(mocks.authDataset).not.toHaveBeenCalled();
    expect(mocks.runInTransaction).not.toHaveBeenCalled();
    expect(mocks.loggerError).not.toHaveBeenCalled();
  });

  it('returns HTTP 401 before multer parsing for unauthenticated multipart uploads', async () => {
    Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: true });
    mocks.authCert.mockRejectedValue(ERROR_ENUM.unAuthorization);

    const uploadRes = await invokeThroughNextApi(uploadFileHandler, {
      method: 'POST',
      url: '/api/core/dataset/synonym/uploadFile'
    });
    const updateRes = await invokeThroughNextApi(updateFileHandler, {
      method: 'POST',
      url: '/api/core/dataset/synonym/updateFile'
    });

    expect(uploadRes.statusCode).toBe(401);
    expect(updateRes.statusCode).toBe(401);
    expect(mocks.resolveFormData).not.toHaveBeenCalled();
    expect(mocks.runInTransaction).not.toHaveBeenCalled();
    expect(mocks.loggerError).not.toHaveBeenCalled();
  });

  it.each([
    {
      routeName: 'upload',
      handler: uploadHandler,
      url: '/api/core/dataset/synonym/upload',
      invalidReason: 'empty mappings',
      body: { datasetId, mappings: [] }
    },
    {
      routeName: 'upload',
      handler: uploadHandler,
      url: '/api/core/dataset/synonym/upload',
      invalidReason: 'self-conflicting mappings',
      body: { datasetId, mappings: [{ standardizedTerm: 'A', synonymTerms: ['a'] }] }
    },
    {
      routeName: 'update',
      handler: updateHandler,
      url: '/api/core/dataset/synonym/update',
      invalidReason: 'empty mappings',
      body: { datasetId, oldSynonymId: synonymId, oldFileVersion: 1, mappings: [] }
    },
    {
      routeName: 'update',
      handler: updateHandler,
      url: '/api/core/dataset/synonym/update',
      invalidReason: 'self-conflicting mappings',
      body: {
        datasetId,
        oldSynonymId: synonymId,
        oldFileVersion: 1,
        mappings: [{ standardizedTerm: 'A', synonymTerms: ['a'] }]
      }
    }
  ])(
    'enforces auth (401) before validation (400) on JSON $routeName with $invalidReason',
    async ({ handler, url, body }) => {
      Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: true });

      mocks.authCert.mockRejectedValue(ERROR_ENUM.unAuthorization);
      const unauthRes = await invokeThroughNextApi(handler, {
        method: 'POST',
        url,
        body
      });
      expect(unauthRes.statusCode).toBe(401);
      expect(mocks.authDataset).not.toHaveBeenCalled();
      expect(mocks.getConfig).not.toHaveBeenCalled();
      expect(mocks.runInTransaction).not.toHaveBeenCalled();

      mocks.authCert.mockResolvedValue({ teamId: teamA, tmbId: teamA });
      const authedRes = await invokeThroughNextApi(handler, {
        method: 'POST',
        url,
        body
      });
      expect(authedRes.statusCode).toBe(400);
      expect(mocks.authDataset).not.toHaveBeenCalled();
      expect(mocks.getConfig).not.toHaveBeenCalled();
      expect(mocks.runInTransaction).not.toHaveBeenCalled();
      expect(mocks.loggerError).not.toHaveBeenCalled();
    }
  );

  it.each([
    {
      caseName: 'stale-version delete',
      handler: deleteHandler,
      options: {
        method: 'DELETE',
        url: '/api/core/dataset/synonym/delete',
        query: { id: synonymId, oldFileVersion: '1' }
      },
      expectedMessage: '同义词配置已变化，请刷新页面后重试'
    },
    {
      caseName: 'stale-version update',
      handler: updateHandler,
      options: {
        method: 'POST',
        url: '/api/core/dataset/synonym/update',
        body: {
          datasetId,
          oldSynonymId: synonymId,
          oldFileVersion: 1,
          mappings: [{ standardizedTerm: '退款', synonymTerms: ['退钱'] }]
        }
      },
      expectedMessage: '同义词配置已变化，请刷新页面后重试'
    },
    {
      caseName: 'duplicate upload while enabled',
      handler: uploadHandler,
      options: {
        method: 'POST',
        url: '/api/core/dataset/synonym/upload',
        body: {
          datasetId,
          mappings: [{ standardizedTerm: '退款', synonymTerms: ['退钱'] }]
        }
      },
      expectedMessage: '知识库已配置同义词，请使用更新接口'
    }
  ])(
    'maps real mutation conflict ($caseName) to HTTP 409 without error logs or writes',
    async ({ handler, options, expectedMessage }) => {
      Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: true });
      const activeConfig = {
        _id: synonymId,
        teamId: teamA,
        datasetId,
        version: 2,
        enabled: true
      };
      mocks.getConfig.mockResolvedValueOnce(activeConfig);
      mocks.getConfigById.mockResolvedValueOnce(activeConfig);

      const { statusCode, payload } = await invokeThroughNextApi(handler, options);

      expect(statusCode).toBe(409);
      expect(payload).toMatchObject({
        code: 409,
        message: expectedMessage
      });
      expect(mocks.getTeamModelHandle).not.toHaveBeenCalled();
      expect(mocks.runInTransaction).not.toHaveBeenCalled();
      expect(mocks.loggerError).not.toHaveBeenCalled();
    }
  );
});
