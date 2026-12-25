import { fallbackEnum, optionalFallbackEnum, strictEnum } from '../../../common/zod/enum';
import z from 'zod';
import { StandardSubLevelEnum, SubModeEnum, SubTypeEnum } from './constants';
import { ObjectIdSchema } from '../../../common/type/mongo';
import { BoolSchema, IntSchema, NumSchema } from '../../../common/zod';

/** 发放额度使用非负安全整数，计费扣减和剩余余额可以保留小数。 */
export const SubscriptionGrantPointsSchema = z.int().nonnegative();

/**
 * Static plan config, stored in global.systemInstanceConfig.commercial.subPlans
 */
export const TeamStandardSubPlanItemSchema = z.object({
  name: z.string().optional(),
  desc: z.string().optional(),
  price: z.number(),

  totalPoints: SubscriptionGrantPointsSchema,
  maxTeamMember: z.int(),
  maxAppAmount: z.int(),
  maxDatasetAmount: z.int(),
  maxDatasetSize: z.int(),

  requestsPerMinute: z.int().optional(), // QPM
  teamModelRequestsPerMinute: z.int().nonnegative().optional(), // 团队模型 QPM，0 或未配置表示不支持使用团队模型
  appRegistrationCount: z.int().optional(), // 应用备案数量
  chatHistoryStoreDuration: z.int(), // 历史记录保留天数
  websiteSyncPerDataset: z.int().optional(), // 站点同步最大页面
  auditLogStoreDuration: z.int().optional(), // 审计日志保留天数
  ticketResponseTime: z.int().optional(), // 工单支持时间
  customDomain: z.int().optional(), // 自定义域名数量

  maxUploadFileSize: z.int().optional(), // 最大上传文件大小（MB）
  maxUploadFileCount: z.int().optional(), // 最大上传文件数量

  canHideShareBrand: BoolSchema.optional().meta({
    description: '是否允许持久关闭免登录链接 FastGPT 水印',
    example: false
  }),
  enableSandbox: z.boolean().optional(), // 虚拟机

  // 定制套餐
  priceDescription: z.string().optional(), // 价格描述
  customFormUrl: z.string().optional(), // 自定义表单 URL
  customDescriptions: z.array(z.string()).optional(), // 自定义描述

  // Active
  annualBonusPoints: SubscriptionGrantPointsSchema.optional(), // 年度赠送积分

  /** 企微设置 */
  wecom: z
    .object({
      price: z.number().describe('企微价格'),
      points: SubscriptionGrantPointsSchema.describe('企微积分')
    })
    .nullish(),

  /** @deprecated */
  pointPrice: z.number().optional()
});
export type TeamStandardSubPlanItemType = z.infer<typeof TeamStandardSubPlanItemSchema>;

/** 定制套餐允许只保存覆盖字段，未配置的权益在使用时继承高级版。 */
export const CustomStandardSubPlanItemSchema = TeamStandardSubPlanItemSchema.partial();
export type CustomStandardSubPlanItemType = Partial<TeamStandardSubPlanItemType>;

export type StandSubPlanLevelMapType = Partial<
  Record<StandardSubLevelEnum, TeamStandardSubPlanItemType>
>;
const StandSubPlanLevelMapObjectSchema = z.object({
  [StandardSubLevelEnum.free]: TeamStandardSubPlanItemSchema.optional(),
  [StandardSubLevelEnum.basic]: TeamStandardSubPlanItemSchema.optional(),
  [StandardSubLevelEnum.advanced]: TeamStandardSubPlanItemSchema.optional(),
  [StandardSubLevelEnum.custom]: CustomStandardSubPlanItemSchema.optional(),
  [StandardSubLevelEnum.experience]: TeamStandardSubPlanItemSchema.optional(),
  [StandardSubLevelEnum.team]: TeamStandardSubPlanItemSchema.optional(),
  [StandardSubLevelEnum.enterprise]: TeamStandardSubPlanItemSchema.optional()
});
export const StandSubPlanLevelMapSchema =
  StandSubPlanLevelMapObjectSchema as z.ZodType<StandSubPlanLevelMapType>;

