import type { NextApiResponse } from 'next';
import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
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
 * 正常写完或响应本身已报错时不标记为客户端断开。即使发生断连，也只静默处理取消类错误。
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

/** Next 压缩会同时代理 write 和 drain，由 pipe 按同一层的写入结果暂停和恢复上游。 */
export const forwardProxyBody = async (body: Response['body'], res: NextApiResponse) => {
  if (!body) {
    res.end();
    await finished(res, { cleanup: true });
    return;
  }

  const source = Readable.fromWeb(body as ReadableStream<Uint8Array>);
  // pipe 不转发源流错误。先监听两端，再开始消费，任一端失败时关闭另一端。
  const done = Promise.all([finished(source, { cleanup: true }), finished(res, { cleanup: true })]);
  try {
    source.pipe(res);
    await done;
  } catch (error) {
    source.destroy();
    res.destroy();
    throw error;
  }
};
