import { vi } from 'vitest';
import { createVitestStorageMock } from '../../../sdk/storage/src/helper/mock';

const mockStorageByBucket = new Map<string, ReturnType<typeof createVitestStorageMock>>();
const getMockStorage = (bucketName: string) => {
  const existing = mockStorageByBucket.get(bucketName);
  if (existing) return existing;
  const storage = createVitestStorageMock({
    vi,
    bucketName,
    baseUrl: 'http://localhost:9000'
  });
  mockStorageByBucket.set(bucketName, storage);
  return storage;
};

const MOCK_COPY_TTL_MS = 24 * 60 * 60 * 1000;

type MockCopyParams = { from: string; to: string; options?: { temporary?: boolean } };

const recordMockS3Ttl = async (params: {
  minioKey: string;
  bucketName: string;
  expiredTime: Date;
}) => {
  const [{ injectRepo }, { S3TtlRepoToken }] = await Promise.all([
    import('@fastgpt/dal/db/container'),
    import('@fastgpt/dal/db/repos/s3Ttl/repo')
  ]);
  await injectRepo(S3TtlRepoToken).create(params);
};

/** 对齐 `S3BaseBucket.copy`：默认先为目标对象登记 24h 临时 TTL，再执行同桶拷贝。 */
const copyWithMockTtl = async ({
  client,
  bucketName,
  from,
  to,
  options
}: MockCopyParams & {
  client: ReturnType<typeof getMockStorage>;
  bucketName: string;
}) => {
  if (options?.temporary ?? true) {
    await recordMockS3Ttl({
      minioKey: to,
      bucketName,
      expiredTime: new Date(Date.now() + MOCK_COPY_TTL_MS)
    });
  }
  await client.copyObjectInSelfBucket({ sourceKey: from, targetKey: to });
};

// Create mock S3 bucket object for global use
const createMockS3Bucket = (bucketName = 'mock-bucket') => {
  const client = getMockStorage(bucketName);
  const externalClient = getMockStorage(bucketName);

  return {
    name: bucketName,
    client,
    externalClient,
    exist: vi.fn().mockResolvedValue(true),
    delete: vi.fn().mockResolvedValue(undefined),
    putObject: vi.fn(async (key: string, body: any) => {
      await client.uploadObject({ key, body });
    }),
    getFileStream: vi.fn(async (key: string, options?: { abortSignal?: AbortSignal }) => {
      const res = await client.downloadObject({ key, abortSignal: options?.abortSignal });
      return res.body;
    }),
    statObject: vi.fn(async (key: string) => {
      const meta = await client.getObjectMetadata({ key });
      return {
        size: meta.contentLength ?? 0,
        etag: meta.etag ?? 'mock-etag'
      };
    }),
    copy: vi.fn((params: MockCopyParams) => copyWithMockTtl({ client, bucketName, ...params })),
    createPostPresignedUrl: vi.fn().mockResolvedValue({
      url: 'http://localhost:9000/mock-bucket',
      fields: { key: 'mock-key' },
      maxSize: 100 * 1024 * 1024
    }),
    createExternalUrl: vi.fn(async (key: string) => {
      const { url } = await externalClient.generatePresignedGetUrl({ key });
      return url;
    }),
    createGetPresignedUrl: vi.fn(async (key: string) => {
      const { url } = await client.generatePresignedGetUrl({ key });
      return url;
    }),
    createPublicUrl: vi.fn((key: string) => externalClient.generatePublicGetUrl({ key }).url)
  };
};

// Initialize global s3BucketMap early to prevent any real S3 connections
const mockBucket = createMockS3Bucket();
global.s3BucketMap = {
  'fastgpt-public': mockBucket,
  'fastgpt-private': mockBucket
} as any;

