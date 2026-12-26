import z from 'zod';
import { OffsetPaginationParamsSchema, OffsetPaginationResponseSchema } from '../../../../api';
import { IntSchema, queryArrayParam } from '../../../../../common/zod';
import { strictEnum } from '../../../../../common/zod/enum';
import {
  ChannelConfigSchema,
  ChannelInfoSchema,
  ChannelManualStatusSchema,
  ChannelStatusReadSchema
} from '../../../../../core/ai/model/channel';
import { ChannelTypeSchema } from '../../../../../core/ai/model/scope';
import { I18nStringSchema } from '../../../../../common/i18n/type';

const OptionalIntSchema = z.preprocess(
  (value) => (value === '' || value === undefined ? undefined : value),
  IntSchema.optional()
);

const MAX_CHANNEL_NAME_LENGTH = 128;
const MAX_CHANNEL_KEY_LENGTH = 4096;
const MAX_CHANNEL_BASE_URL_LENGTH = 512;
export const MAX_CHANNEL_MODELS_PER_WRITE = 2000;
const MAX_CHANNEL_SETS_PER_WRITE = 50;
export const MAX_CHANNEL_BATCH_IDS = 200;

const DAY_MS = 24 * 60 * 60 * 1000;
export const TEAM_CHANNEL_LOG_MAX_RANGE_MS = 7 * DAY_MS;
export const SYSTEM_CHANNEL_LOG_MAX_RANGE_MS = 31 * DAY_MS;
export const CHANNEL_DASHBOARD_MINUTE_MAX_RANGE_MS = 2 * DAY_MS;
export const CHANNEL_DASHBOARD_HOUR_MAX_RANGE_MS = 8 * DAY_MS;
export const TEAM_CHANNEL_DASHBOARD_DAY_MAX_RANGE_MS = 90 * DAY_MS;
export const SYSTEM_CHANNEL_DASHBOARD_DAY_MAX_RANGE_MS = 366 * DAY_MS;

// AI Proxy 按数字位数解析 Unix 时间戳（10 位按秒、13 位按毫秒）；
// 统一收口为 13 位 Unix 毫秒整数，避免 10 位秒级或 16 位微秒级输入绕过毫秒跨度上限校验。
const MIN_UNIX_MS_TIMESTAMP = 1_000_000_000_000;
const MAX_UNIX_MS_TIMESTAMP = 9_999_999_999_999;
const UnixMillisecondTimestampSchema =
  IntSchema.min(MIN_UNIX_MS_TIMESTAMP).max(MAX_UNIX_MS_TIMESTAMP);

const ChannelModelMappingWriteSchema = z
  .record(z.string(), z.string())
  .refine((mapping) => Object.keys(mapping).length <= MAX_CHANNEL_MODELS_PER_WRITE, {
    message: `model_mapping cannot exceed ${MAX_CHANNEL_MODELS_PER_WRITE} entries`
  });

// 写入侧收严长度与数组上限，读取侧继续沿用宽松的 ChannelConfigSchema / ChannelInfoSchema 兼容存量数据。
const ChannelWriteFieldsSchema = ChannelConfigSchema.extend({
  name: z.string().max(MAX_CHANNEL_NAME_LENGTH).meta({ description: '渠道名' }),
  key: z.string().max(MAX_CHANNEL_KEY_LENGTH).meta({ description: 'aiproxy 原生 API Key 凭证' }),
  base_url: z
    .string()
    .max(MAX_CHANNEL_BASE_URL_LENGTH)
    .optional()
    .meta({ description: '自定义端点覆盖' }),
  models: z
    .array(z.string())
    .max(MAX_CHANNEL_MODELS_PER_WRITE)
    .meta({ description: '渠道服务的上游模型名（与模型 model 字段匹配）' }),
  model_mapping: ChannelModelMappingWriteSchema.optional().meta({
    description: '公共名 → 上游实际名映射'
  }),
  sets: z
    .array(z.string())
    .max(MAX_CHANNEL_SETS_PER_WRITE)
    .optional()
    .meta({ description: '模型集合，默认 default' })
});

// AI Proxy 渠道管理 Schema
// 渠道归属类型：system 为系统渠道，team 为团队成员渠道

