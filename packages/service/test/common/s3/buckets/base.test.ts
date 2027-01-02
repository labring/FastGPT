import { describe, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import { createVitestStorageMock, S3_DOWNLOAD_URL_BATCH_MAX_SIZE } from '@fastgpt-sdk/storage';
import type { S3TtlRepository } from '@fastgpt/dal/db/repos/s3Ttl/repo.type';
import { clearTestDalMongoModels, getMongoServerTime } from '@fastgpt/dal/db/testing';
import { connectionLogMongo, connectionMongo } from '@fastgpt/service/common/mongo';
import { hashS3UploadToken } from '@fastgpt/service/common/s3/accessLink/utils';
import { S3_MULTIPART_COMPLETING_LEASE_MS } from '@fastgpt/service/common/s3/config/constants';
import { MULTIPART_OBJECT_MARKER_METADATA_KEY } from '@fastgpt/global/common/file/constants';
import { isFileNotFoundError } from '@fastgpt/service/common/s3/utils/assert';
import type { UploadPolicy } from '@fastgpt/service/common/s3/uploadPolicy/type';

const { s3TtlRepoOverrides } = vi.hoisted(
  (): {
    s3TtlRepoOverrides: Partial<Pick<S3TtlRepository, 'finalizeMultipartUpload' | 'create'>>;
  } => ({ s3TtlRepoOverrides: {} })
);

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'S3TtlRepository',
    overrides: s3TtlRepoOverrides
  });
});

vi.resetModules();
clearTestDalMongoModels([connectionMongo, connectionLogMongo]);

const [
  { injectRepo },
  { S3TtlRepoToken },
  { s3FileDeleteMQService },
  { s3UploadSessionStore },
  { s3DownloadAliasService },
  { S3BaseBucket }
] = await Promise.all([
  import('@fastgpt/dal/db/container'),
  import('@fastgpt/dal/db/repos/s3Ttl/repo'),
  import('@fastgpt/dal/redis/bullmq'),
  import('@fastgpt/service/common/s3/accessLink/uploadSession/store'),
  import('@fastgpt/service/common/s3/accessLink/downloadAlias/aliasService'),
  vi.importActual<typeof import('@fastgpt/service/common/s3/buckets/base')>(
    '@fastgpt/service/common/s3/buckets/base'
  )
]);

const getUploadSessionByToken = (token: string) =>
  s3UploadSessionStore.findByTokenHash(hashS3UploadToken(token));

const findTtlDocs = ({ bucketName, minioKey }: { bucketName: string; minioKey: string }) =>
  connectionMongo.connection.db!.collection('s3_ttls').find({ bucketName, minioKey }).toArray();

const fileKey = 'dataset/team-1/multipart-file.bin';
const multipartUploadPolicy: UploadPolicy = {
  defaultContentType: 'application/octet-stream',
  allowedExtensions: ['.bin'],
  extensionRules: [{ extension: '.bin', source: 'builtin', verification: 'opaque' }],
  allowedMimeTypes: [],
  fallbackExtension: '.bin',
  allowMissingExtension: false
};

const createBucket = () => {
  const storage = createVitestStorageMock({
    vi,
    bucketName: 'fastgpt-private',
    baseUrl: 'https://storage.example.com'
  });
  return {
    storage,
    bucket: new S3BaseBucket(storage, undefined)
  };
};

