import z from 'zod';
import { EntityIdSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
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
  type: strictEnum(DiscountCouponTypeEnum, {
    reason: '折扣券类型涉及计费优惠计算且由 listByTeam Warn&Skip 隔离坏行，未知券类型不可静默降级'
  }),
  startTime: optionalNullToUndefined(PersistedDateSchema),
  expiredTime: PersistedDateSchema,
  usedAt: optionalNullToUndefined(PersistedDateSchema),
  createTime: nullishToDefault(PersistedDateSchema, () => new Date(0))
});
export type TeamDiscountCouponDTO = z.infer<typeof TeamDiscountCouponReadSchema>;

/** 折扣券原子核销结果：不回读整行 DTO，防止无关历史脏字段在写后抛错阻断账单事务。 */
export type TeamDiscountCouponRedeemResult = 'redeemed' | 'not_found' | 'unavailable';

export type TeamDiscountCouponRepository = {
  findById: (
    params: { id: string; teamId?: string } & DbReadOptions
  ) => Promise<TeamDiscountCouponDTO | null>;
  listByTeam: (params: { teamId: string } & DbReadOptions) => Promise<TeamDiscountCouponDTO[]>;
  redeemIfActive: (
    params: { id: string; teamId: string } & DbWriteOptions
  ) => Promise<TeamDiscountCouponRedeemResult>;
  releaseUsedById: (params: { id: string; teamId: string } & DbWriteOptions) => Promise<boolean>;
  deleteByTeam: (params: { teamId: string } & DbWriteOptions) => Promise<number>;
};
