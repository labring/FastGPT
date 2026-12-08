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
import { LocalMediaTooLargeError } from '@fastgpt/service/common/file/mediaResolver';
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
  global.s3BucketMap = {
    [S3Buckets.private]: bucket
  };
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
    getTestInstanceConfig().site.publicUrl = originalSitePublicUrl;
    (global as any).s3BucketMap = undefined;
  });

  it('infers normalized MIME consistently with the HTTP download proxy', () => {
    expect(
      resolveS3DownloadMeta({
        payload: {
          bucketName: S3Buckets.private,
          objectKey: 'dataset/ds/photo.avif',
          filename: 'photo.avif'
        },
        metadata: {
          contentType: 'application/octet-stream',
          contentLength: 42
        }
      })
    ).toEqual({
      filename: 'photo.avif',
      contentType: 'image/avif',
      contentLength: 42
    });

    expect(
      resolveS3DownloadMeta({
        payload: {
          bucketName: S3Buckets.private,
          objectKey: 'dataset/ds/icon.svg',
          responseContentType: 'image/svg+xml; charset=utf-8'
        },
        metadata: { contentLength: 10 }
      })
    ).toEqual({
      filename: 'icon.svg',
      contentType: 'image/svg+xml; charset=utf-8',
      contentLength: 10
    });
  });

  it('returns undefined with zero I/O for external URLs and same-origin non-alias paths', async () => {
    expect(
      await openS3DownloadAliasByUrl({
        url: 'https://example.com/api/system/file/d/' + aliasToken
      })
    ).toBeUndefined();
    expect(
      await openS3DownloadAliasByUrl({
        url: 'https://testdev.fastgpt.cn/metrics'
      })
    ).toBeUndefined();
    expect(mockVerifyS3DownloadAccess).not.toHaveBeenCalled();
  });

  it('verifies alias and reads via bucket helpers for self-issued URLs', async () => {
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
      url: `https://testdev.fastgpt.cn/api/system/file/d/${aliasToken}`,
      maxSize: 10
    });

    expect(mockVerifyS3DownloadAccess).toHaveBeenCalledWith(aliasToken);
    expect(getFileMetadata).toHaveBeenCalledWith(objectKey);
    expect(getFileStream).toHaveBeenCalledWith(objectKey, { abortSignal: undefined });
    expect(result?.contentType).toBe('image/avif');
    expect(result?.contentLength).toBe(5);
    expect(result?.filename).toBe('photo.avif');
  });

  it('rejects oversized objects on metadata pre-check without opening an S3 stream', async () => {
    const getFileMetadata = vi.fn<S3BaseBucket['getFileMetadata']>().mockResolvedValue({
      contentType: 'video/mp4',
      contentLength: 25 * 1024 * 1024,
      filename: 'clip.mp4',
      extension: 'mp4',
      id: 'clip'
    });
    const getFileStream = vi.fn<S3BaseBucket['getFileStream']>();
    stubPrivateBucket({ getFileMetadata, getFileStream });

    await expect(
      openS3DownloadAliasByUrl({
        url: `/api/system/file/d/${aliasToken}`,
        maxSize: 10 * 1024 * 1024
      })
    ).rejects.toBeInstanceOf(LocalMediaTooLargeError);
    expect(getFileStream).not.toHaveBeenCalled();
  });

  it('maps missing S3 objects to CommonErrEnum.fileNotFound', async () => {
    const notFoundError = Object.assign(new Error('NoSuchKey'), {
      name: 'NoSuchKey',
      Code: 'NoSuchKey',
      $metadata: { httpStatusCode: 404 }
    });
    const getFileMetadata = vi.fn<S3BaseBucket['getFileMetadata']>().mockResolvedValue(undefined);
    const getFileStream = vi.fn<S3BaseBucket['getFileStream']>().mockRejectedValue(notFoundError);
    stubPrivateBucket({ getFileMetadata, getFileStream });

    await expect(
      openS3DownloadAliasByUrl({
        url: `/api/system/file/d/${aliasToken}`
      })
    ).rejects.toBe(CommonErrEnum.fileNotFound);
  });
});
