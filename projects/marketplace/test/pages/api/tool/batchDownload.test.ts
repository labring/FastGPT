import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { apiResolver } from 'next/dist/server/api-utils/node/api-resolver';
import {
  createNextHttpContext,
  createStreamingNextHttpContext,
  extractHttpBodyBuffer
} from '@test/utils/httpFixture';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const dataMocks = vi.hoisted(() => ({
  getToolList: vi.fn()
}));

const s3Mocks = vi.hoisted(() => ({
  downloadStreamFromS3: vi.fn(),
  getPkgFallbackObjectKey: vi.fn((toolId: string) => `pkgs/${encodeURIComponent(toolId)}.pkg`)
}));

const downloadMocks = vi.hoisted(() => ({
  increaseDownloadCount: vi.fn()
}));

const loggerMocks = vi.hoisted(() => ({
  error: vi.fn()
}));

vi.mock('../../../../src/service/tool/data', () => dataMocks);
vi.mock('../../../../src/service/s3', () => s3Mocks);
vi.mock('../../../../src/service/downloadCount', () => downloadMocks);
vi.mock('../../../../src/service/logger', () => ({
  LogCategories: {
    MODULE: {
      API: 'api'
    }
  },
  getLogger: () => loggerMocks
}));

const createDeferred = <T>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

