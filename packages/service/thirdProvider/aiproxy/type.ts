import z from 'zod';
import { ChannelStatusReadSchema } from '@fastgpt/global/core/ai/model/channel';

export const AIPROXY_LIST_PAGE_SIZE = 100;
export const MAX_AIPROXY_LIST_ALL_PAGES = 50;
export const AIPROXY_BATCH_STATUS_CONCURRENCY = 5;

export type ChannelStatus = 1 | 2; // 1 = 启用, 2 = 禁用

/** Raw system channel (aiproxy ChannelResponse) */
export type AiproxyChannel = {
  id: number;
  name: string;
  type: number;
  key?: string;
  base_url?: string;
  models: string[];
  model_mapping?: Record<string, string>;
  priority?: number;
  status: ChannelStatus;
  sets?: string[];
  configs?: Record<string, unknown>;
  used_amount?: number;
  request_count?: number;
  retry_count?: number;
  balance?: number;
  created_at?: number;
  accessed_at?: number;
};

/** GET /api/channel/{id}/models 中 FastGPT 使用的字段；其他元数据不参与模型配置生成。 */
export const AiproxyChannelModelSchema = z.looseObject({
  // 模型创建会裁去首尾空白，目录 ID 必须能原样用作模型名和渠道标识。
  id: z
    .string()
    .min(1)
    .refine((id) => id === id.trim(), {
      message: 'Model ID has leading or trailing whitespace'
    }),
  name: z.string().optional(),
  context_length: z.number().optional(),
  architecture: z.looseObject({ output_modalities: z.array(z.string()).optional() }).optional(),
  top_provider: z
    .looseObject({
      context_length: z.number().optional(),
      max_completion_tokens: z.number().optional()
    })
    .optional()
});
export const AiproxyChannelModelsSchema = z.array(AiproxyChannelModelSchema);
export type AiproxyChannelModel = z.infer<typeof AiproxyChannelModelSchema>;

/** Raw member channel (aiproxy GroupChannelResponse) — system channel fields + group_id */
export type AiproxyGroupChannel = AiproxyChannel & {
  group_id: string;
};

const optionalNullable = <T extends z.ZodTypeAny>(schema: T) =>
  schema
    .nullable()
    .transform((value) => value ?? undefined)
    .optional();

/**
 * `listAll` 全量拉取校验后的渠道列表项契约：
 * - 强制要求正整数 `id` 与字符串 `name`（覆盖清理删除与创建后按名反查 ID 契约）；
 * - 其余字段允许精简搜索响应缺省，并容忍 Go 序列化输出的 `null` 切片/映射归一为 `undefined`。
 */
export const AiproxyChannelListItemSchema = z.looseObject({
  id: z.number().int().positive(),
  name: z.string(),
  type: optionalNullable(z.number().int()),
  key: optionalNullable(z.string()),
  base_url: optionalNullable(z.string()),
  models: optionalNullable(z.array(z.string())),
  model_mapping: optionalNullable(z.record(z.string(), z.string())),
  priority: optionalNullable(z.number()),
  status: optionalNullable(ChannelStatusReadSchema),
  sets: optionalNullable(z.array(z.string())),
  configs: optionalNullable(z.record(z.string(), z.unknown())),
  used_amount: optionalNullable(z.number()),
  request_count: optionalNullable(z.number()),
  retry_count: optionalNullable(z.number()),
  balance: optionalNullable(z.number()),
  created_at: optionalNullable(z.number()),
  accessed_at: optionalNullable(z.number()),
  group_id: optionalNullable(z.string())
});
export type AiproxyChannelListItem = z.infer<typeof AiproxyChannelListItemSchema>;

/** Write payload (aiproxy AddChannelRequest) */
export type AddChannelData = {
  name: string;
  type: number;
  key: string;
  base_url?: string;
  models: string[];
  model_mapping?: Record<string, string>;
  priority?: number;
  status?: ChannelStatus;
  sets?: string[];
  configs?: Record<string, unknown>;
};

/** AI Proxy 渠道更新为 patch 语义，未提供的字段保持原值。 */
export type UpdateChannelData = Partial<AddChannelData>;

export type ChannelListResult<T = AiproxyChannel> = {
  channels: T[];
  total: number;
};

export type ChannelListParams = {
  page?: number;
  perPage?: number;
  search?: string;
};

export type BatchChannelStatusResult = {
  succeededIds: number[];
  failures: Array<{ id: number; error: unknown }>;
};

export type AiproxyLogUsage = {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  cache_creation_tokens?: number;
  cached_tokens?: number;
};

export type AiproxyLogItem = {
  id: number;
  request_id?: string;
  token_name?: string;
  model: string;
  channel?: number;
  group_channel_id?: number;
  mode?: number;
  created_at: number;
  request_at: number;
  code: number;
  usage?: AiproxyLogUsage;
  endpoint?: string;
  content?: string;
  retry_times?: number;
  ttfb_milliseconds?: number;
  ip?: string;
};

export type AiproxyLogDetail = {
  request_body?: string;
  response_body?: string;
  request_body_truncated?: boolean;
  response_body_truncated?: boolean;
};

export type AiproxyLogSearchParams = {
  requestId?: string;
  channelId?: number;
  modelName?: string;
  codeType?: 'all' | 'success' | 'error' | number;
  startTimestamp?: number;
  endTimestamp?: number;
  pageNum?: number;
  pageSize?: number;
};

export type AiproxyLogSearchResult = {
  list: (AiproxyLogItem & { channel: number })[];
  total: number;
};

export type AiproxyDashboardParams = {
  channelId?: number;
  model?: string;
  startTimestamp?: number;
  endTimestamp?: number;
  timezone?: string;
  timespan?: string;
};

export type AiproxyDashboardSummaryItem = {
  channel_id?: number;
  group_channel_id?: number;
  model: string;
  request_count: number;
  used_amount: number;
  exception_count: number;
  total_time_milliseconds: number;
  total_ttfb_milliseconds: number;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  cache_creation_tokens: number;
  total_tokens: number;
  max_rpm: number;
  max_tpm: number;
  cache_hit_count: number;
};

export type AiproxyDashboardPoint = {
  timestamp: number;
  summary: AiproxyDashboardSummaryItem[];
};

export type AiproxyTypeMetaItem = {
  defaultBaseUrl: string;
  keyHelp: string;
  name: string;
};

export type AiproxyEnvelope<T> = {
  success?: boolean;
  message?: string;
  data?: T;
};
