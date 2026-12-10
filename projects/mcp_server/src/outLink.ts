import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type CallToolResult
} from '@modelcontextprotocol/sdk/types.js';
import { OutLinkMcpToolListQuerySchema } from '@fastgpt/global/openapi/support/outLink/api';
import { McpAuthProxyHeader } from '@fastgpt/global/support/mcp/type';
import z from 'zod';
import { callOutLinkTool, getOutLinkApiErrorMessage, getOutLinkTools } from './api/fastgpt';
import { getLogger, LogCategories } from './logger';

const logger = getLogger(LogCategories.MODULE.MCP.SERVER);
const SseQuerySchema = z.object({
  pathPrefix: z
    .string()
    .refine((prefix) => {
      // SDK 会解析并重发消息地址，只接受不会被重新解释的站内绝对路径前缀。
      if (!prefix.startsWith('/') || prefix.startsWith('//') || prefix.endsWith('/')) return false;
      const url = new URL('http://localhost');
      url.pathname = prefix;
      return url.pathname === prefix;
    })
    .optional()
});
const SessionQuerySchema = z.object({ sessionId: z.uuid() });
const sessions = new Map<
  string,
  { shareId: string; transport: SSEServerTransport; connectionId: string }
>();

export const outLinkMcpRouter = Router();

outLinkMcpRouter.get('/outLink/:shareId/sse', async (req, res) => {
  const params = OutLinkMcpToolListQuerySchema.safeParse(req.params);
  const query = SseQuerySchema.safeParse(req.query);
  if (!params.success || !query.success) {
    res.status(404).end();
    return;
  }

  const { shareId } = params.data;
  const { pathPrefix = '' } = query.data;
  const authProxy = {
    username: req.header(McpAuthProxyHeader.username),
    tmbId: req.header(McpAuthProxyHeader.tmbId)
  };
  const connectionId = randomUUID();
  const transport = new SSEServerTransport(`${pathPrefix}/outLink/${shareId}/messages`, res);
  const server = new Server(
    { name: 'fastgpt-outlink-mcp-server', version: '1.0.0' },
    { capabilities: { tools: {} } }
  );
  server.onclose = () => {
    sessions.delete(transport.sessionId);
  };
  server.onerror = (error) => {
    logger.warn('OutLink SSE protocol error', { connectionId, error: { name: error.name } });
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    try {
      return { tools: await getOutLinkTools(shareId) };
    } catch (error) {
      const message = getOutLinkApiErrorMessage(error);
      if (message !== undefined) throw new McpError(ErrorCode.InvalidRequest, message);
      throw new McpError(ErrorCode.InternalError, 'Internal server error');
    }
  });
  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    try {
      const text = await callOutLinkTool(
        {
          shareId,
          toolName: request.params.name,
          inputs: request.params.arguments ?? {}
        },
        authProxy
      );
      return { content: [{ type: 'text', text }], isError: false };
    } catch (error) {
      return {
        content: [
          { type: 'text', text: getOutLinkApiErrorMessage(error) ?? 'Internal server error' }
        ],
        isError: true
      };
    }
  });

  try {
    await server.connect(transport);
    if (!res.destroyed && !res.writableEnded) {
      sessions.set(transport.sessionId, { shareId, transport, connectionId });
    }
  } catch (error) {
    logger.warn('Failed to open OutLink SSE connection', {
      connectionId,
      error: { name: error instanceof Error ? error.name : 'UnknownError' }
    });
    if (!res.headersSent) res.status(500).end();
    await server.close().catch(() => {});
  }
});

outLinkMcpRouter.post('/outLink/:shareId/messages', async (req, res) => {
  const params = OutLinkMcpToolListQuerySchema.safeParse(req.params);
  const query = SessionQuerySchema.safeParse(req.query);
  const session = query.success ? sessions.get(query.data.sessionId) : undefined;

  // 会话 ID 与原发布链接必须一起匹配。断开的会话也按同一种 404 响应处理。
  if (!params.success || !session || session.shareId !== params.data.shareId) {
    res.status(404).json({
      jsonrpc: '2.0',
      error: { code: -32001, message: 'Session not found' },
      id: null
    });
    return;
  }

  try {
    await session.transport.handlePostMessage(req, res);
  } catch (error) {
    logger.warn('OutLink SSE message failed', {
      connectionId: session.connectionId,
      error: { name: error instanceof Error ? error.name : 'UnknownError' }
    });
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Internal server error' },
        id: null
      });
    }
  }
});