// ═══ Shared channel payload (create/update) ═══
// Mirrors aiproxy AddChannelRequest (core/controller/channel.go).
// status is narrowed to the literal union (1=启用 / 2=禁用) so the parsed body
// is directly assignable to the service AddChannelData type without casts.
// ═══ POST /api/core/ai/model/channel/create ═══
// The caller declares the channel kind explicitly (channelType) — the server does
// not infer it from the role, so root can create member channels too (root is
// also a team admin). groupId is never sent; it is always derived from the session.
export const CreateChannelBodySchema = ChannelWriteFieldsSchema.extend({
  channelType: ChannelTypeSchema.meta({
    description: 'system=系统渠道（root 专用）；team=本人所在团队的成员渠道'
  })
});
export type CreateChannelBody = z.infer<typeof CreateChannelBodySchema>;

/** POST /api/core/ai/model/channel/create：返回实际创建的渠道身份，前端无需按名称反查。 */
export const CreateChannelResponseSchema = z.object({
  id: IntSchema.positive().meta({ example: 12, description: '实际创建的 AIProxy 渠道 ID' })
});
export type CreateChannelResponse = z.infer<typeof CreateChannelResponseSchema>;

// ═══ PUT /api/core/ai/model/channel/update ═══
// AI Proxy 使用 patch 语义：未提供的字段保持不变，显式空值才会覆盖已有配置。
// 渠道编辑场景优先使用增量字段（addModels/removeModels、setModelMapping/removeModelMappingKeys），
// 在服务端锁内基于最新渠道快照合并，避免过期表单覆盖并发导入或手动绑定。
export const UpdateChannelBodySchema = ChannelWriteFieldsSchema.partial()
  .extend({
    id: z.number().int().meta({ example: 12, description: 'aiproxy 渠道 ID' }),
    channelType: ChannelTypeSchema.meta({
      description: 'system=系统渠道（root 专用）；team=成员渠道'
    }),
    addModels: z
      .array(z.string())
      .max(MAX_CHANNEL_MODELS_PER_WRITE)
      .optional()
      .meta({ description: '增量追加的上游模型名，与 models 互斥' }),
    removeModels: z
      .array(z.string())
      .max(MAX_CHANNEL_MODELS_PER_WRITE)
      .optional()
      .meta({ description: '增量移除的上游模型名，与 models 互斥' }),
    setModelMapping: ChannelModelMappingWriteSchema.optional().meta({
      description: '增量新增或更新的模型别名映射，与 model_mapping 互斥'
    }),
    removeModelMappingKeys: z
      .array(z.string())
      .max(MAX_CHANNEL_MODELS_PER_WRITE)
      .optional()
      .meta({ description: '增量移除的模型别名键，与 model_mapping 互斥' })
  })
  .superRefine((data, ctx) => {
    if (
      data.models !== undefined &&
      (data.addModels !== undefined || data.removeModels !== undefined)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['models'],
        message: 'models cannot be combined with addModels or removeModels'
      });
    }
    if (
      data.model_mapping !== undefined &&
      (data.setModelMapping !== undefined || data.removeModelMappingKeys !== undefined)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['model_mapping'],
        message: 'model_mapping cannot be combined with setModelMapping or removeModelMappingKeys'
      });
    }
  });
export type UpdateChannelBody = z.infer<typeof UpdateChannelBodySchema>;

// ═══ DELETE /api/core/ai/model/channel/delete ═══
// Resource id via query — same convention as model delete (DeleteModelQuerySchema).
export const DeleteChannelQuerySchema = z.object({
  id: IntSchema.meta({ example: 12, description: 'aiproxy 渠道 ID' }),
  channelType: ChannelTypeSchema.meta({
    description: 'system=系统渠道（root 专用）；team=成员渠道'
  })
});
export type DeleteChannelQuery = z.infer<typeof DeleteChannelQuerySchema>;

export const ChannelModelItemSchema = z.object({
  modelId: z.string().meta({ description: '平台模型 ID' }),
  name: z.string().meta({ description: '模型展示名' }),
  model: z.string().meta({ description: '上游 provider model 名' })
});
export type ChannelModelItem = z.infer<typeof ChannelModelItemSchema>;

export const DeleteChannelResponseSchema = z.object({
  affectedModels: z
    .array(ChannelModelItemSchema)
    .meta({ description: '仅关联该渠道的模型（删除后不可调用）' })
});
export type DeleteChannelResponse = z.infer<typeof DeleteChannelResponseSchema>;

