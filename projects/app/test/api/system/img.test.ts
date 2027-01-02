import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InvalidStorageObjectKeyError } from '@fastgpt-sdk/storage';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { readMongoImg } from '@fastgpt/service/common/file/image/controller';
import handler from '@/pages/api/system/img/[...id]';

const mocks = vi.hoisted(() => ({
  createPublicUrl: vi.fn(),
  resolveExistingObjectKey: vi.fn(),
  getFileMetadata: vi.fn(),
  handleS3ProxyDownload: vi.fn(),
  handleS3ProxyRouteError: vi.fn(),
  storageDownloadUrlMode: 'short-proxy',
  isObjectIdValid: vi.fn(() => false)
}));

vi.mock('@fastgpt/service/common/s3/sources/avatar', () => ({
  getS3AvatarSource: vi.fn(() => ({
    bucketName: 'fastgpt-public',
    createPublicUrl: mocks.createPublicUrl,
    getFileMetadata: mocks.getFileMetadata,
    resolveExistingObjectKey: mocks.resolveExistingObjectKey
  }))
}));

vi.mock('@fastgpt/service/common/s3/config/constants', () => ({
  getStorageDownloadUrlMode: () => mocks.storageDownloadUrlMode
}));

vi.mock('@/service/common/s3/proxy', () => ({
  handleS3ProxyDownload: mocks.handleS3ProxyDownload,
  handleS3ProxyRouteError: mocks.handleS3ProxyRouteError
}));

vi.mock('@fastgpt/service/common/file/image/controller', () => ({
  readMongoImg: vi.fn()
}));

vi.mock('@fastgpt/service/common/mongo', () => ({
  Types: {
    ObjectId: {
      isValid: mocks.isObjectIdValid
    }
  }
}));

