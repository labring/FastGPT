import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { withApiI18n } from '@/service/middleware/i18n';
import {
  OutLinkMcpStreamableErrorSchema,
  OutLinkMcpToolCallBodySchema,
  OutLinkMcpToolListQuerySchema,
  type OutLinkMcpStreamableErrorType
} from '@fastgpt/global/openapi/support/outLink/api';
import { McpServerToolListResponseSchema } from '@fastgpt/global/openapi/support/mcpServer/api';
import { getSafeHttpErrorLog } from '@fastgpt/service/common/api/httpError';
import { translateApiMessage } from '@fastgpt/service/common/i18n/request';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { runWithHttpRequestContext } from '@fastgpt/service/common/http/requestContext';
import { withHttpRequestProfile } from '@fastgpt/service/common/http/requestProfile';
import { isProfiling, markProfileError } from '@fastgpt/service/common/profiling';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema
} from '@modelcontextprotocol/sdk/types.js';
import { callOutLinkMcpTool, getOutLinkMcpTools } from '@/service/support/outLink/mcp/runtime';
import { getMcpOutLinkPublicError } from '@/service/support/outLink/mcp/response';
import { getMcpAuthProxyFromHeaders } from '@/service/support/mcp/auth';
import { extractRequestOrigins } from '@fastgpt/global/common/string/url';

const logger = getLogger(LogCategories.MODULE.MCP.APP);

const getMcpRequestId = (body: unknown): string | number | null => {
  if (typeof body !== 'object' || body === null || !('id' in body)) return null;
  return typeof body.id === 'string' || typeof body.id === 'number' ? body.id : null;
};

const observeMcpTransportErrors = (transport: StreamableHTTPServerTransport) => {
  if (!isProfiling()) return;

  const originalSend = transport.send.bind(transport);
  transport.send = (message, options) => {
    if ('error' in message && message.error) {
      markProfileError('MCP JSON-RPC error');
    }
    return originalSend(message, options);
  };
};

async function handleMcpRequest(
  req: ApiRequestProps<unknown, unknown>,
  res: ApiResponseType<OutLinkMcpStreamableErrorType>
) {
  if (req.method !== 'POST') {
    markProfileError();
    res.setHeader('Allow', 'POST');
    res.status(405).json(
      OutLinkMcpStreamableErrorSchema.parse({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000, message: 'Method not allowed.' }
      })
    );
    return;
  }

  try {
    // Next 将动态路径参数放在 query 中。协议消息和媒体类型统一由 SDK 校验。
    const {
      params: { shareId }
    } = parseApiInput({
      req: { params: req.query },
      paramsSchema: OutLinkMcpToolListQuerySchema
    });
    const tools = McpServerToolListResponseSchema.parse(await getOutLinkMcpTools(shareId));
    if (res.destroyed) return;

    const server = new Server(
      { name: 'fastgpt-outlink-mcp-server-http-streamable', version: '1.0.0' },
      { capabilities: { tools: {} } }
    );
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    observeMcpTransportErrors(transport);
    res.once('close', () => {
      void server.close().catch((error) => {
        logger.warn('Failed to close OutLink MCP connection', {
          error: getSafeHttpErrorLog(error)
        });
      });
    });

    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
    server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
      try {
        const { body } = parseApiInput({
          req: {
            body: { shareId, toolName: request.params.name, inputs: request.params.arguments ?? {} }
          },
          bodySchema: OutLinkMcpToolCallBodySchema
        });
        const text = await callOutLinkMcpTool({
          ...body,
          authProxy: getMcpAuthProxyFromHeaders(req.headers)
        });
        return { content: [{ type: 'text', text }], isError: false };
      } catch (error) {
        const publicError = getMcpOutLinkPublicError(error);
        const text = translateApiMessage(publicError ?? 'Internal server error', res);
        markProfileError(text);
        if (publicError === undefined) {
          logger.error('OutLink MCP tool failed', { error: getSafeHttpErrorLog(error) });
        }
        return { content: [{ type: 'text', text }], isError: true };
      }
    });

    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
    if (res.statusCode >= 400) markProfileError(`MCP responded ${res.statusCode}`);
  } catch (error) {
    const publicError = getMcpOutLinkPublicError(error);
    const message = translateApiMessage(publicError ?? 'Internal server error', res);
    markProfileError(message);
    if (publicError === undefined) {
      logger.error('OutLink MCP request failed', { error: getSafeHttpErrorLog(error) });
    }

    if (!res.headersSent && !res.destroyed) {
      res.status(publicError === undefined ? 500 : 200).json(
        OutLinkMcpStreamableErrorSchema.parse({
          jsonrpc: '2.0',
          id: getMcpRequestId(req.body),
          error: { code: publicError === undefined ? -32603 : -32000, message }
        })
      );
    }
  }
}

/** 保留 SDK 的 Streamable HTTP 协议响应，并在入口补齐通用请求来源上下文。 */
async function handler(
  req: ApiRequestProps<unknown, unknown>,
  res: ApiResponseType<OutLinkMcpStreamableErrorType>
) {
  return runWithHttpRequestContext({ requestOrigins: extractRequestOrigins(req.headers) }, () =>
    withHttpRequestProfile({ headers: req.headers, kind: 'mcp' }, () => handleMcpRequest(req, res))
  );
}

export default withApiI18n(handler);
