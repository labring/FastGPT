import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { createDefaultInstanceConfig } from '@test/utils/instanceConfigSnapshot';

const mocks = vi.hoisted(() => ({
  loggerError: vi.fn(),
  loggerWarn: vi.fn(),
  loggerInfo: vi.fn(),
  loggerDebug: vi.fn(),
  setSpanError: vi.fn()
}));

vi.mock('@fastgpt/service/common/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/logger')>();
  return {
    ...actual,
    getLogger: () => ({
      log: mocks.loggerInfo,
      debug: mocks.loggerDebug,
      info: mocks.loggerInfo,
      warn: mocks.loggerWarn,
      error: mocks.loggerError
    })
  };
});

vi.mock('@fastgpt/service/common/tracing', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/tracing')>();
  return {
    ...actual,
    setSpanError: (...args: Parameters<typeof actual.setSpanError>) => {
      mocks.setSpanError(...args);
      return actual.setSpanError(...args);
    }
  };
});

import uploadAccessHandler from '@/pages/api/system/file/u/[token]';
import abortMultipartUploadHandler from '@/pages/api/system/file/u/[token]/abort';
import completeMultipartUploadHandler from '@/pages/api/system/file/u/[token]/complete';
import downloadAccessHandler from '@/pages/api/system/file/d/[signedAlias]';
import jwtDownloadHandler from '@/pages/api/system/file/download/[token]';
import adminPkgUploadHandler from '@/pages/api/core/plugin/admin/pkg/upload';
import teamPkgUploadHandler from '@/pages/api/core/plugin/team/pkg/upload';
import invokeFileUploadHandler from '@/pages/api/invoke/fileUpload';

const createRealJsonContext = (options: Parameters<typeof createNextHttpContext>[0]) => {
  const ctx = createNextHttpContext(options);
  ctx.res.json = vi.fn((data: unknown) => {
    ctx.res.end(JSON.stringify(data));
    return ctx.res;
  });
  return ctx;
};

describe('API routes reject unsupported HTTP methods without System unexpected error logs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    global.systemInstanceConfig = createDefaultInstanceConfig();
  });

  it.each([
    {
      name: 'PUT /api/system/file/u/[token]',
      handler: uploadAccessHandler,
      method: 'GET',
      url: '/api/system/file/u/1',
      query: { token: '1' }
    },
    {
      name: 'POST /api/system/file/u/[token]/abort',
      handler: abortMultipartUploadHandler,
      method: 'GET',
      url: '/api/system/file/u/1/abort',
      query: { token: '1' }
    },
    {
      name: 'POST /api/system/file/u/[token]/complete',
      handler: completeMultipartUploadHandler,
      method: 'GET',
      url: '/api/system/file/u/1/complete',
      query: { token: '1' }
    },
    {
      name: 'GET|HEAD /api/system/file/d/[signedAlias]',
      handler: downloadAccessHandler,
      method: 'POST',
      url: '/api/system/file/d/alias-1',
      query: { signedAlias: 'alias-1' }
    },
    {
      name: 'GET|HEAD /api/system/file/download/[token]',
      handler: jwtDownloadHandler,
      method: 'POST',
      url: '/api/system/file/download/token-1',
      query: { token: 'token-1' }
    },
    {
      name: 'POST /api/core/plugin/admin/pkg/upload',
      handler: adminPkgUploadHandler,
      method: 'GET',
      url: '/api/core/plugin/admin/pkg/upload'
    },
    {
      name: 'POST /api/core/plugin/team/pkg/upload',
      handler: teamPkgUploadHandler,
      method: 'GET',
      url: '/api/core/plugin/team/pkg/upload'
    },
    {
      name: 'POST /api/invoke/fileUpload',
      handler: invokeFileUploadHandler,
      method: 'GET',
      url: '/api/invoke/fileUpload'
    }
  ])('$name returns HTTP 405 on $method without error log or span error', async (testCase) => {
    const { req, res } = createRealJsonContext({
      method: testCase.method,
      url: testCase.url,
      query: testCase.query ?? {}
    });

    await testCase.handler(req, res);

    expect(res.statusCode).toBe(405);
    expect(mocks.loggerError).not.toHaveBeenCalled();
    expect(mocks.setSpanError).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledExactlyOnceWith({
      code: 405,
      statusText: '',
      message: 'Method not allowed',
      data: null
    });
  });

  it.each([
    { label: 'application/json', headers: { 'content-type': 'application/json' } },
    { label: 'missing Content-Type', headers: {} }
  ])(
    'POST /api/invoke/fileUpload returns HTTP 400 for $label without error log or span error',
    async ({ headers }) => {
      const { req, res } = createRealJsonContext({
        method: 'POST',
        url: '/api/invoke/fileUpload',
        headers
      });

      await invokeFileUploadHandler(req, res);

      expect(res.statusCode).toBe(400);
      expect(mocks.loggerError).not.toHaveBeenCalled();
      expect(mocks.setSpanError).not.toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledExactlyOnceWith({
        code: 400,
        statusText: '',
        message: 'Content-Type must be multipart/form-data',
        data: null
      });
    }
  );
});
