import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { GET, POST } from './request';
import { McpAuthProxyHeader } from '@fastgpt/global/support/mcp/type';

export const getTools = (key: string) =>
  GET<Tool[]>({ url: '/support/mcp/server/toolList', params: { key } });

export const callTool = (
  data: { key: string; toolName: string; inputs: Record<string, any> },
  authProxy?: { username?: string; tmbId?: string }
) =>
  POST({
    url: '/support/mcp/server/toolCall',
    data,
    config: {
      headers: {
        ...(authProxy?.username && { [McpAuthProxyHeader.username]: authProxy.username }),
        ...(authProxy?.tmbId && { [McpAuthProxyHeader.tmbId]: authProxy.tmbId })
      }
    }
  });

export const getOutLinkTools = (shareId: string) =>
  GET<Tool[]>({ url: '/support/outLink/mcp/toolList', params: { shareId } });

export const callOutLinkTool = (data: {
  shareId: string;
  toolName: string;
  inputs: Record<string, any>;
}) =>
  POST({
    url: '/support/outLink/mcp/toolCall',
    data
  });
