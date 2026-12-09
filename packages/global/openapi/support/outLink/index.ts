import type { OpenAPIPath } from '../../type';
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
  OutLinkMcpToolCallResponseSchema,
  OutLinkMcpToolListQuerySchema,
  OutLinkMcpToolListResponseSchema,
  OutLinkUpdateBodySchema,
  OutLinkUpdateResponseSchema
} from './api';
import { WechatOutLinkPath } from './provider/wechat';

export const OutLinkPath: OpenAPIPath = {
  '/support/outLink/count': {
    get: {
      summary: '获取应用的发布渠道连接数量',
      description: '查询侧栏展示的六种发布渠道连接数量',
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
      description: '查询指定应用的所有 OutLink 发布渠道配置',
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
      description: '为指定应用创建发布渠道',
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
      description: '更新发布渠道配置；省略名称时保留原名称，允许单独更新品牌偏好',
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
              schema: OutLinkMcpToolListResponseSchema
            }
          }
        }
      }
    }
  },
  '/support/outLink/mcp/toolCall': {
    post: {
      summary: '调用单应用 MCP 发布工具',
      description: '通过 OutLink shareId 调用单应用 MCP 发布的工具并返回文本结果',
      tags: [DevApiTagsMap.publishChannel],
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
              schema: OutLinkMcpToolCallResponseSchema
            }
          }
        }
      }
    }
  },
  ...WechatOutLinkPath
};
