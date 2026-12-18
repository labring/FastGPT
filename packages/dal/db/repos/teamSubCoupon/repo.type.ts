import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { StandardSubLevelEnum, SubTypeEnum } from '@fastgpt/global/support/wallet/sub/constants';
import { CouponTypeEnum } from '@fastgpt/global/support/wallet/sub/coupon/constants';
import { PartialCustomSubConfigSchema } from '@fastgpt/global/support/wallet/sub/coupon/type';
import { SubscriptionGrantPointsSchema } from '@fastgpt/global/support/wallet/sub/type';
import { nullishToDefault, PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

/**
 * 团队兑换码单条套餐权益读契约（宽容兼容历史库中的小数积分、非对象 `customConfig` 以及未知或空枚举值，
 * 例如 v4.18.0 允许额外积分券原样落库 `customConfig: ''` 或 `level: ''`；
 * 保留原始枚举字符串由兑换入口严格校验返回 `CouponErrEnum.invalid`，由列表与详情展示入口按需降级，
 * 绝不将非法等级静默映射为可发放套餐）。
 */
export const TeamSubCouponSubReadSchema = z.object({
  type: z.string(),
  durationDay: z.number(),
  level: optionalNullToUndefined(z.string()),
  extraDatasetSize: optionalNullToUndefined(z.number()),
  totalPoints: optionalNullToUndefined(z.number()),
  customConfig: optionalNullToUndefined(z.unknown())
});
export type TeamSubCouponSubDTO = z.infer<typeof TeamSubCouponSubReadSchema>;

/** 团队兑换码单条套餐权益写契约（严进校验：新发放积分强制非负整数、标准套餐必含等级且共享部分配置校验）。 */
export const CreateTeamSubCouponSubWriteSchema = z
  .object({
    type: z.enum(SubTypeEnum),
    durationDay: z.number().positive(),
    level: z.enum(StandardSubLevelEnum).optional(),
    extraDatasetSize: z.number().nonnegative().optional(),
    totalPoints: SubscriptionGrantPointsSchema.optional(),
    customConfig: PartialCustomSubConfigSchema
  })
  .superRefine((sub, ctx) => {
    if (sub.type === SubTypeEnum.standard && !sub.level) {
      ctx.addIssue({
        code: 'custom',
        path: ['level'],
        message: 'Standard subscription coupon requires level'
      });
    }
  });
export type CreateTeamSubCouponSubWriteInput = z.input<typeof CreateTeamSubCouponSubWriteSchema>;

/**
 * 团队兑换码领域读模型契约：
 * - 兼容旧 Schema 中 `type` / `createdAt` / `expiredAt` / `redeemedAt` / `redeemedTeamId` 缺失或为 `null` 的历史记录
 * - 将 `redeemedTeamId` 归一化为小写 24-hex `EntityId`
 */
export const TeamSubCouponReadSchema = z.object({
  _id: EntityIdSchema,
  key: z.string().min(1),
  type: optionalNullToUndefined(z.string()),
  price: optionalNullToUndefined(z.number()),
  paidAmount: optionalNullToUndefined(z.number()),
  transactionId: optionalNullToUndefined(z.string()),
  description: optionalNullToUndefined(z.string()),
  subscriptions: nullishToDefault(z.array(TeamSubCouponSubReadSchema), () => []),
  createdAt: optionalNullToUndefined(PersistedDateSchema),
  redeemedAt: optionalNullToUndefined(PersistedDateSchema),
  redeemedTeamId: optionalNullToUndefined(EntityIdSchema),
  expiredAt: optionalNullToUndefined(PersistedDateSchema)
});
export type TeamSubCouponDTO = z.infer<typeof TeamSubCouponReadSchema>;

/** 管理端活跃兑换码列表窄投影读契约（仅暴露未兑换且未过期列表所需字段）。 */
export const TeamSubCouponActiveListItemReadSchema = TeamSubCouponReadSchema.pick({
  key: true,
  subscriptions: true
}).extend({
  expiredAt: PersistedDateSchema
});
export type TeamSubCouponActiveListItemDTO = z.infer<typeof TeamSubCouponActiveListItemReadSchema>;

/** 批量创建团队兑换码写契约。 */
export const CreateTeamSubCouponWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  key: z.string().min(1),
  type: z.enum(CouponTypeEnum),
  price: z.number().nonnegative().optional(),
  paidAmount: z.number().nonnegative().optional(),
  transactionId: z.string().optional(),
  description: z.string().optional(),
  subscriptions: z.array(CreateTeamSubCouponSubWriteSchema).min(1),
  createdAt: PersistedDateSchema.optional(),
  redeemedAt: PersistedDateSchema.optional(),
  redeemedTeamId: EntityIdStringSchema.optional(),
  expiredAt: PersistedDateSchema.optional()
});
export type CreateTeamSubCouponWriteInput = z.input<typeof CreateTeamSubCouponWriteSchema>;

export type TeamSubCouponRepository = {
  findByKey: (params: { key: string } & DbReadOptions) => Promise<TeamSubCouponDTO | null>;
  listActive: (params?: DbReadOptions) => Promise<TeamSubCouponActiveListItemDTO[]>;
  createMany: (
    params: { items: readonly CreateTeamSubCouponWriteInput[] } & DbWriteOptions
  ) => Promise<number>;
  markRedeemedByKey: (params: { key: string; teamId: string } & DbWriteOptions) => Promise<boolean>;
  disableByKeys: (params: { keys: readonly string[] } & DbWriteOptions) => Promise<number>;
};
