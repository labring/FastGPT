import z from 'zod';
import { OpenObjectOpenApiMeta } from '../../../../common/zod/openapi';
import { EntityIdStringSchema } from '../../../../common/string/entityId';
import { ObjectIdSchema } from '../../../../common/type/mongo';
import { StoreSecretValueTypeApiInputSchema } from '../../../../common/secret/utils';
import { CreateAppBodyBaseSchema } from '../common/api';
import { McpToolConfigSchema } from '../../../../core/app/tool/mcpTool/type';
import { isValidHttpUrl } from '../../../../common/string/url';

export const McpServerUrlSchema = z
  .string()
  .trim()
  .min(1, 'MCP server URL is required')
  .refine(isValidHttpUrl, 'MCP server URL must be a valid http or https URL')
  .meta({
    example: 'https://example.com/mcp',
    description: 'MCP 服务地址'
  });

// Create mcp tool
export const CreateMcpToolsBodySchema = CreateAppBodyBaseSchema.omit({
  type: true,
  nodes: true,
  edges: true,
  chatConfig: true
})
  .extend({
    url: McpServerUrlSchema,
    headerSecret: StoreSecretValueTypeApiInputSchema.optional().meta({
      example: { Authorization: { value: 'token' } },
      description: '请求头密钥'
    }),
    toolList: z.array(McpToolConfigSchema).meta({
      example: [
        {
          name: 'search',
          description: 'Search tool',
          inputSchema: { type: 'object', properties: {} }
        }
      ],
      description: 'MCP 工具列表'
    })
  })
  .meta({
    example: {
      name: 'MCP 工具集',
      parentId: '68ad85a7463006c963799a05',
      url: 'https://example.com/mcp',
      toolList: []
    }
  });
export type CreateMcpToolsBodyType = z.infer<typeof CreateMcpToolsBodySchema>;

// Update mcp tool
export const UpdateMcpToolsBodySchema = z
  .object({
    appId: ObjectIdSchema.meta({
      example: '68ad85a7463006c963799a05',
      description: 'MCP 工具集 ID'
    }),
    url: CreateMcpToolsBodySchema.shape.url,
    headerSecret: CreateMcpToolsBodySchema.shape.headerSecret,
    toolList: CreateMcpToolsBodySchema.shape.toolList
  })
  .meta({
    example: {
      appId: '68ad85a7463006c963799a05',
      url: 'https://example.com/mcp',
      headerSecret: {},
      toolList: []
    }
  });
export type UpdateMcpToolsBodyType = z.infer<typeof UpdateMcpToolsBodySchema>;

export const UpdateMcpToolsResponseSchema = z.undefined().meta({
  description: '更新成功'
});
export type UpdateMcpToolsResponseType = z.infer<typeof UpdateMcpToolsResponseSchema>;

// Get mcp children
export const GetMcpChildrenQuerySchema = z.object({
  id: ObjectIdSchema.meta({
    example: '68ad85a7463006c963799a05',
    description: 'MCP 工具集 ID'
  }),
  searchKey: z.string().optional().meta({
    example: 'search',
    description: '工具名称搜索关键词'
  })
});
export type GetMcpChildrenQueryType = z.infer<typeof GetMcpChildrenQuerySchema>;

export const McpChildrenItemSchema = McpToolConfigSchema.extend({
  id: z.string().meta({
    example: 'mcp-68ad85a7463006c963799a05/search',
    description: '工具 ID'
  }),
  avatar: z.string().optional().meta({
    example: 'https://example.com/avatar.png',
    description: '工具头像'
  })
});
export type McpChildrenItemType = z.infer<typeof McpChildrenItemSchema>;

export const GetMcpChildrenResponseSchema = z.array(McpChildrenItemSchema).meta({
  example: [],
  description: 'MCP 工具列表'
});
export type GetMcpChildrenResponseType = z.infer<typeof GetMcpChildrenResponseSchema>;

// Get MCP tools from remote server
export const GetMcpToolsBodySchema = z
  .object({
    url: McpServerUrlSchema,
    appId: EntityIdStringSchema.optional().meta({
      example: '68ad85a7463006c963799a05',
      description: '所属应用 ID，用于复用服务端保存的请求头密钥'
    }),
    nodeId: z.string().optional().meta({
      example: 'node-mcp-1',
      description: '所属节点 ID，用于在工作流调试或配置时定位服务端保存的请求头密钥'
    }),
    headerSecret: StoreSecretValueTypeApiInputSchema.optional().meta({
      example: { Authorization: { value: 'token' } },
      description: '请求头密钥'
    })
  })
  .meta({
    example: {
      url: 'https://example.com/mcp',
      headerSecret: {}
    }
  });
export type GetMcpToolsBodyType = z.infer<typeof GetMcpToolsBodySchema>;

export const GetMcpToolsResponseSchema = z.array(McpToolConfigSchema).meta({
  example: [],
  description: 'MCP 工具配置列表'
});
export type GetMcpToolsResponseType = z.infer<typeof GetMcpToolsResponseSchema>;

// Run MCP tool
export const RunMcpToolBodySchema = z
  .object({
    url: McpServerUrlSchema,
    appId: EntityIdStringSchema.optional().meta({
      example: '68ad85a7463006c963799a05',
      description: '所属应用 ID，用于复用服务端保存的请求头密钥'
    }),
    nodeId: z.string().optional().meta({
      example: 'node-mcp-1',
      description: '所属节点 ID，用于在工作流调试或配置时定位服务端保存的请求头密钥'
    }),
    toolName: z.string().meta({
      example: 'search',
      description: '工具名称'
    }),
    headerSecret: StoreSecretValueTypeApiInputSchema.optional().meta({
      example: { Authorization: { value: 'token' } },
      description: '请求头密钥'
    }),
    params: z.record(z.string(), z.any()).meta({
      example: { query: 'hello' },
      description: '工具调用参数'
    })
  })
  .meta({
    example: {
      url: 'https://example.com/mcp',
      toolName: 'search',
      headerSecret: {},
      params: { query: 'hello' }
    }
  });
export type RunMcpToolBodyType = z.infer<typeof RunMcpToolBodySchema>;

export const RunMcpToolResponseSchema = z.any().meta({
  ...OpenObjectOpenApiMeta,
  description: '工具调用结果（MCP CallToolResult 结构，内容随工具变化）'
});
export type RunMcpToolResponseType = z.infer<typeof RunMcpToolResponseSchema>;
