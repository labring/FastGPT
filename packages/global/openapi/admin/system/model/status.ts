import {
  ModelStatusProbeStatusReadSchema,
  ModelStatusProbeStatusSchema
} from '../../../../core/ai/model/status';
import { IntSchema } from '../../../../common/zod';
import { strictEnum } from '../../../../common/zod/enum';
import z from 'zod';

/** 模型当前状态，未探测过或历史未知状态时为 unknown */
const ModelStatusSchema = ModelStatusProbeStatusReadSchema;
/** 支持探测的模型类型 */
const ModelTypeSchema = strictEnum(['llm', 'embedding', 'tts', 'stt', 'rerank'], {
  reason: '模型类型与探测执行路由及数据库写入契约绑定，不可静默降级'
});

/**
 * 模型探测配置响应 Schema。
 * 对前端脱敏，仅返回 webhookTokenConfigured 布尔标记，不回传 token 原文。
 */
export const ModelStatusProbeConfigResponseSchema = z.object({
  enabled: z.boolean(),
  intervalMinutes: IntSchema.min(5).max(60),
  webhookUrl: z.string().optional(),
  webhookTokenConfigured: z.boolean()
});
export type ModelStatusProbeConfigResponse = z.infer<typeof ModelStatusProbeConfigResponseSchema>;

const WebhookUrlSchema = z.union([z.string().trim().url().max(2048), z.literal('')]);

/**
 * 修改模型状态探测配置请求体 Schema。
 * 支持增量修改：未传 webhookUrl/webhookToken 时保留旧值。
 * 支持通过 clearWebhookToken=true 显式清空已配置的 token。
 */
export const UpdateModelStatusProbeConfigBodySchema = z
  .object({
    enabled: z.boolean(),
    intervalMinutes: IntSchema.min(5).max(60),
    webhookUrl: WebhookUrlSchema.optional(),
    webhookToken: z.string().trim().max(2048).optional(),
    clearWebhookToken: z.boolean().optional().default(false)
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.clearWebhookToken && value.webhookToken) {
      ctx.addIssue({
        code: 'custom',
        path: ['webhookToken'],
        message: 'clearWebhookToken cannot be combined with webhookToken'
      });
    }
  });
export type UpdateModelStatusProbeConfigBody = z.infer<
  typeof UpdateModelStatusProbeConfigBodySchema
>;

/** 单条模型探测历史记录 Schema */
export const ModelStatusProbeRecordSchema = z.object({
  modelId: z.string(),
  name: z.string(),
  model: z.string(),
  provider: z.string(),
  type: ModelTypeSchema,
  status: ModelStatusProbeStatusSchema,
  latencyMs: z.number().nonnegative().optional(),
  attempts: IntSchema.min(1).max(4),
  error: z.string().optional(),
  startedAt: z.string(),
  requestStartedAt: z.string(),
  requestEndedAt: z.string()
});
export type ModelStatusProbeRecord = z.infer<typeof ModelStatusProbeRecordSchema>;

/** 48 小时时间线上聚合后的单根时间柱点位 Schema */
export const ModelStatusProbeTimelinePointSchema = z.object({
  startTime: z.string().meta({ description: '时间窗口开始时间 (ISO 8601)' }),
  endTime: z.string().meta({ description: '时间窗口结束时间 (ISO 8601)' }),
  status: ModelStatusProbeStatusSchema.meta({ description: '时间窗口内综合健康状态' }),
  latencyMs: z
    .number()
    .nonnegative()
    .optional()
    .meta({ description: '时间窗口内最后一次成功调用的响应耗时 (ms)' }),
  totalChecks: IntSchema.min(1).meta({ description: '时间窗口内执行探测的总次数' }),
  failedChecks: IntSchema.nonnegative().meta({ description: '时间窗口内探测失败的次数' }),
  error: z.string().optional().meta({ description: '时间窗口内最近一次失败的错误详情' })
});
export type ModelStatusProbeTimelinePoint = z.infer<typeof ModelStatusProbeTimelinePointSchema>;

/** 单个模型的健康状态及 48 小时汇总 Schema */
export const ModelStatusProbeModelSchema = z.object({
  modelId: z.string(),
  name: z.string(),
  model: z.string(),
  provider: z.string(),
  avatar: z.string().optional(),
  type: ModelTypeSchema,
  status: ModelStatusSchema,
  latest: ModelStatusProbeRecordSchema.nullable(),
  points: z.array(ModelStatusProbeTimelinePointSchema).meta({ description: '聚合后的时间柱列表' }),
  stabilityPercent: z.number().min(0).max(100),
  totalChecks: IntSchema
});
export type ModelStatusProbeModel = z.infer<typeof ModelStatusProbeModelSchema>;

/** 获取模型状态列表接口响应 Schema */
export const GetModelStatusResponseSchema = z.object({
  config: ModelStatusProbeConfigResponseSchema,
  summary: z.object({
    enabledModels: IntSchema,
    green: IntSchema,
    yellow: IntSchema,
    red: IntSchema,
    unknown: IntSchema
  }),
  models: z.array(ModelStatusProbeModelSchema),
  lastProbeTime: z.string().nullable()
});
export type GetModelStatusResponse = z.infer<typeof GetModelStatusResponseSchema>;

/** 触发全量模型探测接口响应 Schema */
export const RunModelStatusProbeResponseSchema = z.object({
  skipped: z.boolean(),
  startedAt: z.string(),
  records: z.array(ModelStatusProbeRecordSchema)
});
export type RunModelStatusProbeResponse = z.infer<typeof RunModelStatusProbeResponseSchema>;

/** 测试模型状态告警 Webhook 连通性入参 Schema */
export const TestModelStatusWebhookBodySchema = z
  .object({
    webhookUrl: WebhookUrlSchema.optional(),
    webhookToken: z.string().trim().max(2048).optional()
  })
  .strict();
export type TestModelStatusWebhookBody = z.infer<typeof TestModelStatusWebhookBodySchema>;

/** 测试模型状态告警 Webhook 响应 Schema */
export const TestModelStatusWebhookResponseSchema = z.object({
  success: z.boolean()
});
export type TestModelStatusWebhookResponse = z.infer<typeof TestModelStatusWebhookResponseSchema>;