export const PointsPackageItemSchema = z.object({
  points: SubscriptionGrantPointsSchema,
  month: z.int(),
  price: z.number(),
  activityBonusPoints: SubscriptionGrantPointsSchema.optional() // 活动赠送积分
});
export type PointsPackageItem = z.infer<typeof PointsPackageItemSchema>;

const OptionalConfigDateInputSchema = z.preprocess(
  (value) => (value === '' || value === null ? undefined : value),
  z.coerce.date().optional()
);

const emptyValueToUndefined = (value: unknown) =>
  value === '' || value === null ? undefined : value;
const configOptionalIntegerInputSchema = z.preprocess(emptyValueToUndefined, IntSchema.optional());
const configOptionalNumberInputSchema = z.preprocess(emptyValueToUndefined, NumSchema.optional());

const TeamStandardSubPlanItemInputSchema = TeamStandardSubPlanItemSchema.extend({
  price: NumSchema.nonnegative(),
  totalPoints: IntSchema,
  maxTeamMember: IntSchema,
  maxAppAmount: IntSchema,
  maxDatasetAmount: IntSchema,
  maxDatasetSize: IntSchema,
  requestsPerMinute: configOptionalIntegerInputSchema,
  teamModelRequestsPerMinute: configOptionalIntegerInputSchema,
  appRegistrationCount: configOptionalIntegerInputSchema,
  chatHistoryStoreDuration: IntSchema,
  websiteSyncPerDataset: configOptionalIntegerInputSchema,
  auditLogStoreDuration: configOptionalIntegerInputSchema,
  ticketResponseTime: configOptionalIntegerInputSchema,
  customDomain: configOptionalIntegerInputSchema,
  maxUploadFileSize: configOptionalIntegerInputSchema,
  maxUploadFileCount: configOptionalIntegerInputSchema,
  annualBonusPoints: configOptionalIntegerInputSchema,
  pointPrice: configOptionalNumberInputSchema,
  wecom: z
    .object({
      price: NumSchema.nonnegative(),
      points: IntSchema
    })
    .nullish()
});

const CustomStandardSubPlanItemInputSchema = z.preprocess((value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;

  return Object.fromEntries(
    Object.entries(value).filter(
      ([, fieldValue]) => fieldValue !== '' && fieldValue !== null && fieldValue !== undefined
    )
  );
}, TeamStandardSubPlanItemInputSchema.partial());

const StandSubPlanLevelMapInputSchema = z.object({
  [StandardSubLevelEnum.free]: TeamStandardSubPlanItemInputSchema.optional(),
  [StandardSubLevelEnum.basic]: TeamStandardSubPlanItemInputSchema.optional(),
  [StandardSubLevelEnum.advanced]: TeamStandardSubPlanItemInputSchema.optional(),
  [StandardSubLevelEnum.custom]: CustomStandardSubPlanItemInputSchema.optional(),
  [StandardSubLevelEnum.experience]: TeamStandardSubPlanItemInputSchema.optional(),
  [StandardSubLevelEnum.team]: TeamStandardSubPlanItemInputSchema.optional(),
  [StandardSubLevelEnum.enterprise]: TeamStandardSubPlanItemInputSchema.optional()
});

/** 保存系统套餐配置时的兼容输入；输出始终满足稳定的持久化结构。 */
export const SubPlanInputSchema = z
  .object({
    [SubTypeEnum.standard]: StandSubPlanLevelMapInputSchema.optional(),
    [SubTypeEnum.extraDatasetSize]: z.object({ price: NumSchema.nonnegative() }).optional(),
    [SubTypeEnum.extraPoints]: z
      .object({
        packages: z.array(
          PointsPackageItemSchema.extend({
            points: IntSchema,
            month: IntSchema,
            price: NumSchema.nonnegative(),
            activityBonusPoints: configOptionalIntegerInputSchema
          })
        )
      })
      .optional(),
    planDescriptionUrl: z.string().optional(),
    appRegistrationUrl: z.string().optional(),
    communitySupportTip: z.string().optional(),
    activityExpirationTime: OptionalConfigDateInputSchema
  })
  .transform((subPlans) => SubPlanSchema.parse(subPlans));

