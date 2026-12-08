import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ERROR_RESPONSE } from '@fastgpt/global/common/error/errorCode';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { S3ErrEnum } from '@fastgpt/global/common/error/code/s3';
import { parseS3UploadError } from '@fastgpt/global/common/error/s3';
import { clearTestDalMongoModels } from '@fastgpt/dal/db/testing';
import { connectionLogMongo, connectionMongo } from '@fastgpt/service/common/mongo';
import { S3PrivateBucket } from '@fastgpt/service/common/s3/buckets/private';
import { jsonRes } from '@fastgpt/service/common/response';
import downloadAccessHandler from '@/pages/api/system/file/d/[signedAlias]';
import { createNextHttpContext } from '@test/utils/httpFixture';
import uploadAccessHandler from '@/pages/api/system/file/u/[token]';
import completeMultipartUploadHandler from '@/pages/api/system/file/u/[token]/complete';
import abortMultipartUploadHandler from '@/pages/api/system/file/u/[token]/abort';
import {
  createS3DownloadAccessUrl,
  createS3UploadAccessUrl,
  encodeExpiresAtMinute,
  parseSignedS3DownloadAlias,
  revokeS3UploadSessionToken,
  signS3DownloadAlias
} from '@fastgpt/service/common/s3/accessLink';

type MockApiResponseBody = {
  code?: number;
  statusText?: string;
  message?: string;
  data?: unknown;
};

/**
 * 基于共享 HTTP 夹具的真实 ServerResponse 捕获输出：
 * 响应头直接读真实 getHeader()，JSON 体与流式字节在类型化载体上采集，避免局部对象强转。
 */
const makeMockRes = () => {
  const { res } = createNextHttpContext({ url: '/api/system/file/d/test' });
  const chunks: Buffer[] = [];

  const captured = Object.assign(res, {
    chunks,
    body: undefined as MockApiResponseBody | undefined
  });

  res.json = (value: MockApiResponseBody) => {
    captured.body = value;
  };

  // 流式响应由路由的 pipeline 写入；写出后回放回调并返回 true，模拟已消费。
  res.write = (chunk: string | Uint8Array, ...rest: unknown[]) => {
    chunks.push(Buffer.from(chunk));
    const callback = rest.find((item): item is () => void => typeof item === 'function');
    callback?.();
    return true;
  };

  res.end = (...args: unknown[]) => {
    const callback = args.find((item): item is () => void => typeof item === 'function');
    callback?.();
    res.emit('finish');
    return res;
  };

  return captured;
};

const makeMockStream = () => Readable.from([Buffer.from('hello')]);

const createDownloadReq = (
  signedAlias: string,
  options?: { headers?: Record<string, string>; method?: string }
) => {
  const req = new EventEmitter();
  return Object.assign(req, {
    method: options?.method ?? 'GET',
    url: `/api/system/file/d/${signedAlias}`,
    headers: options?.headers ?? {},
    query: { signedAlias },
    aborted: false
  }) as any;
};

const createUploadReq = ({
  token,
  contentLength,
  chunks = [],
  partNumber
}: {
  token: string;
  contentLength?: string;
  chunks?: Buffer[];
  partNumber?: number;
}) => {
  const req = new PassThrough();
  Object.assign(req, {
    method: 'PUT',
    url: `/api/system/file/u/${token}`,
    headers: {
      ...(contentLength ? { 'content-length': contentLength } : {})
    },
    query: {
      token,
      ...(partNumber !== undefined ? { partNumber: String(partNumber) } : {})
    },
    aborted: false
  });
  req.end(Buffer.concat(chunks));
  return req as any;
};

const createMultipartActionReq = ({
  token,
  body,
  parts
}: {
  token: string;
  body?: Record<string, unknown>;
  parts?: Record<string, unknown>[];
}) =>
  Object.assign(new EventEmitter(), {
    method: 'POST',
    url: `/api/system/file/u/${token}`,
    headers: {},
    query: { token },
    body: body ?? { parts }
  }) as any;

const getFutureDate = (minutes: number) => new Date(Date.now() + minutes * 60 * 1000);

const extractLastPathSegment = (url: string) => url.split('/').pop() || '';

const buildSignedAlias = ({
  aliasId = 'R7mQG0Yh2kVxP9Za',
  expiresAt = getFutureDate(10),
  extension,
  version = 'v2'
}: {
  aliasId?: string;
  expiresAt?: Date;
  extension?: string;
  version?: 'v1' | 'v2';
} = {}) => {
  const expMinute36 = encodeExpiresAtMinute(expiresAt);
  const sig = signS3DownloadAlias({ aliasId, expMinute36, extension, version });

  if (version === 'v1') {
    return `${aliasId}.${expMinute36}.${sig}`;
  }
  return extension
    ? `v2-${aliasId}-${expMinute36}-${sig}.${extension}`
    : `v2-${aliasId}-${expMinute36}-${sig}`;
};

