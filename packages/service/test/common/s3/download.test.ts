import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultInstanceConfig,
  getTestInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';

(global as any).systemInstanceConfig = createDefaultInstanceConfig();

const mockVerifyS3DownloadAccess = vi.hoisted(() => vi.fn());

vi.unmock('@fastgpt/service/common/s3/buckets/base');
vi.unmock('@fastgpt/service/common/s3/buckets/private');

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
import { S3PrivateBucket } from '@fastgpt/service/common/s3/buckets/private';

const aliasToken = 'q7aJkh7F0FB2FI3C.hskff.6JjpblHZ0hOyMbEq4frV0A';
const objectKey = 'chat/team/app/chat/user/photo.avif';
const originalSitePublicUrl = getTestInstanceConfig().site.publicUrl;

const stubPrivateBucket = () => {
  const bucket = new S3PrivateBucket();
  const getFileMetadata = vi.spyOn(bucket, 'getFileMetadata');
  const getFileStream = vi.spyOn(bucket, 'getFileStream');
  global.s3BucketMap = { [S3Buckets.private]: bucket };
  return { getFileMetadata, getFileStream };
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

  it('verifies the alias and reads stream plus metadata via real bucket helpers', async () => {
    const { getFileMetadata, getFileStream } = stubPrivateBucket();
    getFileMetadata.mockResolvedValue({
      contentType: 'application/octet-stream',
      contentLength: 5,
      filename: 'photo.avif',
      extension: 'avif'
    });
    getFileStream.mockResolvedValue(Readable.from([Buffer.from('12345')]));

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

  it('propagates a stream error emitted while metadata HEAD is still pending without uncaughtException', async () => {
    vi.useFakeTimers();
    const { getFileMetadata, getFileStream } = stubPrivateBucket();
    const failingStream = new Readable({ read() {} });
    const streamError = new Error('stream reset before head');
    getFileStream.mockResolvedValue(failingStream);
    getFileMetadata.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve(undefined), 20_000))
    );

    const pending = openS3DownloadAliasByUrl({ url: `/api/system/file/d/${aliasToken}` });
    const expectation = expect(pending).rejects.toBe(streamError);
    await Promise.resolve();
    await Promise.resolve();
    failingStream.destroy(streamError);

    await expectation;
    await vi.advanceTimersByTimeAsync(20_000);
  });

  it('destroys a late GET stream when metadata HEAD rejects first', async () => {
    vi.useFakeTimers();
    const { getFileMetadata, getFileStream } = stubPrivateBucket();
    const lateStream = new Readable({ read() {} });
    const destroySpy = vi.spyOn(lateStream, 'destroy');
    getFileMetadata.mockRejectedValue(new Error('S3 HEAD failed'));
    getFileStream.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve(lateStream), 5_000))
    );

    await expect(
      openS3DownloadAliasByUrl({ url: `/api/system/file/d/${aliasToken}` })
    ).rejects.toThrow('S3 HEAD failed');

    await vi.advanceTimersByTimeAsync(5_000);
    expect(destroySpy).toHaveBeenCalledWith();
    expect(destroySpy).not.toHaveBeenCalledWith(expect.any(Error));
  });

  it('maps missing objects to CommonErrEnum.fileNotFound', async () => {
    const { getFileMetadata, getFileStream } = stubPrivateBucket();
    const notFoundError = Object.assign(new Error('NoSuchKey'), {
      name: 'NoSuchKey',
      Code: 'NoSuchKey',
      $metadata: { httpStatusCode: 404 }
    });
    getFileMetadata.mockResolvedValue(undefined);
    getFileStream.mockRejectedValue(notFoundError);

    await expect(
      openS3DownloadAliasByUrl({ url: `/api/system/file/d/${aliasToken}` })
    ).rejects.toBe(CommonErrEnum.fileNotFound);
  });

  it('does not call bucket methods when slow verification settles after abort', async () => {
    vi.useFakeTimers();
    const { getFileMetadata, getFileStream } = stubPrivateBucket();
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
    expect(getFileMetadata).not.toHaveBeenCalled();
    expect(getFileStream).not.toHaveBeenCalled();
  });

  it('destroys a late GET stream without error after abort during concurrent storage read', async () => {
    vi.useFakeTimers();
    const { getFileMetadata, getFileStream } = stubPrivateBucket();
    const lateStream = new Readable({ read() {} });
    const destroySpy = vi.spyOn(lateStream, 'destroy');
    getFileMetadata.mockResolvedValue({
      filename: 'photo.png',
      extension: 'png',
      contentType: 'image/png',
      contentLength: 5
    });
    getFileStream.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve(lateStream), 25_000))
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
    expect(destroySpy).not.toHaveBeenCalledWith(expect.any(Error));
  });
});