describe('S3BaseBucket Multipart helpers', () => {
  it('streams parts, completes the object, and keeps the final object TTL', async () => {
    const { storage, bucket } = createBucket();
    const result = await bucket.createMultipartUploadAccessUrl(
      {
        rawKey: fileKey,
        filename: 'multipart-file.bin',
        size: 10
      },
      {
        maxFileSize: 1,
        partSize: 4,
        uploadPolicy: multipartUploadPolicy
      }
    );
    const token = result.url.split('/').at(-1) || '';

    const firstPart = await bucket.uploadMultipartPart({
      token,
      partNumber: 1,
      body: Readable.from(Buffer.alloc(4, 1)),
      contentLength: 4
    });
    const secondPart = await bucket.uploadMultipartPart({
      token,
      partNumber: 2,
      body: Readable.from(Buffer.alloc(4, 2)),
      contentLength: 4
    });
    const lastPart = await bucket.uploadMultipartPart({
      token,
      partNumber: 3,
      body: Readable.from(Buffer.alloc(2, 3)),
      contentLength: 2
    });

    await expect(
      bucket.completeMultipartUpload({
        token,
        parts: [
          { partNumber: 1, etag: firstPart.etag },
          { partNumber: 2, etag: secondPart.etag },
          { partNumber: 3, etag: lastPart.etag }
        ]
      })
    ).resolves.toMatchObject({
      bucket: 'fastgpt-private',
      key: fileKey
    });

    expect(storage.__multipartUploads.size).toBe(0);
    expect(storage.__objects.get(fileKey)?.body).toEqual(
      Buffer.concat([Buffer.alloc(4, 1), Buffer.alloc(4, 2), Buffer.alloc(2, 3)])
    );
    const ttlRecords = await findTtlDocs({
      bucketName: 'fastgpt-private',
      minioKey: fileKey
    });
    expect(ttlRecords).toHaveLength(1);
    expect(ttlRecords[0]?.multipart).toBeUndefined();
  });

  it('rejects an invalid part length before calling the storage adapter', async () => {
    const { storage, bucket } = createBucket();
    const result = await bucket.createMultipartUploadAccessUrl(
      {
        rawKey: fileKey,
        filename: 'multipart-file.bin',
        size: 10
      },
      {
        partSize: 4,
        uploadPolicy: multipartUploadPolicy
      }
    );
    const token = result.url.split('/').at(-1) || '';

    await expect(
      bucket.uploadMultipartPart({
        token,
        partNumber: 1,
        body: Buffer.alloc(3),
        contentLength: 3
      })
    ).rejects.toThrow('Multipart part length does not match session');
    expect(storage.uploadMultipartPart).not.toHaveBeenCalled();
  });

  it('aborts parts and removes the TTL record without deleting a final object', async () => {
    const { storage, bucket } = createBucket();
    const result = await bucket.createMultipartUploadAccessUrl(
      {
        rawKey: fileKey,
        filename: 'multipart-file.bin',
        size: 10
      },
      {
        partSize: 4,
        uploadPolicy: multipartUploadPolicy
      }
    );
    const token = result.url.split('/').at(-1) || '';

    await bucket.abortMultipartUpload({ token });

    expect(storage.abortMultipartUpload).toHaveBeenCalledTimes(1);
    expect(storage.__multipartUploads.size).toBe(0);
    expect(storage.__objects.has(fileKey)).toBe(false);
    expect(
      await findTtlDocs({
        bucketName: 'fastgpt-private',
        minioKey: fileKey
      })
    ).toHaveLength(0);
    await expect(bucket.abortMultipartUpload({ token })).resolves.toMatchObject({ key: fileKey });
    expect(storage.abortMultipartUpload).toHaveBeenCalledTimes(2);
  });

  it('aborts after complete failure and cleans the session TTL', async () => {
    const { storage, bucket } = createBucket();
    const result = await bucket.createMultipartUploadAccessUrl(
      {
        rawKey: fileKey,
        filename: 'multipart-file.bin',
        size: 4
      },
      {
        partSize: 4,
        uploadPolicy: multipartUploadPolicy
      }
    );
    const token = result.url.split('/').at(-1) || '';
    vi.spyOn(storage, 'completeMultipartUpload').mockRejectedValueOnce(
      new Error('complete failed')
    );
    vi.spyOn(storage, 'getObjectMetadata').mockRejectedValueOnce({ statusCode: 404 });

    await expect(
      bucket.completeMultipartUpload({
        token,
        parts: [{ partNumber: 1, etag: 'etag-1' }]
      })
    ).rejects.toThrow('complete failed');

    expect(storage.abortMultipartUpload).toHaveBeenCalledTimes(1);
    expect(storage.__multipartUploads.size).toBe(0);
    expect(
      await findTtlDocs({
        bucketName: 'fastgpt-private',
        minioKey: fileKey
      })
    ).toHaveLength(0);
  });

  it('converges the session when complete cleanup returns NoSuchUpload', async () => {
    const { storage, bucket } = createBucket();
    const result = await bucket.createMultipartUploadAccessUrl(
      {
        rawKey: fileKey,
        filename: 'multipart-file.bin',
        size: 4
      },
      {
        partSize: 4,
        uploadPolicy: multipartUploadPolicy
      }
    );
    const token = result.url.split('/').at(-1) || '';
    vi.spyOn(storage, 'completeMultipartUpload').mockRejectedValueOnce({ Code: 'NoSuchUpload' });
    vi.spyOn(storage, 'abortMultipartUpload').mockRejectedValueOnce({ Code: 'NoSuchUpload' });
    vi.spyOn(storage, 'getObjectMetadata').mockRejectedValue({ statusCode: 404 });

    await expect(
      bucket.completeMultipartUpload({
        token,
        parts: [{ partNumber: 1, etag: 'etag-1' }]
      })
    ).rejects.toMatchObject({ Code: 'NoSuchUpload' });

    expect(storage.abortMultipartUpload).toHaveBeenCalledTimes(1);
    expect((await getUploadSessionByToken(token))?.multipart).toMatchObject({
      status: 'aborted'
    });
    expect(
      await findTtlDocs({
        bucketName: 'fastgpt-private',
        minioKey: fileKey
      })
    ).toHaveLength(0);
  });

  it('keeps completing and TTL when complete and abort state cannot be reconciled', async () => {
    const { storage, bucket } = createBucket();
    const result = await bucket.createMultipartUploadAccessUrl(
      {
        rawKey: fileKey,
        filename: 'multipart-file.bin',
        size: 4
      },
      {
        partSize: 4,
        uploadPolicy: multipartUploadPolicy
      }
    );
    const token = result.url.split('/').at(-1) || '';
    vi.spyOn(storage, 'completeMultipartUpload').mockRejectedValueOnce(
      new Error('complete gateway timeout')
    );
    vi.spyOn(storage, 'abortMultipartUpload').mockRejectedValueOnce({ Code: 'NoSuchUpload' });
    vi.spyOn(storage, 'checkObjectExists').mockRejectedValueOnce(new Error('storage unavailable'));

    await expect(
      bucket.completeMultipartUpload({
        token,
        parts: [{ partNumber: 1, etag: 'etag-1' }]
      })
    ).rejects.toThrow('complete gateway timeout');

    expect((await getUploadSessionByToken(token))?.multipart).toMatchObject({
      status: 'completing'
    });
    expect(
      await findTtlDocs({
        bucketName: 'fastgpt-private',
        minioKey: fileKey
      })
    ).toHaveLength(1);
    expect(storage.__multipartUploads.size).toBe(1);

    await expect(
      bucket.completeMultipartUpload({
        token,
        parts: [{ partNumber: 1, etag: 'etag-1' }]
      })
    ).rejects.toThrow('Multipart upload session is completing');
  });

  it('retries a complete after the completing lease expires', async () => {
    const { storage, bucket } = createBucket();
    const result = await bucket.createMultipartUploadAccessUrl(
      {
        rawKey: fileKey,
        filename: 'multipart-file.bin',
        size: 4
      },
      {
        partSize: 4,
        uploadPolicy: multipartUploadPolicy
      }
    );
    const token = result.url.split('/').at(-1) || '';
    const part = await bucket.uploadMultipartPart({
      token,
      partNumber: 1,
      body: Buffer.alloc(4),
      contentLength: 4
    });

    const uploadSessionsCol = connectionMongo.connection.db?.collection('s3_upload_sessions');
    if (!uploadSessionsCol) {
      throw new Error('MongoDB test connection is not ready');
    }
    const serverNow = await getMongoServerTime(connectionMongo);
    await uploadSessionsCol.updateOne(
      { tokenHash: hashS3UploadToken(token) },
      {
        $set: {
          'multipart.status': 'completing',
          'multipart.completingAt': new Date(
            serverNow.getTime() - S3_MULTIPART_COMPLETING_LEASE_MS - 1_000
          )
        }
      }
    );

    await expect(
      bucket.completeMultipartUpload({
        token,
        parts: [{ partNumber: 1, etag: part.etag }]
      })
    ).resolves.toMatchObject({ key: fileKey });

    expect(storage.__multipartUploads.size).toBe(0);
    expect((await getUploadSessionByToken(token))?.multipart).toMatchObject({
      status: 'completed'
    });
  });

  it('prevents premature lease theft under fast local clock skew and still reclaims expired leases under slow local clock skew', async () => {
    const { storage, bucket } = createBucket();
    const result = await bucket.createMultipartUploadAccessUrl(
      {
        rawKey: fileKey,
        filename: 'clock-skew-file.bin',
        size: 4
      },
      {
        partSize: 4,
        uploadPolicy: multipartUploadPolicy
      }
    );
    const token = result.url.split('/').at(-1) || '';
    const part = await bucket.uploadMultipartPart({
      token,
      partNumber: 1,
      body: Buffer.alloc(4),
      contentLength: 4
    });

    const uploadSessionsCol = connectionMongo.connection.db?.collection('s3_upload_sessions');
    if (!uploadSessionsCol) {
      throw new Error('MongoDB test connection is not ready');
    }

    const { markS3MultipartUploadCompleting, markS3MultipartUploadCompleted } =
      await import('@fastgpt/service/common/s3/accessLink/uploadSession/service');
    const initialAttemptId = await markS3MultipartUploadCompleting(token);
    expect(initialAttemptId).toEqual(expect.any(String));

    // 1. 距 5 分钟租约到期还有 5 秒时，本地时钟快 10 秒的重试实例不得抢占完成权
    const mongoNowMs = (await getMongoServerTime(connectionMongo)).getTime();
    await uploadSessionsCol.updateOne(
      { tokenHash: hashS3UploadToken(token) },
      {
        $set: {
          'multipart.completingAt': new Date(
            mongoNowMs - (S3_MULTIPART_COMPLETING_LEASE_MS - 5_000)
          )
        }
      }
    );

    const realNow = Date.now;
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 10_000);
    try {
      await expect(
        bucket.completeMultipartUpload({
          token,
          parts: [{ partNumber: 1, etag: part.etag }]
        })
      ).rejects.toThrow('Multipart upload session is completing');
    } finally {
      dateNowSpy.mockRestore();
    }

    // 原持有者仍可凭原 completionAttemptId 正常完成
    await expect(
      markS3MultipartUploadCompleted({ token, completionAttemptId: initialAttemptId! })
    ).resolves.toBe(true);
    expect((await getUploadSessionByToken(token))?.multipart).toMatchObject({
      status: 'completed',
      completionAttemptId: initialAttemptId
    });

    // 2. 服务端租约确已过期时，本地时钟慢 30 秒的重试实例依然可以回收租约并完成上传
    const expiredRes = await bucket.createMultipartUploadAccessUrl(
      {
        rawKey: fileKey,
        filename: 'clock-skew-expired.bin',
        size: 4
      },
      {
        partSize: 4,
        uploadPolicy: multipartUploadPolicy
      }
    );
    const expiredToken = expiredRes.url.split('/').at(-1) || '';
    const expiredPart = await bucket.uploadMultipartPart({
      token: expiredToken,
      partNumber: 1,
      body: Buffer.alloc(4),
      contentLength: 4
    });
    const staleAttemptId = await markS3MultipartUploadCompleting(expiredToken);
    const afterExpiryNow = await getMongoServerTime(connectionMongo);
    await uploadSessionsCol.updateOne(
      { tokenHash: hashS3UploadToken(expiredToken) },
      {
        $set: {
          'multipart.completingAt': new Date(
            afterExpiryNow.getTime() - (S3_MULTIPART_COMPLETING_LEASE_MS + 5_000)
          )
        }
      }
    );

    const slowClockSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() - 30_000);
    try {
      await expect(
        bucket.completeMultipartUpload({
          token: expiredToken,
          parts: [{ partNumber: 1, etag: expiredPart.etag }]
        })
      ).resolves.toMatchObject({ key: fileKey });
    } finally {
      slowClockSpy.mockRestore();
    }

    expect(storage.__multipartUploads.size).toBe(1);
    const completedAfterReclaim = (await getUploadSessionByToken(expiredToken))?.multipart;
    expect(completedAfterReclaim?.status).toBe('completed');
    expect(completedAfterReclaim?.completionAttemptId).not.toBe(staleAttemptId);
  });

  it('does not abort the provider upload while complete owns the session', async () => {
    const { storage, bucket } = createBucket();
    const result = await bucket.createMultipartUploadAccessUrl(
      {
        rawKey: fileKey,
        filename: 'multipart-file.bin',
        size: 4
      },
      {
        partSize: 4,
        uploadPolicy: multipartUploadPolicy
      }
    );
    const token = result.url.split('/').at(-1) || '';
    let releaseComplete!: () => void;
    const completeGate = new Promise<void>((resolve) => {
      releaseComplete = resolve;
    });
    const completeStarted = new Promise<void>((resolve) => {
      vi.spyOn(storage, 'completeMultipartUpload').mockImplementation(async (params) => {
        resolve();
        await completeGate;
        return {
          bucket: params.key === fileKey ? 'fastgpt-private' : 'unexpected-bucket',
          key: params.key
        };
      });
    });

    const completePromise = bucket.completeMultipartUpload({
      token,
      parts: [{ partNumber: 1, etag: 'etag-1' }]
    });
    await Promise.race([
      completeStarted,
      completePromise.then(
        () => Promise.reject(new Error('Multipart complete finished before provider gate')),
        (error) => Promise.reject(error)
      )
    ]);

    await expect(bucket.abortMultipartUpload({ token })).resolves.toMatchObject({ key: fileKey });
    expect(storage.abortMultipartUpload).not.toHaveBeenCalled();
    releaseComplete();
    await expect(completePromise).resolves.toMatchObject({ key: fileKey });
    expect(
      await findTtlDocs({
        bucketName: 'fastgpt-private',
        minioKey: fileKey
      })
    ).toHaveLength(1);
    expect(
      (
        await findTtlDocs({
          bucketName: 'fastgpt-private',
          minioKey: fileKey
        })
      )[0]?.multipart
    ).toBeUndefined();
  });

  it('claims an active session before aborting the provider upload', async () => {
    const { storage, bucket } = createBucket();
    const result = await bucket.createMultipartUploadAccessUrl(
      {
        rawKey: fileKey,
        filename: 'multipart-file.bin',
        size: 4
      },
      {
        partSize: 4,
        uploadPolicy: multipartUploadPolicy
      }
    );
    const token = result.url.split('/').at(-1) || '';
    let releaseAbort!: () => void;
    const abortGate = new Promise<void>((resolve) => {
      releaseAbort = resolve;
    });
    let abortStarted!: () => void;
    const providerAbortStarted = new Promise<void>((resolve) => {
      abortStarted = resolve;
    });

    vi.spyOn(storage, 'abortMultipartUpload').mockImplementation(async (params) => {
      abortStarted();
      await abortGate;
      return {
        bucket: 'fastgpt-private',
        key: params.key,
        uploadId: params.uploadId
      };
    });
    const providerComplete = vi.spyOn(storage, 'completeMultipartUpload');

    const abortPromise = bucket.abortMultipartUpload({ token });
    await providerAbortStarted;

    await expect(
      bucket.completeMultipartUpload({
        token,
        parts: [{ partNumber: 1, etag: 'etag-1' }]
      })
    ).rejects.toThrow('Multipart upload session is aborted');
    expect(providerComplete).not.toHaveBeenCalled();

    releaseAbort();
    await expect(abortPromise).resolves.toMatchObject({ key: fileKey });
    expect(
      await findTtlDocs({
        bucketName: 'fastgpt-private',
        minioKey: fileKey
      })
    ).toHaveLength(0);
  });

  it('keeps the TTL after an abort failure and retries an already aborted session', async () => {
    const { storage, bucket } = createBucket();
    const result = await bucket.createMultipartUploadAccessUrl(
      {
        rawKey: fileKey,
        filename: 'multipart-file.bin',
        size: 4
      },
      {
        partSize: 4,
        uploadPolicy: multipartUploadPolicy
      }
    );
    const token = result.url.split('/').at(-1) || '';
    const abortProvider = vi
      .spyOn(storage, 'abortMultipartUpload')
      .mockRejectedValueOnce(new Error('storage offline'));

    await expect(bucket.abortMultipartUpload({ token })).rejects.toThrow('storage offline');
    expect((await getUploadSessionByToken(token))?.multipart).toMatchObject({
      status: 'aborted'
    });
    expect(
      await findTtlDocs({
        bucketName: 'fastgpt-private',
        minioKey: fileKey
      })
    ).toHaveLength(1);

    abortProvider.mockResolvedValueOnce({
      bucket: 'fastgpt-private',
      key: fileKey,
      uploadId: 'retry-upload'
    });
    await expect(bucket.abortMultipartUpload({ token })).resolves.toMatchObject({ key: fileKey });
    expect(abortProvider).toHaveBeenCalledTimes(2);
    expect(
      await findTtlDocs({
        bucketName: 'fastgpt-private',
        minioKey: fileKey
      })
    ).toHaveLength(0);
  });

  it('keeps the final object when TTL finalization fails after provider complete', async () => {
    const { storage, bucket } = createBucket();
    const result = await bucket.createMultipartUploadAccessUrl(
      {
        rawKey: fileKey,
        filename: 'multipart-file.bin',
        size: 4
      },
      {
        partSize: 4,
        uploadPolicy: multipartUploadPolicy
      }
    );
    const token = result.url.split('/').at(-1) || '';
    await bucket.uploadMultipartPart({
      token,
      partNumber: 1,
      body: Buffer.alloc(4),
      contentLength: 4
    });
    s3TtlRepoOverrides.finalizeMultipartUpload = vi
      .fn<S3TtlRepository['finalizeMultipartUpload']>()
      .mockRejectedValueOnce(new Error('ttl update failed'));

    try {
      await expect(
        bucket.completeMultipartUpload({
          token,
          parts: [{ partNumber: 1, etag: 'etag-1' }]
        })
      ).rejects.toThrow('ttl update failed');
    } finally {
      s3TtlRepoOverrides.finalizeMultipartUpload = undefined;
    }

    expect(storage.abortMultipartUpload).not.toHaveBeenCalled();
    expect(storage.__objects.get(fileKey)?.body).toEqual(Buffer.alloc(4));
    expect(
      (
        await findTtlDocs({
          bucketName: 'fastgpt-private',
          minioKey: fileKey
        })
      )[0]?.multipart
    ).toMatchObject({
      uploadId: expect.any(String),
      objectMarker: expect.any(String),
      totalSize: 4
    });

    await expect(
      bucket.completeMultipartUpload({
        token,
        parts: [{ partNumber: 1, etag: 'etag-1' }]
      })
    ).resolves.toMatchObject({ key: fileKey });
    expect(
      (
        await findTtlDocs({
          bucketName: 'fastgpt-private',
          minioKey: fileKey
        })
      )[0]?.multipart
    ).toBeUndefined();
  });

  it('reconciles a NoSuchUpload response when the final object already exists', async () => {
    const { storage, bucket } = createBucket();
    const result = await bucket.createMultipartUploadAccessUrl(
      {
        rawKey: fileKey,
        filename: 'multipart-file.bin',
        size: 4
      },
      {
        partSize: 4,
        uploadPolicy: multipartUploadPolicy
      }
    );
    const token = result.url.split('/').at(-1) || '';
    const multipartUpload = [...storage.__multipartUploads.values()][0];
    storage.__putObject(fileKey, {
      body: Buffer.alloc(4),
      metadata: multipartUpload?.metadata
    });
    vi.spyOn(storage, 'completeMultipartUpload').mockRejectedValueOnce({ Code: 'NoSuchUpload' });

    await expect(
      bucket.completeMultipartUpload({
        token,
        parts: [{ partNumber: 1, etag: 'etag-1' }]
      })
    ).resolves.toMatchObject({ key: fileKey });

    expect(storage.getObjectMetadata).toHaveBeenCalledWith({ key: fileKey });
    expect(storage.abortMultipartUpload).not.toHaveBeenCalled();
    expect((await getUploadSessionByToken(token))?.multipart?.status).toBe('completed');
    expect(
      (
        await findTtlDocs({
          bucketName: 'fastgpt-private',
          minioKey: fileKey
        })
      )[0]?.multipart
    ).toBeUndefined();
  });

  it('does not reconcile a same-sized object with a different Multipart marker', async () => {
    const { storage, bucket } = createBucket();
    const result = await bucket.createMultipartUploadAccessUrl(
      {
        rawKey: fileKey,
        filename: 'multipart-file.bin',
        size: 4
      },
      {
        partSize: 4,
        uploadPolicy: multipartUploadPolicy
      }
    );
    const token = result.url.split('/').at(-1) || '';
    storage.__putObject(fileKey, {
      body: Buffer.alloc(4),
      metadata: {
        [MULTIPART_OBJECT_MARKER_METADATA_KEY]: 'previous-session-marker'
      }
    });
    vi.spyOn(storage, 'completeMultipartUpload').mockRejectedValueOnce({ Code: 'NoSuchUpload' });

    await expect(
      bucket.completeMultipartUpload({
        token,
        parts: [{ partNumber: 1, etag: 'etag-1' }]
      })
    ).rejects.toMatchObject({ Code: 'NoSuchUpload' });

    expect(storage.abortMultipartUpload).toHaveBeenCalledTimes(1);
    expect((await getUploadSessionByToken(token))?.multipart).toMatchObject({
      status: 'aborted'
    });
    expect(
      await findTtlDocs({
        bucketName: 'fastgpt-private',
        minioKey: fileKey
      })
    ).toEqual([]);
    expect(storage.__objects.get(fileKey)?.metadata).toMatchObject({
      [MULTIPART_OBJECT_MARKER_METADATA_KEY]: 'previous-session-marker'
    });
  });

  it('cleans a final object that appears while abort handles NoSuchUpload', async () => {
    const { storage, bucket } = createBucket();
    const result = await bucket.createMultipartUploadAccessUrl(
      {
        rawKey: fileKey,
        filename: 'multipart-file.bin',
        size: 4
      },
      {
        partSize: 4,
        uploadPolicy: multipartUploadPolicy
      }
    );
    const token = result.url.split('/').at(-1) || '';
    const multipartUpload = [...storage.__multipartUploads.values()][0];
    let metadataCalls = 0;
    vi.spyOn(storage, 'completeMultipartUpload').mockRejectedValueOnce({ Code: 'NoSuchUpload' });
    vi.spyOn(storage, 'getObjectMetadata').mockImplementation(async ({ key }) => {
      metadataCalls += 1;
      if (metadataCalls === 1) {
        throw { statusCode: 404 };
      }
      const object = storage.__objects.get(key);
      if (!object) {
        throw { statusCode: 404 };
      }
      return {
        bucket: storage.bucketName,
        key,
        metadata: object.metadata,
        contentLength: object.contentLength,
        contentType: object.contentType,
        etag: object.etag
      };
    });
    vi.spyOn(storage, 'abortMultipartUpload').mockImplementation(async ({ key }) => {
      storage.__putObject(key, {
        body: Buffer.alloc(4),
        metadata: multipartUpload?.metadata
      });
      throw { Code: 'NoSuchUpload' };
    });
    const originalBucketMap = global.s3BucketMap;
    global.s3BucketMap = { ...originalBucketMap, 'fastgpt-private': bucket };
    const addDeleteJob = vi.spyOn(s3FileDeleteMQService, 'addJob').mockResolvedValue(undefined);

    try {
      await expect(
        bucket.completeMultipartUpload({
          token,
          parts: [{ partNumber: 1, etag: 'etag-1' }]
        })
      ).rejects.toMatchObject({ Code: 'NoSuchUpload' });

      const records = await findTtlDocs({ bucketName: 'fastgpt-private', minioKey: fileKey });
      expect(records).toMatchObject([{ deleting: true }]);
      expect(addDeleteJob).toHaveBeenCalledWith({
        bucketName: 'fastgpt-private',
        key: fileKey,
        ttlId: String(records[0]._id)
      });
    } finally {
      global.s3BucketMap = originalBucketMap;
    }
  });

  it('aborts the provider upload when the upload session cannot be created', async () => {
    const { storage, bucket } = createBucket();
    const createSessionSpy = vi
      .spyOn(s3UploadSessionStore, 'create')
      .mockRejectedValueOnce(new Error('session create failed'));

    try {
      await expect(
        bucket.createMultipartUploadAccessUrl(
          {
            rawKey: fileKey,
            filename: 'multipart-file.bin',
            size: 4
          },
          {
            partSize: 4,
            uploadPolicy: multipartUploadPolicy
          }
        )
      ).rejects.toThrow('session create failed');
    } finally {
      createSessionSpy.mockRestore();
    }

    expect(storage.abortMultipartUpload).toHaveBeenCalledTimes(1);
    expect(storage.__multipartUploads.size).toBe(0);
    expect(
      await findTtlDocs({
        bucketName: 'fastgpt-private',
        minioKey: fileKey
      })
    ).toHaveLength(0);
  });

  it('keeps the TTL cleanup credential when session creation fails to abort', async () => {
    const { storage, bucket } = createBucket();
    const createSessionSpy = vi
      .spyOn(s3UploadSessionStore, 'create')
      .mockRejectedValueOnce(new Error('session create failed'));
    vi.spyOn(storage, 'abortMultipartUpload').mockRejectedValueOnce(new Error('storage offline'));

    try {
      await expect(
        bucket.createMultipartUploadAccessUrl(
          {
            rawKey: fileKey,
            filename: 'multipart-file.bin',
            size: 4
          },
          {
            partSize: 4,
            uploadPolicy: multipartUploadPolicy
          }
        )
      ).rejects.toThrow('session create failed');
    } finally {
      createSessionSpy.mockRestore();
    }

    expect(
      await findTtlDocs({
        bucketName: 'fastgpt-private',
        minioKey: fileKey
      })
    ).toHaveLength(1);
    expect(
      (
        await findTtlDocs({
          bucketName: 'fastgpt-private',
          minioKey: fileKey
        })
      )[0]?.multipart
    ).toMatchObject({
      uploadId: expect.any(String),
      objectMarker: expect.any(String),
      totalSize: 4
    });
  });

  it('removes the TTL when initialization cleanup returns NoSuchUpload', async () => {
    const { storage, bucket } = createBucket();
    const createSessionSpy = vi
      .spyOn(s3UploadSessionStore, 'create')
      .mockRejectedValueOnce(new Error('session create failed'));
    vi.spyOn(storage, 'abortMultipartUpload').mockRejectedValueOnce({ Code: 'NoSuchUpload' });

    try {
      await expect(
        bucket.createMultipartUploadAccessUrl(
          {
            rawKey: fileKey,
            filename: 'multipart-file.bin',
            size: 4
          },
          {
            partSize: 4,
            uploadPolicy: multipartUploadPolicy
          }
        )
      ).rejects.toThrow('session create failed');
    } finally {
      createSessionSpy.mockRestore();
    }

    expect(
      await findTtlDocs({
        bucketName: 'fastgpt-private',
        minioKey: fileKey
      })
    ).toHaveLength(0);
  });

  it('treats a provider NoSuchUpload response as an idempotent cleanup success', async () => {
    const { storage, bucket } = createBucket();
    vi.spyOn(storage, 'abortMultipartUpload').mockRejectedValueOnce({ Code: 'NoSuchUpload' });

    await expect(
      bucket.abortMultipartUploadByUploadId({
        key: fileKey,
        uploadId: 'provider-cleaned-upload'
      })
    ).resolves.toBeUndefined();

    expect(storage.abortMultipartUpload).toHaveBeenCalledWith({
      key: fileKey,
      uploadId: 'provider-cleaned-upload'
    });
  });
});