const createTranslator = () =>
  vi.fn((key: string, params?: Record<string, string>) =>
    params ? `${key}:${JSON.stringify(params)}` : key
  );

const jsonResMockImplementation = (res: any, props: any = {}) => {
  const { code = 200, data = null, error, message = '' } = props;

  if (!error) {
    return res.status(code).json({
      code,
      statusText: '',
      message,
      data
    });
  }

  const errorKey = typeof error === 'string' ? error : error?.message;
  const errorResponse = errorKey ? ERROR_RESPONSE[errorKey] : undefined;
  const httpStatus = (() => {
    if (errorKey === 'EntityTooLarge') return 413;
    if (
      typeof errorResponse?.code === 'number' &&
      errorResponse.code >= 510000 &&
      errorResponse.code < 511000
    ) {
      return 400;
    }
    if (typeof code === 'number' && code >= 400 && code <= 599) return code;
    return 500;
  })();

  return res.status(httpStatus).json({
    code: errorResponse?.code ?? code,
    statusText: errorResponse?.statusText ?? 'error',
    message: message || errorResponse?.message || errorKey || '请求错误',
    data: errorResponse?.data ?? null
  });
};

const setupJsonResMock = (targetJsonRes = jsonRes) => {
  vi.mocked(targetJsonRes).mockImplementation(jsonResMockImplementation);
};

const setupDynamicResponseMock = () => {
  vi.doMock('@fastgpt/service/common/response', () => ({
    jsonRes: vi.fn(jsonResMockImplementation),
    sseErrRes: vi.fn(),
    responseWrite: vi.fn(),
    responseWriteController: vi.fn(),
    responseWriteNodeStatus: vi.fn(),
    processError: vi.fn()
  }));
};

