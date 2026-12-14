import { ChatIdSchema, ChatSourceReadSchema } from '../../chat/schema';
import { ChatPublishSourceSchema } from '../../chat/publishSource/type';
import { ObjectIdSchema } from '../../../common/type/mongo';
import { AppLogKeysEnum, AppLogTimespanEnum } from './constants';
import z from 'zod';
import { BoolSchema, NumSchema } from '../../../common/zod';
import { strictEnum } from '../../../common/zod/enum';

/** 应用日志列键严格写契约：用于列配置写路径、导出字段与历史配置白名单过滤。 */
export const AppLogKeyWriteSchema = strictEnum(AppLogKeysEnum, {
  reason: '应用日志列配置与导出字段名仅接受已定义的 AppLogKeysEnum'
});

/** 应用日志聚合周期严格写契约：决定统计时间桶切分口径，不可静默降级。 */
export const AppLogTimespanWriteSchema = strictEnum(AppLogTimespanEnum, {
  reason: '应用日志聚合周期决定时间桶切分规则，仅接受受支持的枚举值'
});

/** 应用日志反馈筛选严格写契约：非法值必须拒绝，防止静默放宽为全量扫描。 */
export const AppLogFeedbackTypeWriteSchema = strictEnum(
  ['all', 'has_feedback', 'good', 'bad'] as const,
  {
    reason: '应用日志反馈筛选枚举不可静默放宽为全量查询'
  }
);
export type AppLogFeedbackType = z.infer<typeof AppLogFeedbackTypeWriteSchema>;

/** 应用日志报错筛选严格写契约：非法值必须拒绝，防止静默放宽为全量扫描。 */
export const AppLogErrorFilterWriteSchema = strictEnum(['all', 'has_error'] as const, {
  reason: '应用日志报错筛选枚举不可静默放宽为全量查询'
});
export type AppLogErrorFilter = z.infer<typeof AppLogErrorFilterWriteSchema>;

/** 应用日志搜索维度严格写契约：非法值必须拒绝，防止静默回退到旧正则匹配。 */
export const AppLogSearchTypeWriteSchema = strictEnum(['title', 'chatId'] as const, {
  reason: '应用日志搜索维度枚举不可静默放宽匹配字段'
});
export type AppLogSearchType = z.infer<typeof AppLogSearchTypeWriteSchema>;

export const AppLogKeysSchema = z.object({
  key: AppLogKeyWriteSchema.meta({
    example: AppLogKeysEnum.SOURCE,
    description: '日志列标识，对应导出和列表中可展示的日志字段'
  }),
  enable: BoolSchema.meta({
    example: true,
    description: '该日志列是否在当前应用中启用'
  })
});
export type AppLogKeysType = z.infer<typeof AppLogKeysSchema>;

export const AppChatLogSchema = z.object({
  _id: ObjectIdSchema,
  appId: ObjectIdSchema,
  teamId: ObjectIdSchema,
  chatId: ChatIdSchema,
  userId: z.string(),
  publishSource: ChatPublishSourceSchema.optional(),
  source: ChatSourceReadSchema.meta({
    deprecated: true,
    description: '旧统计桶渠道类型，仅作兼容；使用 publishSource.type'
  }),
  sourceName: z.string().optional().meta({
    deprecated: true,
    description: '旧统计桶渠道名称，仅用于兼容及历史名称回退'
  }),
  createTime: z.coerce.date(),
  updateTime: z.coerce.date(),

  chatItemCount: NumSchema,
  errorCount: NumSchema,
  totalPoints: NumSchema,
  // 累计 token 消耗（含历史数据缺失，旧记录读不到时为 undefined）
  totalInputTokens: NumSchema.optional(),
  totalOutputTokens: NumSchema.optional(),
  goodFeedbackCount: NumSchema,
  badFeedbackCount: NumSchema,
  totalResponseTime: NumSchema,

  isFirstChat: BoolSchema // whether this is the user's first session in the app
});
export type AppChatLogSchema = z.infer<typeof AppChatLogSchema>;