export const SubPlanSchema = z.object({
  [SubTypeEnum.standard]: StandSubPlanLevelMapSchema.optional(),
  [SubTypeEnum.extraDatasetSize]: z.object({ price: z.number() }).optional(),
  [SubTypeEnum.extraPoints]: z.object({ packages: PointsPackageItemSchema.array() }).optional(),
  planDescriptionUrl: z.string().optional(),
  appRegistrationUrl: z.string().optional(),
  communitySupportTip: z.string().optional(),
  activityExpirationTime: z.date().optional()
});
export type SubPlanType = z.infer<typeof SubPlanSchema>;

// 仅供持久化记录和响应读取。配置、购买、续期与写入仍只接受已知等级。
export const StandardSubLevelReadSchema = fallbackEnum(StandardSubLevelEnum);
export type StandardSubLevelReadType = z.infer<typeof StandardSubLevelReadSchema>;

export const StandardSubLevelWriteSchema = strictEnum(StandardSubLevelEnum, {
  reason:
    '标准订阅套餐与账单写操作必须指定受支持的套餐等级，不得将空值或未知等级默认降级为可发放套餐'
});
/** 仅标准套餐或历史记录按需附带的等级读契约：未知值、空串与 null 统一回退为 `undefined`。 */
export const OptionalStandardSubLevelReadSchema = optionalFallbackEnum(StandardSubLevelEnum);

// v4.18.1 的账号页和购买页直接索引已知套餐映射。支持 unknown 的新页面显式声明。
export const PlanLevelFormatSchema = z.literal('extended').optional().meta({
  description: '传入 extended 支持显示未知等级，省略时仅在响应中以免费等级兼容旧页面'
});
export type PlanLevelFormat = z.infer<typeof PlanLevelFormatSchema>;

export const SubTypeWriteSchema = strictEnum(SubTypeEnum, {
  reason: '套餐类型决定标准套餐和额外资源的权益计算分支'
});
/** 套餐权益类型读契约：未知枚举值回退为 `'unknown'`，供列表与详情展示入口复用。 */
export const SubTypeReadSchema = fallbackEnum(SubTypeEnum);
export type SubTypeRead = z.infer<typeof SubTypeReadSchema>;

export const SubModeWriteSchema = strictEnum(SubModeEnum, {
  reason: '计费周期决定续期时长和价格，写操作不可推断未知周期'
});
export const SubModeReadSchema = fallbackEnum(SubModeEnum);
export type SubModeRead = z.infer<typeof SubModeReadSchema>;

export const TeamSubSchema = z.object({
  _id: ObjectIdSchema,
  teamId: ObjectIdSchema,
  type: SubTypeWriteSchema,
  startTime: z.date().nullish(),
  expiredTime: z.date().nullish(),

  currentMode: SubModeWriteSchema.optional(),
  nextMode: SubModeWriteSchema.optional(),
  currentSubLevel: StandardSubLevelReadSchema,
  nextSubLevel: StandardSubLevelReadSchema.optional(),

  maxTeamMember: z.int().nullish(),
  maxApp: z.int().nullish(),
  maxDataset: z.int().nullish(),
  // 订阅读取兼容其他环境尚未清洗的旧值，新发放统一使用 SubscriptionGrantPointsSchema。
  totalPoints: z.number(),
  annualBonusPoints: SubscriptionGrantPointsSchema.optional(),
  surplusPoints: z.number(),
  currentExtraDatasetSize: z.int().optional(),

  // 定制版特有属性
  requestsPerMinute: z.int().nullish(),
  teamModelRequestsPerMinute: z.int().nonnegative().nullish(),
  chatHistoryStoreDuration: z.int().nullish(),
  maxDatasetSize: z.int().nullish(),
  websiteSyncPerDataset: z.int().nullish(),
  appRegistrationCount: z.int().nullish(),
  auditLogStoreDuration: z.int().nullish(),
  ticketResponseTime: z.int().nullish(),
  customDomain: z.int().nullish(),
  maxUploadFileSize: z.int().nullish(),
  maxUploadFileCount: z.int().nullish(),
  canHideShareBrandOverride: z.boolean().optional(),
  enableSandbox: z.boolean().optional() // 虚拟机
});
export type TeamSubSchemaType = z.infer<typeof TeamSubSchema>;

