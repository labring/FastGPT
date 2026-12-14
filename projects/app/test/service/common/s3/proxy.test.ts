import { EventEmitter } from 'node:events';
import { PassThrough, Readable, Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import {
  handleS3ProxyDownload,
  handleS3RedirectDownload,
  handleS3ProxyUpload,
  handleS3ProxyUploadPart,
  handleS3ProxyRouteError,
  resolveS3ProxyErrorResponse
} from '@/service/common/s3/proxy';

const createRequest = (method = 'GET', headers: Record<string, string> = {}) =>
  Object.assign(new EventEmitter(), {
    method,
    headers,
    aborted: false
  }) as any;

const createResponse = () => {
  const headers: Record<string, string | number> = {};
  const chunks: Buffer[] = [];
  const res = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      callback();
    }
  }) as Writable & {
    headers: typeof headers;
    chunks: Buffer[];
    statusCode: number;
    headersSent: boolean;
    setHeader: (key: string, value: string | number) => void;
    status: (statusCode: number) => typeof res;
  };

  Object.assign(res, {
    headers,
    chunks,
    statusCode: 200,
    headersSent: false,
    setHeader(key: string, value: string | number) {
      headers[key] = value;
    },
    status(statusCode: number) {
      res.statusCode = statusCode;
      return res;
    }
  });

  return res;
};

const payload = {
  bucketName: 'fastgpt-private',
  objectKey: 'dataset/team/image.png',
  filename: 'image.png'
};

const originalSitePublicUrl = getTestInstanceConfig().site.publicUrl;
const originalStorageFileDomain = getTestInstanceConfig().storage.fileDomain;

const resetDomainConfig = () => {
  getTestInstanceConfig().site.publicUrl = originalSitePublicUrl;
  getTestInstanceConfig().storage.fileDomain = originalStorageFileDomain;
};

describe('handleS3RedirectDownload', () => {
  beforeEach(() => {
    resetDomainConfig();
    getTestInstanceConfig().site.publicUrl = 'https://app.example.com';
    getTestInstanceConfig().storage.fileDomain = '';
  });

  afterEach(() => {
    resetDomainConfig();
  });

  it.each(['GET', 'HEAD'])(
    'forces attachment for active documents on same-origin for %s in redirect mode',
    async (method) => {
      const req = createRequest(method, { host: 'app.example.com' });
      const res = createResponse();
      const generatePresignedGetUrl = vi.fn();
      global.s3BucketMap = {
        'fastgpt-private': {
          getFileMetadata: vi.fn().mockResolvedValue({
            filename: 'misleading.png',
            contentType: 'text/html'
          }),
          getFileStream: vi.fn().mockResolvedValue(Readable.from(['<script>test()</script>'])),
          externalClient: { generatePresignedGetUrl }
        }
      } as any;

      await handleS3RedirectDownload({
        req,
        res: res as any,
        payload,
        expiresAt: new Date(Date.now() + 60_000)
      });

      expect(generatePresignedGetUrl).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(200);
      expect(res.headers['Content-Disposition']).toMatch(/^attachment;/);
      expect(res.headers['Content-Security-Policy']).toContain('sandbox allow-scripts');
    }
  );

  it('keeps active documents inline with sandbox headers when hitting an independent fileDomain', async () => {
    getTestInstanceConfig().storage.fileDomain = 'https://files.example.com';
    const req = createRequest('GET', { host: 'files.example.com' });
    const res = createResponse();
    const generatePresignedGetUrl = vi.fn();
    global.s3BucketMap = {
      'fastgpt-private': {
        getFileMetadata: vi.fn().mockResolvedValue({
          filename: 'report.html',
          contentType: 'text/html'
        }),
        getFileStream: vi.fn().mockResolvedValue(Readable.from(['<script>test()</script>'])),
        externalClient: { generatePresignedGetUrl }
      }
    } as any;

    await handleS3RedirectDownload({
      req,
      res: res as any,
      payload,
      expiresAt: new Date(Date.now() + 60_000)
    });

    expect(generatePresignedGetUrl).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
    expect(res.headers['Content-Disposition']).toMatch(/^inline;/);
    expect(res.headers['Content-Security-Policy']).toContain('sandbox allow-scripts');
  });
});

