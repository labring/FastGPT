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
  const client = createVitestStorageMock({ vi, bucketName, baseUrl: 'http://localhost:9000' });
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
  vi.spyOn(bucket, 'resolveExistingObjectKey').mockImplementation(async (key: string) => key);
  const generatePresignedGetUrl = vi.spyOn(bucket.externalClient, 'generatePresignedGetUrl');

  return { bucket, getFileMetadata, getFileStream, generatePresignedGetUrl };
};

describe('parseHttpByteRange', () => {
  it.each([
    ['bytes=0-99', 1000, { status: 'range', start: 0, end: 99 }],
    ['bytes=500-', 1000, { status: 'range', start: 500, end: 999 }],
    ['bytes=-200', 1000, { status: 'range', start: 800, end: 999 }],
    ['bytes=-2000', 1000, { status: 'range', start: 0, end: 999 }],
    ['bytes=900-5000', 1000, { status: 'range', start: 900, end: 999 }],
    ['bytes=1000-1200', 1000, { status: 'unsatisfiable' }],
    ['bytes=500-400', 1000, { status: 'unsatisfiable' }],
    ['bytes=-0', 1000, { status: 'unsatisfiable' }],
    ['bytes=0-0', 0, { status: 'unsatisfiable' }],
    [undefined, 1000, { status: 'ignore' }],
    ['items=0-10', 1000, { status: 'ignore' }],
    ['bytes=0-10, 20-30', 1000, { status: 'ignore' }],
    ['bytes=abc-def', 1000, { status: 'ignore' }],
    ['bytes=-', 1000, { status: 'ignore' }]
  ] as const)('parses %s (len=%i)', (header, length, expected) => {
    expect(parseHttpByteRange(header, length)).toEqual(expected);
  });
});

describe('handleS3ProxyDownload HTTP Range support', () => {
  const defaultPayload = {
    bucketName: 'fastgpt-private',
    objectKey: 'dataset/team/demo.mp4',
    filename: 'demo.mp4'
  };
  const defaultMeta = { filename: 'demo.mp4', contentType: 'video/mp4', contentLength: 100 };

  beforeEach(() => {
    vi.clearAllMocks();
    global.s3BucketMap = {};
  });

  afterEach(() => vi.restoreAllMocks());

  const runProxy = async (opts: {
    method?: string;
    range?: string;
    bucketName?: string;
    metadata?: { filename?: string; contentType?: string; contentLength?: number };
    body?: string;
    payload?: typeof defaultPayload;
  }) => {
    const ctx = createStreamingNextHttpContext({
      method: opts.method ?? 'GET',
      ...(opts.range ? { headers: { range: opts.range } } : {})
    });
    const bucketName = opts.bucketName ?? 'fastgpt-private';
    const mocks = await createTypedBucket({
      bucketName,
      metadata: opts.metadata,
      body: opts.body
    });
    global.s3BucketMap = { [bucketName]: mocks.bucket };
    await handleS3ProxyDownload({
      req: ctx.req,
      res: ctx.res,
      payload: opts.payload ?? defaultPayload
    });
    return { ...ctx, ...mocks };
  };

  it('returns 206 Partial Content with Content-Range and Accept-Ranges for valid range requests', async () => {
    const { res, getRawResponseText, getFileStream } = await runProxy({
      range: 'bytes=10-19',
      metadata: defaultMeta,
      body: '0123456789'
    });
    expect(res.statusCode).toBe(206);
    expect(res.getHeader('Accept-Ranges')).toBe('bytes');
    expect(res.getHeader('Content-Range')).toBe('bytes 10-19/100');
    expect(res.getHeader('Content-Length')).toBe(10);
    expect(res.getHeader('Content-Type')).toBe('video/mp4');
    expect(res.getHeader('Cache-Control')).toBe('private, no-store');
    expect(getRawResponseText().split('\r\n\r\n')[1]).toBe('0123456789');
    expect(getFileStream).toHaveBeenCalledWith(
      defaultPayload.objectKey,
      expect.objectContaining({ range: { start: 10, end: 19 } })
    );
  });

  it('returns 416 Range Not Satisfiable without opening S3 stream for out-of-range requests', async () => {
    const { res, getFileStream } = await runProxy({
      range: 'bytes=200-300',
      metadata: defaultMeta
    });
    expect(res.statusCode).toBe(416);
    expect(res.getHeader('Accept-Ranges')).toBe('bytes');
    expect(res.getHeader('Content-Range')).toBe('bytes */100');
    expect(getFileStream).not.toHaveBeenCalled();
  });

  it('advertises Accept-Ranges and distinct Cache-Control on private vs public HEAD requests', async () => {
    const priv = await runProxy({ method: 'HEAD', metadata: defaultMeta });
    expect(priv.res.statusCode).toBe(200);
    expect(priv.res.getHeader('Accept-Ranges')).toBe('bytes');
    expect(priv.res.getHeader('Content-Length')).toBe(100);
    expect(priv.res.getHeader('Cache-Control')).toBe('private, no-store');

    const publicBucket = s3Constants.S3Buckets.public;
    const pub = await runProxy({
      method: 'HEAD',
      bucketName: publicBucket,
      metadata: { filename: 'avatar.png', contentType: 'image/png', contentLength: 64 },
      payload: {
        bucketName: publicBucket,
        objectKey: 'avatar/team/avatar.png',
        filename: 'avatar.png'
      }
    });
    expect(pub.res.statusCode).toBe(200);
    expect(pub.res.getHeader('Cache-Control')).toBe('public, max-age=31536000');
  });

  it('propagates fileNotFound on HEAD requests when object is missing in S3', async () => {
    const { req, res } = createStreamingNextHttpContext({ method: 'HEAD' });
    const { bucket, getFileMetadata } = await createTypedBucket();
    getFileMetadata.mockRejectedValue(CommonErrEnum.fileNotFound);
    global.s3BucketMap = { 'fastgpt-private': bucket };

    await expect(handleS3ProxyDownload({ req, res, payload: defaultPayload })).rejects.toBe(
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

  afterEach(() => vi.restoreAllMocks());

  it('uses 1-hour redirect TTL for media while keeping 30s TTL for regular files', async () => {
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

    for (const [idx, filename, expectedTtl] of [
      [1, 'demo.mp4', 3600],
      [2, 'doc.pdf', 30]
    ] as const) {
      const ctx = createStreamingNextHttpContext({ method: 'GET' });
      await handleS3RedirectDownload({
        req: ctx.req,
        res: ctx.res,
        payload: { bucketName: 'fastgpt-private', objectKey: `dataset/team/${filename}`, filename },
        expiresAt
      });
      expect(ctx.res.statusCode).toBe(302);
      expect(generatePresignedGetUrl).toHaveBeenNthCalledWith(
        idx,
        expect.objectContaining({ expiredSeconds: expectedTtl })
      );
    }
  });
});
