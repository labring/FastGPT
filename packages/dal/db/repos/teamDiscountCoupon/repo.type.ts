import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { DiscountCouponTypeEnum } from '@fastgpt/global/support/wallet/sub/discountCoupon/constants';
import { nullishToDefault, PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

/**
 * 团队折扣券领域读模型契约：
 * - 将 MongoDB `ObjectId` 归一化为小写 24-hex `EntityId`
 * - 可空时间列 `startTime` / `usedAt` 经 `optionalNullToUndefined` 归一为 `Date | undefined`
 * - 历史文档若缺省 `createTime` 或为 `null`，宽容归约为纪元零点（排序落末尾）而非阻断列表读取
 */
export const TeamDiscountCouponReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  type: z.enum(DiscountCouponTypeEnum),
  startTime: optionalNullToUndefined(PersistedDateSchema),
  expiredTime: PersistedDateSchema,
  usedAt: optionalNullToUndefined(PersistedDateSchema),
  createTime: nullishToDefault(PersistedDateSchema, () => new Date(0))
});
export type TeamDiscountCouponDTO = z.infer<typeof TeamDiscountCouponReadSchema>;

/** 发放团队折扣券写契约（严进校验，强制使用有效 JS `Date` 与合法 24-hex 实体 ID）。 */
export const CreateTeamDiscountCouponWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  teamId: EntityIdStringSchema,
  type: z.enum(DiscountCouponTypeEnum),
  startTime: PersistedDateSchema.optional(),
  expiredTime: PersistedDateSchema,
  usedAt: PersistedDateSchema.optional(),
  createTime: PersistedDateSchema.optional()
});
export type CreateTeamDiscountCouponWriteInput = z.input<
  typeof CreateTeamDiscountCouponWriteSchema
>;

/** 折扣券原子核销结果：不回读整行 DTO，防止无关历史脏字段在写后抛错阻断账单事务。 */
export type TeamDiscountCouponRedeemResult = 'redeemed' | 'not_found' | 'unavailable';

export type TeamDiscountCouponRepository = {
  findById: (
    params: { id: string; teamId?: string } & DbReadOptions
  ) => Promise<TeamDiscountCouponDTO | null>;
  listByTeam: (params: { teamId: string } & DbReadOptions) => Promise<TeamDiscountCouponDTO[]>;
  create: (
    params: { data: CreateTeamDiscountCouponWriteInput } & DbWriteOptions
  ) => Promise<TeamDiscountCouponDTO>;
  redeemIfActive: (
    params: { id: string; teamId?: string } & DbWriteOptions
  ) => Promise<TeamDiscountCouponRedeemResult>;
  releaseUsedById: (params: { id: string; teamId?: string } & DbWriteOptions) => Promise<boolean>;
  deleteByTeam: (params: { teamId: string } & DbWriteOptions) => Promise<number>;
};
