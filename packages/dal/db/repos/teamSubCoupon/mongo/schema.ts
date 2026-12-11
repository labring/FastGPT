import { Schema } from 'mongoose';
import { CouponTypeEnum } from '@fastgpt/global/support/wallet/sub/coupon/constants';
import { defineMongoCollection } from '../../../mongo/collection';
import { DAL_MONGO_COLLECTION_NAMES } from '../../_catalog/mongoCollectionNames';

export const TeamSubCouponCollectionName = 'team_sub_coupons';
export const DEFAULT_TEAM_SUB_COUPON_EXPIRE_MS = 7 * 24 * 60 * 60 * 1000;

export type TeamSubCouponMongoDoc = {
  _id: unknown;
  key: string;
  type?: string | null;
  price?: number | null;
  paidAmount?: number | null;
  transactionId?: string | null;
  description?: string | null;
  subscriptions: Record<string, unknown>[];
  createdAt?: Date | null;
  redeemedAt?: Date | null;
  redeemedTeamId?: unknown;
  expiredAt?: Date | null;
};

const TeamSubCouponMongoSchema = new Schema<TeamSubCouponMongoDoc>(
  {
    key: {
      type: String,
      required: true
    },
    type: {
      type: String,
      enum: Object.values(CouponTypeEnum)
    },
    price: Number,
    paidAmount: Number,
    transactionId: String,
    description: String,
    subscriptions: {
      type: [Object],
      required: true
    },
    createdAt: {
      type: Date,
      default: () => new Date()
    },
    redeemedAt: {
      type: Date,
      default: undefined
    },
    redeemedTeamId: {
      type: Schema.Types.ObjectId,
      ref: DAL_MONGO_COLLECTION_NAMES.teams
    },
    expiredAt: {
      type: Date,
      default: () => new Date(Date.now() + DEFAULT_TEAM_SUB_COUPON_EXPIRE_MS)
    }
  },
  {
    versionKey: false
  }
);

/**
 * 团队兑换码 MongoDB 纯声明式集合定义（零导入副作用）：
 * - 原样冻结存量唯一索引 `{ key: 1 }`（`key_1`），保证旧库零漂移升级；
 * - 新增托管复合索引 `fg_tsc_redeemed_expired_id`（`{ redeemedAt: 1, expiredAt: 1, _id: 1 }`），
 *   覆盖管理端活跃兑换码列表过滤与稳定排序（零 `COLLSCAN`、零内存 `SORT`）。
 */
export const teamSubCouponMongoCollection = defineMongoCollection<TeamSubCouponMongoDoc>({
  name: TeamSubCouponCollectionName,
  datasource: 'main',
  schema: TeamSubCouponMongoSchema,
  indexes: [
    {
      key: { key: 1 },
      options: { unique: true }
    },
    {
      key: { redeemedAt: 1, expiredAt: 1, _id: 1 },
      options: { name: 'fg_tsc_redeemed_expired_id' }
    }
  ]
});
