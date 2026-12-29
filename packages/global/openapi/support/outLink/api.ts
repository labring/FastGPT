import z from 'zod';
import type { ZodOpenApiMetadata } from 'zod-openapi';
import { OpenObjectOpenApiMeta } from '../../../common/zod/openapi';
import { strictEnum } from '../../../common/zod/enum';
import { DEFAULT_OUT_LINK_QPM, PublishChannelEnum } from '../../../support/outLink/constant';
import {
  McpOutLinkAppSchema,
  OutLinkQpmReadSchema,
  OutLinkQpmWriteSchema,
  PublishChannelQuerySchema,
  PublishChannelReadSchema,
  WechatAppSchema,
  WechatConnectionErrorReadSchema
} from '../../../support/outLink/type';
import { OutLinkBrandConfigSchema } from '../../../support/outLink/branding';
import { ObjectIdSchema } from '../../../common/type/mongo';
import { SourceMemberSchema } from '../../../support/user/type';

const OptionalDateSchema = z.preprocess((value) => {
  if (value === undefined || value === null || value === '') return undefined;
  if (value instanceof Date && Number.isNaN(value.getTime())) return undefined;
  return value;
}, z.coerce.date().optional());

const OutLinkLimitSchema = z
  .object({
    expiredTime: OptionalDateSchema.meta({ description: '过期时间' }),
    QPM: OutLinkQpmWriteSchema.optional()
      .default(DEFAULT_OUT_LINK_QPM)
      .meta({ example: DEFAULT_OUT_LINK_QPM, description: '每分钟问题数限制，须为正整数' }),
    maxUsagePoints: z.number().optional().default(-1).meta({
      example: -1,
      description: '最大积分用量限制'
    }),
    hookUrl: z.string().optional().meta({ description: '校验消息回调地址' })
  })
  .meta({ description: '发布渠道限制配置' });

// 更新时省略字段表示保留，显式 null 用于清除过期时间。
const OutLinkLimitUpdateSchema = OutLinkLimitSchema.extend({
  expiredTime: OptionalDateSchema.nullable().meta({
    description: '过期时间，null 表示清除'
  }),
  QPM: OutLinkLimitSchema.shape.QPM.removeDefault().meta({
    example: 60,
    description: '每分钟问题数限制，须为正整数'
  }),
  maxUsagePoints: OutLinkLimitSchema.shape.maxUsagePoints.removeDefault().meta({
    example: -1,
    description: '最大积分用量限制'
  })
});

// 各发布渠道（公众号/企微/飞书/钉钉…）配置结构不同，且 type 字段是 app 的同级字段，
// 无法在 app 上做 discriminatedUnion，这里声明为开放对象。
const OutLinkAppConfigSchema = z
  .any()
  .optional()
  .meta({
    ...OpenObjectOpenApiMeta,
    description:
      '渠道专用配置。MCP 渠道可按字段更新 toolName、description 和 authProxy，仅应用所有者或团队 Owner 可开启身份代理。微信渠道的连接配置由服务端维护，编辑时忽略此字段。'
  });

export const OutLinkEditSchema = z.object({
  _id: ObjectIdSchema.optional().meta({ description: '发布渠道 ID，更新时必填' }),
  name: z.string().min(1).meta({ example: '公开访问链接', description: '发布渠道名称' }),
  showCite: z.boolean().optional().meta({ description: '是否显示引用，MCP 渠道忽略此字段' }),
  showRunningStatus: z.boolean().optional().meta({ description: '是否显示运行状态' }),
  showSkillReferences: z.boolean().optional().meta({ description: '是否显示技能引用' }),
  showFullText: z.boolean().optional().meta({ description: '是否显示全文' }),
  canDownloadSource: z.boolean().optional().meta({ description: '是否允许下载来源文件' }),
  immediateResponse: z.string().optional().meta({ description: '立即回复内容' }),
  defaultResponse: z.string().optional().meta({ description: '默认回复内容' }),
  limit: OutLinkLimitSchema.optional().meta({
    description: '发布渠道访问限制配置'
  }),
  app: OutLinkAppConfigSchema
});
export type OutLinkEditType = z.infer<typeof OutLinkEditSchema>;

