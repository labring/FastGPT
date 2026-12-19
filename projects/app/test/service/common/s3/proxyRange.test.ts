import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createVitestStorageMock } from '@fastgpt-sdk/storage';
import { createStreamingNextHttpContext } from '@test/utils/httpFixture';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import * as s3Constants from '@fastgpt/service/common/s3/config/constants';
import {
  handleS3ProxyDownload,
  handleS3RedirectDownload,
  parseHttpByteRange
} from '@/service/common/s3/proxy';

const createTypedBucket = async ({
  bucketName = 'fastgpt-private',
  metadata,
  body = ''
}: {
  bucketName?: string;
  metadata?: { filename?: string; contentType?: string; contentLength?: number };
  body?: string;
} = {}) => {
  const { S3BaseBucket } = await vi.importActual<
    typeof import('@fastgpt/service/common/s3/buckets/base')
  >('@fastgpt/service/common/s3/buckets/base');
  const client = createVitestStorageMock({
    vi,
    bucketName,
    baseUrl: 'http://localhost:9000'
  });
  const bucket = new S3BaseBucket(client, undefined);
  const getFileMetadata = vi.spyOn(bucket, 'getFileMetadata').mockResolvedValue(
    metadata
      ? {
          extension: metadata.filename?.split('.').pop() ?? '',
          filename: metadata.filename ?? 'file',
          contentType: metadata.contentType ?? 'application/octet-stream',
          contentLength: metadata.contentLength ?? Buffer.byteLength(body)
        }
      : undefined
  );
  const getFileStream = vi
    .spyOn(bucket, 'getFileStream')
    .mockImplementation(async () => Readable.from([Buffer.from(body)]));
  const resolveExistingObjectKey = vi
    .spyOn(bucket, 'resolveExistingObjectKey')
    .mockImplementation(async (key: string) => key);
  const generatePresignedGetUrl = vi.spyOn(bucket.externalClient, 'generatePresignedGetUrl');

  return {
    bucket,
    getFileMetadata,
    getFileStream,
    resolveExistingObjectKey,
    generatePresignedGetUrl
  };
};

describe('parseHttpByteRange', () => {
  it('parses standard, open-ended, suffix, and clamped single byte ranges', () => {
    expect(parseHttpByteRange('bytes=0-99', 1000)).toEqual({
      status: 'range',
      start: 0,
      end: 99
    });
    expect(parseHttpByteRange('bytes=500-', 1000)).toEqual({
      status: 'range',
      start: 500,
      end: 999
    });
    expect(parseHttpByteRange('bytes=-200', 1000)).toEqual({
      status: 'range',
      start: 800,
      end: 999
    });
    expect(parseHttpByteRange('bytes=-2000', 1000)).toEqual({
      status: 'range',
      start: 0,
      end: 999
    });
    expect(parseHttpByteRange('bytes=900-5000', 1000)).toEqual({
      status: 'range',
      start: 900,
      end: 999
    });
  });

  it('returns unsatisfiable for out-of-bounds, reversed, zero-suffix, or empty-file ranges', () => {
    expect(parseHttpByteRange('bytes=1000-1200', 1000)).toEqual({ status: 'unsatisfiable' });
    expect(parseHttpByteRange('bytes=500-400', 1000)).toEqual({ status: 'unsatisfiable' });
    expect(parseHttpByteRange('bytes=-0', 1000)).toEqual({ status: 'unsatisfiable' });
    expect(parseHttpByteRange('bytes=0-0', 0)).toEqual({ status: 'unsatisfiable' });
  });

  it('ignores unsupported units, malformed syntax, and multi-range headers', () => {
    expect(parseHttpByteRange(undefined, 1000)).toEqual({ status: 'ignore' });
    expect(parseHttpByteRange('items=0-10', 1000)).toEqual({ status: 'ignore' });
    expect(parseHttpByteRange('bytes=0-10, 20-30', 1000)).toEqual({ status: 'ignore' });
    expect(parseHttpByteRange('bytes=abc-def', 1000)).toEqual({ status: 'ignore' });
    expect(parseHttpByteRange('bytes=-', 1000)).toEqual({ status: 'ignore' });
  });
});

