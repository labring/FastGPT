import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InvalidStorageObjectKeyError, assertStorageObjectKey } from '@fastgpt-sdk/storage';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { S3Buckets } from '@fastgpt/service/common/s3/config/constants';
import { createNextHttpContext } from '@test/utils/httpFixture';

const mocks = vi.hoisted(() => ({
  createPublicUrl: vi.fn((key: string) => {
    assertStorageObjectKey(key);
    return `https://cdn.example.com/fastgpt-public/${key}`;
  }),
  loggerError: vi.fn()
}));

vi.unmock('@fastgpt/service/common/http/entry');
vi.unmock('@fastgpt/service/common/response');
vi.mock('@fastgpt/service/common/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/logger')>();
  return {
    ...actual,
    getLogger: () => ({
      log: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: mocks.loggerError
    })
  };
});

import handler from '@/pages/api/system/plugin/[...path]';

const createPluginContext = (path: string | string[] | undefined) => {
  const ctx = createNextHttpContext({
    method: 'GET',
    url: `/api/system/plugin/${Array.isArray(path) ? path.join('/') : (path ?? '')}`,
    query: path === undefined ? {} : { path }
  });

  // 模拟 Next.js res.redirect 写出重定向头并结束响应，验证 NextAPI 不会重复写 JSON。
  const redirectSpy = vi.spyOn(ctx.res, 'redirect').mockImplementation((...args: unknown[]) => {
    const targetUrl = typeof args[0] === 'number' ? String(args[1]) : String(args[0]);
    const statusCode = typeof args[0] === 'number' ? args[0] : 307;
    ctx.res.statusCode = statusCode;
    ctx.res.setHeader('Location', targetUrl);
    ctx.res.end();
    return ctx.res;
  });

  return { ...ctx, redirectSpy };
};

describe('GET /api/system/plugin/[...path]', () => {
  const originalBucketMap = global.s3BucketMap;

  beforeEach(() => {
    vi.clearAllMocks();
    global.s3BucketMap = {
      ...originalBucketMap,
      [S3Buckets.public]: {
        createPublicUrl: mocks.createPublicUrl
      }
    } as typeof global.s3BucketMap;
  });

  afterEach(() => {
    global.s3BucketMap = originalBucketMap;
  });

  it.each([
    {
      label: 'models logo with extension',
      path: ['models', 'openai.svg'],
      expectedKey: 'system/plugin/models/openai/logo'
    },
    {
      label: 'models logo without extension',
      path: ['models', 'openai'],
      expectedKey: 'system/plugin/models/openai/logo'
    },
    {
      label: 'tools logo with extension',
      path: ['tools', 'googleSearch.png'],
      expectedKey: 'system/plugin/tools/googleSearch/logo'
    },
    {
      label: 'nested path with dot in intermediate segment',
      path: ['tools', 'v1.0', 'icon.svg'],
      expectedKey: 'system/plugin/tools/v1.0/icon/logo'
    },
    {
      label: 'multi-dot filename with extension',
      path: ['models', 'gpt-4.1.svg'],
      expectedKey: 'system/plugin/models/gpt-4.1/logo'
    },
    {
      label: 'workflow template logo path',
      path: ['workflow', 'templates', 'question-classify'],
      expectedKey: 'system/plugin/workflow/templates/question-classify/logo'
    }
  ])('redirects valid $label to public S3 URL', async ({ path, expectedKey }) => {
    const { req, res, redirectSpy } = createPluginContext(path);

    await handler(req, res);

    expect(mocks.createPublicUrl).toHaveBeenCalledWith(expectedKey);
    expect(redirectSpy).toHaveBeenCalledWith(
      `https://cdn.example.com/fastgpt-public/${expectedKey}`
    );
    expect(res.statusCode).toBe(307);
    expect(res.getHeader('x-request-id')).toBeTruthy();
    expect(res.json).not.toHaveBeenCalled();
    expect(mocks.loggerError).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'missing path', path: undefined },
    { label: 'empty array', path: [] },
    { label: 'trailing slash', path: ['models', ''] },
    { label: 'consecutive slashes', path: ['models', '', 'foo'] },
    { label: 'leading empty segment', path: ['', 'models'] },
    { label: 'whitespace-only segment', path: ['models', '   '] },
    { label: 'dot-prefixed segment (.env)', path: ['models', '.env'] },
    { label: 'root dot-prefixed segment (.env)', path: ['.env'] },
    { label: 'single dot segment', path: ['models', '.'] },
    { label: 'double dot segment', path: ['models', '..'] },
    { label: 'whitespace-padded double dot segment', path: ['models', ' .. '] },
    { label: 'encoded slash inside segment', path: ['models', 'a/b'] },
    { label: 'backslash inside segment', path: ['models', 'a\\b'] },
    { label: 'control character inside segment', path: ['models', 'a\u0000b'] },
    { label: 'unpaired UTF-16 surrogate', path: ['models', '\ud800'] },
    { label: 'key exceeding 800 UTF-8 bytes', path: ['models', 'a'.repeat(800)] }
  ])('returns HTTP 400 without System unexpected error for $label', async ({ path }) => {
    const { req, res, redirectSpy } = createPluginContext(path);

    await handler(req, res);

    expect(mocks.createPublicUrl).not.toHaveBeenCalled();
    expect(redirectSpy).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusText: CommonErrEnum.invalidParams
      })
    );
    expect(mocks.loggerError).not.toHaveBeenCalled();
  });

  it('maps InvalidStorageObjectKeyError thrown by bucket.createPublicUrl to HTTP 400 without error log', async () => {
    const crossBundleError = Object.assign(new Error('Invalid storage object key'), {
      name: InvalidStorageObjectKeyError.name,
      field: 'key',
      reason: 'empty_path_segment'
    });
    mocks.createPublicUrl.mockImplementationOnce(() => {
      throw crossBundleError;
    });

    const { req, res, redirectSpy } = createPluginContext(['models', 'openai']);
    await handler(req, res);

    expect(redirectSpy).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusText: CommonErrEnum.invalidParams
      })
    );
    expect(mocks.loggerError).not.toHaveBeenCalled();
  });

  it('keeps unexpected storage failures as HTTP 500 with System unexpected error', async () => {
    mocks.createPublicUrl.mockImplementationOnce(() => {
      throw new Error('Public bucket endpoint unavailable');
    });

    const { req, res, redirectSpy } = createPluginContext(['models', 'openai']);
    await handler(req, res);

    expect(redirectSpy).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(500);
    expect(mocks.loggerError).toHaveBeenCalledWith(
      'System unexpected error',
      expect.objectContaining({
        message: 'Public bucket endpoint unavailable'
      })
    );
  });
});