export const ShareOutLinkEditSchema = OutLinkEditSchema.extend({
  allowAnonymous: z
    .boolean()
    .optional()
    .default(true)
    .meta({ description: '是否允许免登录访问；省略时默认允许' })
});
export type ShareOutLinkEditType = z.infer<typeof ShareOutLinkEditSchema>;

export const OutLinkSchema = z.object({
  ...OutLinkBrandConfigSchema.shape,
  _id: ObjectIdSchema.meta({ description: '发布渠道 ID' }),
  shareId: z.string().meta({ description: '发布渠道访问 ID' }),
  teamId: ObjectIdSchema.meta({ description: '团队 ID' }),
  tmbId: ObjectIdSchema.meta({ description: '团队成员 ID' }),
  sourceMember: SourceMemberSchema.optional()
    .catch(undefined)
    .meta({
      description: '发布渠道列表展示的团队成员信息',
      example: { name: '张三', status: 'active' }
    }),
  appId: ObjectIdSchema.meta({ description: '应用 ID' }),
  name: z.string().meta({ description: '发布渠道名称' }),
  usagePoints: z.number().optional().default(0).meta({ description: '累计使用积分' }),
  lastTime: z.coerce.date().optional().meta({ description: '最后使用时间' }),
  type: PublishChannelReadSchema.meta({ description: '发布渠道类型' }),
  showCite: z.boolean().optional().default(false).meta({
    description: '是否显示引用，MCP 渠道固定关闭'
  }),
  showRunningStatus: z
    .boolean()
    .optional()
    .default(false)
    .meta({ description: '是否显示运行状态' }),
  showSkillReferences: z
    .boolean()
    .optional()
    .default(false)
    .meta({ description: '是否显示技能引用' }),
  showFullText: z.boolean().optional().default(false).meta({ description: '是否显示全文' }),
  canDownloadSource: z.boolean().optional().default(false).meta({
    description: '是否允许下载来源文件'
  }),
  showWholeResponse: z.boolean().optional().default(true).meta({ description: '是否显示完整响应' }),
  allowAnonymous: z.boolean().optional().meta({ description: '分享链接是否允许免登录访问' }),
  immediateResponse: z.string().optional().meta({ description: '立即回复内容' }),
  defaultResponse: z.string().optional().meta({ description: '默认回复内容' }),
  limit: OutLinkLimitSchema.extend({
    // 历史记录未设置 QPM 时跳过外链限流。保留缺省状态，供编辑弹窗提示并在保存时补齐。
    QPM: OutLinkQpmReadSchema.optional().meta({
      example: DEFAULT_OUT_LINK_QPM,
      description: '每分钟问题数限制，未设置时不限速',
      // .catch(100) 仅兼容已存的非法值，不能把它导出成缺省字段的默认值。
      override: ({ jsonSchema }) => {
        delete jsonSchema.default;
      }
    } satisfies ZodOpenApiMetadata)
  })
    .optional()
    .meta({
      description: '发布渠道访问限制配置'
    }),
  app: OutLinkAppConfigSchema,
  responseDetail: z.boolean().optional().meta({ description: '已废弃：是否显示响应详情' }),
  showNodeStatus: z.boolean().optional().meta({ description: '已废弃：是否显示节点状态' }),
  showRawSource: z.boolean().optional().meta({ description: '已废弃：是否显示原始来源' })
});
export type OutLinkSchemaType = z.infer<typeof OutLinkSchema>;

/* ============================================================================
 * API: 获取应用的发布渠道列表
 * Route: GET /api/support/outLink/list
 * Method: GET
 * Description: 获取发布渠道配置及创建成员。
 * Tags: ['发布渠道']
 * ============================================================================ */
