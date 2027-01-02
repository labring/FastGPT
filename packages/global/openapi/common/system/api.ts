import { z } from 'zod';
import { SubPlanSchema } from '../../../support/wallet/sub/type';
import { FastGPTFeConfigsSchema } from '../../../common/system/types';
import { BoolSchema, IntSchema } from '../../../common/zod';

/* ============================================================================
 * API: Pro 服务健康检查
 * Route: POST /api/health (Pro), /proApi/health (App 代理)
 * Method: POST
 * Description: 检查服务是否可访问；服务间认证成功时返回 Pro 环境决定的前端能力
 * Tags: ['系统接口', 'Read']
 * ============================================================================ */

// 能力字段只接受真正的布尔值；错误或旧版本响应不能作为开启能力的依据。
export const ProFrontendCapabilitiesSchema = FastGPTFeConfigsSchema.pick({
  show_workorder: true,
  show_enterprise_auth: true,
  showWecomConfig: true
})
  .required()
  .strict();
export type ProFrontendCapabilities = z.infer<typeof ProFrontendCapabilitiesSchema>;

export const ProHealthResponseSchema = z.object({
  data: z.literal('success').meta({ description: '健康检查成功', example: 'success' }),
  auth: z.literal(true).optional().meta({ description: '服务间认证成功时为 true', example: true }),
  frontendCapabilities: ProFrontendCapabilitiesSchema.optional().meta({
    description: '仅服务间认证成功时返回的 Pro 前端能力'
  })
});
export type ProHealthResponse = z.infer<typeof ProHealthResponseSchema>;

/* ============================================================================
 * API: 获取 Pro SSO 接入状态
 * Route: GET /api/common/system/sso/config (Pro 内部接口)
 * Method: GET
 * Description: 返回 Pro 部署环境中的 SSO 接入状态，不返回服务地址或凭据
 * Tags: ['系统接口', 'Read']
 * ============================================================================ */

export const ProSsoConfigQuerySchema = z.object({
  includeProvider: BoolSchema.optional().meta({
    description: '已弃用：历史 SSO provider 探测开关，当前服务端已不再执行外部探测，忽略该参数',
    deprecated: true,
    example: true
  })
});
export type ProSsoConfigQuery = z.infer<typeof ProSsoConfigQuerySchema>;

export const ProSsoConfigResponseSchema = z.object({
  enabled: z.boolean().meta({ description: 'Pro 是否配置 SSO 服务', example: true }),
  isWecom: z.boolean().optional().meta({
    description: '已弃用：历史企业微信 SSO 探测结果字段，当前不再返回',
    deprecated: true,
    example: false
  })
});
export type ProSsoConfigResponse = z.infer<typeof ProSsoConfigResponseSchema>;

/* ============================================================================
 * API: 获取系统初始化数据
 * Route: GET /api/common/system/getInitData
 * Method: GET
 * Description: 按会话鉴权返回公开前端配置；includeSubPlans 显式请求公开套餐，不依赖页面路径；模型目录独立加载
 * Tags: ['系统接口', 'Read']
 * ============================================================================ */

export const GetSystemInitDataQuerySchema = z.object({
  bufferId: z.string().optional().meta({
    example: 'system-config-20260811',
    description: '客户端已有的系统配置缓存标识；一致时服务端返回精简数据'
  }),
  includeSubPlans: BoolSchema.optional().meta({
    example: true,
    description: '显式获取公开套餐，匿名及配置缓存命中时也返回；不改变配置鉴权与字段过滤'
  })
});
export type GetSystemInitDataQuery = z.infer<typeof GetSystemInitDataQuerySchema>;

