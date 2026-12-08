import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultInstanceConfig,
  getTestInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';

(global as any).systemInstanceConfig = createDefaultInstanceConfig();

const mockVerifyS3DownloadAccess = vi.hoisted(() => vi.fn());

vi.mock('@fastgpt/service/common/s3/accessLink', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/s3/accessLink')>();
  return {
    ...actual,
    verifyS3DownloadAccess: mockVerifyS3DownloadAccess
  };
});

import {
  openS3DownloadAliasByUrl,
  resolveS3DownloadMeta
} from '@fastgpt/service/common/s3/download';
import { S3Buckets } from '@fastgpt/service/common/s3/config/constants';
import { S3BaseBucket } from '@fastgpt/service/common/s3/buckets/base';

const aliasToken = 'q7aJkh7F0FB2FI3C.hskff.6JjpblHZ0hOyMbEq4frV0A';
const objectKey = 'chat/team/app/chat/user/photo.avif';
const originalSitePublicUrl = getTestInstanceConfig().site.publicUrl;

const stubPrivateBucket = ({
  getFileMetadata,
  getFileStream
}: {
  getFileMetadata: S3BaseBucket['getFileMetadata'];
  getFileStream: S3BaseBucket['getFileStream'];
}) => {
  const bucket = Object.create(S3BaseBucket.prototype) as S3BaseBucket;
  Object.assign(bucket, { getFileMetadata, getFileStream });
  global.s3BucketMap = { [S3Buckets.private]: bucket };
};

describe('shared S3 download primitive', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getTestInstanceConfig().site.publicUrl = 'https://testdev.fastgpt.cn';
    mockVerifyS3DownloadAccess.mockResolvedValue({
      bucketName: S3Buckets.private,
      objectKey,
      filename: 'photo.avif'
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    getTestInstanceConfig().site.publicUrl = originalSitePublicUrl;
    (global as any).s3BucketMap = undefined;
  });

  it('infers filename and normalized MIME the same way as the HTTP download proxy', () => {
    expect(
      resolveS3DownloadMeta({
        payload: {
          bucketName: S3Buckets.private,
          objectKey: 'dataset/ds/photo.avif',
          filename: 'photo.avif'
        },
        metadata: { contentType: 'application/octet-stream', contentLength: 42 }
      })
    ).toEqual({ filename: 'photo.avif', contentType: 'image/avif', contentLength: 42 });
  });

  it('returns undefined without verifying for external urls and same-origin non-alias paths', async () => {
    await expect(
      openS3DownloadAliasByUrl({ url: `https://example.com/api/system/file/d/${aliasToken}` })
    ).resolves.toBeUndefined();
    await expect(
      openS3DownloadAliasByUrl({ url: 'https://testdev.fastgpt.cn/metrics' })
    ).resolves.toBeUndefined();
    expect(mockVerifyS3DownloadAccess).not.toHaveBeenCalled();
  });

  it('verifies the alias and reads stream plus metadata via bucket helpers', async () => {
    const getFileMetadata = vi.fn<S3BaseBucket['getFileMetadata']>().mockResolvedValue({
      contentType: 'application/octet-stream',
      contentLength: 5,
      filename: 'photo.avif',
      extension: 'avif',
      id: 'photo'
    });
    const getFileStream = vi
      .fn<S3BaseBucket['getFileStream']>()
      .mockResolvedValue(Readable.from([Buffer.from('12345')]));
    stubPrivateBucket({ getFileMetadata, getFileStream });

    const result = await openS3DownloadAliasByUrl({
      url: `https://testdev.fastgpt.cn/api/system/file/d/${aliasToken}`
    });

    expect(mockVerifyS3DownloadAccess).toHaveBeenCalledWith(aliasToken);
    expect(getFileMetadata).toHaveBeenCalledWith(objectKey);
    expect(getFileStream).toHaveBeenCalledWith(objectKey, { abortSignal: undefined });
    expect(result).toMatchObject({
      filename: 'photo.avif',
      contentType: 'image/avif',
      contentLength: 5
    });
  });

  it('maps missing objects to CommonErrEnum.fileNotFound', async () => {
    const notFoundError = Object.assign(new Error('NoSuchKey'), {
      name: 'NoSuchKey',
      Code: 'NoSuchKey',
      $metadata: { httpStatusCode: 404 }
    });
    stubPrivateBucket({
      getFileMetadata: vi.fn<S3BaseBucket['getFileMetadata']>().mockResolvedValue(undefined),
      getFileStream: vi.fn<S3BaseBucket['getFileStream']>().mockRejectedValue(notFoundError)
    });

    await expect(
      openS3DownloadAliasByUrl({ url: `/api/system/file/d/${aliasToken}` })
    ).rejects.toBe(CommonErrEnum.fileNotFound);
  });

  it('stops waiting on abort during slow verification and destroys the late stream', async () => {
    vi.useFakeTimers();
    const lateStream = new Readable({ read() {} });
    const destroySpy = vi.spyOn(lateStream, 'destroy');
    stubPrivateBucket({
      getFileMetadata: vi.fn<S3BaseBucket['getFileMetadata']>().mockResolvedValue(undefined),
      getFileStream: vi.fn<S3BaseBucket['getFileStream']>().mockResolvedValue(lateStream)
    });
    mockVerifyS3DownloadAccess.mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ bucketName: S3Buckets.private, objectKey }), 25_000)
        )
    );
    const controller = new AbortController();
    const timeoutError = new Error('timed out');
    setTimeout(() => controller.abort(timeoutError), 10_000);

    const pending = openS3DownloadAliasByUrl({
      url: `/api/system/file/d/${aliasToken}`,
      abortSignal: controller.signal
    });
    const expectation = expect(pending).rejects.toBe(timeoutError);
    await vi.advanceTimersByTimeAsync(10_000);
    await expectation;

    await vi.advanceTimersByTimeAsync(15_000);
    expect(destroySpy).toHaveBeenCalledWith();
  });
});