describe('handleS3ProxyDownload', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    global.s3BucketMap = {} as any;
    resetDomainConfig();
    getTestInstanceConfig().site.publicUrl = 'https://app.example.com';
    getTestInstanceConfig().storage.fileDomain = '';
  });

  afterEach(() => {
    resetDomainConfig();
  });

  it.each(['GET', 'HEAD'])(
    'forces attachment with defense-in-depth headers for same-origin active HTML on %s, including misleading filenames',
    async (method) => {
      const req = createRequest(method, { host: 'app.example.com' });
      const res = createResponse();
      global.s3BucketMap = {
        'fastgpt-private': {
          getFileStream: vi.fn().mockResolvedValue(Readable.from(['<script>test()</script>'])),
          getFileMetadata: vi.fn().mockResolvedValue({
            filename: 'preview.png',
            contentType: 'text/html'
          })
        }
      } as any;

      await handleS3ProxyDownload({ req, res: res as any, payload });

      expect(res.headers['Content-Disposition']).toMatch(/^attachment;/);
      expect(res.headers['Content-Security-Policy']).toContain('sandbox allow-scripts');
      expect(res.headers['Content-Security-Policy']).not.toContain('allow-same-origin');
      expect(res.headers['Cross-Origin-Opener-Policy']).toBe('same-origin');
      expect(res.headers['Cache-Control']).toBe('private, no-store');
      expect(res.headers['Referrer-Policy']).toBe('no-referrer');
    }
  );

  it.each(['GET', 'HEAD'])(
    'keeps HTML inline with browser isolation on independent fileDomain for %s',
    async (method) => {
      getTestInstanceConfig().storage.fileDomain = 'https://files.example.com';
      const req = createRequest(method, { host: 'files.example.com' });
      const res = createResponse();
      global.s3BucketMap = {
        'fastgpt-private': {
          getFileStream: vi.fn().mockResolvedValue(Readable.from(['<script>test()</script>'])),
          getFileMetadata: vi.fn().mockResolvedValue({
            filename: 'preview.png',
            contentType: 'text/html'
          })
        }
      } as any;

      await handleS3ProxyDownload({ req, res: res as any, payload });

      expect(res.headers['Content-Disposition']).toMatch(/^inline;/);
      expect(res.headers['Content-Security-Policy']).toContain('sandbox allow-scripts');
      expect(res.headers['Content-Security-Policy']).not.toContain('allow-same-origin');
      expect(res.headers['Cross-Origin-Opener-Policy']).toBe('same-origin');
      expect(res.headers['Cache-Control']).toBe('private, no-store');
      expect(res.headers['Referrer-Policy']).toBe('no-referrer');
    }
  );

  it('streams the complete object and removes request lifecycle listeners', async () => {
    const req = createRequest();
    const res = createResponse();
    const getFileStream = vi.fn().mockResolvedValue(Readable.from([Buffer.from('image-data')]));
    global.s3BucketMap = {
      'fastgpt-private': {
        getFileStream,
        getFileMetadata: vi.fn().mockResolvedValue({
          filename: 'image.png',
          contentType: 'image/png',
          contentLength: 10
        })
      }
    } as any;

    await handleS3ProxyDownload({ req, res: res as any, payload });

    expect(Buffer.concat(res.chunks).toString()).toBe('image-data');
    expect(res.headers['Content-Type']).toBe('image/png');
    expect(getFileStream).toHaveBeenCalledWith(
      payload.objectKey,
      expect.objectContaining({ abortSignal: expect.any(AbortSignal) })
    );
    expect(req.listenerCount('aborted')).toBe(0);
  });

  it('serves HEAD from metadata without creating an object stream', async () => {
    const req = createRequest('HEAD');
    const res = createResponse();
    const getFileStream = vi.fn();
    global.s3BucketMap = {
      'fastgpt-private': {
        getFileStream,
        getFileMetadata: vi.fn().mockResolvedValue({
          filename: 'image.png',
          contentType: 'image/png',
          contentLength: 10
        })
      }
    } as any;

    await handleS3ProxyDownload({ req, res: res as any, payload });

    expect(res.statusCode).toBe(200);
    expect(res.writableEnded).toBe(true);
    expect(getFileStream).not.toHaveBeenCalled();
  });

  it('decodes an encoded object-key filename when metadata is unavailable', async () => {
    const req = createRequest();
    const res = createResponse();
    global.s3BucketMap = {
      'fastgpt-private': {
        getFileStream: vi.fn().mockResolvedValue(Readable.from([Buffer.from('image-data')])),
        getFileMetadata: vi.fn().mockResolvedValue(undefined)
      }
    } as any;

    await handleS3ProxyDownload({
      req,
      res: res as any,
      payload: {
        bucketName: 'fastgpt-private',
        objectKey: 'dataset/team/%E6%96%87%E6%A1%A3.png'
      }
    });

    expect(res.headers['Content-Disposition']).toContain("filename*=UTF-8''%E6%96%87%E6%A1%A3.png");
  });

  it('aborts an S3 request when the client disconnects before the stream is ready', async () => {
    const req = createRequest();
    const res = createResponse();
    let downloadSignal: AbortSignal | undefined;
    const getFileStream = vi.fn((_key, options) => {
      downloadSignal = options.abortSignal;
      return new Promise((_, reject) => {
        options.abortSignal.addEventListener('abort', () => reject(options.abortSignal.reason), {
          once: true
        });
      });
    });
    global.s3BucketMap = {
      'fastgpt-private': {
        getFileStream,
        getFileMetadata: vi.fn().mockResolvedValue({ contentType: 'image/png' })
      }
    } as any;

    const downloadPromise = handleS3ProxyDownload({ req, res: res as any, payload });
    await vi.waitFor(() => expect(downloadSignal).toBeDefined());
    req.aborted = true;
    req.emit('aborted');
    await downloadPromise;

    expect(downloadSignal?.aborted).toBe(true);
    expect(req.listenerCount('aborted')).toBe(0);
  });

  it('destroys the upstream stream when the downstream response closes early', async () => {
    const req = createRequest();
    const res = createResponse();
    const source = new PassThrough();
    let downloadSignal: AbortSignal | undefined;
    global.s3BucketMap = {
      'fastgpt-private': {
        getFileStream: vi.fn(async (_key, options) => {
          downloadSignal = options.abortSignal;
          return source;
        }),
        getFileMetadata: vi.fn().mockResolvedValue({ contentType: 'image/png' })
      }
    } as any;

    const downloadPromise = handleS3ProxyDownload({ req, res: res as any, payload });
    await vi.waitFor(() => expect(downloadSignal).toBeDefined());
    res.destroy();
    await downloadPromise;

    expect(downloadSignal?.aborted).toBe(true);
    expect(source.destroyed).toBe(true);
  });

  it('aborts and destroys an opened stream when metadata loading fails', async () => {
    const req = createRequest();
    const res = createResponse();
    const source = new PassThrough();
    let downloadSignal: AbortSignal | undefined;
    global.s3BucketMap = {
      'fastgpt-private': {
        getFileStream: vi.fn(async (_key, options) => {
          downloadSignal = options.abortSignal;
          return source;
        }),
        getFileMetadata: vi.fn().mockRejectedValue(new Error('metadata failed'))
      }
    } as any;

    await expect(handleS3ProxyDownload({ req, res: res as any, payload })).rejects.toThrow(
      'metadata failed'
    );

    expect(downloadSignal?.aborted).toBe(true);
    expect(source.destroyed).toBe(true);
    expect(req.listenerCount('aborted')).toBe(0);
  });
});

