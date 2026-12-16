import z from 'zod';
import { JsonValueOpenApiMeta, OpenObjectOpenApiMeta } from '../../../../common/zod/openapi';
import { EntityIdStringSchema } from '../../../../common/string/entityId';
import { ObjectIdSchema } from '../../../../common/type/mongo';
import { StoreSecretValueTypeApiInputSchema } from '../../../../common/secret/utils';
import { CreateAppBodyBaseSchema } from '../common/api';
import { HttpToolConfigTypeSchema } from '../../../../core/app/tool/httpTool/type';
import { HttpToolTypeEnum } from '../../../../core/app/tool/httpTool/constants';

/* ============================================================================
 * API: 创建 HTTP 工具集
 * Route: POST /core/app/httpTools/create
 * ============================================================================ */
export const CreateHttpToolsBodySchema = CreateAppBodyBaseSchema.omit({
  type: true,
  nodes: true,
  edges: true,
  chatConfig: true
})
  .extend({
    createType: z.enum(HttpToolTypeEnum).meta({
      example: HttpToolTypeEnum.batch,
      description: '创建方式：batch 批量（通过 OpenAPI Schema），manual 手动'
    })
  })
  .meta({
    example: {
      name: 'HTTP 工具集',
      parentId: '68ad85a7463006c963799a05',
      createType: HttpToolTypeEnum.batch
    }
  });
export type CreateHttpToolsBodyType = z.infer<typeof CreateHttpToolsBodySchema>;

/* ============================================================================
 * API: 更新 HTTP 工具集
 * Route: PUT /core/app/httpTools/update
 * ============================================================================ */
export const UpdateHttpToolsBodySchema = z
  .object({
    appId: ObjectIdSchema.meta({
      example: '68ad85a7463006c963799a05',
      description: 'HTTP 工具集 ID'
    }),
    toolList: z
      .array(
        HttpToolConfigTypeSchema.extend({
          headerSecret: StoreSecretValueTypeApiInputSchema.nullish().meta({
            description: 'HTTP 工具请求头密钥配置'
          })
        })
      )
      .meta({
        example: [],
        description: 'HTTP 工具列表'
      }),
    baseUrl: z.string().optional().meta({
      example: 'https://api.example.com',
      description: '接口基础地址'
    }),
    apiSchemaStr: z.string().optional().meta({
      example: '',
      description: 'OpenAPI Schema 原始字符串'
    }),
    headerSecret: StoreSecretValueTypeApiInputSchema.optional().meta({
      example: { Authorization: { value: 'token' } },
      description: '请求头密钥'
    }),
    customHeaders: z.string().optional().meta({
      example: '{}',
      description: '自定义请求头（JSON 字符串）'
    })
  })
  .meta({
    example: {
      appId: '68ad85a7463006c963799a05',
      toolList: []
    }
  });
export type UpdateHttpToolsBodyType = z.infer<typeof UpdateHttpToolsBodySchema>;

export const UpdateHttpToolsResponseSchema = z.undefined().meta({
  description: '更新成功'
});
export type UpdateHttpToolsResponseType = z.infer<typeof UpdateHttpToolsResponseSchema>;

/* ============================================================================
 * API: 通过 URL 解析 OpenAPI Schema
 * Route: POST /core/app/httpTools/getApiSchemaByUrl
 * ============================================================================ */
export const GetApiSchemaByUrlBodySchema = z
  .object({
    url: z.string().meta({
      example: 'https://example.com/openapi.json',
      description: 'OpenAPI Schema 地址'
    })
  })
  .meta({
    example: {
      url: 'https://example.com/openapi.json'
    }
  });
export type GetApiSchemaByUrlBodyType = z.infer<typeof GetApiSchemaByUrlBodySchema>;

export const GetApiSchemaByUrlResponseSchema = z.any().meta({
  ...OpenObjectOpenApiMeta,
  description: '解析后的 OpenAPI Schema 对象'
});
export type GetApiSchemaByUrlResponseType = z.infer<typeof GetApiSchemaByUrlResponseSchema>;

/* ============================================================================
 * API: 运行 HTTP 工具
 * Route: POST /core/app/httpTools/runTool
 * ============================================================================ */
export const RunHttpToolBodySchema = z
  .object({
    appId: EntityIdStringSchema.optional().meta({
      example: '68ad85a7463006c963799a05',
      description: '所属应用 ID，用于复用服务端保存的请求头密钥'
    }),
    nodeId: z.string().optional().meta({
      example: 'node-http-1',
      description: '所属节点 ID，用于定位工作流中的 HTTP 工具节点'
    }),
    toolName: z.string().optional().meta({
      example: 'search',
      description: '工具名称，用于定位 HTTP 工具集中单个工具保存的请求头密钥'
    }),
    apiSchemaStr: z.string().optional().meta({
      description: '导入工具的 OpenAPI 原文，用于恢复请求参数位置；手动工具不传',
      example: '{"openapi":"3.0.0","paths":{}}'
    }),
    params: z.record(z.string(), z.any()).meta({
      example: { query: 'hello' },
      description: '工具调用参数'
    }),
    baseUrl: z.string().meta({
      example: 'https://api.example.com',
      description: '接口基础地址'
    }),
    toolPath: z.string().meta({
      example: '/search',
      description: '工具路径'
    }),
    method: z.string().optional().default('POST').meta({
      example: 'POST',
      description: 'HTTP 请求方法；未传时默认 POST'
    }),
    customHeaders: z
      .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
      .optional()
      .meta({
        example: {},
        description: '自定义请求头'
      }),
    headerSecret: StoreSecretValueTypeApiInputSchema.optional().meta({
      example: { Authorization: { value: 'token' } },
      description: '请求头密钥'
    }),
    staticParams: HttpToolConfigTypeSchema.shape.staticParams.meta({
      description: '静态请求参数（Query）'
    }),
    staticHeaders: HttpToolConfigTypeSchema.shape.staticHeaders.meta({
      description: '静态请求头'
    }),
    staticBody: HttpToolConfigTypeSchema.shape.staticBody.meta({
      description: '静态请求体'
    })
  })
  .meta({
    example: {
      params: {},
      baseUrl: 'https://api.example.com',
      toolPath: '/search',
      method: 'POST'
    }
  });
export type RunHttpToolBodyType = z.infer<typeof RunHttpToolBodySchema>;

export const RunHttpToolResponseSchema = z
  .object({
    data: z
      .any()
      .optional()
      .meta({
        ...JsonValueOpenApiMeta,
        description: '工具调用返回结果'
      }),
    errorMsg: z.string().optional().meta({
      example: '请求失败',
      description: '错误信息'
    })
  })
  .meta({
    description: 'HTTP 工具调用结果，data 与 errorMsg 二选一'
  });
export type RunHttpToolResponseType = z.infer<typeof RunHttpToolResponseSchema>;