// ═══ POST /api/core/ai/model/channel/status ═══
// POST carries id + status in the body (no GET-style query precedent exists for status ops).
export const UpdateChannelStatusBodySchema = z.object({
  id: z.number().int().meta({ example: 12, description: 'aiproxy 渠道 ID' }),
  status: ChannelManualStatusSchema.meta({ description: '1=启用 / 2=禁用' }),
  channelType: ChannelTypeSchema.meta({
    description: 'system=系统渠道（root 专用）；team=成员渠道'
  })
});
export type UpdateChannelStatusBody = z.infer<typeof UpdateChannelStatusBodySchema>;

// ═══ POST /api/core/ai/model/channel/batch ═══
export const BatchDeleteChannelsBodySchema = z.object({
  action: z.literal('delete'),
  ids: z
    .array(z.number().int())
    .min(1)
    .max(MAX_CHANNEL_BATCH_IDS)
    .meta({ description: `待删除的渠道 ID 列表，单次最多 ${MAX_CHANNEL_BATCH_IDS} 个` }),
  channelType: ChannelTypeSchema.meta({
    description: 'system=系统渠道（root 专用）；team=成员渠道'
  })
});
export type BatchDeleteChannelsBody = z.infer<typeof BatchDeleteChannelsBodySchema>;

export const BatchDeleteChannelsResponseSchema = z.object({
  affectedModels: z.array(ChannelModelItemSchema).meta({ description: '受影响的模型清单' })
});
export type BatchDeleteChannelsResponse = z.infer<typeof BatchDeleteChannelsResponseSchema>;

export const BatchUpdateChannelsStatusBodySchema = z.object({
  action: z.literal('status'),
  ids: z
    .array(z.number().int())
    .min(1)
    .max(MAX_CHANNEL_BATCH_IDS)
    .meta({ description: `待更新状态的渠道 ID 列表，单次最多 ${MAX_CHANNEL_BATCH_IDS} 个` }),
  status: ChannelManualStatusSchema.meta({ description: '1=启用 / 2=禁用' }),
  channelType: ChannelTypeSchema.meta({
    description: 'system=系统渠道（root 专用）；team=成员渠道'
  })
});
export type BatchUpdateChannelsStatusBody = z.infer<typeof BatchUpdateChannelsStatusBodySchema>;

export const BatchChannelBodySchema = z.discriminatedUnion('action', [
  BatchDeleteChannelsBodySchema,
  BatchUpdateChannelsStatusBodySchema
]);
export type BatchChannelBody = z.infer<typeof BatchChannelBodySchema>;

export type BatchChannelResponse = BatchDeleteChannelsResponse | void;

// ═══ GET /api/core/ai/model/channel/models ═══
export const GetChannelModelsQuerySchema = z.object({
  id: IntSchema.meta({ example: 12, description: 'aiproxy 渠道 ID' }),
  channelType: ChannelTypeSchema.meta({
    description: 'system=系统渠道（root 专用）；team=成员渠道'
  })
});
export type GetChannelModelsQuery = z.infer<typeof GetChannelModelsQuerySchema>;

export const ChannelModelsResponseSchema = z.object({
  models: z.array(ChannelModelItemSchema).meta({ description: '渠道桶内全部关联模型' })
});
export type ChannelModelsResponse = z.infer<typeof ChannelModelsResponseSchema>;

// ═══ GET /api/core/ai/model/channel/affectedModels ═══
export const GetAffectedModelsQuerySchema = z.object({
  ids: queryArrayParam(z.array(IntSchema).min(1).max(MAX_CHANNEL_BATCH_IDS)).meta({
    example: [12],
    description: `待检查的渠道 ID 列表，单次最多 ${MAX_CHANNEL_BATCH_IDS} 个`
  }),
  channelType: ChannelTypeSchema
});
export type GetAffectedModelsQuery = z.infer<typeof GetAffectedModelsQuerySchema>;

export const AffectedModelsResponseSchema = z.object({
  affectedModels: z.array(ChannelModelItemSchema)
});
export type AffectedModelsResponse = z.infer<typeof AffectedModelsResponseSchema>;