describe('S3BaseBucket historical key compatibility', () => {
  it.each([
    ['report#1.pdf', 'report#1.pdf', 'pdf'],
    ['report?1.pdf', 'report?1.pdf', 'pdf'],
    ['file name.txt', 'file name.txt', 'txt'],
    ['file.pdf', 'file.pdf', 'pdf']
  ])(
    'parses extension from filename with special chars: %s',
    async (origin, filename, extension) => {
      const { storage, bucket } = createBucket();
      const key = `dataset/team-1/${encodeURIComponent(origin)}`;
      vi.spyOn(storage, 'getObjectMetadata').mockResolvedValue({
        bucket: storage.bucketName,
        key,
        metadata: { originFilename: encodeURIComponent(origin) },
        contentLength: 4,
        contentType: 'application/octet-stream'
      });

      await expect(bucket.getFileMetadata(key)).resolves.toMatchObject({
        filename,
        extension
      });
    }
  );

  it('falls back to the key basename when filename metadata is missing', async () => {
    const { storage, bucket } = createBucket();
    const key = 'dataset/team-1/file/0123456789abcdef0123456789abcdef.pdf';
    vi.spyOn(storage, 'getObjectMetadata').mockResolvedValue({
      bucket: storage.bucketName,
      key,
      metadata: {},
      contentLength: 4,
      contentType: 'application/pdf'
    });

    await expect(bucket.getFileMetadata(key)).resolves.toMatchObject({
      filename: '0123456789abcdef0123456789abcdef.pdf',
      extension: 'pdf'
    });
  });

  it('does not use an opaque key as the download filename when uploading by body', async () => {
    const { storage, bucket } = createBucket();
    const key = 'dataset/team-1/file/0123456789abcdef0123456789abcdef.pdf';
    const filename = '这是一个很长的文件名.pdf';
    vi.spyOn(bucket, 'createExternalUrl').mockResolvedValue({
      bucket: storage.bucketName,
      key,
      url: 'https://storage.example.com/download'
    });

    await bucket.uploadFileByBody({
      key,
      body: 'content',
      filename
    });

    expect(storage.uploadObject).toHaveBeenCalledWith(
      expect.objectContaining({
        key,
        contentDisposition: expect.any(String),
        metadata: expect.objectContaining({
          originFilename: encodeURIComponent(filename)
        })
      })
    );
    expect(bucket.createExternalUrl).toHaveBeenCalledWith(
      expect.objectContaining({ key, filename })
    );
  });

  it('falls back to the raw key for reads and existence checks', async () => {
    const { storage, bucket } = createBucket();
    const rawKey = 'legacy/user name/file.txt';
    const canonicalKey = 'legacy/user%20name/file.txt';
    vi.spyOn(storage, 'checkObjectExists')
      .mockResolvedValueOnce({ bucket: storage.bucketName, key: canonicalKey, exists: false })
      .mockResolvedValueOnce({ bucket: storage.bucketName, key: rawKey, exists: true });
    vi.spyOn(storage, 'getObjectMetadata')
      .mockRejectedValueOnce({ statusCode: 404 })
      .mockResolvedValueOnce({
        bucket: storage.bucketName,
        key: rawKey,
        metadata: { originFilename: encodeURIComponent('file.txt') },
        contentLength: 4,
        contentType: 'text/plain'
      });

    await expect(bucket.isObjectExists(canonicalKey)).resolves.toBe(true);
    await expect(bucket.getFileMetadata(canonicalKey)).resolves.toMatchObject({
      filename: 'file.txt',
      contentLength: 4
    });
    expect(storage.checkObjectExists).toHaveBeenNthCalledWith(1, { key: canonicalKey });
    expect(storage.checkObjectExists).toHaveBeenNthCalledWith(2, { key: rawKey });
    expect(storage.getObjectMetadata).toHaveBeenNthCalledWith(1, { key: canonicalKey });
    expect(storage.getObjectMetadata).toHaveBeenNthCalledWith(2, { key: rawKey });
  });

  it('uses the raw source as a copy fallback and only deletes the canonical object when both exist', async () => {
    const { storage, bucket } = createBucket();
    const rawKey = 'legacy/user name/file.txt';
    const canonicalKey = 'legacy/user%20name/file.txt';
    vi.spyOn(storage, 'copyObjectInSelfBucket')
      .mockRejectedValueOnce({ statusCode: 404 })
      .mockResolvedValueOnce({
        bucket: storage.bucketName,
        sourceKey: rawKey,
        targetKey: 'archive/file.txt'
      });

    await expect(
      bucket.copy({ from: canonicalKey, to: 'archive/file.txt' })
    ).resolves.toMatchObject({
      sourceKey: rawKey,
      targetKey: 'archive/file.txt'
    });
    expect(storage.copyObjectInSelfBucket).toHaveBeenNthCalledWith(1, {
      sourceKey: canonicalKey,
      targetKey: 'archive/file.txt'
    });
    expect(storage.copyObjectInSelfBucket).toHaveBeenNthCalledWith(2, {
      sourceKey: rawKey,
      targetKey: 'archive/file.txt'
    });

    vi.spyOn(storage, 'checkObjectExists').mockResolvedValueOnce({
      bucket: storage.bucketName,
      key: canonicalKey,
      exists: true
    });
    await bucket.removeObject(canonicalKey);
    expect(storage.deleteObject).toHaveBeenCalledOnce();
    expect(storage.deleteObject).toHaveBeenCalledWith({ key: canonicalKey });
  });

  it('deletes the legacy object only when the canonical object does not exist', async () => {
    const { storage, bucket } = createBucket();
    const rawKey = 'legacy/user name/file.txt';
    const canonicalKey = 'legacy/user%20name/file.txt';
    vi.spyOn(storage, 'checkObjectExists')
      .mockResolvedValueOnce({ bucket: storage.bucketName, key: canonicalKey, exists: false })
      .mockResolvedValueOnce({ bucket: storage.bucketName, key: rawKey, exists: true });

    await bucket.removeObject(canonicalKey);

    expect(storage.deleteObject).toHaveBeenCalledOnce();
    expect(storage.deleteObject).toHaveBeenCalledWith({ key: rawKey });
  });

  it.each([
    'legacy/user%2Fname/file.txt',
    'legacy/user%5Cname/file.txt',
    'legacy/user%00name/file.txt',
    'legacy/%2E%2E/file.txt'
  ])('does not use a decoded fallback that changes path safety: %s', async (key) => {
    const { storage, bucket } = createBucket();
    vi.spyOn(storage, 'checkObjectExists').mockResolvedValueOnce({
      bucket: storage.bucketName,
      key,
      exists: false
    });

    await expect(bucket.resolveExistingObjectKey(key)).resolves.toBeUndefined();
    expect(storage.checkObjectExists).toHaveBeenCalledOnce();
  });

  it('validates body-upload keys before creating a TTL record', async () => {
    const { storage, bucket } = createBucket();
    const invalidKey = 'dataset//file.txt';

    await expect(
      bucket.uploadFileByBody({
        key: invalidKey,
        body: 'content',
        filename: 'file.txt'
      })
    ).rejects.toThrow('consecutive slashes');

    await expect(
      findTtlDocs({
        bucketName: storage.bucketName,
        minioKey: invalidKey
      })
    ).resolves.toEqual([]);
    expect(storage.uploadObject).not.toHaveBeenCalled();
  });

  it('preserves raw missing-object errors in getFileStream for downstream classifiers', async () => {
    const { storage, bucket } = createBucket();
    const notFoundError = Object.assign(new Error('NoSuchKey'), {
      name: 'NoSuchKey',
      statusCode: 404
    });
    vi.spyOn(storage, 'downloadObject').mockRejectedValueOnce(notFoundError);

    const caught = await bucket.getFileStream('dataset/missing.txt').catch((error) => error);
    expect(caught).toBe(notFoundError);
    expect(isFileNotFoundError(caught)).toBe(true);
  });

  it('destroys body and catches pre-consumption stream errors during uploadStreamWithMultipart TTL setup without uncaughtException', async () => {
    const storage = createVitestStorageMock({
      vi,
      bucketName: 'fastgpt-private',
      baseUrl: 'https://storage.example.com'
    });

    class TestStreamBucket extends S3BaseBucket {
      uploadTestStream(params: {
        key: string;
        body: Readable;
        expiredTime?: Date;
        signal?: AbortSignal;
      }) {
        return this.uploadStreamWithMultipart({
          key: params.key,
          body: params.body,
          contentType: 'application/zstd',
          expiredTime: params.expiredTime,
          signal: params.signal
        });
      }
    }

    const bucket = new TestStreamBucket(storage, undefined);
    const uncaughtErrors: unknown[] = [];
    const onUncaught = (error: unknown) => uncaughtErrors.push(error);
    process.on('uncaughtException', onUncaught);

    try {
      // 1. Key 校验前置抛错也必须销毁 body 流。
      const invalidKeyStream = new Readable({ read() {} });
      await expect(
        bucket.uploadTestStream({
          key: 'dataset//bad.tar.zst',
          body: invalidKeyStream
        })
      ).rejects.toThrow('consecutive slashes');
      expect(invalidKeyStream.destroyed).toBe(true);

      // 2. 在 injectRepo(S3TtlRepoToken).create 异步等待窗口内，上游流提前 destroy(err) 不应触发 uncaughtException。
      let releaseTtlCreate!: () => void;
      const ttlGate = new Promise<void>((resolve) => {
        releaseTtlCreate = resolve;
      });
      const origCreate = injectRepo(S3TtlRepoToken).create;
      const createSpy = vi
        .fn<S3TtlRepository['create']>()
        .mockImplementationOnce(async (params) => {
          await ttlGate;
          return origCreate(params);
        });
      s3TtlRepoOverrides.create = createSpy;

      const earlyErrStream = new Readable({ read() {} });
      const uploadPromise = bucket.uploadTestStream({
        key: 'dataset/team-1/stream.tar.zst',
        body: earlyErrStream,
        expiredTime: new Date(Date.now() + 60_000)
      });

      earlyErrStream.destroy(new Error('upstream-pack-aborted-during-ttl'));
      await new Promise((resolve) => setTimeout(resolve, 15));
      releaseTtlCreate();

      await expect(uploadPromise).rejects.toThrow('upstream-pack-aborted-during-ttl');
      expect(uncaughtErrors).toEqual([]);
      s3TtlRepoOverrides.create = undefined;
    } finally {
      s3TtlRepoOverrides.create = undefined;
      process.off('uncaughtException', onUncaught);
    }

    // 3. <= 5 MiB 单次 PUT 路径必须透传 abortSignal。
    const controller = new AbortController();
    await expect(
      bucket.uploadTestStream({
        key: 'dataset/team-1/small.tar.zst',
        body: Readable.from([Buffer.from('small-zst')]),
        signal: controller.signal
      })
    ).resolves.toEqual({ sizeBytes: 9 });
    expect(storage.uploadObject).toHaveBeenCalledWith(
      expect.objectContaining({
        key: 'dataset/team-1/small.tar.zst',
        abortSignal: controller.signal
      })
    );
  });

  it('defaults copy to temporary TTL and no longer exposes move', async () => {
    const { storage, bucket } = createBucket();
    const defaultTargetKey = 'dataset/team-1/copy-default-ttl.txt';
    const permanentTargetKey = 'dataset/team-1/copy-no-ttl.txt';

    expect('move' in bucket).toBe(false);

    vi.spyOn(storage, 'copyObjectInSelfBucket').mockResolvedValue({
      bucket: storage.bucketName,
      sourceKey: 'temp/source.txt',
      targetKey: defaultTargetKey
    });

    await bucket.copy({ from: 'temp/source.txt', to: defaultTargetKey });
    expect(
      await findTtlDocs({ bucketName: storage.bucketName, minioKey: defaultTargetKey })
    ).toHaveLength(1);

    await bucket.copy({
      from: 'temp/source.txt',
      to: permanentTargetKey,
      options: { temporary: false }
    });
    expect(
      await findTtlDocs({ bucketName: storage.bucketName, minioKey: permanentTargetKey })
    ).toHaveLength(0);
  });

  it('skips TTL registration when uploadFileByBody receives expiredTime: null while preserving default TTL for undefined', async () => {
    const { storage, bucket } = createBucket();
    const defaultKey = 'chat/app/a1/u1/c1/default-ttl.txt';
    const permanentKey = 'chat/app/a1/u1/c1/no-ttl.txt';

    await bucket.uploadFileByBody({
      key: defaultKey,
      body: Buffer.from('hello'),
      filename: 'default-ttl.txt',
      contentType: 'text/plain'
    });
    expect(
      await findTtlDocs({ bucketName: storage.bucketName, minioKey: defaultKey })
    ).toHaveLength(1);

    const permanentResult = await bucket.uploadFileByBody({
      key: permanentKey,
      body: Buffer.from('hello'),
      filename: 'no-ttl.txt',
      contentType: 'text/plain',
      expiredTime: null
    });
    expect(permanentResult.key).toBe(permanentKey);
    expect(permanentResult.accessUrl.url).toBeTruthy();
    expect(
      await findTtlDocs({ bucketName: storage.bucketName, minioKey: permanentKey })
    ).toHaveLength(0);
  });

  it('batches createExternalUrls into one alias lookup and chunks above S3_DOWNLOAD_URL_BATCH_MAX_SIZE', async () => {
    const { bucket } = createBucket();
    const findSpy = vi.spyOn(s3DownloadAliasService, 'findByAliasKeysWithServerTime');

    try {
      expect(await bucket.createExternalUrls([])).toEqual([]);
      expect(findSpy).not.toHaveBeenCalled();

      const eightItems = Array.from({ length: 8 }, (_, index) => ({
        key: `chat/app/a1/u1/c1/batch-${index}.pdf`,
        filename: `doc-${index}.pdf`,
        expiredHours: 1
      }));
      const eightResults = await bucket.createExternalUrls(eightItems);
      expect(eightResults).toHaveLength(8);
      expect(eightResults.map((item) => item.key)).toEqual(eightItems.map((item) => item.key));
      expect(eightResults.every((item) => item.bucket === bucket.bucketName && item.url)).toBe(
        true
      );
      expect(findSpy).toHaveBeenCalledTimes(1);
      expect(findSpy.mock.calls[0]?.[0].aliasKeys).toHaveLength(8);

      findSpy.mockClear();
      const oversizedCount = S3_DOWNLOAD_URL_BATCH_MAX_SIZE + 1;
      const oversizedItems = Array.from({ length: oversizedCount }, (_, index) => ({
        key: `chat/app/a1/u1/c1/chunk-${index}.txt`,
        expiredHours: 1
      }));
      const oversizedResults = await bucket.createExternalUrls(oversizedItems);
      expect(oversizedResults).toHaveLength(oversizedCount);
      expect(oversizedResults.map((item) => item.key)).toEqual(
        oversizedItems.map((item) => item.key)
      );
      expect(findSpy).toHaveBeenCalledTimes(2);
      expect(findSpy.mock.calls[0]?.[0].aliasKeys).toHaveLength(S3_DOWNLOAD_URL_BATCH_MAX_SIZE);
      expect(findSpy.mock.calls[1]?.[0].aliasKeys).toHaveLength(1);
    } finally {
      findSpy.mockRestore();
    }
  });
});
