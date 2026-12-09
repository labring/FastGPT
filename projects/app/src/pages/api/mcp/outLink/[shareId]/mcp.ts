import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { withApiI18n } from '@/service/middleware/i18n';
import { translateApiMessage } from '@fastgpt/service/common/i18n/request';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema
} from '@modelcontextprotocol/sdk/types.js';
import { callOutLinkMcpTool, getOutLinkMcpTools } from '@/service/support/outLink/mcp/runtime';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { UserErrEnum } from '@fastgpt/global/common/error/code/user';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { OutLinkErrEnum } from '@fastgpt/global/common/error/code/outLink';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { withHttpRequestProfile } from '@fastgpt/service/common/http/requestProfile';
import { isProfiling, markProfileError } from '@fastgpt/service/common/profiling';

const logger = getLogger(LogCategories.MODULE.MCP.APP);

const mcpExpectedClientErrors = new Set<string>([
  TeamErrEnum.accountCancellationPending,
  UserErrEnum.accountCancellationPending,
  CommonErrEnum.invalidResource,
  OutLinkErrEnum.linkUnInvalid,
  OutLinkErrEnum.unExist,
  ERROR_ENUM.unAuthorization
]);

const isMcpExpectedClientError = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : error;
  return typeof message === 'string' && mcpExpectedClientErrors.has(message);
};

const getMcpRequestId = (body: unknown): string | number | undefined => {
  if (typeof body !== 'object' || body === null || !('id' in body)) return undefined;
  const id = body.id;
  return typeof id === 'string' || typeof id === 'number' ? id : undefined;
};

const observeMcpTransportErrors = (transport: StreamableHTTPServerTransport) => {
  if (!isProfiling()) return;

  const originalSend = transport.send.bind(transport);
  transport.send = (message, options) => {
    if ('error' in message && message.error) {
      markProfileError(message.error.message || 'MCP JSON-RPC error');
    }
    return originalSend(message, options);
  };
};

type McpOutLinkQuery = { shareId: string };

const handlePost = async (
  req: ApiRequestProps<any, McpOutLinkQuery>,
  res: ApiResponseType<any>
) => {
  const shareId = req.query.shareId;
  const server = new Server(
    {
      name: 'fastgpt-outlink-mcp-server-http-streamable',
      version: '1.0.0'
    },
    {
      capabilities: {
        tools: {}
      }
    }
  );
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined
  });
  observeMcpTransportErrors(transport);
  res.on('close', () => {
    logger.debug('[OutLink MCP server] Close connection');
    transport.close();
    server.close();
  });

  try {
    const tools = await getOutLinkMcpTools(shareId);
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools
    }));

    const handleToolCall = async (
      name: string,
      args: Record<string, any>
    ): Promise<CallToolResult> => {
      try {
        logger.debug(`[OutLink MCP] Call tool: ${name}`);
        const result = await callOutLinkMcpTool({ shareId, toolName: name, inputs: args });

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
        markProfileError(error);
        const message = translateApiMessage(getErrText(error), res);
        return {
          content: [
            {
              type: 'text',
              text: message
            }
          ],
          message,
          isError: true
        };
      }
    };
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      return handleToolCall(request.params.name, request.params.arguments ?? {});
    });

    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);

    if (res.statusCode >= 400) {
      markProfileError(`MCP responded ${res.statusCode}`);
    }
  } catch (error) {
    markProfileError(error);
    const isExpectedClientError = isMcpExpectedClientError(error);
    if (isExpectedClientError) {
      logger.warn('[OutLink MCP server] MCP request rejected:', { error });
    } else {
      logger.error('[OutLink MCP server] Error handling MCP request:', { error });
    }

    if (!res.writableFinished) {
      if (isExpectedClientError) {
        const requestId = getMcpRequestId(req.body);
        res.status(200).json({
          jsonrpc: '2.0',
          ...(requestId === undefined ? {} : { id: requestId }),
          error: {
            code: -32000,
            message: translateApiMessage(getErrText(error), res)
          }
        });
        return;
      }

      res.status(500).json({
        jsonrpc: '2.0',
        error: {
          code: -32603,
          message: 'Internal server error'
        },
        id: null
      });
    }
  }
};

async function handleMcpRequest(
  req: ApiRequestProps<any, McpOutLinkQuery>,
  res: ApiResponseType<any>
) {
  if (req.method === 'POST') {
    return handlePost(req, res);
  }

  markProfileError();
  res.writeHead(405).end(
    JSON.stringify({
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: 'Method not allowed.'
      },
      id: null
    })
  );
}

async function handler(req: ApiRequestProps<any, McpOutLinkQuery>, res: ApiResponseType<any>) {
  return withHttpRequestProfile({ headers: req.headers, kind: 'mcp' }, () =>
    handleMcpRequest(req, res)
  );
}

export default withApiI18n(handler);
