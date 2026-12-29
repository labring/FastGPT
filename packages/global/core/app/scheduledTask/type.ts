import z from 'zod';
import { strictEnum } from '../../../common/zod/enum';

/** 单个应用最多创建的定时任务数量 */
export const SCHEDULED_TASK_LIMIT = 20;

/** HH:mm, 24h */
const TIME_OF_DAY = /^([01]\d|2[0-3]):([0-5]\d)$/;

const TimezoneSchema = z
  .string()
  .min(1)
  .meta({ description: 'IANA timezone ID, e.g. Asia/Shanghai' });

const IsoDatetime = z
  .string()
  .refine((v) => !Number.isNaN(Date.parse(v)), { message: 'invalid ISO datetime' });

/** 5 段 Linux crontab（分 时 日 月 周），不含秒和年份 */
const Cron5Field = z
  .string()
  .trim()
  .refine((v) => v.split(/\s+/).length === 5, { message: 'cron must have exactly 5 fields' })
  .refine((v) => v.split(/\s+/).every((f) => /^[\dA-Za-z*,\-/?]+$/.test(f)), {
    message: 'cron field contains invalid characters'
  });

export const ScheduledRuleSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('daily'),
    timezone: TimezoneSchema,
    time: z.string().regex(TIME_OF_DAY, { message: 'time must be HH:mm' })
  }),
  z.object({
    type: z.literal('weekly'),
    timezone: TimezoneSchema,
    time: z.string().regex(TIME_OF_DAY, { message: 'time must be HH:mm' }),
    /** 0=周日..6=周六，至少一天，不重复 */
    weekdays: z.array(z.number().int().min(0).max(6)).min(1)
  }),
  z.object({
    type: z.literal('interval'),
    timezone: TimezoneSchema,
    /** minute 1-59 / hour 1-23 / day 1-30 */
    intervalValue: z.number().int().min(1).max(30),
    // 写路径协议强校验边界：interval 单位是持久化规则协议字段，不可静默降级。
    intervalUnit: strictEnum(['minute', 'hour', 'day'] as const, {
      reason: 'scheduled task interval unit is a persisted rule protocol field'
    })
  }),
  z.object({
    type: z.literal('once'),
    timezone: TimezoneSchema,
    runAt: IsoDatetime
  }),
  z.object({
    type: z.literal('cron'),
    timezone: TimezoneSchema,
    cronString: Cron5Field,
    /** AI 辅助生成时的自然语言描述，非空时摘要展示该描述（Figma「自定义」生成后态）。 */
    cronPrompt: z.string().max(500).optional()
  })
]);
export type ScheduledRuleType = z.infer<typeof ScheduledRuleSchema>;

/**
 * 随版本保存的任务规则（编辑器工作副本 / 传输 / 存储）：只约束字段类型，不校验取值。
 * 未填完的任务允许随应用保存，取值的完整校验在发布时进行（见 validateScheduledRule）。
 */
export const ScheduledRuleDraftSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('daily'),
    timezone: z.string(),
    time: z.string()
  }),
  z.object({
    type: z.literal('weekly'),
    timezone: z.string(),
    time: z.string(),
    weekdays: z.array(z.number())
  }),
  z.object({
    type: z.literal('interval'),
    timezone: z.string(),
    intervalValue: z.number(),
    // interval 单位是持久化规则协议字段，不可静默降级。
    intervalUnit: strictEnum(['minute', 'hour', 'day'] as const, {
      reason: 'scheduled task interval unit is a persisted rule protocol field'
    })
  }),
  z.object({
    type: z.literal('once'),
    timezone: z.string(),
    runAt: z.string()
  }),
  z.object({
    type: z.literal('cron'),
    timezone: z.string(),
    cronString: z.string(),
    cronPrompt: z.string().max(500).optional()
  })
]);
export type ScheduledRuleDraftType = z.infer<typeof ScheduledRuleDraftSchema>;

export const ScheduledGlobalVariableSchema = z.object({
  key: z.string().min(1).max(100),
  value: z.string().max(4000)
});

export const ScheduledTaskFileSchema = z.object({
  name: z.string().min(1).max(255),
  size: z.number().nonnegative().optional()
});

export const ScheduledTaskInputSchema = z.object({
  name: z.string().trim().min(1).max(50),
  enabled: z.boolean(),
  rule: ScheduledRuleSchema,
  globalVariables: z.array(ScheduledGlobalVariableSchema).max(100).default([]),
  presetText: z.string().max(100000).default(''),
  files: z.array(ScheduledTaskFileSchema).max(20).default([])
});
export type ScheduledTaskInputType = z.infer<typeof ScheduledTaskInputSchema>;

/**
 * 编辑器工作副本里的单个定时任务：`id` 为客户端生成的稳定标识（跨保存/克隆保持不变，
 * 服务端按 `clientId` 原样持久化），行主键 `_id` 在每次版本写入时重新生成。
 */
export const ScheduledTaskClientItemSchema = ScheduledTaskInputSchema.extend({
  id: z.string().trim().min(1).max(64),
  rule: ScheduledRuleDraftSchema
});
export type ScheduledTaskClientItemType = z.infer<typeof ScheduledTaskClientItemSchema>;

export type ScheduledTaskRecordType = ScheduledTaskInputType & {
  _id: string;
  appId: string;
  teamId: string;
  /** 任务归属的应用版本 ID（必填，编辑副本按版本读写）。 */
  versionId: string;
  /** 是否为当前已发布生效的任务行。 */
  isPublished: boolean;
  nextRunAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

/** AI 辅助生成 Cron 请求体 */
export const GenerateCronPromptBodySchema = z.object({
  prompt: z.string().trim().min(1).max(500)
});
export type GenerateCronPromptBodyType = z.infer<typeof GenerateCronPromptBodySchema>;

/** AI 辅助生成 Cron 响应 */
export const GenerateCronPromptResponseSchema = z.object({
  cron: z.string()
});
export type GenerateCronPromptResponseType = z.infer<typeof GenerateCronPromptResponseSchema>;