// ═══ GET /api/core/ai/model/channel/list ═══
// AIProxy 只支持整页，禁止将非整页偏移静默向下取整。
const channelPage = OffsetPaginationParamsSchema.refine(
  ({ offset, pageSize }) => offset % pageSize === 0,
  { path: ['offset'], message: 'offset must be a multiple of pageSize' }
);
export const ListChannelsQuerySchema = channelPage.safeExtend({
  search: z.string().optional().meta({ description: '模糊搜索关键字（名称、模型等）' }),
  channelType: ChannelTypeSchema.optional().meta({
    description: 'system=系统渠道（仅 root）；team=当前登录成员本人的私有渠道'
  })
});
export type ListChannelsQuery = z.infer<typeof ListChannelsQuerySchema>;

export const ChannelListItemSchema = z.object({
  id: z.number().int().meta({ example: 12, description: 'aiproxy 渠道 ID' }),
  name: z.string(),
  type: z.number().int().meta({ description: '提供商类型' }),
  status: ChannelStatusReadSchema.meta({
    description: '渠道运行状态：0=未知 / 1=启用 / 2=手动禁用 / 3=自动禁用'
  }),
  keyConfigured: ChannelInfoSchema.shape.keyConfigured,
  models: z.array(z.string()).meta({ description: '上游模型名列表' }),
  model_mapping: z.record(z.string(), z.string()).optional(),
  configs: ChannelConfigSchema.shape.configs.meta({
    description: '可公开的渠道配置，仅包含聊天上游协议，不返回其他提供商配置',
    example: { chat_upstream_protocol: 'responses' }
  }),
  base_url: z.string().optional(),
  priority: z.number().int().optional(),
  sets: z.array(z.string()).optional(),
  used_amount: z.number().optional(),
  request_count: z.number().optional(),
  created_at: z.number().optional().meta({ description: '创建时间（Unix 毫秒）' }),
  group_id: z
    .string()
    .optional()
    .meta({ description: '成员渠道的 groupId（fastgpt:tmb:<tmbId>）；系统渠道无此字段' }),
  relatedModelCount: z.number().meta({ description: '关联的模型数（同归属桶内模型名匹配数）' })
});
export type ChannelListItem = z.infer<typeof ChannelListItemSchema>;

export const ListChannelsResponseSchema = OffsetPaginationResponseSchema(ChannelListItemSchema);
export type ListChannelsResponse = z.infer<typeof ListChannelsResponseSchema>;

/* ============================================================================
 * API: 获取渠道类型展示与表单元数据
 * Route: GET /api/core/ai/model/channel/providerMetas
 * Method: GET
 * Description: 登录用户按需获取协议名称、排序、图标、官网、默认地址及 Key 提示
 * Tags: ['Model', 'Channel', 'Read']
 * ============================================================================ */
export const ProviderMetaItemSchema = z.object({
  defaultBaseUrl: z.string().meta({
    example: 'https://api.openai.com/v1',
    description: '协议默认请求地址；上游不支持时为空'
  }),
  keyHelp: z
    .string()
    .meta({ example: 'sk-...', description: 'API Key 格式提示；上游不支持时为空' }),
  name: z.string().meta({ example: 'OpenAI', description: '上游协议名，保留现有字符串契约' }),
  displayName: I18nStringSchema.optional().meta({
    description: '协议多语言展示名称',
    example: { en: 'OpenAI', 'zh-CN': 'OpenAI' }
  }),
  avatar: z.string().optional().meta({ description: '协议图标', example: 'model/openai' }),
  website: z.string().optional().meta({ description: '协议官网', example: 'https://openai.com' }),
  order: IntSchema.nonnegative().optional().meta({
    description: 'Plugin 协议目录中的原始顺序，从 0 开始；缺省时排列在有顺序的类型之后',
    example: 0
  }),
  canCreate: z
    .boolean()
    .meta({ description: '上游支持且有展示元数据时允许作为新建渠道选项', example: true })
});
export type ProviderMetaItem = z.infer<typeof ProviderMetaItemSchema>;

export const ProviderMetasResponseSchema = z
  .record(z.string().regex(/^\d+$/), ProviderMetaItemSchema)
  .meta({ description: '渠道类型 ID → 协议元信息' });
export type ProviderMetasResponse = z.infer<typeof ProviderMetasResponseSchema>;