// Mock minio Client to prevent real connections
const createMockMinioClient = vi.hoisted(() => {
  return vi.fn().mockImplementation(() => ({
    bucketExists: vi.fn().mockResolvedValue(true),
    makeBucket: vi.fn().mockResolvedValue(undefined),
    setBucketPolicy: vi.fn().mockResolvedValue(undefined),
    copyObject: vi.fn().mockResolvedValue(undefined),
    removeObject: vi.fn().mockResolvedValue(undefined),
    putObject: vi.fn().mockResolvedValue({ etag: 'mock-etag' }),
    getFileStream: vi.fn().mockResolvedValue(null),
    statObject: vi.fn().mockResolvedValue({ size: 0, etag: 'mock-etag' }),
    presignedGetObject: vi.fn().mockResolvedValue('http://localhost:9000/mock-bucket/mock-object'),
    presignedPostPolicy: vi.fn().mockResolvedValue({
      postURL: 'http://localhost:9000/mock-bucket',
      formData: { key: 'mock-key' }
    }),
    newPostPolicy: vi.fn(() => ({
      setKey: vi.fn().mockReturnThis(),
      setBucket: vi.fn().mockReturnThis(),
      setContentType: vi.fn().mockReturnThis(),
      setContentLengthRange: vi.fn().mockReturnThis(),
      setExpires: vi.fn().mockReturnThis(),
      setUserMetaData: vi.fn().mockReturnThis()
    }))
  }));
});

vi.mock('minio', () => ({
  Client: createMockMinioClient(),
  S3Error: class S3Error extends Error {},
  CopyConditions: vi.fn()
}));

// Simplified S3 bucket class mock
const createMockBucketClass = (defaultName: string) => {
  return class MockS3Bucket {
    public name: string;
    public options: any;
    public client = getMockStorage(defaultName);
    public externalClient = getMockStorage(defaultName);

    constructor(bucket?: string, options?: any) {
      this.name = bucket || defaultName;
      this.options = options || {};
      this.client = getMockStorage(this.name);
      this.externalClient = getMockStorage(this.name);
    }

    get bucketName(): string {
      return this.name;
    }

    async exist() {
      return true;
    }
    async delete() {}
    async putObject(key: string, body: any) {
      await this.client.uploadObject({ key, body });
    }
    protected async uploadObjectWithTTL(params: {
      key: string;
      body: any;
      contentType?: string;
      contentLength?: number;
      filename?: string;
      signal?: AbortSignal;
    }) {
      await this.client.uploadObject({
        key: params.key,
        body: params.body,
        contentType: params.contentType,
        ...(params.contentLength !== undefined ? { contentLength: params.contentLength } : {}),
        metadata: {
          originFilename: encodeURIComponent(params.filename || 'mock-file')
        },
        ...(params.signal ? { abortSignal: params.signal } : {})
      });
    }
    async uploadFileByBody(params: {
      key: string;
      body: any;
      contentType?: string;
      filename?: string;
    }) {
      await this.uploadObjectWithTTL(params);
      return {
        key: params.key,
        accessUrl: await this.createExternalUrl({ key: params.key })
      };
    }
    async uploadStreamWithMultipart(params: {
      key: string;
      body: AsyncIterable<Buffer | Uint8Array | string>;
      contentType: string;
      filename?: string;
    }) {
      const chunks: Buffer[] = [];
      for await (const chunk of params.body) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const buffer = Buffer.concat(chunks);
      await this.client.uploadObject({
        key: params.key,
        body: buffer,
        contentType: params.contentType,
        contentLength: buffer.length,
        metadata: {
          originFilename: encodeURIComponent(params.filename || 'mock-file')
        }
      });
      return { sizeBytes: buffer.length };
    }
    async getFileStream() {
      return null;
    }
    async statObject() {
      return { size: 0, etag: 'mock-etag' };
    }
    async copy(params: MockCopyParams) {
      await copyWithMockTtl({ client: this.client, bucketName: this.bucketName, ...params });
    }
    async createPostPresignedUrl(params: any, options?: any) {
      return {
        url: 'http://localhost:9000/mock-bucket',
        fields: { key: `mock/${params.teamId || 'test'}/${params.filename}` },
        maxSize: (options?.maxFileSize || 100) * 1024 * 1024
      };
    }
    async createExternalUrl(params: any) {
      const { url } = await this.externalClient.generatePresignedGetUrl({
        key: params.key,
        expiredSeconds: params.expires
      });
      return url;
    }
    async createGetPresignedUrl(params: any) {
      const { url } = await this.client.generatePresignedGetUrl({
        key: params.key,
        expiredSeconds: params.expires
      });
      return url;
    }
    createPublicUrl(objectKey: string) {
      return this.externalClient.generatePublicGetUrl({ key: objectKey }).url;
    }
  };
};

vi.mock('@fastgpt/service/common/s3/buckets/base', () => ({
  S3BaseBucket: createMockBucketClass('fastgpt-bucket')
}));

