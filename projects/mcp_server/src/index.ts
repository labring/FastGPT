#!/usr/bin/env node
import { init } from './init';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import express from 'express';

import { callOutLinkTool, callTool, getOutLinkTools, getTools } from './api/fastgpt';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { configureLogger, getLogger, LogCategories } from './logger';
import { mcpServerEnv } from './env';
import { McpAuthProxyHeader } from '@fastgpt/global/support/mcp/type';

const app = express();
const logger = getLogger(LogCategories.MODULE.MCP.SERVER);

const transportMap: Record<string, SSEServerTransport> = {};
const outLinkTransportMap: Record<string, SSEServerTransport> = {};

app.get('/outLink/:shareId/sse', async (req, res) => {
  const { shareId } = req.params;
  const transport = new SSEServerTransport(`/outLink/${shareId}/messages`, res);

  outLinkTransportMap[transport.sessionId] = transport;

  const server = new Server(
    {
      name: 'fastgpt-outlink-mcp-server',
      version: '1.0.0'
    },
    {
      capabilities: {
        tools: {}
      }
    }
  );

  transport.onclose = () => {
    logger.info(`OutLink transport closed ${transport.sessionId}`);
    delete outLinkTransportMap[transport.sessionId];
  };
  transport.onerror = (err) => {
    logger.error(`OutLink transport error ${transport.sessionId}`, { error: err });
  };
  server.onclose = () => {
    logger.info(`OutLink server closed ${transport.sessionId}`);
    delete outLinkTransportMap[transport.sessionId];
  };
  server.onerror = (err) => {
    logger.error(`OutLink server error ${transport.sessionId}`, { error: err });
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: await getOutLinkTools(shareId)
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    const { name, arguments: args = {} } = request.params;
    try {
      logger.info(`OutLink call tool: ${name}`);
      const result = await callOutLinkTool({ shareId, toolName: name, inputs: args });
      return {
        content: [
          {
            type: 'text',
            text: typeof result === 'string' ? result : JSON.stringify(result)
          }
        ],
        isError: false
      };
    } catch (error) {
      return {
        content: [
          {
            type: 'text',
            text: getErrText(error)
          }
        ],
        message: getErrText(error),
        isError: true
      };
    }
  });

  await server.connect(transport);
  logger.info(`OutLink server connected: ${transport.sessionId}`);
});

app.post('/outLink/:shareId/messages', (req, res) => {
  const { sessionId } = req.query as { sessionId?: string };

  const transport = sessionId ? outLinkTransportMap[sessionId] : undefined;
  if (!transport) {
    res.status(404).json({
      jsonrpc: '2.0',
      error: { code: -32001, message: 'Session not found' },
      id: null
    });
    return;
  }

  void transport.handlePostMessage(req, res).catch((error) => {
    logger.error(`Failed to handle OutLink MCP message for session ${sessionId}`, { error });
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Internal error' },
        id: null
      });
    }
  });
});

app.get('/:key/sse', async (req, res) => {
  const { key } = req.params;
  const authProxy = {
    username: req.header(McpAuthProxyHeader.username),
    tmbId: req.header(McpAuthProxyHeader.tmbId)
  };

  const transport = new SSEServerTransport(`/${key}/messages`, res);

  transportMap[transport.sessionId] = transport;

  // Create server
  const server = new Server(
    {
      name: 'fastgpt-mcp-server',
      version: '1.0.0'
    },
    {
      capabilities: {
        tools: {}
      }
    }
  );

  transport.onclose = () => {
    logger.info(`Transport closed ${transport.sessionId}`);
    delete transportMap[transport.sessionId];
  };
  transport.onerror = (err) => {
    logger.error(`Transport error ${transport.sessionId}`, { error: err });
  };
  server.onclose = () => {
    logger.info(`Server closed ${transport.sessionId}`);
    delete transportMap[transport.sessionId];
  };
  server.onerror = (err) => {
    logger.error(`Server error ${transport.sessionId}`, { error: err });
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: await getTools(key)
  }));

  const handleToolCall = async (
    name: string,
    args: Record<string, any>
  ): Promise<CallToolResult> => {
    try {
      logger.info(`Call tool: ${name} with args: ${JSON.stringify(args)}`);
      const result = await callTool({ key, toolName: name, inputs: args }, authProxy);

      return {
        content: [
          {
            type: 'text',
            text: typeof result === 'string' ? result : JSON.stringify(result)
          }
        ],
        isError: false
      };
    } catch (error) {
      return {
        content: [
          {
            type: 'text',
            text: getErrText(error)
          }
        ],
        message: getErrText(error),
        isError: true
      };
    }
  };
  server.setRequestHandler(CallToolRequestSchema, async (request) =>
    handleToolCall(request.params.name, request.params.arguments ?? {})
  );

  await server.connect(transport);
  logger.info(`Server connected: ${transport.sessionId}`);
});

app.post('/:key/messages', (req, res) => {
  const { sessionId } = req.query as { sessionId?: string };

  const transport = sessionId ? transportMap[sessionId] : undefined;
  if (!transport) {
    // 进程重启、SSE 断开或会话过期后，内存中的 transport 可能已不存在。
    // 按 MCP 传输层语义明确返回 404，避免客户端请求悬挂到自身超时。
    res.status(404).json({
      jsonrpc: '2.0',
      error: { code: -32001, message: 'Session not found' },
      id: null
    });
    return;
  }

  // SDK 在 SSE 响应已关闭时会先写 500 再抛错；必须接住 rejection，
  // 否则未处理的 Promise rejection 可能终止进程并影响其它会话。
  void transport.handlePostMessage(req, res).catch((error) => {
    logger.error(`Failed to handle MCP message for session ${sessionId}`, { error });
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Internal error' },
        id: null
      });
    }
  });
});

async function bootstrap() {
  await init();
  await configureLogger({ serviceName: 'fastgpt-mcp-server' });

  app
    .listen(mcpServerEnv.PORT, () => {
      logger.info(`Server is running on port ${mcpServerEnv.PORT}`);
    })
    .on('error', (err) => {
      logger.error('Server error', { error: err });
    });
}

void bootstrap();