/* ============================================================================
 * API: 查询模型渠道调用日志
 * Route: GET /api/core/ai/model/channel/logs
 * Method: GET
 * Description: 按当前登录成员推导的渠道范围查询 aiproxy 日志
 * Tags: ['Model', 'Channel', 'Log', 'Read']
 * ============================================================================ */

export const ChannelObservabilityScopeSchema = ChannelTypeSchema.meta({
  example: 'team',
  description: 'system=系统渠道（仅 root）；team=当前成员本人的私有渠道'
});
export type ChannelObservabilityScope = z.infer<typeof ChannelObservabilityScopeSchema>;

export const GetChannelLogsQuerySchema = channelPage
  .safeExtend({
    channelType: ChannelObservabilityScopeSchema,
    requestId: z.string().optional().meta({ example: 'req_xxx', description: '请求 ID' }),
    channelId: OptionalIntSchema.meta({ example: 12, description: '渠道 ID；为空表示全部渠道' }),
    modelName: z.string().optional().meta({ example: 'gpt-4o', description: '上游模型名' }),
    codeType: strictEnum(['all', 'success', 'error'] as const, {
      reason: '渠道日志响应状态筛选仅接受受支持的枚举值，非法值需返回 400 避免静默放宽为全部日志'
    })
      .optional()
      .meta({
        example: 'all',
        description: '响应状态分类'
      }),
    // 全仓生产代码与测试均无依赖 0,0 全量扫描的调用方；system/team 统一要求 13 位 Unix 毫秒整数，
    // 防止负数、双 0、半边为 0 或秒/微秒级歧义输入绕过时间窗口上限触发无界或超窗查询。
    startTimestamp: UnixMillisecondTimestampSchema.meta({
      example: 1787500800000,
      description: '查询开始时间（13 位 Unix 毫秒整数）'
    }),
    endTimestamp: UnixMillisecondTimestampSchema.meta({
      example: 1787673599999,
      description:
        '查询结束时间（13 位 Unix 毫秒整数；FastGPT 入参跨度上限 team 7 天、system 31 天）'
    })
  })
  .superRefine((data, ctx) => {
    if (data.endTimestamp < data.startTimestamp) {
      ctx.addIssue({
        code: 'custom',
        path: ['endTimestamp'],
        message: 'endTimestamp must be greater than or equal to startTimestamp'
      });
      return;
    }

    const maxRangeMs =
      data.channelType === 'team' ? TEAM_CHANNEL_LOG_MAX_RANGE_MS : SYSTEM_CHANNEL_LOG_MAX_RANGE_MS;
    if (data.endTimestamp - data.startTimestamp > maxRangeMs) {
      ctx.addIssue({
        code: 'custom',
        path: ['endTimestamp'],
        message: `Query time range cannot exceed ${maxRangeMs / DAY_MS} days for ${data.channelType} channel logs`
      });
    }
  });
export type GetChannelLogsQuery = z.infer<typeof GetChannelLogsQuerySchema>;

export const ChannelLogUsageSchema = z.object({
  cache_creation_tokens: IntSchema.optional().meta({
    example: 0,
    description: '缓存创建 Token 数'
  }),
  cached_tokens: IntSchema.optional().meta({ example: 0, description: '缓存命中 Token 数' }),
  input_tokens: IntSchema.optional().meta({ example: 100, description: '输入 Token 数' }),
  output_tokens: IntSchema.optional().meta({ example: 20, description: '输出 Token 数' }),
  total_tokens: IntSchema.optional().meta({ example: 120, description: '总 Token 数' })
});
export type ChannelLogUsage = z.infer<typeof ChannelLogUsageSchema>;

