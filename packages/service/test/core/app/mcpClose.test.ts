import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, expect, it, vi } from 'vitest';
import { getLogger, LogCategories } from '../../../common/logger';
import { MCPClient } from '../../../core/app/mcp';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const abort = new Error('SSE stream disconnected: AbortError: This operation was aborted');
const terminated = new Error('SSE stream disconnected: TypeError: terminated');

it.each([
  { scenario: 'local abort after reconnect', lateError: abort, warnings: 0 },
  { scenario: 'late stream failure after reconnect', lateError: terminated, warnings: 1 },
  { scenario: 'reconnect after an active stream failure', lateError: null, warnings: 1 },
  { scenario: 'a pending close retry', lateError: null, warnings: 0, retry: true }
])(
  'keeps in-flight calls on the new connection during $scenario',
  async ({ lateError, warnings, retry }) => {
    // 只替代握手和服务端回包，保留 SDK 的错误转发、请求登记与断线拒绝逻辑。
    vi.spyOn(StreamableHTTPClientTransport.prototype, 'sessionId', 'get').mockReturnValue('test');
    const start = vi.spyOn(StreamableHTTPClientTransport.prototype, 'start');
    const pending = Promise.withResolvers<() => void>();
    vi.spyOn(StreamableHTTPClientTransport.prototype, 'send').mockImplementation(async function (
      this: StreamableHTTPClientTransport,
      message
    ) {
      if (!('id' in message) || !('method' in message) || message.method !== 'tools/call') {
        throw new Error('Expected a tools/call request');
      }
      const reply = () =>
        this.onmessage?.({ jsonrpc: '2.0', id: message.id, result: { content: [] } });
      if (message.params?.name === 'slow') {
        pending.resolve(reply);
      } else {
        reply();
      }
    });
    const warn = vi.spyOn(getLogger(LogCategories.MODULE.APP.MCP_TOOLS), 'warn');
    const client = new MCPClient({ url: 'https://example.com/mcp', headers: {} });
    const call = (toolName: string) =>
      client.toolCall({ toolName, params: {}, closeConnection: false });

    try {
      await call('first');
      const [previous] = start.mock.contexts;
      if (!(previous instanceof StreamableHTTPClientTransport)) {
        throw new Error('Expected a Streamable HTTP connection');
      }
      let closing: Promise<void> | undefined;
      if (retry) {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        vi.spyOn(previous, 'close').mockRejectedValueOnce(new Error('close failed'));
        closing = client.closeConnection();
        await vi.advanceTimersByTimeAsync(0);
      } else if (lateError) {
        await client.closeConnection();
      } else {
        previous.onerror?.(abort);
      }

      // 等新连接确实收到慢请求，再触发旧连接的延迟错误和下一次调用。
      const slow = call('slow').catch((error: unknown) => error);
      const reply = await pending.promise;
      if (lateError) previous.onerror?.(lateError);
      if (closing) {
        await vi.advanceTimersByTimeAsync(500);
        await closing;
      }
      await call('next');
      reply();

      expect(await slow).toEqual({ content: [] });
      expect(start).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledTimes(warnings);
      if (warnings) {
        expect(warn).toHaveBeenCalledWith('MCP client connection error', expect.anything());
      }
    } finally {
      await client.closeConnection();
    }
  }
);
