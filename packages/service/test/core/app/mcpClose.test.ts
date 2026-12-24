import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, expect, it, vi } from 'vitest';
import { getLogger, LogCategories } from '../../../common/logger';
import { MCPClient } from '../../../core/app/mcp';

afterEach(() => {
  vi.restoreAllMocks();
});

it('ignores only local SSE aborts, even when the old stream reports after reconnect', async () => {
  // 跳过 HTTP 握手和工具请求，保留 SDK 真实的 transport 关闭与错误转发。
  vi.spyOn(StreamableHTTPClientTransport.prototype, 'sessionId', 'get').mockReturnValue('test');
  const start = vi.spyOn(StreamableHTTPClientTransport.prototype, 'start');
  vi.spyOn(Client.prototype, 'callTool').mockResolvedValue({ content: [] });
  const warn = vi.spyOn(getLogger(LogCategories.MODULE.APP.MCP_TOOLS), 'warn');
  const client = new MCPClient({ url: 'https://example.com/mcp', headers: {} });
  const call = () => client.toolCall({ toolName: 'search', params: {}, closeConnection: false });
  const abort = new Error('SSE stream disconnected: AbortError: This operation was aborted');

  await call();
  await client.closeConnection();
  await call();
  const [previous, active] = start.mock.contexts;
  if (
    !(previous instanceof StreamableHTTPClientTransport) ||
    !(active instanceof StreamableHTTPClientTransport)
  ) {
    throw new Error('Expected two Streamable HTTP connections');
  }

  previous.onerror?.(abort);
  expect(warn).not.toHaveBeenCalled();
  await call();
  expect(start).toHaveBeenCalledTimes(2);

  active.onerror?.(abort);
  expect(warn).toHaveBeenCalledWith('MCP client connection error', expect.anything());
  await client.closeConnection();

  warn.mockClear();
  active.onerror?.(new Error('SSE stream disconnected: TypeError: terminated'));
  expect(warn).toHaveBeenCalledWith('MCP client connection error', expect.anything());
});