describe('/api/tool/batchDownload/[filename]', () => {
  beforeEach(() => {
    dataMocks.getToolList.mockReset();
    s3Mocks.downloadStreamFromS3.mockReset();
    s3Mocks.getPkgFallbackObjectKey.mockClear();
    downloadMocks.increaseDownloadCount.mockReset();
    loggerMocks.error.mockReset();
  });

  it('streams an uncompressed zip for comma-separated GET toolIds and counts downloads', async () => {
    dataMocks.getToolList.mockResolvedValue([
      {
        toolId: 'tool-a',
        type: 'tool',
        downloadObjectKey: 'pkgs/tool-a.pkg',
        filename: 'tool-a.pkg'
      },
      {
        toolId: 'tool-b',
        type: 'tool',
        downloadObjectKey: 'pkgs/tool-b.pkg',
        filename: 'tool-b.pkg'
      }
    ]);
    s3Mocks.downloadStreamFromS3
      .mockResolvedValueOnce(Readable.from([Buffer.from('content-a')]))
      .mockResolvedValueOnce(Readable.from([Buffer.from('content-b')]));

    const { default: handler } =
      await import('../../../../src/pages/api/tool/batchDownload/[filename]');
    const ctx = createStreamingNextHttpContext({
      method: 'GET',
      query: {
        filename: 'fastgpt-plugins.zip',
        toolIds: 'tool-a,tool-b',
        type: 'tool'
      }
    });
    await handler(ctx.req, ctx.res);

    expect(ctx.res.statusCode).toBe(200);
    expect(ctx.res.getHeader('content-type')).toBe('application/zip');
    expect(String(ctx.res.getHeader('content-disposition'))).toContain('fastgpt-plugins.zip');
    expect(ctx.res.getHeader('cache-control')).toBe('no-store, no-transform');
    expect(ctx.res.getHeader('x-accel-buffering')).toBe('no');
    expect(downloadMocks.increaseDownloadCount).toHaveBeenCalledTimes(2);
    expect(downloadMocks.increaseDownloadCount).toHaveBeenNthCalledWith(1, 'tool-a', 'tool');
    expect(downloadMocks.increaseDownloadCount).toHaveBeenNthCalledWith(2, 'tool-b', 'tool');

    const zipBuffer = extractHttpBodyBuffer(ctx.getRawResponseBuffer());
    expect(zipBuffer.readUInt32LE(0)).toBe(0x04034b50);
    // Local header compression method at offset 8 must be 0 (STORE / uncompressed)
    expect(zipBuffer.readUInt16LE(8)).toBe(0);
    expect(zipBuffer.includes(Buffer.from('tool-a.pkg'))).toBe(true);
    expect(zipBuffer.includes(Buffer.from('tool-b.pkg'))).toBe(true);
  });

  it('supports repeated query params and POST JSON bodies', async () => {
    dataMocks.getToolList.mockResolvedValue([
      {
        toolId: 'mod-a',
        type: 'moderation',
        downloadObjectKey: 'pkgs/mod-a.pkg',
        filename: 'mod-a.pkg'
      }
    ]);
    s3Mocks.downloadStreamFromS3
      .mockResolvedValueOnce(Readable.from([Buffer.from('mod-data-1')]))
      .mockResolvedValueOnce(Readable.from([Buffer.from('mod-data-2')]));

    const { default: handler } =
      await import('../../../../src/pages/api/tool/batchDownload/[filename]');

    const getCtx = createStreamingNextHttpContext({
      method: 'GET',
      query: {
        filename: 'mods.zip',
        toolIds: ['mod-a', 'mod-a'],
        type: 'moderation'
      }
    });
    await handler(getCtx.req, getCtx.res);
    expect(getCtx.res.statusCode).toBe(200);
    expect(getCtx.res.getHeader('content-type')).toBe('application/zip');

    const postCtx = createStreamingNextHttpContext({
      method: 'POST',
      query: { filename: 'mods.zip' },
      body: { toolIds: ['mod-a'], type: 'moderation' }
    });
    await handler(postCtx.req, postCtx.res);
    expect(postCtx.res.statusCode).toBe(200);
    expect(postCtx.res.getHeader('content-type')).toBe('application/zip');
    expect(downloadMocks.increaseDownloadCount).toHaveBeenCalledTimes(2);
    expect(downloadMocks.increaseDownloadCount).toHaveBeenCalledWith('mod-a', 'moderation');
  });

  it('rejects invalid filename, invalid type, and empty toolIds with 400', async () => {
    const { default: handler } =
      await import('../../../../src/pages/api/tool/batchDownload/[filename]');

    for (const query of [
      { filename: 'not-a-zip.pkg', toolIds: 'tool-a' },
      { filename: '../evil.zip', toolIds: 'tool-a' },
      { filename: 'bundle.zip', toolIds: 'tool-a', type: 'invalid' },
      { filename: 'bundle.zip', toolIds: '' }
    ]) {
      const ctx = createNextHttpContext({ method: 'GET', query });
      await handler(ctx.req, ctx.res);
      expect(ctx.res.statusCode).toBe(400);
      expect(ctx.res.getHeader('content-type')).toBeUndefined();
    }

    expect(dataMocks.getToolList).not.toHaveBeenCalled();
    expect(downloadMocks.increaseDownloadCount).not.toHaveBeenCalled();
  });

  it('returns 404 JSON without setting zip headers or counting downloads when a tool is missing', async () => {
    dataMocks.getToolList.mockResolvedValue([
      {
        toolId: 'tool-a',
        type: 'tool',
        downloadObjectKey: 'pkgs/tool-a.pkg'
      }
    ]);

    const { default: handler } =
      await import('../../../../src/pages/api/tool/batchDownload/[filename]');
    const ctx = createNextHttpContext({
      method: 'GET',
      query: { filename: 'bundle.zip', toolIds: 'tool-a,missing' }
    });
    await handler(ctx.req, ctx.res);

    expect(ctx.res.statusCode).toBe(404);
    expect(ctx.res.getHeader('content-type')).toBeUndefined();
    expect(downloadMocks.increaseDownloadCount).not.toHaveBeenCalled();
  });

  it('sanitizes 500 JSON errors when opening the first S3 stream fails and logs raw error', async () => {
    const s3Error = new Error('S3 read error: secret-bucket-key');
    dataMocks.getToolList.mockResolvedValue([
      {
        toolId: 'tool-a',
        type: 'tool',
        downloadObjectKey: 'pkgs/tool-a.pkg'
      }
    ]);
    s3Mocks.downloadStreamFromS3.mockRejectedValueOnce(s3Error);

    const { default: handler } =
      await import('../../../../src/pages/api/tool/batchDownload/[filename]');
    const ctx = createNextHttpContext({
      method: 'GET',
      query: { filename: 'bundle.zip', toolIds: 'tool-a' }
    });
    await handler(ctx.req, ctx.res);

    expect(ctx.res.statusCode).toBe(500);
    expect(ctx.res.getHeader('content-type')).toBeUndefined();
    expect(downloadMocks.increaseDownloadCount).not.toHaveBeenCalled();
    expect(ctx.res.json).toHaveBeenCalledWith({
      code: 500,
      message: 'Internal Server Error'
    });
    expect(loggerMocks.error).toHaveBeenCalledWith('Marketplace batch download failed', {
      error: s3Error
    });
  });

  it('aborts cleanly without opening S3 or counting downloads when client disconnects during entry lookup', async () => {
    const ctx = createStreamingNextHttpContext({
      method: 'GET',
      query: { filename: 'bundle.zip', toolIds: 'tool-a' }
    });
    const deferredToolList =
      createDeferred<Array<{ toolId: string; type: 'tool'; downloadObjectKey: string }>>();
    const lookupStarted = createDeferred<void>();
    dataMocks.getToolList.mockImplementationOnce(() => {
      lookupStarted.resolve();
      return deferredToolList.promise;
    });

    const { default: handler } =
      await import('../../../../src/pages/api/tool/batchDownload/[filename]');

    const handlerPromise = handler(ctx.req, ctx.res);
    await lookupStarted.promise;
    ctx.res.emit('close');
    deferredToolList.resolve([
      {
        toolId: 'tool-a',
        type: 'tool',
        downloadObjectKey: 'pkgs/tool-a.pkg'
      }
    ]);
    await handlerPromise;

    expect(s3Mocks.downloadStreamFromS3).not.toHaveBeenCalled();
    expect(downloadMocks.increaseDownloadCount).not.toHaveBeenCalled();
    expect(ctx.getRawResponseBuffer().length).toBe(0);
  });

  it('streams valid STORE zip through real Next.js apiResolver with default bodyParser for GET and POST', async () => {
    dataMocks.getToolList.mockResolvedValue([
      {
        toolId: 'tool-a',
        type: 'tool',
        downloadObjectKey: 'pkgs/tool-a.pkg',
        filename: 'tool-a.pkg'
      },
      {
        toolId: 'tool-b',
        type: 'tool',
        downloadObjectKey: 'pkgs/tool-b.pkg',
        filename: 'tool-b.pkg'
      }
    ]);
    s3Mocks.downloadStreamFromS3.mockImplementation(async (objectKey: string) =>
      Readable.from([Buffer.from(`content:${objectKey}`)])
    );

    const routeModule = await import('../../../../src/pages/api/tool/batchDownload/[filename]');
    const server = createServer((req, res) => {
      const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      const query: Record<string, string | string[]> = {
        filename: parsedUrl.pathname.split('/').pop() ?? ''
      };
      parsedUrl.searchParams.forEach((value, key) => {
        const existing = query[key];
        query[key] =
          existing === undefined
            ? value
            : Array.isArray(existing)
              ? [...existing, value]
              : [existing, value];
      });

      void apiResolver(
        req,
        res,
        query,
        routeModule,
        { previewModeId: '', previewModeEncryptionKey: '', previewModeSigningKey: '', dev: false },
        true
      ).catch(() => {
        if (!res.headersSent) {
          res.statusCode = 500;
        }
        res.end();
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });

    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('HTTP fixture failed to bind');
      const baseUrl = `http://127.0.0.1:${address.port}`;

      const getRes = await fetch(
        `${baseUrl}/api/tool/batchDownload/fastgpt-plugins.zip?toolIds=tool-a,tool-b&type=tool`
      );
      expect(getRes.status).toBe(200);
      expect(getRes.headers.get('content-type')).toBe('application/zip');
      const getBuf = Buffer.from(await getRes.arrayBuffer());
      expect(getBuf.readUInt32LE(0)).toBe(0x04034b50);
      expect(getBuf.readUInt16LE(8)).toBe(0);
      expect(getBuf.includes(Buffer.from('tool-a.pkg'))).toBe(true);
      expect(getBuf.includes(Buffer.from('tool-b.pkg'))).toBe(true);

      const postRes = await fetch(`${baseUrl}/api/tool/batchDownload/fastgpt-plugins.zip`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toolIds: ['tool-a', 'tool-b'], type: 'tool' })
      });
      expect(postRes.status).toBe(200);
      expect(postRes.headers.get('content-type')).toBe('application/zip');
      const postBuf = Buffer.from(await postRes.arrayBuffer());
      expect(postBuf.readUInt32LE(0)).toBe(0x04034b50);
      expect(postBuf.readUInt16LE(8)).toBe(0);
      expect(postBuf.includes(Buffer.from('tool-a.pkg'))).toBe(true);
      expect(postBuf.includes(Buffer.from('tool-b.pkg'))).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('aborts cleanly through real Next.js apiResolver when HTTP client disconnects during entry lookup', async () => {
    const deferredToolList =
      createDeferred<Array<{ toolId: string; type: 'tool'; downloadObjectKey: string }>>();
    const lookupStarted = createDeferred<void>();
    const responseClosed = createDeferred<void>();
    const handlerSettled = createDeferred<void>();
    dataMocks.getToolList.mockImplementationOnce(() => {
      lookupStarted.resolve();
      return deferredToolList.promise;
    });

    const routeModule = await import('../../../../src/pages/api/tool/batchDownload/[filename]');
    const server = createServer((req, res) => {
      res.once('close', () => responseClosed.resolve());
      void apiResolver(
        req,
        res,
        { filename: 'bundle.zip', toolIds: 'tool-a', type: 'tool' },
        routeModule,
        { previewModeId: '', previewModeEncryptionKey: '', previewModeSigningKey: '', dev: false },
        true
      ).finally(() => handlerSettled.resolve());
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });

    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('HTTP fixture failed to bind');
      const controller = new AbortController();
      const requestPromise = fetch(
        `http://127.0.0.1:${address.port}/api/tool/batchDownload/bundle.zip?toolIds=tool-a&type=tool`,
        { signal: controller.signal }
      ).catch(() => undefined);

      await lookupStarted.promise;
      controller.abort();
      await requestPromise;
      await responseClosed.promise;
      deferredToolList.resolve([
        { toolId: 'tool-a', type: 'tool', downloadObjectKey: 'pkgs/tool-a.pkg' }
      ]);
      await handlerSettled.promise;

      expect(s3Mocks.downloadStreamFromS3).not.toHaveBeenCalled();
      expect(downloadMocks.increaseDownloadCount).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('guards prefetched S3 stream when client disconnects during increaseDownloadCount without unhandled error', async () => {
    const uncaughtErrors: unknown[] = [];
    const onUncaught = (error: unknown) => uncaughtErrors.push(error);
    process.on('uncaughtException', onUncaught);

    try {
      dataMocks.getToolList.mockResolvedValue([
        {
          toolId: 'tool-a',
          type: 'tool',
          downloadObjectKey: 'pkgs/tool-a.pkg',
          filename: 'tool-a.pkg'
        },
        {
          toolId: 'tool-b',
          type: 'tool',
          downloadObjectKey: 'pkgs/tool-b.pkg',
          filename: 'tool-b.pkg'
        }
      ]);

      let activeStream!: Readable;
      s3Mocks.downloadStreamFromS3.mockImplementationOnce(
        async (_objectKey: string, abortSignal?: AbortSignal) => {
          activeStream = new Readable({ read() {} });
          abortSignal?.addEventListener(
            'abort',
            () => {
              activeStream.destroy(
                abortSignal.reason instanceof Error
                  ? abortSignal.reason
                  : new Error('aborted stream')
              );
            },
            { once: true }
          );
          return activeStream;
        }
      );

      const countStarted = createDeferred<void>();
      const releaseCount = createDeferred<void>();
      downloadMocks.increaseDownloadCount.mockImplementationOnce(() => {
        countStarted.resolve();
        return releaseCount.promise;
      });

      const ctx = createStreamingNextHttpContext({
        method: 'GET',
        query: { filename: 'bundle.zip', toolIds: 'tool-a,tool-b', type: 'tool' }
      });
      const { default: handler } =
        await import('../../../../src/pages/api/tool/batchDownload/[filename]');

      const handlerPromise = handler(ctx.req, ctx.res);
      await countStarted.promise;
      ctx.res.emit('close');
      await new Promise((resolve) => setImmediate(resolve));
      releaseCount.resolve();
      await handlerPromise;

      expect(uncaughtErrors).toEqual([]);
      expect(activeStream.destroyed).toBe(true);
      expect(downloadMocks.increaseDownloadCount).toHaveBeenCalledTimes(1);
      expect(ctx.res.json).not.toHaveBeenCalled();
      expect(ctx.getRawResponseBuffer().length).toBe(0);
    } finally {
      process.off('uncaughtException', onUncaught);
    }
  });

  it('sanitizes 500 JSON response when prefetched S3 stream errors during increaseDownloadCount', async () => {
    const uncaughtErrors: unknown[] = [];
    const onUncaught = (error: unknown) => uncaughtErrors.push(error);
    process.on('uncaughtException', onUncaught);

    try {
      const upstreamError = new Error('S3 reset: secret-object-path');
      dataMocks.getToolList.mockResolvedValue([
        {
          toolId: 'tool-a',
          type: 'tool',
          downloadObjectKey: 'pkgs/tool-a.pkg',
          filename: 'tool-a.pkg'
        }
      ]);

      const failingStream = new Readable({ read() {} });
      s3Mocks.downloadStreamFromS3.mockResolvedValueOnce(failingStream);

      const countStarted = createDeferred<void>();
      const releaseCount = createDeferred<void>();
      downloadMocks.increaseDownloadCount.mockImplementationOnce(() => {
        countStarted.resolve();
        return releaseCount.promise;
      });

      const ctx = createNextHttpContext({
        method: 'GET',
        query: { filename: 'bundle.zip', toolIds: 'tool-a', type: 'tool' }
      });
      const { default: handler } =
        await import('../../../../src/pages/api/tool/batchDownload/[filename]');

      const handlerPromise = handler(ctx.req, ctx.res);
      await countStarted.promise;
      failingStream.destroy(upstreamError);
      await new Promise((resolve) => setImmediate(resolve));
      releaseCount.resolve();
      await handlerPromise;

      expect(uncaughtErrors).toEqual([]);
      expect(ctx.res.statusCode).toBe(500);
      expect(ctx.res.getHeader('content-type')).toBeUndefined();
      expect(ctx.res.json).toHaveBeenCalledWith({
        code: 500,
        message: 'Internal Server Error'
      });
      expect(loggerMocks.error).toHaveBeenCalledWith('Marketplace batch download failed', {
        error: upstreamError
      });
    } finally {
      process.off('uncaughtException', onUncaught);
    }
  });
});
