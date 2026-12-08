import { PassThrough, Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LocalMediaTooLargeError,
  readLocalMediaBuffer,
  registerLocalMediaStreamResolver
} from '@fastgpt/service/common/file/mediaResolver';

afterEach(() => {
  registerLocalMediaStreamResolver(undefined);
  vi.useRealTimers();
});

describe('local media stream resolver', () => {
  it('returns undefined without error when unregistered or unmatched', async () => {
    expect(
      await readLocalMediaBuffer({
        url: 'https://example.com/a.png',
        maxSize: 1024,
        timeoutMs: 1000
      })
    ).toBeUndefined();

    const resolver = vi.fn().mockResolvedValue(undefined);
    registerLocalMediaStreamResolver(resolver);

    expect(
      await readLocalMediaBuffer({
        url: 'https://example.com/a.png',
        maxSize: 1024,
        timeoutMs: 1000
      })
    ).toBeUndefined();
    expect(resolver).toHaveBeenCalledTimes(1);
  });

  it('reads stream bytes and preserves normalized metadata when matched', async () => {
    registerLocalMediaStreamResolver(async () => ({
      stream: Readable.from([Buffer.from('hello '), Buffer.from('world')]),
      contentType: 'image/avif',
      contentLength: 11,
      filename: 'photo.avif'
    }));

    const result = await readLocalMediaBuffer({
      url: '/api/system/file/d/token',
      maxSize: 1024,
      timeoutMs: 1000
    });

    expect(result).toEqual({
      buffer: Buffer.from('hello world'),
      contentType: 'image/avif',
      filename: 'photo.avif'
    });
  });

  it('enforces maxSize on declared contentLength and actual streamed bytes', async () => {
    const precheckStream = new PassThrough();
    const precheckDestroySpy = vi.spyOn(precheckStream, 'destroy');
    registerLocalMediaStreamResolver(async () => ({
      stream: precheckStream,
      contentLength: 100
    }));

    await expect(
      readLocalMediaBuffer({
        url: '/api/system/file/d/token',
        maxSize: 10,
        timeoutMs: 1000
      })
    ).rejects.toBeInstanceOf(LocalMediaTooLargeError);
    expect(precheckDestroySpy).toHaveBeenCalled();

    const actualStream = Readable.from([Buffer.from('12345')]);
    registerLocalMediaStreamResolver(async () => ({
      stream: actualStream
    }));

    await expect(
      readLocalMediaBuffer({
        url: '/api/system/file/d/token',
        maxSize: 4,
        timeoutMs: 1000
      })
    ).rejects.toBeInstanceOf(LocalMediaTooLargeError);
  });

  it('enforces timeout across slow resolver and destroys late-arriving streams without error', async () => {
    vi.useFakeTimers();
    const lateStream = new Readable({ read() {} });
    const destroySpy = vi.spyOn(lateStream, 'destroy');

    registerLocalMediaStreamResolver(
      () =>
        new Promise((resolve) => {
          setTimeout(
            () =>
              resolve({
                stream: lateStream,
                contentType: 'image/png'
              }),
            25_000
          );
        })
    );

    const pending = readLocalMediaBuffer({
      url: '/api/system/file/d/token',
      maxSize: 1024,
      timeoutMs: 10_000
    });
    const expectation = expect(pending).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(10_000);
    await expectation;

    // 迟到的流必须无错误销毁，避免无人监听的 error 事件击穿进程。
    await vi.advanceTimersByTimeAsync(15_000);
    expect(destroySpy).toHaveBeenCalledWith();
    expect(destroySpy).not.toHaveBeenCalledWith(expect.any(Error));
  });

  it('aborts stalled streams once timeoutMs expires', async () => {
    vi.useFakeTimers();
    const stalled = new Readable({ read() {} });
    const destroySpy = vi.spyOn(stalled, 'destroy');

    registerLocalMediaStreamResolver(async () => ({
      stream: stalled,
      contentType: 'image/png'
    }));

    const pending = readLocalMediaBuffer({
      url: '/api/system/file/d/token',
      maxSize: 1024,
      timeoutMs: 50
    });
    const expectation = expect(pending).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(50);
    await expectation;
    expect(destroySpy).toHaveBeenCalled();
  });
});
