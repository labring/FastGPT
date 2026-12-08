import { GET, POST } from '@/web/common/api/request';
import type {
  McpOAuthClientResetBodyType,
  McpOAuthClientResetResponseType,
  McpOAuthDisconnectBodyType,
  McpOAuthDisconnectResponseType,
  McpOAuthStartBodyType,
  McpOAuthStartResponseType,
  McpOAuthStatusQueryType,
  McpOAuthStatusResponseType
} from '@fastgpt/global/openapi/core/app/mcpTools/oauth';

/**
 * MCP OAuth 前端 API。
 *
 * 只封装 start/status/disconnect/client-reset；callback 由授权服务器直接跳转，
 * 前端不参与。
 */

/**
 * OAuth 路由直接返回裸 schema 响应，错误仍走统一 envelope；
 * 因此跳过通用 `{code,data}` 解包，避免把成功响应当成空 data。
 */
const RAW_RESPONSE = { rawResponse: true } as const;

export const postStartMcpOAuth = (data: McpOAuthStartBodyType) =>
  POST<McpOAuthStartResponseType>({
    url: '/core/app/mcpTools/oauth/start',
    data,
    config: RAW_RESPONSE
  });

export const getMcpOAuthStatus = (data: McpOAuthStatusQueryType) =>
  GET<McpOAuthStatusResponseType>({
    url: '/core/app/mcpTools/oauth/status',
    params: data,
    config: RAW_RESPONSE
  });

export const postDisconnectMcpOAuth = (data: McpOAuthDisconnectBodyType) =>
  POST<McpOAuthDisconnectResponseType>({
    url: '/core/app/mcpTools/oauth/disconnect',
    data,
    config: RAW_RESPONSE
  });

export const postResetMcpOAuthClient = (data: McpOAuthClientResetBodyType) =>
  POST<McpOAuthClientResetResponseType>({
    url: '/core/app/mcpTools/oauth/client/reset',
    data,
    config: RAW_RESPONSE
  });
