import { Schema } from 'mongoose';
import { DiscountCouponTypeEnum } from '@fastgpt/global/support/wallet/sub/discountCoupon/constants';
import { defineMongoCollection } from '../../../mongo/collection';
import { DAL_MONGO_COLLECTION_NAMES } from '../../_catalog/mongoCollectionNames';

export const TeamDiscountCouponCollectionName = 'team_discount_coupons';

export type TeamDiscountCouponMongoDoc = {
  _id: unknown;
  teamId: unknown;
  type: string;
  startTime?: Date | null;
  expiredTime: Date;
  usedAt?: Date | null;
  createTime?: Date | null;
};

const TeamDiscountCouponMongoSchema = new Schema<TeamDiscountCouponMongoDoc>(
  {
    teamId: {
      type: Schema.Types.ObjectId,
      ref: DAL_MONGO_COLLECTION_NAMES.teams,
      required: true
    },
    type: {
      type: String,
      required: true,
      enum: Object.values(DiscountCouponTypeEnum)
    },
    startTime: Date,
    expiredTime: {
      type: Date,
      required: true
    },
    usedAt: Date,
    createTime: {
      type: Date,
      default: () => new Date()
    }
  },
  {
    versionKey: false
  }
);

/**
 * 团队折扣券 MongoDB 纯声明式集合定义（零导入副作用）：
 * - 按 Expand-Contract（N 版）移除旧 Schema 中引用不存在字段 `status` 的两条脏索引声明
 *   （`{ status: 1, type: 1 }` 与 `{ teamId: 1, status: 1 }`），不新增 `deprecated: true` 墓碑；
 *   启动期只增同步保留旧库既有索引，由 N+1 清理迁移任务统一回收。
 * - 新增托管复合索引 `fg_tdc_team_create_id`（`{ teamId: 1, createTime: -1, _id: -1 }`）
 *   同时覆盖按团队倒序列举（零 `COLLSCAN`、零内存 `SORT`）与按团队删除。
 */
export const teamDiscountCouponMongoCollection = defineMongoCollection<TeamDiscountCouponMongoDoc>({
  name: TeamDiscountCouponCollectionName,
  datasource: 'main',
  schema: TeamDiscountCouponMongoSchema,
  indexes: [
    {
      key: { teamId: 1, createTime: -1, _id: -1 },
      options: { name: 'fg_tdc_team_create_id' }
    }
  ]
});
