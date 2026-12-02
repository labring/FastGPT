import { GET, POST, DELETE, PUT } from '../../common/api/request';
import type {
  McpCreateBodyType,
  McpListResponseType,
  McpUpdateBodyType
} from '@fastgpt/global/openapi/support/mcpServer/api';

export const getMcpServerList = () => {
  return GET<McpListResponseType>({ url: '/support/mcp/list' });
};

export const postCreateMcpServer = (data: McpCreateBodyType) => {
  return POST({ url: '/support/mcp/create', data });
};

export const putUpdateMcpServer = (data: McpUpdateBodyType) => {
  return PUT({ url: '/support/mcp/update', data });
};

export const deleteMcpServer = (id: string) => {
  return DELETE({ url: `/support/mcp/delete`, data: { id } });
};
