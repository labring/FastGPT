import { afterEach, describe, expect, it, vi } from 'vitest';
import { S3ErrEnum } from '@fastgpt/global/common/error/code/s3';

const mockLogger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn()
};

const loadBucketModule = async () => {
  vi.resetModules();
  mockLogger.info.mockClear();
  mockLogger.warn.mockClear();
  mockLogger.error.mockClear();

  vi.doMock('@fastgpt/service/common/logger', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@fastgpt/service/common/logger')>();
    return {
      ...actual,
      getLogger: () => mockLogger
    };
  });

  const [{ S3BaseBucket }, constants] = await Promise.all([
    vi.importActual<typeof import('@fastgpt/service/common/s3/buckets/base')>(
      '@fastgpt/service/common/s3/buckets/base'
    ),
    import('@fastgpt/service/common/s3/config/constants')
  ]);

  return { S3BaseBucket, threshold: constants.S3_MULTIPART_UPLOAD_THRESHOLD_BYTES };
};

afterEach(() => {
  vi.doUnmock('@fastgpt/service/common/logger');
  vi.resetModules();
  vi.restoreAllMocks();
});

describe('S3BaseBucket automatic upload access URL', () => {
  it('selects Multipart for uploads at or above the threshold', async () => {
    const { S3BaseBucket, threshold } = await loadBucketModule();
    const bucket = Object.create(S3BaseBucket.prototype) as InstanceType<typeof S3BaseBucket>;
    const createPresignedPutUrl = vi.fn();
    const createMultipartUploadAccessUrl = vi.fn().mockResolvedValue({ uploadMode: 'multipart' });
    Object.assign(bucket, { createPresignedPutUrl, createMultipartUploadAccessUrl });

    const result = await bucket.createUploadAccessUrl(
      {
        rawKey: 'dataset/file.bin',
        filename: 'file.bin',
        size: threshold
      },
      { maxFileSize: 100 }
    );

    expect(result).toMatchObject({ uploadMode: 'multipart' });
    expect(createMultipartUploadAccessUrl).toHaveBeenCalledWith(
      {
        rawKey: 'dataset/file.bin',
        filename: 'file.bin',
        size: threshold
      },
      { maxFileSize: 100 }
    );
    expect(createPresignedPutUrl).not.toHaveBeenCalled();
  });

  it('keeps single PUT below the threshold or when size is unavailable', async () => {
    const { S3BaseBucket, threshold } = await loadBucketModule();
    const cases = [{ size: threshold - 1 }, { size: undefined }];

    for (const testCase of cases) {
      const bucket = Object.create(S3BaseBucket.prototype) as InstanceType<typeof S3BaseBucket>;
      const createPresignedPutUrl = vi.fn().mockResolvedValue({ uploadMode: 'single' });
      const createMultipartUploadAccessUrl = vi.fn();
      Object.assign(bucket, { createPresignedPutUrl, createMultipartUploadAccessUrl });

      await bucket.createUploadAccessUrl({
        rawKey: 'dataset/file.bin',
        filename: 'file.bin',
        ...(testCase.size === undefined ? {} : { size: testCase.size })
      });

      expect(createPresignedPutUrl).toHaveBeenCalledTimes(1);
      expect(createMultipartUploadAccessUrl).not.toHaveBeenCalled();
    }
  });

  it('rejects oversized Multipart uploads as expected business errors without error logs', async () => {
    const { S3BaseBucket, threshold } = await loadBucketModule();
    const createMultipartUpload = vi.fn();
    const bucket = new S3BaseBucket(
      {
        bucketName: 'fastgpt-private',
        createMultipartUpload
      } as any,
      undefined
    );

    await expect(
      bucket.createUploadAccessUrl(
        {
          rawKey: 'chat/app/large.pdf',
          filename: 'large.pdf',
          size: threshold + 1
        },
        { maxFileSize: 32 }
      )
    ).rejects.toThrow(S3ErrEnum.entityTooLarge);

    expect(createMultipartUpload).not.toHaveBeenCalled();
    expect(mockLogger.info).toHaveBeenCalledWith(
      'Rejected S3 multipart upload request',
      expect.objectContaining({
        key: 'chat/app/large.pdf',
        filename: 'large.pdf',
        message: S3ErrEnum.entityTooLarge
      })
    );
    expect(mockLogger.error).not.toHaveBeenCalled();
  });

  it('rejects oversized single PUT uploads before creating sessions and without error logs', async () => {
    const { S3BaseBucket } = await loadBucketModule();
    const createExternalUrl = vi.fn();
    const bucket = new S3BaseBucket(
      {
        bucketName: 'fastgpt-private'
      } as any,
      undefined
    );
    Object.assign(bucket, { createExternalUrl });

    await expect(
      bucket.createUploadAccessUrl(
        {
          rawKey: 'chat/app/oversized.pdf',
          filename: 'oversized.pdf',
          size: 11 * 1024 * 1024
        },
        { maxFileSize: 10 }
      )
    ).rejects.toThrow(S3ErrEnum.entityTooLarge);

    expect(createExternalUrl).not.toHaveBeenCalled();
    expect(mockLogger.info).toHaveBeenCalledWith(
      'Rejected S3 upload request',
      expect.objectContaining({
        key: 'chat/app/oversized.pdf',
        filename: 'oversized.pdf',
        message: S3ErrEnum.entityTooLarge
      })
    );
    expect(mockLogger.error).not.toHaveBeenCalled();
  });
});