vi.mock('@fastgpt/service/common/s3/buckets/public', () => ({
  S3PublicBucket: createMockBucketClass('fastgpt-public')
}));

vi.mock('@fastgpt/service/common/s3/buckets/private', () => ({
  S3PrivateBucket: createMockBucketClass('fastgpt-private')
}));

// Mock S3 source modules
vi.mock('@fastgpt/service/common/s3/sources/avatar', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/s3/sources/avatar')>();
  const prefix = '/api/system/img/';
  return {
    ...actual,
    getS3AvatarSource: vi.fn(() => ({
      prefix,
      extractManagedKey: vi.fn((avatar?: string | null) =>
        actual.S3AvatarSource.extractManagedKey(avatar)
      ),
      createUploadAvatarURL: vi.fn().mockResolvedValue({
        url: 'http://localhost:9000/mock-bucket',
        fields: { key: 'mock-key' },
        maxSize: 5 * 1024 * 1024
      }),
      createPublicUrl: vi.fn((key: string) => `http://localhost:9000/mock-bucket/${key}`),
      removeAvatarTTL: vi.fn().mockResolvedValue(undefined),
      deleteAvatar: vi.fn().mockResolvedValue(undefined),
      refreshAvatar: vi.fn().mockResolvedValue(undefined),
      copyAvatar: vi.fn().mockResolvedValue('http://localhost:9000/mock-bucket/mock-avatar')
    }))
  };
});

vi.mock('@fastgpt/service/common/s3/sources/dataset/index', () => {
  const datasetStorage = getMockStorage('fastgpt-private');
  let uploadSeq = 0;
  return {
    getS3DatasetSource: vi.fn(() => ({
      createUploadDatasetFileURL: vi.fn().mockResolvedValue({
        url: 'http://localhost:9000/mock-bucket',
        fields: { key: 'mock-key' },
        maxSize: 500 * 1024 * 1024
      }),
      upload: vi.fn(
        async ({
          datasetId,
          filename,
          buffer
        }: {
          datasetId: string;
          filename: string;
          buffer?: Buffer;
        }) => {
          uploadSeq += 1;
          const key = `dataset/${datasetId}/mock-${uploadSeq}-${filename}`;
          await recordMockS3Ttl({
            minioKey: key,
            bucketName: 'fastgpt-private',
            expiredTime: new Date(Date.now() + 3 * 60 * 60 * 1000)
          });
          await datasetStorage.uploadObject({ key, body: buffer ?? Buffer.alloc(0) });
          return key;
        }
      ),
      getDatasetRawTextObject: vi.fn(
        async ({ key, datasetId }: { key: string; datasetId: string }) => {
          if (!key.startsWith(`dataset/${datasetId}/`)) {
            throw new Error('Invalid dataset file key');
          }
          const res = await datasetStorage.downloadObject({ key });
          const chunks: Buffer[] = [];
          for await (const chunk of res.body) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          return Buffer.concat(chunks).toString('utf-8');
        }
      )
    })),
    S3DatasetSource: vi.fn()
  };
});

vi.mock('@fastgpt/service/common/s3/sources/chat/index', () => ({
  S3ChatSource: vi.fn(),
  getS3ChatSource: vi.fn(() => ({
    createUploadChatFileURL: vi.fn().mockResolvedValue({
      url: 'http://localhost:9000/mock-bucket',
      fields: { key: 'mock-key' },
      maxSize: 5 * 1024 * 1024
    }),
    createGetChatFileURL: vi.fn(async ({ key }: { key: string }) => ({
      url: `http://localhost:9000/mock-bucket/${key}`
    })),
    scheduleChatFilesDeletionByPrefix: vi.fn().mockResolvedValue(undefined),
    scheduleChatFilesDeletionByPrefixes: vi.fn().mockResolvedValue(undefined),
    deleteChatFile: vi.fn().mockResolvedValue(undefined)
  })),
  createChatFilePreviewUrlGetter: vi.fn(
    () => async (key: string) => `http://localhost:9000/mock-bucket/${key}`
  )
}));

// Mock S3 initialization
vi.mock('@fastgpt/service/common/s3', () => ({
  initS3Buckets: vi.fn(() => {
    const mockBucket = createMockS3Bucket();
    global.s3BucketMap = {
      'fastgpt-public': mockBucket,
      'fastgpt-private': mockBucket
    } as any;
  }),
  initS3MQWorker: vi.fn().mockResolvedValue(undefined)
}));
