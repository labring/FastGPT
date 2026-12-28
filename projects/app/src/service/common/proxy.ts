import type { NextApiResponse } from 'next';
import { Writable } from 'node:stream';
import { finished } from 'node:stream/promises';

const CLIENT_ABORT_ERROR_CODES = new Set([
  'ABORT_ERR',
  'ERR_STREAM_PREMATURE_CLOSE',
  'ERR_STREAM_UNABLE_TO_PIPE'
]);

const isAbortOrPrematureCloseError = (error: unknown): boolean => {
  if (typeof error !== 'object' || error === null) return false;
  if ('name' in error && error.name === 'AbortError') return true;
  if ('code' in error && typeof error.code === 'string') {
    return CLIENT_ABORT_ERROR_CODES.has(error.code);
  }
  return false;
};

/**
 * 监听下游响应连接关闭，用于在客户端主动断开时取消上游代理请求并区分于真实上游故障。
 *
 * 注意：当上游流主动报错导致下游响应被销毁时，`res` 会先置 `res.errored`
 * 再触发 `close`；因此仅在 `!res.writableFinished && !res.errored` 时视为客户端断连，且仅对
 * `AbortError` / `ERR_STREAM_PREMATURE_CLOSE` / `ERR_STREAM_UNABLE_TO_PIPE` 静默收敛，避免掩盖上游错误。
 */
export const createProxyClientAbortGuard = (res: NextApiResponse) => {
  const controller = new AbortController();
  let clientAborted = false;

  const markClientAborted = () => {
    if (res.writableFinished || res.errored) return;
    clientAborted = true;
    if (!controller.signal.aborted) {
      controller.abort();
    }
  };

  if (res.destroyed) {
    markClientAborted();
  } else {
    res.once('close', markClientAborted);
  }

  return {
    signal: controller.signal,
    isClientAborted: () => clientAborted,
    isClientAbortError: (error: unknown) => clientAborted && isAbortOrPrematureCloseError(error),
    cleanup: () => {
      res.off('close', markClientAborted);
    }
  };
};

/** 直接转发 fetch 的 Web 流，保留背压和双向中止，避免 Node pipeline 在响应上重复订阅 close。 */
export const forwardProxyBody = async (body: Response['body'], res: NextApiResponse) => {
  if (body) {
    await body.pipeTo(Writable.toWeb(res));
    return;
  }

  res.end();
  await finished(res, { cleanup: true });
};