describe('system image download', () => {
  const key = 'avatar/team-id/g0A71O-人事咨询小助手.png';
  const encodedPublicUrl =
    'https://cdn.example.com/avatar/team-id/g0A71O-%E4%BA%BA%E4%BA%8B%E5%92%A8%E8%AF%A2%E5%B0%8F%E5%8A%A9%E6%89%8B.png';

  const originalPublicUrl = getTestInstanceConfig().site.publicUrl;
  const originalFileDomain = getTestInstanceConfig().storage.fileDomain;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.storageDownloadUrlMode = 'short-proxy';
    mocks.resolveExistingObjectKey.mockResolvedValue(key);
    mocks.createPublicUrl.mockReturnValue(encodedPublicUrl);
    mocks.getFileMetadata.mockResolvedValue({ contentType: 'image/png', filename: 'avatar.png' });
    getTestInstanceConfig().site.publicUrl = 'https://app.example.com';
    getTestInstanceConfig().storage.fileDomain = '';
  });

  afterEach(() => {
    getTestInstanceConfig().site.publicUrl = originalPublicUrl;
    getTestInstanceConfig().storage.fileDomain = originalFileDomain;
  });

  it('proxies the canonical object key without requiring an external endpoint', async () => {
    const { req, res } = createNextHttpContext({
      method: 'GET',
      query: {
        id: key.split('/')
      }
    });

    await handler(req, res);

    expect(mocks.handleS3ProxyDownload).toHaveBeenCalledWith({
      req,
      res,
      payload: {
        bucketName: 'fastgpt-public',
        objectKey:
          'avatar/team-id/g0A71O-%E4%BA%BA%E4%BA%8B%E5%92%A8%E8%AF%A2%E5%B0%8F%E5%8A%A9%E6%89%8B.png'
      }
    });
    expect(mocks.resolveExistingObjectKey).not.toHaveBeenCalled();
  });

  it('redirects with the resolved object key in short redirect mode', async () => {
    mocks.storageDownloadUrlMode = 'short-redirect';
    const { req, res } = createNextHttpContext({
      method: 'GET',
      query: { id: key.split('/') }
    });
    const redirectSpy = vi.spyOn(res, 'redirect');

    await handler(req, res);

    expect(mocks.resolveExistingObjectKey).toHaveBeenCalledWith(
      'avatar/team-id/g0A71O-%E4%BA%BA%E4%BA%8B%E5%92%A8%E8%AF%A2%E5%B0%8F%E5%8A%A9%E6%89%8B.png'
    );
    expect(mocks.createPublicUrl).toHaveBeenCalledWith(key);
    expect(redirectSpy).toHaveBeenCalledWith(301, encodedPublicUrl);
    expect(mocks.handleS3ProxyDownload).not.toHaveBeenCalled();
  });

  it('returns 404 when the redirect object does not exist', async () => {
    mocks.storageDownloadUrlMode = 'short-redirect';
    mocks.resolveExistingObjectKey.mockResolvedValue(undefined);
    const { req, res } = createNextHttpContext({
      method: 'GET',
      query: { id: key.split('/') }
    });
    const statusSpy = vi.spyOn(res, 'status');
    const endSpy = vi.spyOn(res, 'end');
    const redirectSpy = vi.spyOn(res, 'redirect');

    await handler(req, res);

    expect(statusSpy).toHaveBeenCalledWith(404);
    expect(endSpy).toHaveBeenCalledOnce();
    expect(redirectSpy).not.toHaveBeenCalled();
  });

  it('proxies active content found in legacy image metadata in redirect mode', async () => {
    mocks.storageDownloadUrlMode = 'short-redirect';
    mocks.getFileMetadata.mockResolvedValue({
      contentType: 'image/svg+xml',
      filename: 'avatar.png'
    });
    const { req, res } = createNextHttpContext({
      method: 'GET',
      query: { id: key.split('/') }
    });
    const redirectSpy = vi.spyOn(res, 'redirect');
    await handler(req, res);
    expect(redirectSpy).not.toHaveBeenCalled();
    expect(mocks.handleS3ProxyDownload).toHaveBeenCalledOnce();
  });

  it('forces attachment for legacy MongoDB active SVG images on same-origin but allows inline on independent fileDomain', async () => {
    const mongoId = '68ad85a7463006c963799a05';
    vi.mocked(readMongoImg).mockResolvedValue({
      binary: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
      mime: 'image/svg+xml'
    });

    const sameOriginCtx = createNextHttpContext({
      method: 'GET',
      headers: { host: 'app.example.com' },
      query: { id: [`${mongoId}.svg`] }
    });
    await handler(sameOriginCtx.req, sameOriginCtx.res);
    expect(String(sameOriginCtx.res.getHeader('Content-Disposition'))).toMatch(/^attachment;/);
    expect(String(sameOriginCtx.res.getHeader('Content-Security-Policy'))).toContain(
      'sandbox allow-scripts'
    );
    expect(sameOriginCtx.res.getHeader('X-Content-Type-Options')).toBe('nosniff');

    getTestInstanceConfig().storage.fileDomain = 'https://files.example.com';
    const fileDomainCtx = createNextHttpContext({
      method: 'GET',
      headers: { host: 'files.example.com' },
      query: { id: [`${mongoId}.svg`] }
    });
    await handler(fileDomainCtx.req, fileDomainCtx.res);
    expect(fileDomainCtx.res.getHeader('Content-Disposition')).toBeUndefined();
    expect(String(fileDomainCtx.res.getHeader('Content-Security-Policy'))).toContain(
      'sandbox allow-scripts'
    );
  });

  it.each([
    { label: 'consecutive slashes', id: ['avatar', '', 'foo'] },
    { label: 'leading empty segment', id: ['', 'foo'] },
    { label: 'dot path segment', id: ['avatar', '..'] }
  ])('delegates InvalidStorageObjectKeyError to proxy error handler for $label', async ({ id }) => {
    const { resolveS3ProxyErrorResponse } = await vi.importActual<
      typeof import('@/service/common/s3/proxy')
    >('@/service/common/s3/proxy');
    const { req, res } = createNextHttpContext({
      method: 'GET',
      query: { id }
    });

    await handler(req, res);

    expect(mocks.handleS3ProxyDownload).not.toHaveBeenCalled();
    expect(mocks.resolveExistingObjectKey).not.toHaveBeenCalled();
    expect(mocks.handleS3ProxyRouteError).toHaveBeenCalledOnce();
    const [{ error }] = mocks.handleS3ProxyRouteError.mock.calls[0];
    expect(error).toBeInstanceOf(InvalidStorageObjectKeyError);
    expect(resolveS3ProxyErrorResponse(error)).toEqual({
      httpStatus: 400,
      publicError: CommonErrEnum.invalidParams
    });
  });
});