/**
 * Merged plan type: combines DB subscription record metadata with effective plan limits
 *
 * Omits:
 * - maxApp/maxDataset from TeamSubSchema: 这些字段在 DB 中存储，但在合并后的类型中使用 maxAppAmount/maxDatasetAmount
 * - pointPrice from TeamStandardSubPlanItemSchema: 避免与 price 字段冲突
 *
 * Field priority: TeamStandardSubPlanItemSchema fields override TeamSubSchema fields when both exist
 */
export const TeamPlanStandardSchema = z.object({
  ...TeamSubSchema.omit({
    maxApp: true,
    maxDataset: true
  }).shape,
  ...TeamStandardSubPlanItemSchema.omit({
    pointPrice: true,
    price: true
  }).shape,
  currentMode: SubModeWriteSchema,
  nextMode: SubModeWriteSchema,
  nextSubLevel: StandardSubLevelReadSchema,
  totalPoints: z.number().nullable(),
  surplusPoints: z.number().nullable(),
  currentExtraDatasetSize: z.int(),
  price: z.number().optional()
});

export type TeamPlanStandardType = z.infer<typeof TeamPlanStandardSchema>;

export const PointReminderSchema = z
  .union([z.literal('default'), z.literal('off'), z.int().min(1).max(100000)])
  .meta({
    description: '团队积分提醒，默认、关闭或自定义积分阈值',
    example: 1500
  });
export type PointReminder = z.infer<typeof PointReminderSchema>;

export const TeamPlanStatusSchema = z.object({
  remainingPoints: z.number().nonnegative().nullable().optional().meta({
    description: '各生效来源可用积分之和，单位为积分。null 表示不限制，缺省表示旧版未返回',
    example: 2800
  }),
  defaultPointThreshold: z
    .number()
    .optional()
    .meta({ description: '有未过期付费套餐时返回默认提醒积分数', example: 200 }),
  pointSources: z
    .array(
      z.object({
        id: z.string().meta({ description: '套餐订阅 ID', example: '507f1f77bcf86cd799439011' }),
        standard: z
          .boolean()
          .meta({ description: '是否为主套餐，false 表示额外积分包', example: true }),
        remaining: z.number().meta({ description: '该来源剩余积分数', example: 2800 }),
        total: z
          .number()
          .meta({ description: '该来源总积分数，历史记录无总量时取剩余积分', example: 3000 }),
        expiresAt: z.number().optional().meta({
          description: '到期时间戳，单位为毫秒。历史记录无到期时间时缺省',
          example: 1893456000000
        })
      })
    )
    .optional()
    .meta({
      description: '按到期时间排列的可用积分来源，无可用来源时为空数组，旧版可缺省',
      example: []
    }),
  [SubTypeEnum.standard]: TeamPlanStandardSchema.optional(),
  totalPoints: z.number().nullable(),
  usedPoints: z.number().nullable(),
  datasetMaxSize: z.number().nullable()
});
export type TeamPlanStatusType = z.infer<typeof TeamPlanStatusSchema>;

export const ClientTeamPlanStatusSchema = TeamPlanStatusSchema.extend({
  pointReminder: PointReminderSchema.optional(),
  usedMember: z.int(),
  usedAppAmount: z.int(),
  usedDatasetSize: z.int(),
  usedDatasetIndexSize: z.int(),
  usedRegistrationCount: z.int()
});
export type ClientTeamPlanStatusType = z.infer<typeof ClientTeamPlanStatusSchema>;