export const OutLinkListQuerySchema = z.object({
  appId: ObjectIdSchema.meta({
    example: '68ad85a7463006c963799a05',
    description: '应用 ID'
  }),
  type: PublishChannelQuerySchema.meta({
    example: PublishChannelEnum.share,
    description: '发布渠道类型'
  })
});
export type OutLinkListQueryType = z.infer<typeof OutLinkListQuerySchema>;

const WechatOutLinkListItemSchema = OutLinkSchema.extend({
  type: z
    .literal(PublishChannelEnum.wechat)
    .meta({ description: '发布渠道类型', example: 'wechat' }),
  app: z
    .object({
      status: WechatAppSchema.shape.status.meta({
        description: '微信渠道连接状态',
        example: 'online'
      }),
      isBound: z.boolean().meta({ example: true, description: '是否已绑定微信账号' }),
      errorReason: WechatConnectionErrorReadSchema.meta({
        description: '服务端识别的微信连接异常原因',
        example: 'request_failed'
      })
    })
    .meta({
      description: '微信渠道只读连接摘要，仅用于展示连接状态和绑定情况',
      example: { status: 'online', isBound: true }
    })
});
export type WechatOutLinkListItemType = z.infer<typeof WechatOutLinkListItemSchema>;

const OutLinkListItemUnionSchema = z.discriminatedUnion('type', [
  WechatOutLinkListItemSchema,
  OutLinkSchema.extend({
    type: PublishChannelReadSchema.unwrap().exclude([PublishChannelEnum.wechat]).meta({
      description: '发布渠道类型',
      example: 'share'
    })
  })
]);

// 列表响应读边界兼容未知历史或未来渠道类型：先把未识别 type 归一化为 'unknown'，再交由 discriminatedUnion 分支校验。
const OutLinkListItemSchema = z.preprocess((value) => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return value;
  }
  const record = value as Record<string, unknown>;
  return {
    ...record,
    type: PublishChannelReadSchema.parse(record.type)
  };
}, OutLinkListItemUnionSchema);

export const OutLinkListResponseSchema = z
  .array(OutLinkListItemSchema)
  .meta({ description: '发布渠道列表' });
export type OutLinkListResponseType = z.infer<typeof OutLinkListResponseSchema>;

/* ============================================================================
 * API: 获取发布渠道连接数量
 * Route: GET /api/support/outLink/count
 * Method: GET
 * Description: 获取应用侧栏展示的发布渠道连接数量。
 * Tags: ['发布渠道']
 * ============================================================================ */

export const OutLinkCountQuerySchema = z.object({
  appId: ObjectIdSchema.meta({
    example: '68ad85a7463006c963799a05',
    description: '应用 ID'
  })
});
export type OutLinkCountQueryType = z.infer<typeof OutLinkCountQuerySchema>;

export const OutLinkCountResponseSchema = z.object({
  [PublishChannelEnum.share]: z.number().int().nonnegative().meta({
    example: 2,
    description: '分享链接数量'
  }),
  [PublishChannelEnum.mcp]: z.number().int().nonnegative().meta({
    example: 1,
    description: '应用内 MCP 发布数量'
  }),
  [PublishChannelEnum.feishu]: z.number().int().nonnegative().meta({
    example: 1,
    description: '飞书机器人数量'
  }),
  [PublishChannelEnum.dingtalk]: z.number().int().nonnegative().meta({
    example: 1,
    description: '钉钉机器人数量'
  }),
  [PublishChannelEnum.wecom]: z.number().int().nonnegative().meta({
    example: 1,
    description: '企业微信机器人数量'
  }),
  [PublishChannelEnum.wechat]: z.number().int().nonnegative().meta({
    example: 1,
    description: '微信机器人数量'
  }),
  [PublishChannelEnum.officialAccount]: z.number().int().nonnegative().meta({
    example: 1,
    description: '微信公众号数量'
  })
});
export type OutLinkCountResponseType = z.infer<typeof OutLinkCountResponseSchema>;

/* ============================================================================
 * API: 创建发布渠道
 * Route: POST /api/support/outLink/create
 * Method: POST
 * Description: 为指定应用创建发布渠道。
 * Tags: ['发布渠道']
 * ============================================================================ */

