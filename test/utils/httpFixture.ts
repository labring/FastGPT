import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import type { NextApiRequest, NextApiResponse } from '@fastgpt/next/type';
import { onTestFinished, vi } from 'vitest';

/**
 * 构造真实 Node HTTP 载体上的类型化 NextApiRequest / NextApiResponse 测试夹具。
 * 统一封装 Next 响应方法与 Socket 生命周期释放，供主仓与 Pro 各 API 路由单测复用，避免局部对象强转与重复样板。
 */
export const createNextHttpContext = ({
  method = 'POST',
  url = '/',
  body,
  query = {},
  headers = {}
}: {
  method?: string;
  url?: string;
  body?: unknown;
  query?: NextApiRequest['query'];
  headers?: NextApiRequest['headers'];
} = {}): { req: NextApiRequest; res: NextApiResponse } => {
  const socket = new Socket();
  const req: NextApiRequest = Object.assign(new IncomingMessage(socket), {
    method,
    url,
    headers,
    cookies: {},
    env: {},
    body,
    query
  });

  function redirect(targetUrl: string): NextApiResponse;
  function redirect(status: number, targetUrl: string): NextApiResponse;
  function redirect(): NextApiResponse {
    return res;
  }

  const res: NextApiResponse = Object.assign(new ServerResponse(req), {
    send: vi.fn(() => undefined),
    json: vi.fn(() => undefined),
    status(statusCode: number) {
      res.statusCode = statusCode;
      return res;
    },
    redirect,
    setDraftMode: () => res,
    setPreviewData: () => res,
    clearPreviewData: () => res,
    revalidate: async () => undefined
  });

  onTestFinished(() => {
    res.destroy();
    socket.destroy();
  });

  return { req, res };
};

class MemoryResponseSocket extends Socket {
  readonly chunks: Buffer[] = [];

  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void
  ) {
    this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    callback();
  }

  override _writev(
    chunks: Array<{ chunk: Buffer | string; encoding: BufferEncoding }>,
    callback: (error?: Error | null) => void
  ) {
    for (const { chunk } of chunks) {
      this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    callback();
  }
}

/**
 * 构造绑定内存 Socket 的流式 HTTP 测试上下文，供需要 `pipeline(stream, res)` 完成并读回响应字节的路由单测复用。
 */
export const createStreamingNextHttpContext = (
  options: Parameters<typeof createNextHttpContext>[0] = {}
) => {
  const ctx = createNextHttpContext(options);
  const sink = new MemoryResponseSocket();
  ctx.res.assignSocket(sink);
  // 每个夹具只处理一次请求。让 Socket 按原生流程发出 close，供 finished(res) 和断连监听收尾。
  ctx.res.once('finish', () => sink.destroy());
  onTestFinished(() => {
    sink.destroy();
  });

  return {
    ...ctx,
    getRawResponseBuffer: () => Buffer.concat(sink.chunks),
    getRawResponseText: () => Buffer.concat(sink.chunks).toString('utf8')
  };
};

/**
 * 从原始 HTTP 响应字节中提取响应体，兼容 `Transfer-Encoding: chunked` 解码，供二进制流式路由单测校验。
 */
export const extractHttpBodyBuffer = (raw: Buffer): Buffer => {
  const headerEndIndex = raw.indexOf('\r\n\r\n');
  if (headerEndIndex === -1) return raw;

  const headerText = raw.subarray(0, headerEndIndex).toString('latin1');
  const body = raw.subarray(headerEndIndex + 4);
  if (!/transfer-encoding:\s*chunked/i.test(headerText)) {
    return body;
  }

  const parts: Buffer[] = [];
  let offset = 0;
  while (offset < body.length) {
    const lineEnd = body.indexOf('\r\n', offset);
    if (lineEnd === -1) break;
    const sizeText = body.subarray(offset, lineEnd).toString('ascii').split(';')[0].trim();
    const chunkSize = Number.parseInt(sizeText, 16);
    if (!Number.isFinite(chunkSize) || chunkSize <= 0) break;
    offset = lineEnd + 2;
    parts.push(body.subarray(offset, offset + chunkSize));
    offset += chunkSize + 2;
  }

  return Buffer.concat(parts);
};
