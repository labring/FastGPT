import type { NextApiResponse } from 'next';

const CLIENT_ABORT_ERROR_CODES = new Set([
  'ABORT_ERR',
  'ERR_STREAM_PREMATURE_CLOSE',
  'ERR_STREAM_UNABLE_TO_PIPE'
]);

const getErrorCode = (error: unknown): string | undefined => {
  if (!error || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
};

const getErrorName = (error: unknown): string | undefined => {
  if (!error || typeof error !== 'object') return undefined;
  const name = (error as { name?: unknown }).name;
  return typeof name === 'string' ? name : undefined;
};

const isAbortOrPrematureCloseError = (error: unknown) => {
  const name = getErrorName(error);
  if (name === 'AbortError') return true;
  const code = getErrorCode(error);
  return code !== undefined && CLIENT_ABORT_ERROR_CODES.has(code);
};

/**
 * 监听下游响应连接关闭，用于在客户端主动断开时取消上游代理请求并区分于真实上游故障。
 *
 * 注意：当上游流主动报错导致 `pipeline` 调用 `res.destroy(err)` 时，`res` 会先置 `res.errored`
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
  } else if (typeof res.once === 'function') {
    res.once('close', markClientAborted);
  }

  return {
    signal: controller.signal,
    isClientAborted: () => clientAborted,
    isClientAbortError: (error: unknown) => clientAborted && isAbortOrPrematureCloseError(error),
    cleanup: () => {
      if (typeof res.off === 'function') {
        res.off('close', markClientAborted);
      }
    }
  };
};