export const ChannelLogListItemSchema = z.object({
  token_name: z.string().optional().meta({ example: 'default', description: 'aiproxy Token 名' }),
  model: z.string().meta({ example: 'gpt-4o', description: '上游模型名' }),
  request_id: z.string().optional().meta({ example: 'req_xxx', description: '请求 ID' }),
  id: IntSchema.meta({ example: 1001, description: '日志 ID' }),
  channel: IntSchema.meta({ example: 12, description: '归一化后的渠道 ID' }),
  mode: IntSchema.optional().meta({ example: 1, description: '请求模式' }),
  created_at: IntSchema.meta({ example: 1787670000000, description: '完成时间（Unix 毫秒）' }),
  request_at: IntSchema.meta({ example: 1787669999000, description: '请求时间（Unix 毫秒）' }),
  code: IntSchema.meta({ example: 200, description: '上游响应状态码' }),
  usage: ChannelLogUsageSchema.optional().meta({ description: 'Token 用量' }),
  endpoint: z
    .string()
    .optional()
    .meta({ example: '/v1/chat/completions', description: '请求端点' }),
  content: z.string().optional().meta({ example: 'upstream error', description: '错误摘要' }),
  retry_times: IntSchema.optional().meta({ example: 0, description: '重试次数' }),
  ttfb_milliseconds: IntSchema.optional().meta({ example: 300, description: '首字延迟（毫秒）' }),
  ip: z.string().optional().meta({ example: '127.0.0.1', description: '请求 IP' })
});
export type ChannelLogListItem = z.infer<typeof ChannelLogListItemSchema>;

export const GetChannelLogsResponseSchema =
  OffsetPaginationResponseSchema(ChannelLogListItemSchema);
export type GetChannelLogsResponse = z.infer<typeof GetChannelLogsResponseSchema>;

/* ============================================================================
 * API: 获取模型渠道调用日志详情
 * Route: GET /api/core/ai/model/channel/logDetail
 * Method: GET
 * Description: 在当前登录成员的渠道范围内获取指定日志请求与响应详情
 * Tags: ['Model', 'Channel', 'Log', 'Read']
 * ============================================================================ */

export const GetChannelLogDetailQuerySchema = z.object({
  channelType: ChannelObservabilityScopeSchema,
  id: IntSchema.meta({ example: 1001, description: '日志 ID' })
});
export type GetChannelLogDetailQuery = z.infer<typeof GetChannelLogDetailQuerySchema>;

export const GetChannelLogDetailResponseSchema = z.object({
  request_body: z.string().optional().meta({ example: '{}', description: '请求体' }),
  response_body: z.string().optional().meta({ example: '{}', description: '响应体' }),
  request_body_truncated: z
    .boolean()
    .optional()
    .meta({ example: false, description: '请求体是否被截断' }),
  response_body_truncated: z
    .boolean()
    .optional()
    .meta({ example: false, description: '响应体是否被截断' })
});
export type GetChannelLogDetailResponse = z.infer<typeof GetChannelLogDetailResponseSchema>;

/* ============================================================================
 * API: 查询模型渠道监控数据
 * Route: GET /api/core/ai/model/channel/dashboard
 * Method: GET
 * Description: 按当前登录成员推导的渠道范围查询 aiproxy 时序监控数据
 * Tags: ['Model', 'Channel', 'Monitoring', 'Read']
 * ============================================================================ */

export const GetChannelDashboardQuerySchema = z
  .object({
    channelType: ChannelObservabilityScopeSchema,
    channelId: OptionalIntSchema.meta({ example: 12, description: '渠道 ID；为空表示全部渠道' }),
    model: z.string().optional().meta({ example: 'gpt-4o', description: '上游模型名' }),
    startTimestamp: UnixMillisecondTimestampSchema.optional().meta({
      example: 1787500800000,
      description: '查询开始时间（13 位 Unix 毫秒整数；team 作用域或 minute 粒度必填）'
    }),
    endTimestamp: UnixMillisecondTimestampSchema.optional().meta({
      example: 1787673599999,
      description:
        '查询结束时间（13 位 Unix 毫秒整数；FastGPT 入参跨度上限 minute 2 天、hour 8 天、day team 90 天 / system 366 天）'
    }),
    timezone: z.string().meta({ example: 'Asia/Shanghai', description: 'IANA 时区名' }),
    timespan: strictEnum(['day', 'hour', 'minute'], {
      reason: '渠道监控聚合粒度直接透传 AI Proxy 时序查询，拒绝非法粒度并由 parseApiInput 返回 400'
    }).meta({
      example: 'hour',
      description: '统计粒度'
    })
  })
  .superRefine((data, ctx) => {
    const { startTimestamp, endTimestamp } = data;
    const hasStart = startTimestamp !== undefined;
    const hasEnd = endTimestamp !== undefined;

    if (hasStart !== hasEnd) {
      ctx.addIssue({
        code: 'custom',
        path: [hasStart ? 'endTimestamp' : 'startTimestamp'],
        message: 'startTimestamp and endTimestamp must be provided together'
      });
      return;
    }

    if (startTimestamp === undefined || endTimestamp === undefined) {
      if (data.channelType === 'team' || data.timespan === 'minute') {
        ctx.addIssue({
          code: 'custom',
          path: ['startTimestamp'],
          message:
            data.channelType === 'team'
              ? 'startTimestamp and endTimestamp are required for team channel dashboard'
              : 'startTimestamp and endTimestamp are required when timespan is minute'
        });
      }
      return;
    }

    if (endTimestamp < startTimestamp) {
      ctx.addIssue({
        code: 'custom',
        path: ['endTimestamp'],
        message: 'endTimestamp must be greater than or equal to startTimestamp'
      });
      return;
    }

    const maxRangeMs = (() => {
      if (data.timespan === 'minute') return CHANNEL_DASHBOARD_MINUTE_MAX_RANGE_MS;
      if (data.timespan === 'hour') return CHANNEL_DASHBOARD_HOUR_MAX_RANGE_MS;
      return data.channelType === 'team'
        ? TEAM_CHANNEL_DASHBOARD_DAY_MAX_RANGE_MS
        : SYSTEM_CHANNEL_DASHBOARD_DAY_MAX_RANGE_MS;
    })();

    if (endTimestamp - startTimestamp > maxRangeMs) {
      ctx.addIssue({
        code: 'custom',
        path: ['endTimestamp'],
        message: `Query time range cannot exceed ${maxRangeMs / DAY_MS} days for ${data.channelType} channel dashboard (${data.timespan})`
      });
    }
  });