describe('handleS3ProxyUploadPart', () => {
  it('closes the storage stream without injecting an error when the client aborts', async () => {
    const req = new PassThrough() as any;
    const res = createResponse();
    Object.assign(req, {
      headers: { 'content-length': '4' },
      aborted: false,
      complete: false
    });

    let uploadStream: Readable | undefined;
    const uploadMultipartPart = vi.fn(async ({ body }: { body: Readable }) => {
      uploadStream = body;
      return { etag: 'etag-2' };
    });
    const uploadStreamError = vi.fn();
    global.s3BucketMap = {
      'fastgpt-private': {
        uploadMultipartPart
      }
    } as any;

    const uploadPromise = handleS3ProxyUploadPart({
      req,
      res: res as any,
      token: 'multipart-token',
      partNumber: 2,
      payload: {
        bucketName: 'fastgpt-private',
        objectKey: 'dataset/team/file.bin',
        maxSize: 1024,
        uploadPolicy: {
          defaultContentType: 'application/octet-stream'
        },
        multipart: {
          uploadId: 'upload-1',
          partSize: 4,
          totalSize: 8,
          status: 'active'
        }
      }
    });

    await vi.waitFor(() => expect(uploadMultipartPart).toHaveBeenCalled());
    uploadStream?.once('error', uploadStreamError);
    req.emit('close');
    req.destroy();

    await expect(uploadPromise).rejects.toBeTruthy();
    expect(uploadStream?.destroyed).toBe(true);
    expect(uploadStreamError).not.toHaveBeenCalled();
  });
  it('aborts the provider upload when the response closes after the body is complete', async () => {
    const req = new PassThrough() as any;
    const res = createResponse();
    Object.assign(req, {
      headers: { 'content-length': '4' },
      aborted: false,
      complete: false
    });

    let uploadSignal: AbortSignal | undefined;
    const uploadMultipartPart = vi.fn(async ({ abortSignal }: { abortSignal: AbortSignal }) => {
      uploadSignal = abortSignal;
      return new Promise<never>((_resolve, reject) => {
        abortSignal.addEventListener('abort', () => reject(abortSignal.reason), {
          once: true
        });
      });
    });
    global.s3BucketMap = {
      'fastgpt-private': {
        uploadMultipartPart
      }
    } as any;

    const uploadPromise = handleS3ProxyUploadPart({
      req,
      res: res as any,
      token: 'multipart-token',
      partNumber: 2,
      payload: {
        bucketName: 'fastgpt-private',
        objectKey: 'dataset/team/file.bin',
        maxSize: 1024,
        uploadPolicy: {
          defaultContentType: 'application/octet-stream'
        },
        multipart: {
          uploadId: 'upload-1',
          partSize: 4,
          totalSize: 8,
          status: 'active'
        }
      }
    });

    await vi.waitFor(() => expect(uploadMultipartPart).toHaveBeenCalled());
    req.complete = true;
    req.end(Buffer.from('data'));
    res.emit('close');

    await expect(uploadPromise).rejects.toBeTruthy();
    expect(uploadSignal?.aborted).toBe(true);
  });

  it('maps a completing session to a retryable conflict', () => {
    const error = new Error('Multipart upload session is completing');

    expect(resolveS3ProxyErrorResponse(error)).toEqual({
      httpStatus: 409,
      publicError: error
    });
  });

  it.each(['Multipart upload request aborted', 'Upload request aborted'])(
    'does not write a response for an aborted upload (%s)',
    (message) => {
      const res = {
        destroyed: false,
        closed: false,
        writableEnded: false,
        headersSent: false,
        status: vi.fn(),
        json: vi.fn(),
        end: vi.fn(),
        destroy: vi.fn()
      };

      expect(
        handleS3ProxyRouteError({
          res: res as any,
          error: new Error(message)
        })
      ).toBeUndefined();
      expect(res.destroy).toHaveBeenCalledTimes(1);
      expect(res.status).not.toHaveBeenCalled();
      expect(res.json).not.toHaveBeenCalled();
      expect(res.end).not.toHaveBeenCalled();
    }
  );

  it('does not write errors after the response has closed', () => {
    const res = {
      destroyed: true,
      closed: true,
      headersSent: false,
      status: vi.fn(),
      json: vi.fn(),
      end: vi.fn()
    };

    expect(
      handleS3ProxyRouteError({
        res: res as any,
        error: new Error('provider request failed')
      })
    ).toBeUndefined();
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
    expect(res.end).not.toHaveBeenCalled();
  });
});

