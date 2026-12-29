import z from 'zod';
import { ObjectIdSchema } from '../../../../common/type/mongo';
import { BoolSchema, IntSchema, NumSchema, optionalEmptyToUndefined } from '../../../../common/zod';
import { PaginationResponseSchema, createPaginationSchema } from '../../../api';
import {
  StandardSubLevelReadSchema,
  StandardSubLevelWriteSchema,
  PlanLevelFormatSchema,
  SubTypeWriteSchema
} from '../../../../support/wallet/sub/type';
import { SubTypeEnum } from '../../../../support/wallet/sub/constants';

export const PlanItemSchema = z.object({
  id: ObjectIdSchema.meta({ description: '订阅ID' }),
  teamId: ObjectIdSchema.meta({ description: '团队ID' }),
  type: SubTypeWriteSchema.meta({ description: '套餐类型' }),
  level: StandardSubLevelReadSchema.optional().meta({ description: '套餐等级' }),
  totalPoints: z.number().optional().meta({ description: '总积分' }),
  surplusPoints: z.number().optional().meta({ description: '剩余积分' }),
  extraDatasetSize: z.number().meta({ description: '额外知识库容量' }),
  startTime: z.date().nullish().meta({ description: '生效时间' }),
  expiredTime: z.date().nullish().meta({ description: '过期时间' }),
  teamName: z.string().optional().meta({ description: '团队名称' }),
  userName: z.string().optional().meta({ description: '所有者用户名' }),
  maxTeamMember: z.number().nullish().meta({ description: '最大团队成员数' }),
  maxApp: z.number().nullish().meta({ description: '最大应用数' }),
  maxDataset: z.number().nullish().meta({ description: '最大知识库数' }),
  maxDatasetSize: z.number().nullish().meta({ description: '最大知识库容量' }),
  requestsPerMinute: z.number().nullish().meta({ description: '每分钟请求数' }),
  teamModelRequestsPerMinute: z.number().nullish().meta({
    description: '团队模型每分钟请求数覆盖值（null 或未设置表示跟随套餐模板；0 表示显式禁止）',
    example: 60
  }),
  websiteSyncPerDataset: z.number().nullish().meta({ description: '每知识库站点同步数' }),
  chatHistoryStoreDuration: z.number().nullish().meta({ description: '聊天记录保存天数' }),
  appRegistrationCount: z.number().nullish().meta({ description: '应用注册数' }),
  auditLogStoreDuration: z.number().nullish().meta({ description: '审计日志保存天数' }),
  ticketResponseTime: z.number().nullish().meta({ description: '工单响应时间' }),
  customDomain: z.number().nullish().meta({ description: '自定义域名数' }),
  maxUploadFileSize: z.int().nullish().meta({ description: '最大上传文件大小（MB）', example: 50 }),
  maxUploadFileCount: z.int().nullish().meta({ description: '最大上传文件数', example: 10 }),
  canHideShareBrandOverride: z.boolean().optional().meta({
    description: '品牌标识控制权限覆盖，未设置时跟随套餐',
    example: true
  }),
  enableSandbox: z.boolean().optional().meta({ description: '是否启用沙盒' })
});
export type PlanItemType = z.infer<typeof PlanItemSchema>;

/* ============================================================================
 * API: 获取套餐列表
 * Route: POST /proApi/admin/wallet/plan/getPlans
 * Method: POST
 * Description: 分页获取套餐订阅列表，支持按团队所有者用户名、团队名称模糊搜索及团队ID精确搜索
 * Tags: ['Admin', 'Plans', 'Read']
 * ============================================================================ */

export const GetPlansBodySchema = createPaginationSchema({
  levelFormat: PlanLevelFormatSchema,
  username: z
    .string()
    .trim()
    .max(100)
    .optional()
    .meta({ description: '团队所有者用户名（模糊匹配）' }),
  teamName: z.string().trim().max(100).optional().meta({ description: '团队名称（模糊匹配）' }),
  teamId: optionalEmptyToUndefined(ObjectIdSchema).meta({ description: '团队ID（精确匹配）' })
});
export type GetPlansBodyType = z.infer<typeof GetPlansBodySchema>;

export const GetPlansResponseSchema = PaginationResponseSchema(PlanItemSchema);
export type GetPlansResponseType = z.infer<typeof GetPlansResponseSchema>;

// addPlans
const AddPlansBaseSchema = z.object({
  teamId: z.string().meta({ description: '团队ID' }),
  startTime: z.string().meta({ description: '开始时间' }),
  expiredTime: z.string().meta({ description: '结束时间' }),
  price: NumSchema.meta({ description: '价格' })
});