const NonSharePublishChannelSchema = strictEnum(
  [
    PublishChannelEnum.iframe,
    PublishChannelEnum.apikey,
    PublishChannelEnum.feishu,
    PublishChannelEnum.dingtalk,
    PublishChannelEnum.wecom,
    PublishChannelEnum.officialAccount,
    PublishChannelEnum.playground
  ],
  {
    reason:
      '创建发布渠道写路径入参及 discriminatedUnion 判别键，拒绝非法渠道并由 parseApiInput 返回 400'
  }
);

// 创建时省略整个 limit 也要解析字段默认值，局部更新仍保留未传字段。
const outLinkCreateFields = {
  appId: ObjectIdSchema.meta({ description: '应用 ID' }),
  limit: OutLinkLimitSchema.prefault({}).meta({ description: '发布渠道访问限制配置' })
};

export const OutLinkCreateBodySchema = z.discriminatedUnion('type', [
  ShareOutLinkEditSchema.omit({ _id: true }).extend({
    ...outLinkCreateFields,
    type: z.literal(PublishChannelEnum.share).meta({ description: '分享链接' })
  }),
  OutLinkEditSchema.pick({ name: true }).extend({
    ...outLinkCreateFields,
    type: z.literal(PublishChannelEnum.mcp).meta({ description: '应用内单应用 MCP 发布' }),
    limit: OutLinkLimitSchema.omit({ hookUrl: true }).prefault({}).meta({
      description: '发布渠道访问限制配置（不含身份验证）'
    }),
    app: McpOutLinkAppSchema.meta({ description: '单应用 MCP 工具与调用身份配置' })
  }),
  OutLinkEditSchema.omit({ _id: true, app: true }).extend({
    ...outLinkCreateFields,
    type: z.literal(PublishChannelEnum.wechat).meta({ description: '微信发布渠道' })
  }),
  OutLinkEditSchema.omit({ _id: true }).extend({
    ...outLinkCreateFields,
    type: NonSharePublishChannelSchema.meta({ description: '非分享链接发布渠道' })
  })
]);
export type OutLinkCreateBodyType = z.infer<typeof OutLinkCreateBodySchema>;

export const OutLinkCreateResponseSchema = z.string().meta({
  description: '发布渠道 shareId'
});
export type OutLinkCreateResponseType = z.infer<typeof OutLinkCreateResponseSchema>;

/* ============================================================================
 * API: 更新发布渠道
 * Route: PUT /api/support/outLink/update
 * Method: PUT
 * Description: 更新发布渠道配置；省略名称时保留原名称，允许单独更新品牌偏好。
 * Tags: ['发布渠道']
 * ============================================================================ */

export const OutLinkUpdateBodySchema = OutLinkEditSchema.extend({
  ...OutLinkBrandConfigSchema.shape,
  _id: ObjectIdSchema.meta({ description: '发布渠道 ID' }),
  name: OutLinkEditSchema.shape.name.optional().meta({
    description: '发布渠道名称；省略时保留原名称',
    example: '公开访问链接'
  }),
  limit: OutLinkLimitUpdateSchema.optional().meta({ description: '要更新的发布渠道限制' }),
  allowAnonymous: z
    .boolean()
    .optional()
    .meta({ description: '分享链接是否允许免登录访问；省略时保留现有配置' })
});
export type OutLinkUpdateBodyType = z.infer<typeof OutLinkUpdateBodySchema>;

export const OutLinkUpdateResponseSchema = z.string().meta({
  description: '发布渠道 shareId'
});
export type OutLinkUpdateResponseType = z.infer<typeof OutLinkUpdateResponseSchema>;

/* ============================================================================
 * API: 删除发布渠道
 * Route: DELETE /api/support/outLink/delete
 * Method: DELETE
 * Description: 删除指定发布渠道。
 * Tags: ['发布渠道']
 * ============================================================================ */

