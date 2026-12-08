import type { Readable } from 'node:stream';

export type LocalMediaStreamResult = {
  stream: Readable;
  contentType?: string;
  contentLength?: number;
  filename?: string;
};

export type LocalMediaStreamResolver = (params: {
  url: string;
  maxSize?: number;
  abortSignal?: AbortSignal;
}) => Promise<LocalMediaStreamResult | undefined>;

export class LocalMediaTooLargeError extends Error {
  constructor(
    readonly sizeBytes: number,
    readonly maxBytes: number
  ) {
    super(`Local media size exceeds limit. Size: ${sizeBytes}, max: ${maxBytes}`);
    this.name = 'LocalMediaTooLargeError';
  }
}

/**
 * 注册本实例受控的本地媒体流解析器（例如 S3 签名短链直读）。
 *
 * 通过依赖反转把存储实现与通用媒体下载器解耦：下载器本身不依赖 S3，
 * 由存储初始化入口（`initS3Buckets`）统一注册，避免在业务调用点层层透传。
 */
export const registerLocalMediaStreamResolver = (
  resolver: LocalMediaStreamResolver | undefined
) => {
  global.fastgptLocalMediaStreamResolver = resolver;
};

/** 调用已注册的本地媒体流解析器；未注册或未命中本地受控 URL 时返回 undefined，交由网络通道处理。 */
export const resolveLocalMediaStream = async (params: {
  url: string;
  maxSize?: number;
  abortSignal?: AbortSignal;
}): Promise<LocalMediaStreamResult | undefined> => {
  const resolver = global.fastgptLocalMediaStreamResolver;
  if (!resolver) return undefined;
  return resolver(params);
};

/**
 * 尝试通过已注册的本地媒体流解析器读取有界 Buffer。
 *
 * - 未注册解析器或未命中本地受控 URL 时返回 undefined（0 网络开销），由调用方回落 safe axios；
 * - 单个 `timeoutMs` 覆盖解析、元数据与读流全阶段；超限或超时后立即销毁流并释放连接，
 *   迟到解析返回的流也会被无错误销毁，避免无人监听的 error 事件击穿进程。
 */
export const readLocalMediaBuffer = async ({
  url,
  maxSize,
  timeoutMs,
  createTimeoutError = () => new Error(`Local media read timed out after ${timeoutMs}ms`),
  createTooLargeError = (sizeBytes: number, maxBytes: number) =>
    new LocalMediaTooLargeError(sizeBytes, maxBytes)
}: {
  url: string;
  maxSize: number;
  timeoutMs: number;
  createTimeoutError?: () => Error;
  createTooLargeError?: (sizeBytes: number, maxBytes: number) => Error;
}): Promise<{ buffer: Buffer; contentType?: string; filename?: string } | undefined> => {
  if (!global.fastgptLocalMediaStreamResolver) {
    return undefined;
  }

  const abortController = new AbortController();
  const timeoutTimer = setTimeout(() => {
    abortController.abort(createTimeoutError());
  }, timeoutMs);

  try {
    const resolvePromise = resolveLocalMediaStream({
      url,
      maxSize,
      abortSignal: abortController.signal
    });

    const localMedia = await new Promise<LocalMediaStreamResult | undefined>((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        abortController.signal.removeEventListener('abort', onAbort);
        fn();
      };
      const onAbort = () => {
        finish(() => reject(createTimeoutError()));
      };

      if (abortController.signal.aborted) {
        onAbort();
        return;
      }
      abortController.signal.addEventListener('abort', onAbort, { once: true });

      resolvePromise.then(
        (result) => {
          if (settled || abortController.signal.aborted) {
            // 截止后迟到的流无错误销毁释放，避免无人监听的 error 事件。
            result?.stream?.destroy();
            return;
          }
          finish(() => resolve(result));
        },
        (err) => {
          if (settled) return;
          finish(() =>
            reject(
              err instanceof LocalMediaTooLargeError
                ? createTooLargeError(err.sizeBytes, err.maxBytes)
                : abortController.signal.aborted
                  ? createTimeoutError()
                  : err
            )
          );
        }
      );
    });

    if (!localMedia) {
      return undefined;
    }

    const { stream, contentType, contentLength, filename } = localMedia;

    if (typeof contentLength === 'number' && contentLength > maxSize) {
      stream.destroy();
      throw createTooLargeError(contentLength, maxSize);
    }

    const chunks: Buffer[] = [];
    let totalLength = 0;

    const buffer = await new Promise<Buffer>((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        abortController.signal.removeEventListener('abort', onAbort);
        fn();
      };
      const onAbort = () => {
        stream.destroy();
        finish(() => reject(createTimeoutError()));
      };

      if (abortController.signal.aborted) {
        onAbort();
        return;
      }
      abortController.signal.addEventListener('abort', onAbort, { once: true });

      stream.on('data', (chunk: Buffer | Uint8Array | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalLength += buf.length;
        if (totalLength > maxSize) {
          stream.destroy();
          return finish(() => reject(createTooLargeError(totalLength, maxSize)));
        }
        chunks.push(buf);
      });

      stream.on('end', () => {
        if (abortController.signal.aborted) {
          return finish(() => reject(createTimeoutError()));
        }
        finish(() => resolve(Buffer.concat(chunks)));
      });

      stream.on('error', (err: Error) => {
        finish(() => reject(abortController.signal.aborted ? createTimeoutError() : err));
      });
    });

    return {
      buffer,
      contentType,
      filename
    };
  } finally {
    clearTimeout(timeoutTimer);
  }
};