// 配置存储兼容历史扩展；传输结构只暴露声明字段，且精简响应不补业务默认值。
const ClientFeConfigsSchema = FastGPTFeConfigsSchema.partial()
  .strip()
  .extend({
    // 仅为环境变量的客户端投影，不属于可存储、可编辑的系统配置。
    showAuxiliaryGenerationRunDetail: BoolSchema.optional().meta({
      description: '是否展示辅助生成运行详情，仅由 AUXILIARY_GENERATION_SHOW_RUN_DETAIL 控制',
      example: false
    }),
    datasetMediaInlineBase64: BoolSchema.optional().meta({
      description:
        '商业版音视频知识库解析是否确定走 Base64 内联模式（受单文件 50 MiB 上限约束），仅登录态下发',
      example: false
    }),
    // SSO 根地址只在服务端访问；客户端通过能力标志展示入口，点击后按需获取授权地址。
    sso: FastGPTFeConfigsSchema.shape.sso
      .unwrap()
      .extend({
        enabled: BoolSchema.meta({ description: '是否配置了 SSO 登录服务', example: true })
      })
      .optional(),
    limit: FastGPTFeConfigsSchema.shape.limit
      .unwrap()
      .partial()
      .strip()
      .extend({
        uploadFileMaxAmount: IntSchema.optional(),
        uploadFileMaxSize: IntSchema.optional()
      })
      .optional()
  });

export const GetSystemInitDataResponseSchema = z.object({
  bufferId: z.string().optional().meta({
    example: 'system-config-20260811',
    description: '当前系统配置缓存标识；未登录时以 unAuth_v13_sso_ 开头，包含 SSO 能力状态'
  }),
  feConfigs: ClientFeConfigsSchema.optional().meta({
    description:
      '前端功能开关和链接配置；登录后仅返回 Schema 声明的公开字段，匿名统一投影登录、价格和分享聊天所需的公共字段白名单'
  }),
  subPlans: SubPlanSchema.optional().meta({
    description: '系统套餐配置；登录用户在缓存未命中时返回；includeSubPlans=true 时始终返回'
  }),
  systemVersion: z.string().optional().meta({
    example: '4.16.0',
    description: 'FastGPT 系统版本'
  })
});
export type GetSystemInitDataResponse = z.infer<typeof GetSystemInitDataResponseSchema>;

/* ============================================================================
 * API: 唤醒训练队列
 * Route: GET /api/common/system/unlockTask
 * Method: GET
 * Description: 鉴权成功后尝试恢复当前团队因欠费暂停的知识库文档训练。
 * Tags: ['系统接口', 'Write']
 * ============================================================================ */

export const UnlockSystemTaskQuerySchema = z.object({}).meta({
  description: '该接口不需要查询参数'
});
export type UnlockSystemTaskQuery = z.infer<typeof UnlockSystemTaskQuerySchema>;

export const UnlockSystemTaskResponseSchema = z.undefined().meta({
  description: '唤醒请求已处理'
});
export type UnlockSystemTaskResponse = z.infer<typeof UnlockSystemTaskResponseSchema>;

/* ============================================================================
 * API: 获取插件 Logo 重定向链接
 * Route: GET /api/system/plugin/{path}
 * Method: GET
 * Description: 校验插件 Logo 动态路径段并重定向至公开对象存储 URL
 * Tags: ['系统接口', 'Read']
 * ============================================================================ */

export const GetSystemPluginLogoPathSchema = z.object({
  path: z.string().min(1).meta({
    example: 'openai.svg',
    description:
      '插件 Logo 单个路径段示例（默认示例可直接发起请求）；多级路径请以原始 `/` 逐段拼接到 URL（如 `/api/system/plugin/models/openai.svg`），切勿将 `/` 编码为 `%2F`'
  })
});
export type GetSystemPluginLogoPath = z.infer<typeof GetSystemPluginLogoPathSchema>;

const PluginLogoPathSegmentSchema = z.string().min(1).meta({
  example: 'openai.svg',
  description: '单个非空插件 Logo 路径段'
});

// Next.js Pages Router 会把 catch-all 动态路径 `[...path]` 写入 `req.query.path`（数组或单字符串）。
export const GetSystemPluginLogoQuerySchema = z.object({
  path: z
    .union([
      PluginLogoPathSegmentSchema.transform((segment) => [segment]),
      z.array(PluginLogoPathSegmentSchema).min(1)
    ])
    .meta({
      example: ['models', 'openai.svg'],
      description: '插件 Logo 动态路径段（兼容单段字符串与非空路径段数组）'
    })
});
export type GetSystemPluginLogoQuery = z.infer<typeof GetSystemPluginLogoQuerySchema>;