describe('handleS3ProxyUpload', () => {
  it('stores the original filename as the real Content-Disposition header', async () => {
    const req = new PassThrough() as any;
    Object.assign(req, {
      headers: { 'content-length': '5' },
      aborted: false
    });
    const res = createResponse() as any;
    const uploadObject = vi.fn().mockResolvedValue({});
    global.s3BucketMap = {
      'fastgpt-private': {
        client: { uploadObject }
      }
    } as any;

    const uploadPromise = handleS3ProxyUpload({
      req,
      res,
      payload: {
        bucketName: 'fastgpt-private',
        objectKey: 'dataset/team/%E6%96%87%E6%A1%A3.txt',
        maxSize: 1024,
        uploadPolicy: {
          defaultContentType: 'text/plain',
          allowedExtensions: ['.txt'],
          allowedMimeTypes: ['text/plain'],
          extensionRules: [{ extension: '.txt', source: 'builtin', verification: 'text' }],
          fallbackExtension: '.txt',
          allowMissingExtension: false
        },
        fileHint: {
          filename: '文档.txt',
          contentType: 'text/plain',
          source: 'local-file'
        },
        metadata: {
          originFilename: encodeURIComponent('文档.txt')
        }
      }
    });

    req.end(Buffer.from('hello'));
    await uploadPromise;

    expect(uploadObject).toHaveBeenCalledWith(
      expect.objectContaining({
        contentDisposition: expect.stringContaining("filename*=UTF-8''%E6%96%87%E6%A1%A3.txt")
      })
    );
  });

  it('settles the upload and destroys the guard stream when the client disconnects', async () => {
    const req = new PassThrough() as any;
    Object.assign(req, {
      headers: { 'content-length': '100' },
      aborted: false
    });
    const res = createResponse() as any;
    const uploadObject = vi.fn();
    global.s3BucketMap = {
      'fastgpt-private': {
        client: { uploadObject }
      }
    } as any;

    const uploadPromise = handleS3ProxyUpload({
      req,
      res,
      payload: {
        bucketName: 'fastgpt-private',
        objectKey: 'dataset/team/file.txt',
        maxSize: 1024,
        uploadPolicy: {
          defaultContentType: 'text/plain'
        },
        fileHint: {
          filename: 'file.txt',
          contentType: 'text/plain',
          source: 'local-file'
        }
      }
    });

    req.write(Buffer.from('partial'));
    await vi.waitFor(() => expect(req.listenerCount('close')).toBeGreaterThan(0));
    req.destroy();

    await expect(uploadPromise).rejects.toThrow('Upload request aborted');
    expect(uploadObject).not.toHaveBeenCalled();
    expect(req.listenerCount('aborted')).toBe(0);
    expect(req.listenerCount('close')).toBe(0);
  });

  it('aborts an in-flight storage upload when the client disconnects after validation', async () => {
    const req = new PassThrough() as any;
    Object.assign(req, {
      headers: { 'content-length': String(8192) },
      aborted: false
    });
    const res = createResponse() as any;
    let uploadSignal: AbortSignal | undefined;
    let markUploadStarted!: () => void;
    const uploadStarted = new Promise<void>((resolve) => {
      markUploadStarted = resolve;
    });
    const uploadObject = vi.fn(
      ({ abortSignal }: { abortSignal: AbortSignal }) =>
        new Promise<never>((_resolve, reject) => {
          uploadSignal = abortSignal;
          markUploadStarted();
          abortSignal.addEventListener('abort', () => reject(abortSignal.reason), { once: true });
        })
    );
    global.s3BucketMap = {
      'fastgpt-private': {
        client: { uploadObject }
      }
    } as any;

    const uploadPromise = handleS3ProxyUpload({
      req,
      res,
      payload: {
        bucketName: 'fastgpt-private',
        objectKey: 'dataset/team/file.txt',
        maxSize: 1024 * 1024,
        uploadPolicy: {
          defaultContentType: 'text/plain'
        },
        fileHint: {
          filename: 'file.txt',
          contentType: 'text/plain',
          source: 'local-file'
        }
      }
    });

    req.write(Buffer.alloc(8192, 'a'));
    await uploadStarted;
    req.destroy();

    await expect(uploadPromise).rejects.toThrow('Upload request aborted');
    expect(uploadSignal?.aborted).toBe(true);
  });

  it('aborts an in-flight storage upload when the client disconnects after request body ends', async () => {
    const req = new PassThrough() as any;
    Object.assign(req, {
      headers: { 'content-length': '5' },
      aborted: false
    });
    const res = createResponse() as any;
    let uploadSignal: AbortSignal | undefined;
    let markUploadStarted!: () => void;
    const uploadStarted = new Promise<void>((resolve) => {
      markUploadStarted = resolve;
    });
    const uploadObject = vi.fn(
      ({ abortSignal }: { abortSignal: AbortSignal }) =>
        new Promise<never>((_resolve, reject) => {
          uploadSignal = abortSignal;
          markUploadStarted();
          abortSignal.addEventListener('abort', () => reject(abortSignal.reason), { once: true });
        })
    );
    global.s3BucketMap = {
      'fastgpt-private': {
        client: { uploadObject }
      }
    } as any;

    const uploadPromise = handleS3ProxyUpload({
      req,
      res,
      payload: {
        bucketName: 'fastgpt-private',
        objectKey: 'dataset/team/small.txt',
        maxSize: 1024,
        uploadPolicy: {
          defaultContentType: 'text/plain'
        },
        fileHint: {
          filename: 'small.txt',
          contentType: 'text/plain',
          source: 'local-file'
        }
      }
    });

    req.end(Buffer.from('hello'));
    await uploadStarted;
    expect(req.readableEnded).toBe(true);
    res.destroy();

    await expect(uploadPromise).rejects.toThrow('Upload request aborted');
    expect(uploadSignal?.aborted).toBe(true);
    expect(res.listenerCount('close')).toBe(0);
  });
});

