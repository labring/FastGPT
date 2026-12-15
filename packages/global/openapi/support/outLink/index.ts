import type { OpenAPIPath } from '../../type';
import z from 'zod';
import { DevApiTagsMap } from '../../tag';
import {
  OutLinkCreateBodySchema,
  OutLinkCreateResponseSchema,
  OutLinkCountQuerySchema,
  OutLinkCountResponseSchema,
  OutLinkDeleteQuerySchema,
  OutLinkDeleteResponseSchema,
  OutLinkListQuerySchema,
  OutLinkListResponseSchema,
  OutLinkMcpToolCallBodySchema,
  OutLinkMcpStreamableBodySchema,
  OutLinkMcpStreamableErrorSchema,
  OutLinkMcpToolListQuerySchema,
  OutLinkUpdateBodySchema,
  OutLinkUpdateResponseSchema
} from './api';
import { WechatOutLinkPath } from './provider/wechat';
import {
  McpAuthProxyHeadersSchema,
  McpServerToolCallResponseSchema,
  McpServerToolListResponseSchema
} from '../mcpServer/api';

const mcpJsonRpcErrorContent = {
  'application/json': { schema: OutLinkMcpStreamableErrorSchema }
};

export const OutLinkPath: OpenAPIPath = {
  '/support/outLink/count': {
    get: {
      summary: '获取应用的发布渠道连接数量',
      description: '查询侧栏展示的发布渠道连接数量',
      tags: [DevApiTagsMap.publishChannel],
      requestParams: {
        query: OutLinkCountQuerySchema
      },
      responses: {
        200: {
          description: '成功返回发布渠道连接数量',
          content: {
            'application/json': {
              schema: OutLinkCountResponseSchema
            }
          }
        }
      }
    }
  },
  '/support/outLink/list': {
    get: {
      summary: '获取应用的发布渠道列表',
      description: '查询指定应用的发布渠道配置及创建成员',
      tags: [DevApiTagsMap.publishChannel],
      requestParams: {
        query: OutLinkListQuerySchema
      },
      responses: {
        200: {
          description: '成功返回发布渠道列表',
          content: {
            'application/json': {
              schema: OutLinkListResponseSchema
            }
          }
        }
      }
    }
  },
  '/support/outLink/create': {
    post: {
      summary: '创建发布渠道',
      description:
        '按应用和发布渠道类型分别限制链接数量，达到系统配置上限时拒绝创建。创建 MCP 渠道时，调用方的会话团队须与应用所属团队一致。',
      tags: [DevApiTagsMap.publishChannel],
      requestBody: {
        content: {
          'application/json': {
            schema: OutLinkCreateBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功创建发布渠道',
          content: {
            'application/json': {
              schema: OutLinkCreateResponseSchema
            }
          }
        }
      }
    }
  },
  '/support/outLink/update': {
    put: {
      summary: '更新发布渠道',
      description:
        '按字段更新发布渠道和访问限制，未传的名称或限额字段保留原值。传入 expiredTime 为 null 可清除过期时间，支持单独更新品牌偏好。',
      tags: [DevApiTagsMap.publishChannel],
      requestBody: {
        content: {
          'application/json': {
            schema: OutLinkUpdateBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功更新发布渠道',
          content: {
            'application/json': {
              schema: OutLinkUpdateResponseSchema
            }
          }
        }
      }
    }
  },
  '/support/outLink/delete': {
    delete: {
      summary: '删除发布渠道',
      description: '删除指定发布渠道',
      tags: [DevApiTagsMap.publishChannel],
      requestParams: {
        query: OutLinkDeleteQuerySchema
      },
      responses: {
        200: {
          description: '成功删除发布渠道',
          content: {
            'application/json': {
              schema: OutLinkDeleteResponseSchema
            }
          }
        }
      }
    }
  },
  '/support/outLink/mcp/toolList': {
    get: {
      summary: '获取单应用 MCP 发布工具列表',
      description: '通过 OutLink shareId 获取该单应用 MCP 发布的工具定义',
      tags: [DevApiTagsMap.publishChannel],
      requestParams: {
        query: OutLinkMcpToolListQuerySchema
      },
      responses: {
        200: {
          description: '成功返回工具列表',
          content: {
            'application/json': {
              schema: McpServerToolListResponseSchema
            }
          }
        }
      }
    }
  },
  '/support/outLink/mcp/toolCall': {
    post: {
      summary: '调用单应用 MCP 发布工具',
      description:
        '通过 OutLink shareId 调用单应用工具并返回无引用标记的文本。开启身份代理后，可通过请求头指定同团队且有应用访问权限的成员。',
      tags: [DevApiTagsMap.publishChannel],
      requestParams: {
        header: McpAuthProxyHeadersSchema
      },
      requestBody: {
        content: {
          'application/json': {
            schema: OutLinkMcpToolCallBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功返回工具执行文本结果',
          content: {
            'application/json': {
              schema: McpServerToolCallResponseSchema
            }
          }
        }
      }
    }
  },
  '/mcp/outLink/{shareId}/mcp': {
    post: {
      summary: '接入应用内 MCP 发布',
      description:
        '使用发布链接的 shareId 发送 MCP JSON-RPC 消息。Accept 必须同时包含 application/json 和 text/event-stream。开启身份代理后，可通过 tools/call 的请求头指定同团队且有应用访问权限的成员。',
      tags: [DevApiTagsMap.publishChannel],
      requestParams: {
        path: OutLinkMcpToolListQuerySchema,
        header: McpAuthProxyHeadersSchema
      },
      requestBody: {
        content: {
          'application/json': { schema: OutLinkMcpStreamableBodySchema }
        }
      },
      responses: {
        200: {
          description: '返回 MCP 事件流或链接业务错误',
          content: {
            'text/event-stream': {
              schema: z.string().meta({ description: 'MCP JSON-RPC 事件流' })
            },
            ...mcpJsonRpcErrorContent
          }
        },
        202: { description: '已接收无需返回结果的 MCP 消息' },
        400: {
          description: 'JSON-RPC 消息无效。JSON 语法错误由 Next.js 返回纯文本。',
          content: mcpJsonRpcErrorContent
        },
        406: {
          description: 'Accept 缺少 MCP 所需的响应类型',
          content: mcpJsonRpcErrorContent
        },
        413: { description: '请求体超过 Next.js 的 1 MB 限制，响应为纯文本。' },
        415: {
          description: '请求 Content-Type 必须为 application/json',
          content: mcpJsonRpcErrorContent
        },
        500: {
          description: 'MCP 服务内部错误',
          content: mcpJsonRpcErrorContent
        }
      }
    }
  },
  ...WechatOutLinkPath
};