export const OutLinkDeleteQuerySchema = z.object({
  id: ObjectIdSchema.meta({ description: '发布渠道 ID' })
});
export type OutLinkDeleteQueryType = z.infer<typeof OutLinkDeleteQuerySchema>;

export const OutLinkDeleteBodySchema = z.object({}).meta({
  description: '删除发布渠道不需要请求体'
});
export type OutLinkDeleteBodyType = z.infer<typeof OutLinkDeleteBodySchema>;

export const OutLinkDeleteResponseSchema = z.undefined().meta({
  description: '删除成功'
});
export type OutLinkDeleteResponseType = z.infer<typeof OutLinkDeleteResponseSchema>;

/* ============================================================================
 * API: 获取单应用 MCP 发布工具列表
 * Route: GET /api/support/outLink/mcp/toolList
 * Method: GET
 * Description: 通过 OutLink shareId 获取该单应用 MCP 发布的工具定义
 * Tags: ['发布渠道']
 * ============================================================================ */

export const OutLinkMcpToolListQuerySchema = z.object({
  shareId: z
    .string()
    .regex(/^[a-z][A-Za-z0-9]{23}$/)
    .meta({
      example: 'abcDEF123abcDEF123abcDEF',
      description: '单应用 MCP 发布渠道 shareId'
    })
});
export type OutLinkMcpToolListQueryType = z.infer<typeof OutLinkMcpToolListQuerySchema>;

/* ============================================================================
 * API: 调用单应用 MCP 发布工具
 * Route: POST /api/support/outLink/mcp/toolCall
 * Method: POST
 * Description: 通过 OutLink shareId 调用单应用 MCP 发布的工具并返回文本结果
 * Tags: ['发布渠道']
 * ============================================================================ */

export const OutLinkMcpToolCallBodySchema = OutLinkMcpToolListQuerySchema.extend({
  toolName: z.string().trim().min(1).meta({
    example: 'customer_support',
    description: '需要调用的 MCP 工具名称'
  }),
  inputs: z.record(z.string(), z.unknown()).meta({
    example: { question: '如何创建知识库？' },
    description: '传递给工具的输入参数，需符合工具 inputSchema'
  })
});
export type OutLinkMcpToolCallBodyType = z.infer<typeof OutLinkMcpToolCallBodySchema>;

/* ============================================================================
 * API: 使用 Streamable HTTP 接入应用内 MCP 发布
 * Route: POST /api/mcp/outLink/{shareId}/mcp
 * Method: POST
 * Description: 通过 MCP SDK 处理 JSON-RPC 消息
 * Tags: ['发布渠道']
 * ============================================================================ */

// 请求载体用于 OpenAPI，协议消息的运行时校验由 MCP SDK 负责。
const McpJsonRpcMessageSchema = z.record(z.string(), z.unknown()).meta({
  ...OpenObjectOpenApiMeta,
  description: 'MCP JSON-RPC 消息'
});

export const OutLinkMcpStreamableBodySchema = z
  .union([McpJsonRpcMessageSchema, z.array(McpJsonRpcMessageSchema)])
  .meta({
    description: 'MCP JSON-RPC 消息或消息批次',
    example: { jsonrpc: '2.0', id: 1, method: 'tools/list' }
  });
export type OutLinkMcpStreamableBodyType = z.infer<typeof OutLinkMcpStreamableBodySchema>;

export const OutLinkMcpStreamableErrorSchema = z.object({
  jsonrpc: z.literal('2.0').meta({ description: 'JSON-RPC 版本', example: '2.0' }),
  id: z.union([z.string(), z.number(), z.null()]).meta({ description: '请求 ID', example: 1 }),
  error: z
    .object({
      code: z.int().meta({ description: 'JSON-RPC 错误码', example: -32000 }),
      message: z.string().meta({ description: '可公开的错误描述', example: 'Invalid link' })
    })
    .meta({ description: 'JSON-RPC 错误信息', example: { code: -32000, message: 'Invalid link' } })
});
export type OutLinkMcpStreamableErrorType = z.infer<typeof OutLinkMcpStreamableErrorSchema>;