describe('handleS3ProxyDownload HTTP Range support', () => {
  const payload = {
    bucketName: 'fastgpt-private',
    objectKey: 'dataset/team/demo.mp4',
    filename: 'demo.mp4'
  };

  beforeEach(() => {
    vi.clearAllMocks();
    global.s3BucketMap = {};
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns 206 Partial Content with Content-Range and Accept-Ranges for valid range requests', async () => {
    const { req, res, getRawResponseText } = createStreamingNextHttpContext({
      method: 'GET',
      headers: { range: 'bytes=10-19' }
    });
    const { bucket, getFileStream } = await createTypedBucket({
      metadata: {
        filename: 'demo.mp4',
        contentType: 'video/mp4',
        contentLength: 100
      },
      body: '0123456789'
    });
    global.s3BucketMap = { 'fastgpt-private': bucket };

    await handleS3ProxyDownload({ req, res, payload });

    expect(res.statusCode).toBe(206);
    expect(res.getHeader('Accept-Ranges')).toBe('bytes');
    expect(res.getHeader('Content-Range')).toBe('bytes 10-19/100');
    expect(res.getHeader('Content-Length')).toBe(10);
    expect(res.getHeader('Content-Type')).toBe('video/mp4');
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
    expect(getRawResponseText().split('\r\n\r\n')[1]).toBe('0123456789');
    expect(getFileStream).toHaveBeenCalledWith(
      payload.objectKey,
      expect.objectContaining({ range: { start: 10, end: 19 } })
    );
  });

  it('returns 416 Range Not Satisfiable without opening S3 stream for out-of-range requests', async () => {
    const { req, res } = createStreamingNextHttpContext({
      method: 'GET',
      headers: { range: 'bytes=200-300' }
    });
    const { bucket, getFileStream } = await createTypedBucket({
      metadata: {
        filename: 'demo.mp4',
        contentType: 'video/mp4',
        contentLength: 100
      }
    });
    global.s3BucketMap = { 'fastgpt-private': bucket };

    await handleS3ProxyDownload({ req, res, payload });

    expect(res.statusCode).toBe(416);
    expect(res.getHeader('Accept-Ranges')).toBe('bytes');
    expect(res.getHeader('Content-Range')).toBe('bytes */100');
    expect(getFileStream).not.toHaveBeenCalled();
  });

  it('advertises Accept-Ranges: bytes on HEAD requests', async () => {
    const { req, res } = createStreamingNextHttpContext({ method: 'HEAD' });
    const { bucket } = await createTypedBucket({
      metadata: {
        filename: 'demo.mp4',
        contentType: 'video/mp4',
        contentLength: 100
      }
    });
    global.s3BucketMap = { 'fastgpt-private': bucket };

    await handleS3ProxyDownload({ req, res, payload });

    expect(res.statusCode).toBe(200);
    expect(res.getHeader('Accept-Ranges')).toBe('bytes');
    expect(res.getHeader('Content-Length')).toBe(100);
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
  });

  it('preserves long-lived public Cache-Control for public bucket assets', async () => {
    const { req, res } = createStreamingNextHttpContext({ method: 'HEAD' });
    const publicBucket = s3Constants.S3Buckets.public;
    const { bucket } = await createTypedBucket({
      bucketName: publicBucket,
      metadata: {
        filename: 'avatar.png',
        contentType: 'image/png',
        contentLength: 64
      }
    });
    global.s3BucketMap = { [publicBucket]: bucket };

    await handleS3ProxyDownload({
      req,
      res,
      payload: {
        bucketName: publicBucket,
        objectKey: 'avatar/team/avatar.png',
        filename: 'avatar.png'
      }
    });

    expect(res.statusCode).toBe(200);
    expect(res.getHeader('Cache-Control')).toBe('public, max-age=31536000');
  });

  it('propagates fileNotFound on HEAD requests when object is missing in S3', async () => {
    const { req, res } = createStreamingNextHttpContext({ method: 'HEAD' });
    const { bucket, getFileMetadata } = await createTypedBucket();
    getFileMetadata.mockRejectedValue(CommonErrEnum.fileNotFound);
    global.s3BucketMap = { 'fastgpt-private': bucket };

    await expect(handleS3ProxyDownload({ req, res, payload })).rejects.toBe(
      CommonErrEnum.fileNotFound
    );
  });
});

describe('handleS3RedirectDownload media streaming TTL', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    global.s3BucketMap = {};
    vi.spyOn(s3Constants, 'canUseStorageDownloadRedirect').mockReturnValue(true);
    vi.spyOn(s3Constants, 'replaceS3UrlWithCdnEndpoint').mockImplementation((url) => url);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses 1-hour redirect TTL for video/audio while keeping 30s TTL for regular files', async () => {
    const { bucket, getFileMetadata, generatePresignedGetUrl } = await createTypedBucket();
    getFileMetadata
      .mockResolvedValueOnce({
        extension: 'mp4',
        filename: 'demo.mp4',
        contentType: 'video/mp4',
        contentLength: 100
      })
      .mockResolvedValueOnce({
        extension: 'pdf',
        filename: 'doc.pdf',
        contentType: 'application/pdf',
        contentLength: 100
      });
    generatePresignedGetUrl.mockResolvedValue({
      url: 'https://r2.example.com/signed',
      bucket: 'fastgpt-private',
      key: 'dataset/team/demo.mp4'
    });
    const expiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000);
    global.s3BucketMap = { 'fastgpt-private': bucket };

    const videoCtx = createStreamingNextHttpContext({ method: 'GET' });
    await handleS3RedirectDownload({
      req: videoCtx.req,
      res: videoCtx.res,
      payload: {
        bucketName: 'fastgpt-private',
        objectKey: 'dataset/team/demo.mp4',
        filename: 'demo.mp4'
      },
      expiresAt
    });
    expect(videoCtx.res.statusCode).toBe(302);
    expect(generatePresignedGetUrl).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ expiredSeconds: 3600 })
    );

    const pdfCtx = createStreamingNextHttpContext({ method: 'GET' });
    await handleS3RedirectDownload({
      req: pdfCtx.req,
      res: pdfCtx.res,
      payload: {
        bucketName: 'fastgpt-private',
        objectKey: 'dataset/team/doc.pdf',
        filename: 'doc.pdf'
      },
      expiresAt
    });
    expect(pdfCtx.res.statusCode).toBe(302);
    expect(generatePresignedGetUrl).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ expiredSeconds: 30 })
    );
  });
});
