import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { openAPIDocument } from '@fastgpt/global/openapi/provider/devapi';
import { prepareOpenApiUnionPresentation } from '@fastgpt/global/openapi/unionPresentation';
import { S3PublicBucket } from '@fastgpt/service/common/s3/buckets/public';
import { S3Buckets } from '@fastgpt/service/common/s3/config/constants';
import { createNextHttpContext } from '@test/utils/httpFixture';

const mocks = vi.hoisted(() => ({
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
  let publicBucket: S3PublicBucket;
  let createPublicUrlSpy: MockInstance<S3PublicBucket['createPublicUrl']>;

  beforeEach(() => {
    vi.clearAllMocks();
    publicBucket = new S3PublicBucket();
    createPublicUrlSpy = vi.spyOn(publicBucket, 'createPublicUrl');
    global.s3BucketMap = {
      ...originalBucketMap,
      [S3Buckets.public]: publicBucket
    };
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
      label: 'single-segment string path',
      path: 'openai.svg',
      expectedKey: 'system/plugin/openai/logo'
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

    expect(createPublicUrlSpy).toHaveBeenCalledWith(expectedKey);
    expect(redirectSpy).toHaveBeenCalledWith(
      `http://localhost:9000/public/${encodeURIComponent(S3Buckets.public)}/${encodeURIComponent(expectedKey)}`
    );
    expect(res.statusCode).toBe(307);
    expect(res.getHeader('x-request-id')).toBeTruthy();
    expect(res.json).not.toHaveBeenCalled();
    expect(mocks.loggerError).not.toHaveBeenCalled();
  });

  it('redirects the default Dev API OpenAPI path example after path-parameter encoding', async () => {
    const devApiDoc = prepareOpenApiUnionPresentation(openAPIDocument);
    const operation = devApiDoc.paths?.['/system/plugin/{path}']?.get;
    const pathParam = operation?.parameters?.find(
      (param) => 'in' in param && param.in === 'path' && param.name === 'path'
    );
    const defaultExample =
      pathParam && 'examples' in pathParam ? pathParam.examples?.default : undefined;
    const exampleValue =
      defaultExample && 'value' in defaultExample && typeof defaultExample.value === 'string'
        ? defaultExample.value
        : undefined;

    expect(exampleValue).toBeDefined();

    // OpenAPI / Scalar 按 path 参数默认编码 `{path}`（`/` 会编码为 `%2F`），
    // Next.js `[...path]` 先按原始 `/` 分段再逐段 decodeURIComponent。
    const encodedRequestPath = encodeURIComponent(exampleValue!);
    const parsedSegments = encodedRequestPath
      .split('/')
      .map((segment) => decodeURIComponent(segment));
    const { req, res, redirectSpy } = createPluginContext(parsedSegments);

    await handler(req, res);

    expect(createPublicUrlSpy).toHaveBeenCalledWith('system/plugin/openai/logo');
    expect(redirectSpy).toHaveBeenCalledWith(
      `http://localhost:9000/public/${encodeURIComponent(S3Buckets.public)}/${encodeURIComponent('system/plugin/openai/logo')}`
    );
    expect(res.statusCode).toBe(307);
    expect(mocks.loggerError).not.toHaveBeenCalled();
  });

  // 注：根路径部署下 Next.js 在进入 handler 前会对原始 URL 的尾随/连续斜杠返回 308 规范化；
  // 以下用例验证经路由解析或直接调用进入 handler 的空路径段参数也会在请求契约层被拒绝。
  it.each([
    { label: 'missing path', path: undefined },
    { label: 'empty string path', path: '' },
    { label: 'empty array', path: [] },
    { label: 'parsed trailing empty segment', path: ['models', ''] },
    { label: 'parsed middle empty segment', path: ['models', '', 'foo'] },
    { label: 'parsed leading empty segment', path: ['', 'models'] }
  ])('returns HTTP 400 validation error without error log for $label', async ({ path }) => {
    const { req, res, redirectSpy } = createPluginContext(path);

    await handler(req, res);

    expect(createPublicUrlSpy).not.toHaveBeenCalled();
    expect(redirectSpy).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 400,
        zodError: expect.anything()
      })
    );
    expect(mocks.loggerError).not.toHaveBeenCalled();
  });

  it.each([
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
  ])(
    'returns HTTP 400 invalidParams without System unexpected error for $label',
    async ({ path }) => {
      const { req, res, redirectSpy } = createPluginContext(path);

      await handler(req, res);

      expect(createPublicUrlSpy).not.toHaveBeenCalled();
      expect(redirectSpy).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          statusText: CommonErrEnum.invalidParams
        })
      );
      expect(mocks.loggerError).not.toHaveBeenCalled();
    }
  );

  it('maps cross-bundle InvalidStorageObjectKeyError thrown by bucket.createPublicUrl to HTTP 400 without error log', async () => {
    class MinifiedSdkKeyError extends Error {
      readonly field = 'key';
      readonly reason = 'empty_path_segment';

      constructor() {
        super('Invalid storage object key');
        this.name = 'InvalidStorageObjectKeyError';
      }
    }

    createPublicUrlSpy.mockImplementationOnce(() => {
      throw new MinifiedSdkKeyError();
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
    createPublicUrlSpy.mockImplementationOnce(() => {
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
