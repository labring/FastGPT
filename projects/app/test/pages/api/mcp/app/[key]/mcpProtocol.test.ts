import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { apiResolver } from 'next/dist/server/api-utils/node/api-resolver';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { getCurrentRequestOrigins } from '@fastgpt/service/common/http/requestContext';
import { getCurrentSandboxPreviewMode } from '@fastgpt/service/core/ai/sandbox/application/preview';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';

/**
 * 使用真实 MCP SDK + 真实 Node HTTP 验证协议层行为。
 *
 * 同目录的 mcp.test.ts mock 了 transport 与 Server，只能验证包装器逻辑；
 * 这里不 mock SDK，直接确认：
 * - 协议错误确实由 SDK 自行返回（406、200 + SSE 内的 JSON-RPC error），不经过业务 catch
 * - 这些响应会被标记为采集失败
 * - handleRequest 会等待工具执行完成后再返回
 */

const mocks = vi.hoisted(() => ({
  getMcpServerTools: vi.fn(),
  callMcpServerTool: vi.fn(),
  getMcpAuthProxyFromHeaders: vi.fn()
}));

const mockLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn()
}));

vi.mock('@fastgpt/service/common/logger', () => ({
  getLogger: () => mockLogger,
  LogCategories: {
    MODULE: { MCP: { APP: 'mcp.app' } },
    REQUEST: { PROFILE: ['request', 'profile'] }
  }
}));

vi.mock('@/service/support/mcp/utils', () => ({
  getMcpServerTools: mocks.getMcpServerTools,
  callMcpServerTool: mocks.callMcpServerTool
}));

vi.mock('@/service/support/mcp/auth', () => ({
  getMcpAuthProxyFromHeaders: mocks.getMcpAuthProxyFromHeaders
}));

let handler: typeof import('@/pages/api/mcp/app/[key]/mcp').default;
let httpServer: HttpServer;
let endpoint: string;

const getProfilePayloads = () =>
  mockLogger.info.mock.calls
    .filter(([message]) => String(message).startsWith('Request profile '))
    .map(([, payload]) => payload);

const postJsonRpc = (body: unknown, headers: Record<string, string>) =>
  fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...headers
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000)
  });

beforeAll(async () => {
  // setup 会通过 Mongo 提前加载采集器；重载后才能观察本文件注入的日志输出端。
  vi.resetModules();
  handler = (await import('@/pages/api/mcp/app/[key]/mcp')).default;

  httpServer = createServer(async (req, res) => {
    await apiResolver(
      req,
      res,
      { key: 'test-key' },
      { default: handler },
      {
        dev: false,
        previewModeId: '',
        previewModeEncryptionKey: '',
        previewModeSigningKey: ''
      },
      false
    );
  });

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address() as AddressInfo;
  endpoint = `http://127.0.0.1:${port}/api/mcp/app/test-key/mcp`;
});

afterAll(async () => {
  httpServer.closeAllConnections();
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
});

describe('mcp app handler with the real MCP SDK', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getMcpAuthProxyFromHeaders.mockReturnValue({});
    mocks.getMcpServerTools.mockResolvedValue([]);
  });

  it.each([
    ['zh-CN', '无效的资源'],
    ['en', 'Invalid resources']
  ])(
    'localizes native JSON-RPC errors in %s without another response or profile wrapper',
    async (locale, message) => {
      mocks.getMcpServerTools.mockRejectedValue(CommonErrEnum.invalidResource);
      const response = await postJsonRpc(
        { jsonrpc: '2.0', id: 7, method: 'tools/list', params: {} },
        {
          accept: 'application/json, text/event-stream',
          'x-fastgpt-profile': '1',
          'x-fastgpt-language': locale
        }
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        jsonrpc: '2.0',
        id: 7,
        error: { code: -32000, message }
      });
      expect(getProfilePayloads()).toEqual([expect.objectContaining({ kind: 'mcp', ok: false })]);
    }
  );

  it('localizes tool failure content while preserving the SDK result and one profile', async () => {
    mocks.callMcpServerTool.mockRejectedValue(CommonErrEnum.invalidResource);
    const response = await postJsonRpc(
      { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'search', arguments: {} } },
      {
        accept: 'application/json, text/event-stream',
        'x-fastgpt-profile': '1',
        'x-fastgpt-language': 'zh-CN'
      }
    );
    expect(response.status).toBe(200);
    const frame = (await response.text()).split('\n').find((line) => line.startsWith('data: '));
    expect(frame).toBeDefined();
    expect(JSON.parse(frame!.slice(6))).toMatchObject({
      jsonrpc: '2.0',
      id: 8,
      result: { isError: true, content: [{ type: 'text', text: '无效的资源' }] }
    });
    expect(getProfilePayloads()).toEqual([expect.objectContaining({ kind: 'mcp', ok: false })]);
  });

  it('marks the profile as failed for the SDK-generated 406 response', async () => {
    // 缺少 text/event-stream，由 transport 直接返回 406，不抛异常
    const response = await postJsonRpc(
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      { accept: 'application/json', 'x-fastgpt-profile': '1' }
    );

    expect(response.status).toBe(406);
    const body = await response.json();
    expect(body).toMatchObject({ jsonrpc: '2.0', error: { code: -32000 } });

    expect(getProfilePayloads()).toEqual([
      expect.objectContaining({ kind: 'mcp', ok: false, error: 'MCP responded 406' })
    ]);
  });

  it('marks the profile as failed for a JSON-RPC error sent over HTTP 200', async () => {
    // 缺少 params.name：SDK 参数校验失败，经 transport.send 返回 SSE 内的 JSON-RPC error
    const response = await postJsonRpc(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {} },
      { accept: 'application/json, text/event-stream', 'x-fastgpt-profile': '1' }
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toContain('"error"');
    // 参数校验在业务 handler 之前失败，工具不应被执行
    expect(mocks.callMcpServerTool).not.toHaveBeenCalled();

    const [profile] = getProfilePayloads();
    expect(profile).toMatchObject({ kind: 'mcp', ok: false });
    expect(profile.error).toBeTruthy();
  });

  it('waits for the tool result and records a successful profile', async () => {
    const config = getTestInstanceConfig();
    const prev = [config.site.publicUrl, config.subservice.agentSandbox.proxy.previewUrl];
    onTestFinished(() => {
      [config.site.publicUrl, config.subservice.agentSandbox.proxy.previewUrl] = prev;
    });
    config.site.publicUrl = 'https://app.example.com';
    config.subservice.agentSandbox.proxy.previewUrl = 'https://mcp-edge.example.com/sub';
    let observed: { origins?: readonly string[]; mode: string } | undefined;
    mocks.callMcpServerTool.mockImplementation(async () => {
      observed = { origins: getCurrentRequestOrigins(), mode: getCurrentSandboxPreviewMode() };
      return 'tool result';
    });

    const response = await postJsonRpc(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'search', arguments: { q: 'x' } }
      },
      {
        accept: 'application/json, text/event-stream',
        'x-fastgpt-profile': '1',
        'x-forwarded-host': 'mcp-edge.example.com'
      }
    );

    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain('tool result');
    expect(mocks.callMcpServerTool).toHaveBeenCalledOnce();
    expect(observed).toEqual({
      origins: expect.arrayContaining(['http://mcp-edge.example.com']),
      mode: 'download'
    });

    expect(getProfilePayloads()).toEqual([expect.objectContaining({ kind: 'mcp', ok: true })]);
  });
});