export type GetChannelDashboardQuery = z.infer<typeof GetChannelDashboardQuerySchema>;

export const ChannelDashboardSummarySchema = z.object({
  channel_id: IntSchema.optional().meta({ example: 12, description: '归一化后的渠道 ID' }),
  model: z.string().meta({ example: 'gpt-4o', description: '上游模型名' }),
  request_count: IntSchema.optional().default(0).meta({ example: 10, description: '请求数' }),
  used_amount: z.number().optional().default(0).meta({ example: 1.2, description: '使用金额' }),
  exception_count: IntSchema.optional().default(0).meta({ example: 1, description: '异常请求数' }),
  total_time_milliseconds: IntSchema.optional().default(0).meta({
    example: 10000,
    description: '总请求耗时（毫秒）'
  }),
  total_ttfb_milliseconds: IntSchema.optional().default(0).meta({
    example: 2000,
    description: '总首字延迟（毫秒）'
  }),
  input_tokens: IntSchema.optional()
    .default(0)
    .meta({ example: 1000, description: '输入 Token 数' }),
  output_tokens: IntSchema.optional()
    .default(0)
    .meta({ example: 200, description: '输出 Token 数' }),
  cached_tokens: IntSchema.optional()
    .default(0)
    .meta({ example: 600, description: '缓存读取 Token 数，包含在输入 Token 数内' }),
  cache_creation_tokens: IntSchema.optional()
    .default(0)
    .meta({ example: 100, description: '缓存创建 Token 数，包含在输入 Token 数内' }),
  total_tokens: IntSchema.optional().default(0).meta({ example: 1200, description: '总 Token 数' }),
  max_rpm: IntSchema.optional().default(0).meta({ example: 10, description: '最大 RPM' }),
  max_tpm: IntSchema.optional().default(0).meta({ example: 1200, description: '最大 TPM' }),
  cache_hit_count: IntSchema.optional().default(0).meta({ example: 0, description: '缓存命中次数' })
});
export type ChannelDashboardSummary = z.infer<typeof ChannelDashboardSummarySchema>;

export const ChannelDashboardPointSchema = z.object({
  timestamp: IntSchema.meta({ example: 1787666400, description: '时间点（Unix 秒）' }),
  summary: z.array(ChannelDashboardSummarySchema).meta({ description: '该时间点的模型统计' })
});
export type ChannelDashboardPoint = z.infer<typeof ChannelDashboardPointSchema>;

export const GetChannelDashboardResponseSchema = z
  .array(ChannelDashboardPointSchema)
  .meta({ description: '渠道监控时序数据' });
export type GetChannelDashboardResponse = z.infer<typeof GetChannelDashboardResponseSchema>;