describe('s3 short access link api', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupJsonResMock();
    global.s3BucketMap = {} as any;
  });

  it('returns 403 for expired signed aliases', async () => {
    const signedAlias = buildSignedAlias({ expiresAt: getFutureDate(-10) });
    const res = makeMockRes();

    await downloadAccessHandler(createDownloadReq(signedAlias), res);

    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ statusText: CommonErrEnum.unAuthFile });
  });

  it('returns 403 for tampered signed alias expiry or extension', async () => {
    const aliasId = 'R7mQG0Yh2kVxP9Za';
    const expMinute36 = encodeExpiresAtMinute(getFutureDate(10));
    const sig = signS3DownloadAlias({ aliasId, expMinute36, extension: 'png' });
    const tamperedExpMinute36 = (Number.parseInt(expMinute36, 36) + 60).toString(36);

    for (const tamperedAlias of [
      `v2-${aliasId}-${tamperedExpMinute36}-${sig}.png`,
      `v2-${aliasId}-${expMinute36}-${sig}.jpg`,
      `v2-${aliasId}-${expMinute36}-${sig}`
    ]) {
      const res = makeMockRes();

      await downloadAccessHandler(createDownloadReq(tamperedAlias), res);

      expect(res.statusCode).toBe(403);
      expect(res.body).toMatchObject({ statusText: CommonErrEnum.unAuthFile });
    }
  });

  it('returns 403 when the signed alias has no backing document', async () => {
    const res = makeMockRes();

    await downloadAccessHandler(createDownloadReq(buildSignedAlias()), res);

    expect(res.statusCode).toBe(403);
    expect(res.body).toMatchObject({ statusText: CommonErrEnum.unAuthFile });
  });

  it('returns 404 when a valid alias points to a missing S3 object', async () => {
    const url = await createS3DownloadAccessUrl({
      bucketName: 'fastgpt-private',
      objectKey: 'dataset/team/missing.png',
      expiredTime: getFutureDate(10),
      filename: 'missing.png'
    });
    const signedAlias = extractLastPathSegment(url);
    global.s3BucketMap = {
      'fastgpt-private': {
        getFileStream: vi.fn().mockResolvedValue(null),
        getFileMetadata: vi.fn().mockResolvedValue(undefined)
      }
    } as any;
    const res = makeMockRes();

    await downloadAccessHandler(createDownloadReq(signedAlias), res);

    expect(res.statusCode).toBe(404);
    expect(res.body).toMatchObject({ statusText: CommonErrEnum.fileNotFound });
  });

  it('redirects browser document navigation on expired links to /error/link and keeps JSON otherwise', async () => {
    const alias = buildSignedAlias({ expiresAt: getFutureDate(-10), extension: 'html' });
    const browserRes = makeMockRes();
    await downloadAccessHandler(
      createDownloadReq(alias, {
        headers: { accept: 'text/html,*/*;q=0.8', 'sec-fetch-dest': 'document' }
      }),
      browserRes
    );
    expect(browserRes.statusCode).toBe(302);
    expect(browserRes.getHeader('Cache-Control')).toBe('private, no-store');
    expect(browserRes.getHeader('Location')).toMatch(/\/error\/link$/);

    for (const opts of [
      { headers: { accept: 'image/webp,*/*', 'sec-fetch-dest': 'image' } },
      { headers: { accept: 'text/html', 'sec-fetch-dest': 'iframe' } },
      { headers: { accept: 'text/html', 'sec-fetch-dest': 'document' }, method: 'HEAD' }
    ]) {
      const res = makeMockRes();
      await downloadAccessHandler(createDownloadReq(alias, opts), res);
      expect(res.statusCode).toBe(403);
      expect(res.body).toMatchObject({ statusText: CommonErrEnum.unAuthFile });
    }
  });

  it('streams a valid short download alias with S3 metadata headers', async () => {
    const url = await createS3DownloadAccessUrl({
      bucketName: 'fastgpt-private',
      objectKey: 'dataset/team/page.md',
      expiredTime: getFutureDate(10),
      filename: 'page.md'
    });
    const signedAlias = extractLastPathSegment(url);
    const stream = makeMockStream();
    global.s3BucketMap = {
      'fastgpt-private': {
        getFileStream: vi.fn().mockResolvedValue(stream),
        getFileMetadata: vi.fn().mockResolvedValue({
          filename: 'page.md',
          contentType: 'text/markdown',
          contentLength: 5
        })
      }
    } as any;
    const res = makeMockRes();

    await downloadAccessHandler(createDownloadReq(signedAlias), res);

    expect(signedAlias).toMatch(/^v2-[A-Za-z0-9]{16}-[0-9a-z]+-[A-Za-z0-9]{22}\.md$/);
    expect(res.getHeader('Content-Type')).toBe('text/markdown; charset=utf-8');
    expect(res.getHeader('Content-Length')).toBe(5);
    expect(Buffer.concat(res.chunks).toString()).toBe('hello');
  });

  it('continues streaming legacy v1 dot-separated signed download aliases backed by the same alias document', async () => {
    const url = await createS3DownloadAccessUrl({
      bucketName: 'fastgpt-private',
      objectKey: 'dataset/team/legacy-page.png',
      expiredTime: getFutureDate(10),
      filename: 'legacy-page.png'
    });
    const { aliasId } = parseSignedS3DownloadAlias(extractLastPathSegment(url));
    const legacyV1Alias = buildSignedAlias({
      aliasId,
      expiresAt: getFutureDate(10),
      version: 'v1'
    });
    global.s3BucketMap = {
      'fastgpt-private': {
        getFileStream: vi.fn().mockResolvedValue(makeMockStream()),
        getFileMetadata: vi.fn().mockResolvedValue({
          filename: 'legacy-page.png',
          contentType: 'image/png',
          contentLength: 5
        })
      }
    } as any;
    const res = makeMockRes();

    await downloadAccessHandler(createDownloadReq(legacyV1Alias), res);

    expect(res.statusCode).toBe(200);
    expect(res.getHeader('Content-Type')).toBe('image/png');
    expect(Buffer.concat(res.chunks).toString()).toBe('hello');
  });

  it('redirects a valid short download alias to a short-lived presigned S3 URL in short-redirect mode', async () => {
    vi.resetModules();
    clearTestDalMongoModels([connectionMongo, connectionLogMongo]);
    setupDynamicResponseMock();

    try {
      const [
        { default: redirectDownloadAccessHandler },
        { createS3DownloadAccessUrl },
        { getSystemInstanceConfig }
      ] = await Promise.all([
        import('@/pages/api/system/file/d/[signedAlias]'),
        import('@fastgpt/service/common/s3/accessLink'),
        import('@fastgpt/service/common/system/systemInstanceConfig/runtime')
      ]);
      // 下载模式与公开地址以实例配置为唯一来源；直接写快照，等价于路由 bundle 的请求期读取
      const storage = getSystemInstanceConfig().storage;
      storage.downloadMode = 'short-redirect';
      storage.externalEndpoint = 'https://s3.example.com';
      storage.cdnEndpoint = 'https://cdn.example.com/files';
      const url = await createS3DownloadAccessUrl({
        bucketName: 'fastgpt-private',
        objectKey: 'dataset/team/page%20one.md',
        expiredTime: getFutureDate(10),
        filename: 'page.md',
        responseContentType: 'text/markdown; charset=utf-8'
      });
      const signedAlias = extractLastPathSegment(url);
      const generatePresignedGetUrl = vi.fn().mockResolvedValue({
        bucket: 'fastgpt-private',
        key: 'dataset/team/page one.md',
        url: 'https://s3.example.com/fastgpt-private/dataset/team/page%20one.md?X-Amz-Signature=abc'
      });
      global.s3BucketMap = {
        'fastgpt-private': {
          resolveExistingObjectKey: vi.fn().mockResolvedValue('dataset/team/page one.md'),
          getFileMetadata: vi.fn().mockResolvedValue({ contentType: 'text/markdown' }),
          externalClient: {
            generatePresignedGetUrl
          }
        }
      } as any;
      const res = makeMockRes();

      await redirectDownloadAccessHandler(createDownloadReq(signedAlias), res);

      expect(res.statusCode).toBe(302);
      expect(res.getHeader('Cache-Control')).toBe('no-store');
      expect(res.getHeader('Location')).toBe(
        'https://cdn.example.com/files/fastgpt-private/dataset/team/page%20one.md?X-Amz-Signature=abc'
      );
      expect(generatePresignedGetUrl).toHaveBeenCalledWith({
        key: 'dataset/team/page one.md',
        expiredSeconds: 30,
        responseContentType: 'text/markdown; charset=utf-8'
      });

      const headReq = Object.assign(createDownloadReq(signedAlias), { method: 'HEAD' });
      const headRes = makeMockRes();
      global.s3BucketMap['fastgpt-private'].getFileMetadata = vi.fn().mockResolvedValue({
        filename: 'page.md',
        contentType: 'text/markdown',
        contentLength: 5
      });
      await redirectDownloadAccessHandler(headReq, headRes);

      expect(headRes.statusCode).toBe(200);
      expect(headRes.getHeader('Content-Length')).toBe(5);
      expect(headRes.getHeader('Cache-Control')).toBe('no-store');
      expect(headRes.getHeader('Location')).toBeUndefined();
      expect(generatePresignedGetUrl).toHaveBeenCalledTimes(1);
    } finally {
      vi.resetModules();
      clearTestDalMongoModels([connectionMongo, connectionLogMongo]);
    }
  });

  it('serves the proxy stream for internal loopback requests in short-redirect mode instead of redirecting', async () => {
    vi.resetModules();
    clearTestDalMongoModels([connectionMongo, connectionLogMongo]);
    setupDynamicResponseMock();

    try {
      const [
        { default: redirectDownloadAccessHandler },
        { createS3DownloadAccessUrl },
        { getSystemInstanceConfig },
        { getInternalLoopbackHeaders }
      ] = await Promise.all([
        import('@/pages/api/system/file/d/[signedAlias]'),
        import('@fastgpt/service/common/s3/accessLink'),
        import('@fastgpt/service/common/system/systemInstanceConfig/runtime'),
        import('@fastgpt/service/common/s3/accessLink/loopback')
      ]);
      const storage = getSystemInstanceConfig().storage;
      storage.downloadMode = 'short-redirect';
      storage.externalEndpoint = 'https://s3.example.com';
      storage.cdnEndpoint = 'https://cdn.example.com/files';
      const url = await createS3DownloadAccessUrl({
        bucketName: 'fastgpt-private',
        objectKey: 'chat/team/page.md',
        expiredTime: getFutureDate(10),
        filename: 'page.md',
        responseContentType: 'text/markdown; charset=utf-8'
      });
      const signedAlias = extractLastPathSegment(url);
      // 真实桶实例 + 方法替身：只覆盖代理通道读取的元数据与文件流，保留类型约束。
      const bucket = new S3PrivateBucket();
      const getFileMetadata = vi.fn<typeof bucket.getFileMetadata>().mockResolvedValue({
        filename: 'page.md',
        extension: 'md',
        contentType: 'text/markdown',
        contentLength: 5
      });
      bucket.getFileMetadata = getFileMetadata;
      const getFileStream = vi
        .fn<typeof bucket.getFileStream>()
        .mockResolvedValue(makeMockStream());
      bucket.getFileStream = getFileStream;
      const generatePresignedGetUrl = vi.fn();
      bucket.externalClient.generatePresignedGetUrl = generatePresignedGetUrl;
      global.s3BucketMap = { ...global.s3BucketMap, 'fastgpt-private': bucket };
      const res = makeMockRes();

      await redirectDownloadAccessHandler(
        createDownloadReq(signedAlias, { headers: getInternalLoopbackHeaders() }),
        res
      );

      // 内部回环跳过 302，直接代理返回 200 文件流
      expect(res.statusCode).toBe(200);
      expect(res.getHeader('Location')).toBeUndefined();
      expect(generatePresignedGetUrl).not.toHaveBeenCalled();
      expect(Buffer.concat(res.chunks).toString()).toBe('hello');
    } finally {
      vi.resetModules();
      clearTestDalMongoModels([connectionMongo, connectionLogMongo]);
    }
  });

  it('does not generate presigned URLs when a short-redirect alias is invalid or revoked', async () => {
    vi.resetModules();
    clearTestDalMongoModels([connectionMongo, connectionLogMongo]);
    setupDynamicResponseMock();

    try {
      const [
        { default: redirectDownloadAccessHandler },
        {
          createS3DownloadAccessUrl,
          encodeExpiresAtMinute,
          parseSignedS3DownloadAlias,
          revokeS3DownloadAlias,
          signS3DownloadAlias
        },
        { jsonRes: freshJsonRes },
        { applyRuntimeStorageConfig }
      ] = await Promise.all([
        import('@/pages/api/system/file/d/[signedAlias]'),
        import('@fastgpt/service/common/s3/accessLink'),
        import('@fastgpt/service/common/response'),
        import('@fastgpt/service/common/s3/config/constants')
      ]);
      applyRuntimeStorageConfig({
        downloadMode: 'short-redirect',
        externalEndpoint: 'https://s3.example.com'
      });
      setupJsonResMock(freshJsonRes);
      const aliasId = 'R7mQG0Yh2kVxP9Za';
      const expMinute36 = encodeExpiresAtMinute(getFutureDate(10));
      const sig = signS3DownloadAlias({ aliasId, expMinute36, extension: 'md' });
      const tamperedExpMinute36 = (Number.parseInt(expMinute36, 36) + 60).toString(36);
      const revokedUrl = await createS3DownloadAccessUrl({
        bucketName: 'fastgpt-private',
        objectKey: 'dataset/team/revoked.md',
        expiredTime: getFutureDate(10),
        filename: 'revoked.md'
      });
      const revokedAlias = extractLastPathSegment(revokedUrl);
      await revokeS3DownloadAlias(parseSignedS3DownloadAlias(revokedAlias).aliasId);
      const cases = [
        buildSignedAlias({ expiresAt: getFutureDate(-10), extension: 'md' }),
        `v2-${aliasId}-${tamperedExpMinute36}-${sig}.md`,
        revokedAlias
      ];
      const generatePresignedGetUrl = vi.fn();
      global.s3BucketMap = {
        'fastgpt-private': {
          resolveExistingObjectKey: vi.fn().mockResolvedValue('dataset/team/page.md'),
          externalClient: {
            generatePresignedGetUrl
          }
        }
      } as any;

      for (const signedAlias of cases) {
        const res = makeMockRes();

        await redirectDownloadAccessHandler(createDownloadReq(signedAlias), res);

        expect(res.statusCode).toBe(403);
        expect(res.body).toMatchObject({ statusText: CommonErrEnum.unAuthFile });
      }
      expect(generatePresignedGetUrl).not.toHaveBeenCalled();
    } finally {
      vi.resetModules();
      clearTestDalMongoModels([connectionMongo, connectionLogMongo]);
    }
  });

  it('returns 403 for missing, expired, or revoked upload tokens', async () => {
    const expiredUrl = await createS3UploadAccessUrl({
      bucketName: 'fastgpt-private',
      objectKey: 'chat/app/user/chat/expired.txt',
      expiredTime: getFutureDate(-10),
      maxSize: 1024,
      uploadPolicy: {
        defaultContentType: 'text/plain'
      }
    });
    const revokedUrl = await createS3UploadAccessUrl({
      bucketName: 'fastgpt-private',
      objectKey: 'chat/app/user/chat/revoked.txt',
      expiredTime: getFutureDate(10),
      maxSize: 1024,
      uploadPolicy: {
        defaultContentType: 'text/plain'
      }
    });
    const cases = [
      'wZ6rm5X4l6Ygm1oDQX8JbA',
      extractLastPathSegment(expiredUrl),
      extractLastPathSegment(revokedUrl)
    ];
    await revokeS3UploadSessionToken(extractLastPathSegment(revokedUrl));

    for (const token of cases) {
      const res = makeMockRes();

      await uploadAccessHandler(createUploadReq({ token, contentLength: '1' }), res);

      expect(res.statusCode).toBe(403);
      expect(res.body).toMatchObject({ statusText: CommonErrEnum.unAuthFile });
    }
  });

  it('returns 413 for upload bodies larger than the session max size', async () => {
    const url = await createS3UploadAccessUrl({
      bucketName: 'fastgpt-private',
      objectKey: 'chat/app/user/chat/large.txt',
      expiredTime: getFutureDate(10),
      maxSize: 1,
      uploadPolicy: {
        defaultContentType: 'text/plain'
      }
    });
    const res = makeMockRes();
    global.s3BucketMap = {
      'fastgpt-private': {
        client: {
          uploadObject: vi.fn()
        }
      }
    } as any;

    await uploadAccessHandler(
      createUploadReq({
        token: extractLastPathSegment(url),
        contentLength: '2'
      }),
      res
    );

    const t = createTranslator();
    expect(res.statusCode).toBe(413);
    expect(
      parseS3UploadError({
        t,
        error: { response: { data: res.body } },
        maxSize: 1
      })
    ).toContain('common:error.s3_upload_file_too_large');
  });

  it('uploads the final multipart part with the session-derived length', async () => {
    const url = await createS3UploadAccessUrl({
      bucketName: 'fastgpt-private',
      objectKey: 'dataset/team/large.pdf',
      expiredTime: getFutureDate(10),
      maxSize: 1024,
      uploadPolicy: {
        defaultContentType: 'application/pdf'
      },
      multipart: {
        uploadId: 'upload-1',
        partSize: 4,
        totalSize: 10,
        status: 'active'
      }
    });
    const uploadMultipartPart = vi.fn(async ({ body }: { body: AsyncIterable<Buffer> }) => {
      for await (const _chunk of body) {
        // Consume the stream as the real storage adapter does.
      }
      return { etag: '"part-3"' };
    });
    global.s3BucketMap = {
      'fastgpt-private': {
        uploadMultipartPart
      }
    } as any;
    const res = makeMockRes();

    await uploadAccessHandler(
      createUploadReq({
        token: extractLastPathSegment(url),
        partNumber: 3,
        contentLength: '2',
        chunks: [Buffer.from('ok')]
      }),
      res
    );

    expect(res.statusCode).toBe(200);
    expect(uploadMultipartPart).toHaveBeenCalledWith(
      expect.objectContaining({ partNumber: 3, contentLength: 2 })
    );
  });

  it('rejects a multipart part whose declared length does not match the session', async () => {
    const url = await createS3UploadAccessUrl({
      bucketName: 'fastgpt-private',
      objectKey: 'dataset/team/large.pdf',
      expiredTime: getFutureDate(10),
      maxSize: 1024,
      uploadPolicy: {
        defaultContentType: 'application/pdf'
      },
      multipart: {
        uploadId: 'upload-2',
        partSize: 4,
        totalSize: 10,
        status: 'active'
      }
    });
    const uploadMultipartPart = vi.fn();
    global.s3BucketMap = {
      'fastgpt-private': {
        uploadMultipartPart
      }
    } as any;
    const res = makeMockRes();

    await uploadAccessHandler(
      createUploadReq({
        token: extractLastPathSegment(url),
        partNumber: 3,
        contentLength: '1',
        chunks: [Buffer.from('x')]
      }),
      res
    );

    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ code: 400, statusText: 'error' });
    expect(uploadMultipartPart).not.toHaveBeenCalled();
  });

  it('rejects a multipart part when the actual body length is shorter than Content-Length', async () => {
    const url = await createS3UploadAccessUrl({
      bucketName: 'fastgpt-private',
      objectKey: 'dataset/team/large.pdf',
      expiredTime: getFutureDate(10),
      maxSize: 1024,
      uploadPolicy: {
        defaultContentType: 'application/pdf'
      },
      multipart: {
        uploadId: 'upload-3',
        partSize: 4,
        totalSize: 10,
        status: 'active'
      }
    });
    const uploadMultipartPart = vi.fn(async ({ body }: { body: AsyncIterable<Buffer> }) => {
      for await (const _chunk of body) {
        // Consume the stream as the real storage adapter does.
      }
      return { etag: '"part-3"' };
    });
    global.s3BucketMap = {
      'fastgpt-private': {
        uploadMultipartPart
      }
    } as any;
    const res = makeMockRes();

    await uploadAccessHandler(
      createUploadReq({
        token: extractLastPathSegment(url),
        partNumber: 3,
        contentLength: '2',
        chunks: [Buffer.from('x')]
      }),
      res
    );

    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ code: 400, statusText: 'error' });
  });

  it('does not allow a multipart session to fall back to single PUT', async () => {
    const url = await createS3UploadAccessUrl({
      bucketName: 'fastgpt-private',
      objectKey: 'dataset/team/large.pdf',
      expiredTime: getFutureDate(10),
      maxSize: 1024,
      uploadPolicy: {
        defaultContentType: 'application/pdf'
      },
      multipart: {
        uploadId: 'upload-4',
        partSize: 4,
        totalSize: 10,
        status: 'active'
      }
    });
    const uploadObject = vi.fn();
    global.s3BucketMap = {
      'fastgpt-private': {
        client: { uploadObject }
      }
    } as any;
    const res = makeMockRes();

    await uploadAccessHandler(
      createUploadReq({
        token: extractLastPathSegment(url),
        contentLength: '2',
        chunks: [Buffer.from('ok')]
      }),
      res
    );

    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({ code: 400, statusText: 'error' });
    expect(uploadObject).not.toHaveBeenCalled();
  });

  it('completes and aborts multipart uploads through dedicated routes', async () => {
    const completeUrl = await createS3UploadAccessUrl({
      bucketName: 'fastgpt-private',
      objectKey: 'dataset/team/completed.pdf',
      expiredTime: getFutureDate(10),
      maxSize: 1024,
      uploadPolicy: {
        defaultContentType: 'application/pdf'
      },
      multipart: {
        uploadId: 'upload-5',
        partSize: 4,
        totalSize: 6,
        status: 'active'
      }
    });
    const completeMultipartUpload = vi.fn().mockResolvedValue({
      bucket: 'fastgpt-private',
      key: 'dataset/team/completed.pdf'
    });
    global.s3BucketMap = {
      'fastgpt-private': {
        completeMultipartUpload
      }
    } as any;
    const completeRes = makeMockRes();
    const completeToken = extractLastPathSegment(completeUrl);

    await completeMultipartUploadHandler(
      createMultipartActionReq({
        token: completeToken,
        parts: [
          { partNumber: 1, etag: '"part-1"' },
          { partNumber: 2, etag: '"part-2"' }
        ]
      }),
      completeRes
    );

    expect(completeRes.statusCode).toBe(200);
    expect(completeMultipartUpload).toHaveBeenCalledWith({
      token: completeToken,
      parts: [
        { partNumber: 1, etag: '"part-1"' },
        { partNumber: 2, etag: '"part-2"' }
      ]
    });

    const abortUrl = await createS3UploadAccessUrl({
      bucketName: 'fastgpt-private',
      objectKey: 'dataset/team/aborted.pdf',
      expiredTime: getFutureDate(10),
      maxSize: 1024,
      uploadPolicy: {
        defaultContentType: 'application/pdf'
      },
      multipart: {
        uploadId: 'upload-6',
        partSize: 4,
        totalSize: 6,
        status: 'active'
      }
    });
    const abortMultipartUpload = vi.fn().mockResolvedValue({
      bucket: 'fastgpt-private',
      key: 'dataset/team/aborted.pdf'
    });
    global.s3BucketMap = {
      'fastgpt-private': {
        abortMultipartUpload
      }
    } as any;
    const abortRes = makeMockRes();
    const abortToken = extractLastPathSegment(abortUrl);

    await abortMultipartUploadHandler(createMultipartActionReq({ token: abortToken }), abortRes);

    expect(abortRes.statusCode).toBe(200);
    expect(abortMultipartUpload).toHaveBeenCalledWith({ token: abortToken });
  });

  it('returns 400 for upload file type validation errors', async () => {
    const url = await createS3UploadAccessUrl({
      bucketName: 'fastgpt-private',
      objectKey: 'chat/app/user/chat/file.png',
      expiredTime: getFutureDate(10),
      maxSize: 1024,
      uploadPolicy: {
        defaultContentType: 'image/png',
        allowedExtensions: ['.png']
      },
      metadata: {
        originFilename: encodeURIComponent('file.png')
      }
    });
    const uploadObject = vi.fn();
    global.s3BucketMap = {
      'fastgpt-private': {
        client: {
          uploadObject
        }
      }
    } as any;
    const res = makeMockRes();

    await uploadAccessHandler(
      createUploadReq({
        token: extractLastPathSegment(url),
        contentLength: '5',
        chunks: [Buffer.from('hello')]
      }),
      res
    );

    const t = createTranslator();
    expect(res.statusCode).toBe(400);
    expect([S3ErrEnum.invalidUploadFileType, S3ErrEnum.uploadFileTypeMismatch]).toContain(
      res.body?.statusText
    );
    expect(
      parseS3UploadError({
        t,
        error: { response: { data: res.body } }
      })
    ).toBe('common:error.s3_upload_invalid_file_type');
    expect(uploadObject).not.toHaveBeenCalled();
  });

  it('uploads a valid short upload session through the proxy handler', async () => {
    const url = await createS3UploadAccessUrl({
      bucketName: 'fastgpt-private',
      objectKey: 'chat/app/user/chat/file.txt',
      expiredTime: getFutureDate(10),
      maxSize: 1024,
      uploadPolicy: {
        defaultContentType: 'text/plain',
        allowedExtensions: ['.txt']
      },
      metadata: {
        originFilename: encodeURIComponent('file.txt')
      }
    });
    const uploadObject = vi.fn().mockResolvedValue(undefined);
    global.s3BucketMap = {
      'fastgpt-private': {
        client: {
          uploadObject
        }
      }
    } as any;

    await uploadAccessHandler(
      createUploadReq({
        token: extractLastPathSegment(url),
        contentLength: '5',
        chunks: [Buffer.from('hello')]
      }),
      makeMockRes()
    );

    expect(uploadObject).toHaveBeenCalledWith(
      expect.objectContaining({
        key: 'chat/app/user/chat/file.txt',
        contentType: 'text/plain',
        contentLength: 5,
        metadata: expect.objectContaining({
          originFilename: 'file.txt'
        })
      })
    );
  });

  it('uploads extensionless png content and fixes metadata filename', async () => {
    const pngBuffer = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64'
    );
    const url = await createS3UploadAccessUrl({
      bucketName: 'fastgpt-private',
      objectKey: 'chat/app/user/chat/image',
      expiredTime: getFutureDate(10),
      maxSize: 1024,
      uploadPolicy: {
        defaultContentType: 'application/octet-stream',
        allowedExtensions: ['.png'],
        extensionRules: [
          {
            extension: '.png',
            source: 'builtin',
            verification: 'content'
          }
        ],
        allowMissingExtension: true
      },
      fileHint: {
        filename: 'image'
      },
      metadata: {
        originFilename: encodeURIComponent('image')
      }
    });
    const uploadObject = vi.fn().mockResolvedValue(undefined);
    global.s3BucketMap = {
      'fastgpt-private': {
        client: {
          uploadObject
        }
      }
    } as any;

    await uploadAccessHandler(
      createUploadReq({
        token: extractLastPathSegment(url),
        contentLength: String(pngBuffer.length),
        chunks: [pngBuffer]
      }),
      makeMockRes()
    );

    expect(uploadObject).toHaveBeenCalledWith(
      expect.objectContaining({
        key: 'chat/app/user/chat/image',
        contentType: 'image/png',
        metadata: expect.objectContaining({
          originFilename: 'image.png'
        })
      })
    );
  });

  it('uploads declared opaque custom extension content', async () => {
    const body = Buffer.from([0, 1, 2, 3]);
    const url = await createS3UploadAccessUrl({
      bucketName: 'fastgpt-private',
      objectKey: 'chat/app/user/chat/data',
      expiredTime: getFutureDate(10),
      maxSize: 1024,
      uploadPolicy: {
        defaultContentType: 'application/octet-stream',
        allowedExtensions: ['.dat'],
        extensionRules: [
          {
            extension: '.dat',
            source: 'custom',
            verification: 'opaque'
          }
        ],
        allowMissingExtension: true,
        fallbackExtension: '.dat'
      },
      fileHint: {
        filename: 'data',
        declaredExtension: '.dat',
        source: 'remote-url'
      },
      metadata: {
        originFilename: encodeURIComponent('data')
      }
    });
    const uploadObject = vi.fn().mockResolvedValue(undefined);
    global.s3BucketMap = {
      'fastgpt-private': {
        client: {
          uploadObject
        }
      }
    } as any;

    await uploadAccessHandler(
      createUploadReq({
        token: extractLastPathSegment(url),
        contentLength: String(body.length),
        chunks: [body]
      }),
      makeMockRes()
    );

    expect(uploadObject).toHaveBeenCalledWith(
      expect.objectContaining({
        key: 'chat/app/user/chat/data',
        contentType: 'application/octet-stream',
        metadata: expect.objectContaining({
          originFilename: 'data.dat'
        })
      })
    );
  });
});
