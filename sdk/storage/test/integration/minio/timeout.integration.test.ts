import { createHash } from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MinioStorageAdapter } from '../../../src/adapters/minio.adapter';

const servers = new Set<http.Server>();

const listen = async (server: http.Server): Promise<number> => {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  servers.add(server);
  return (server.address() as AddressInfo).port;
};

const closeServer = async (server: http.Server) => {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  servers.delete(server);
};

const withTimeout = async <T>(promise: Promise<T>, message: string): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), 1000);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all([...servers].map(closeServer));
});

const createStorage = (port: number) =>
  new MinioStorageAdapter({
    vendor: 'minio',
    bucket: 'test-bucket',
    endpoint: `http://127.0.0.1:${port}`,
    region: 'us-east-1',
    forcePathStyle: true,
    maxRetries: 1,
    credentials: { accessKeyId: 'access-key', secretAccessKey: 'secret-key' }
  });

describe('MinIO deletion and timeout transport integration', () => {
  it('sends Content-MD5 for the actual XML bytes and reads partial failures', async () => {
    const key = '中文/team +&.txt';
    const checksums: { header?: string | string[]; expected: string }[] = [];
    const server = http.createServer(async (request, response) => {
      const hash = createHash('md5');
      for await (const chunk of request) hash.update(chunk);
      checksums.push({ header: request.headers['content-md5'], expected: hash.digest('base64') });
      response.writeHead(200, { 'Content-Type': 'application/xml' });
      response.end(
        '<DeleteResult><Error><Key>second</Key><Code>AccessDenied</Code></Error></DeleteResult>'
      );
    });
    const storage = createStorage(await listen(server));
    try {
      const result = await storage.deleteObjectsByMultiKeys({ keys: [key, 'second'] });
      expect(checksums).toHaveLength(1);
      expect(checksums[0].header).toBe(checksums[0].expected);
      expect(result.keys).toEqual(['second']);
    } finally {
      await storage.destroy();
    }
  });

  it.each(['headers', 'body'])(
    'closes the delete socket when waiting for response %s',
    async (stage) => {
      const { promise: received, resolve: notify } = Promise.withResolvers<Socket>();
      const server = http.createServer((request, response) => {
        request.resume();
        if (stage === 'body') {
          response.writeHead(200, { 'Content-Length': '100', 'Content-Type': 'application/xml' });
          response.write('<DeleteResult>');
        }
        notify(request.socket);
      });
      const storage = createStorage(await listen(server));
      try {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const result =
          stage === 'headers'
            ? storage.deleteObject({ key: 'single' })
            : storage.deleteObjectsByMultiKeys({ keys: ['batch'] });
        const failure = expect(result).rejects.toThrow('MinIO request timeout after 60000ms');
        const socket = await received;
        await vi.advanceTimersByTimeAsync(60000);
        await failure;
        vi.useRealTimers();
        await expect.poll(() => socket.destroyed, { timeout: 1000 }).toBe(true);
      } finally {
        await storage.destroy();
      }
    }
  );

  it('closes a real download socket when the caller aborts after response headers', async () => {
    const sockets = new Set<Socket>();
    const server = http.createServer((_request, response) => {
      response.writeHead(200, {
        'Content-Length': '100',
        'Content-Type': 'application/octet-stream'
      });
      response.write('partial');
    });
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    const port = await listen(server);
    const storage = createStorage(port);
    const controller = new AbortController();
    const { body } = await storage.downloadObject({
      key: 'abort/file.bin',
      abortSignal: controller.signal
    });
    body.on('error', () => {});
    const streamClosed = new Promise<void>((resolve) => body.once('close', resolve));

    controller.abort(new Error('client aborted'));

    await streamClosed;
    expect(body.destroyed).toBe(true);
    await expect.poll(() => sockets.size, { timeout: 1000 }).toBe(0);
    await storage.destroy();
    await closeServer(server);
  });

  it('aborts a real AWS-compatible request while waiting for response headers', async () => {
    const sockets = new Set<Socket>();
    let notifyRequest: (() => void) | undefined;
    const requestReceived = new Promise<void>((resolve) => {
      notifyRequest = resolve;
    });
    const server = http.createServer(() => notifyRequest?.());
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    const port = await listen(server);
    const storage = createStorage(port);
    const controller = new AbortController();
    const downloadPromise = storage.downloadObject({
      key: 'abort/waiting-for-headers.bin',
      abortSignal: controller.signal
    });
    await withTimeout(requestReceived, 'AWS-compatible request did not reach the local server');

    controller.abort(new Error('client aborted'));

    await expect(downloadPromise).rejects.toMatchObject({ name: 'AbortError' });
    await expect.poll(() => sockets.size, { timeout: 1000 }).toBe(0);
    await storage.destroy();
    await closeServer(server);
  });
});
