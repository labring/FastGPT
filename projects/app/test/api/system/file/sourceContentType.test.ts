import { PassThrough, Readable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import proxyDownloadHandler from '@/pages/api/system/file/download/[token]';
import legacyFileHandler from '@/pages/api/system/file/[jwt]';
import { resolveS3ProxyErrorResponse } from '@/service/common/s3/proxy';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { jwtVerifyS3DownloadToken, verifyToken } from '@fastgpt/service/common/s3/security/token';
import { getS3DatasetSource } from '@fastgpt/service/common/s3/sources/dataset';
import { getS3ChatSource } from '@fastgpt/service/common/s3/sources/chat';

vi.mock('@fastgpt/service/common/s3/security/token', () => ({
  jwtVerifyS3DownloadToken: vi.fn(),
  verifyToken: vi.fn(),
  isS3ObjectKeyTokenPayload: vi.fn()
}));

vi.mock('@fastgpt/service/common/s3/sources/dataset', () => ({
  getS3DatasetSource: vi.fn()
}));

vi.mock('@fastgpt/service/common/s3/sources/chat', () => ({
  getS3ChatSource: vi.fn()
}));

const makeMockStream = () => {
  const stream = Readable.from([Buffer.from('mock file content')]);
  vi.spyOn(stream, 'pipe');
  return stream;
};

const makeMockReq = (overrides: Record<string, unknown>) => ({
  aborted: false,
  once: vi.fn(),
  off: vi.fn(),
  ...overrides
});

const makeMockRes = () => {
  const headers: Record<string, string | number> = {};
  const res = Object.assign(new PassThrough(), {
    headers,
    statusCode: 200,
    headersSent: false,
    setHeader: vi.fn((key: string, value: string | number) => {
      headers[key] = value;
    }),
    getHeader: vi.fn((key: string) => headers[key]),
    status: vi.fn((statusCode: number) => {
      res.statusCode = statusCode;
      return res;
    }),
    json: vi.fn(() => {
      res.end();
    })
  });
  return res;
};

describe('system file response content type', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (global as any).s3BucketMap = {};
  });

  it('adds utf-8 charset for text files in proxy download mode', async () => {
    const stream = makeMockStream();
    const bucket = {
      getFileStream: vi.fn().mockResolvedValue(stream),
      getFileMetadata: vi.fn().mockResolvedValue({
        filename: 'aaa.md',
        contentType: 'text/markdown',
        contentLength: 32
      })
    };
    (global as any).s3BucketMap = {
      'fastgpt-private': bucket
    };
    vi.mocked(jwtVerifyS3DownloadToken).mockResolvedValue({
      objectKey: 'dataset/team/aaa.md',
      bucketName: 'fastgpt-private',
      type: 'download'
    });

    const req = makeMockReq({
      method: 'GET',
      url: '/api/system/file/download/token',
      headers: {},
      query: { token: 'token' }
    }) as any;
    const res = makeMockRes() as any;

    await proxyDownloadHandler(req, res);

    expect(res.headers['Content-Type']).toBe('text/markdown; charset=utf-8');
    expect(res.headers['Content-Length']).toBe(32);
    expect(stream.pipe).toHaveBeenCalledWith(res, expect.any(Object));
  });

  it('keeps binary content type unchanged in proxy download mode', async () => {
    const stream = makeMockStream();
    const bucket = {
      getFileStream: vi.fn().mockResolvedValue(stream),
      getFileMetadata: vi.fn().mockResolvedValue({
        filename: 'image.png',
        contentType: 'image/png',
        contentLength: 64
      })
    };
    (global as any).s3BucketMap = {
      'fastgpt-private': bucket
    };
    vi.mocked(jwtVerifyS3DownloadToken).mockResolvedValue({
      objectKey: 'dataset/team/image.png',
      bucketName: 'fastgpt-private',
      type: 'download'
    });

    const req = makeMockReq({
      method: 'GET',
      url: '/api/system/file/download/token',
      headers: {},
      query: { token: 'token' }
    }) as any;
    const res = makeMockRes() as any;

    await proxyDownloadHandler(req, res);

    expect(res.headers['Content-Type']).toBe('image/png');
  });

  it('maps expected proxy errors without turning them into HTTP 500', () => {
    expect(resolveS3ProxyErrorResponse(CommonErrEnum.unAuthFile)).toEqual({
      httpStatus: 403,
      publicError: CommonErrEnum.unAuthFile
    });
    expect(resolveS3ProxyErrorResponse(new Error('InvalidUploadFileType')).httpStatus).toBe(400);
    expect(resolveS3ProxyErrorResponse(new Error('EntityTooLarge')).httpStatus).toBe(413);
  });

  it('adds utf-8 charset for text files in legacy file entry', async () => {
    const stream = makeMockStream();
    const datasetSource = {
      bucketName: 'fastgpt-private',
      getFileStream: vi.fn().mockResolvedValue(stream),
      getFileMetadata: vi.fn().mockResolvedValue({
        filename: 'page.html',
        contentType: 'text/html',
        contentLength: 128
      })
    };
    (global as any).s3BucketMap = {
      'fastgpt-private': datasetSource
    };
    vi.mocked(getS3DatasetSource).mockReturnValue(datasetSource as any);
    vi.mocked(getS3ChatSource).mockReturnValue({} as any);
    vi.mocked(verifyToken).mockResolvedValue({
      objectKey: 'dataset/team/page.html'
    });

    const req = makeMockReq({ query: { jwt: 'jwt' } }) as any;
    const res = makeMockRes() as any;

    await legacyFileHandler(req, res);

    expect(res.headers['Content-Type']).toBe('text/html; charset=utf-8');
    expect(stream.pipe).toHaveBeenCalledWith(res, expect.any(Object));
  });
});