export const AddPlansBodySchema = z.discriminatedUnion('type', [
  AddPlansBaseSchema.extend({
    type: z.literal(SubTypeEnum.standard).meta({ description: '标准套餐' }),
    level: StandardSubLevelWriteSchema.meta({ description: '套餐等级' }),
    totalPoints: IntSchema.optional().meta({ description: '总积分，非负整数', example: 5000 }),
    surplusPoints: NumSchema.optional().meta({ description: '剩余积分' })
  }),
  AddPlansBaseSchema.extend({
    type: z.literal(SubTypeEnum.extraDatasetSize).meta({ description: '额外知识库容量' }),
    extraDatasetSize: NumSchema.meta({ description: '额外知识库容量' })
  }),
  AddPlansBaseSchema.extend({
    type: z.literal(SubTypeEnum.extraPoints).meta({ description: '额外积分' }),
    totalPoints: IntSchema.meta({ description: '总积分，非负整数', example: 5000 }),
    surplusPoints: NumSchema.meta({ description: '剩余积分' })
  })
]);
export type AddPlansBodyType = z.infer<typeof AddPlansBodySchema>;

// updatePlan
const UpdatePlanBaseSchema = z.object({
  id: z.string().meta({ description: '订阅ID' }),
  startTime: z.string().meta({ description: '开始时间' }),
  expiredTime: z.string().meta({ description: '结束时间' }),
  price: NumSchema.meta({ description: '价格' })
});

export const UpdatePlanBodySchema = z.discriminatedUnion('type', [
  UpdatePlanBaseSchema.extend({
    type: z.literal(SubTypeEnum.standard).meta({ description: '标准套餐' }),
    level: StandardSubLevelWriteSchema.meta({ description: '套餐等级' }),
    totalPoints: IntSchema.optional().meta({ description: '总积分，非负整数', example: 5000 }),
    surplusPoints: NumSchema.optional().meta({ description: '剩余积分' }),
    maxTeamMember: optionalEmptyToUndefined(NumSchema).meta({ description: '最大团队成员数' }),
    maxApp: optionalEmptyToUndefined(NumSchema).meta({ description: '最大应用数' }),
    maxDataset: optionalEmptyToUndefined(NumSchema).meta({ description: '最大知识库数' }),
    maxDatasetSize: optionalEmptyToUndefined(NumSchema).meta({ description: '最大知识库容量' }),
    requestsPerMinute: optionalEmptyToUndefined(NumSchema).meta({ description: '每分钟请求数' }),
    // 严格区分三态：省略保留原值（兼容老页面与关闭开关），null 或空串显式清空并跟随套餐模板，0 显式禁止。
    teamModelRequestsPerMinute: z
      .preprocess((value) => (value === '' ? null : value), IntSchema.nullable().optional())
      .optional()
      .meta({
        description:
          '团队模型每分钟请求数覆盖值（省略表示保持原值；传 null 表示清空并跟随套餐模板；0 表示显式禁止）',
        example: 60
      }),
    websiteSyncPerDataset: optionalEmptyToUndefined(NumSchema).meta({
      description: '每知识库站点同步数'
    }),
    chatHistoryStoreDuration: optionalEmptyToUndefined(NumSchema).meta({
      description: '聊天记录保存天数'
    }),
    appRegistrationCount: optionalEmptyToUndefined(NumSchema).meta({ description: '应用注册数' }),
    auditLogStoreDuration: optionalEmptyToUndefined(NumSchema).meta({
      description: '审计日志保存天数'
    }),
    ticketResponseTime: optionalEmptyToUndefined(NumSchema).meta({ description: '工单响应时间' }),
    customDomain: optionalEmptyToUndefined(NumSchema).meta({ description: '自定义域名数' }),
    maxUploadFileSize: optionalEmptyToUndefined(IntSchema).meta({
      description: '最大上传文件大小'
    }),
    maxUploadFileCount: optionalEmptyToUndefined(IntSchema).meta({
      description: '最大上传文件数'
    }),
    canHideShareBrandOverride: BoolSchema.optional().meta({
      description: '品牌标识控制权限覆盖，未设置时跟随套餐',
      example: true
    }),
    enableSandbox: z.boolean().optional().meta({ description: '是否启用沙盒' })
  }),
  UpdatePlanBaseSchema.extend({
    type: z.literal(SubTypeEnum.extraDatasetSize).meta({ description: '额外知识库容量' }),
    extraDatasetSize: NumSchema.meta({ description: '额外知识库容量' })
  }),
  UpdatePlanBaseSchema.extend({
    type: z.literal(SubTypeEnum.extraPoints).meta({ description: '额外积分' }),
    totalPoints: IntSchema.meta({ description: '总积分，非负整数', example: 5000 }),
    surplusPoints: NumSchema.meta({ description: '剩余积分' })
  })
]);
export type UpdatePlanBodyType = z.infer<typeof UpdatePlanBodySchema>;