describe('handleS3ProxyDownload missing object vs bucket errors', () => {
  it.each(['GET', 'HEAD'] as const)(
    'maps NoSuchKey to CommonErrEnum.fileNotFound (HTTP 404) through real S3BaseBucket for %s',
    async (method) => {
      const { S3BaseBucket } = await vi.importActual<
        typeof import('@fastgpt/service/common/s3/buckets/base')
      >('@fastgpt/service/common/s3/buckets/base');
      const req = createRequest(method);
      const res = createResponse();
      const noSuchKeyError = Object.assign(new Error('The specified key does not exist.'), {
        name: 'NoSuchKey',
        $metadata: { httpStatusCode: 404 }
      });
      const bucket = new S3BaseBucket(
        {
          bucketName: 'fastgpt-private',
          downloadObject: vi.fn().mockRejectedValue(noSuchKeyError),
          getObjectMetadata: vi.fn().mockRejectedValue(noSuchKeyError)
        } as any,
        undefined
      );

      global.s3BucketMap = { 'fastgpt-private': bucket as any };

      await expect(
        handleS3ProxyDownload({
          req,
          res: res as any,
          payload
        })
      ).rejects.toBe(CommonErrEnum.fileNotFound);
      expect(resolveS3ProxyErrorResponse(CommonErrEnum.fileNotFound)).toEqual({
        httpStatus: 404,
        publicError: CommonErrEnum.fileNotFound
      });
    }
  );

  it.each(['GET', 'HEAD'] as const)(
    'keeps NoSuchBucket as an HTTP 500 server error through real S3BaseBucket for %s',
    async (method) => {
      const { S3BaseBucket } = await vi.importActual<
        typeof import('@fastgpt/service/common/s3/buckets/base')
      >('@fastgpt/service/common/s3/buckets/base');
      const req = createRequest(method);
      const res = createResponse();
      const noSuchBucketError = Object.assign(new Error('The specified bucket does not exist.'), {
        name: 'NoSuchBucket',
        code: 'NoSuchBucket',
        $metadata: { httpStatusCode: 404 }
      });
      const bucket = new S3BaseBucket(
        {
          bucketName: 'fastgpt-private',
          downloadObject: vi.fn().mockRejectedValue(noSuchBucketError),
          getObjectMetadata: vi.fn().mockRejectedValue(noSuchBucketError)
        } as any,
        undefined
      );

      global.s3BucketMap = { 'fastgpt-private': bucket as any };

      await expect(
        handleS3ProxyDownload({
          req,
          res: res as any,
          payload
        })
      ).rejects.toBe(noSuchBucketError);
      expect(resolveS3ProxyErrorResponse(noSuchBucketError)).toEqual({
        httpStatus: 500,
        publicError: noSuchBucketError
      });
    }
  );
});
