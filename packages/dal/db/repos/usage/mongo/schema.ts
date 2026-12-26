import { Schema, type Types } from 'mongoose';
import { UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { defineMongoCollection } from '../../../mongo/collection';

export const UsageCollectionName = 'usages';
export const USAGE_TTL_SECONDS = 360 * 24 * 60 * 60;

export type UsageMongoDoc = {
  _id: Types.ObjectId;
  teamId?: Types.ObjectId;
  tmbId?: Types.ObjectId;
  source?: `${UsageSourceEnum}`;
  appName: string;
  usageCategory?: string;
  usageScene?: string;
  relatedObjectType?: string;
  relatedObjectId?: string;
  relatedObjectName?: string;
  sourceChannel?: string;
  totalTokens?: number;
  totalPoints?: number;
  time: Date;
  appId?: Types.ObjectId;
  skillId?: Types.ObjectId;
  datasetId?: Types.ObjectId;
  trainingCollectionId?: Types.ObjectId;
  /** @deprecated 历史内嵌明细，仅保留只读兼容；新写统一落 `usage_items`。 */
  list?: unknown[];
  createdAt?: Date;
  __v?: number;
};

/**
 * 保持与存量 `usages` 物理模型完全一致：
 * - 保留默认 `versionKey`（`__v`），供训练账单零积分写入与明细补齐共享文档级锁；
 * - 保留 `timestamps: { updatedAt: 'time' }`，与旧写入路径语义等价；
 * - 保留 `list: { type: Array }`，维持新写账单默认落盘 `list: []` 的既有 BSON 形状。
 */
const UsageMongoSchema = new Schema<UsageMongoDoc>(
  {
    teamId: {
      type: Schema.Types.ObjectId,
      ref: 'teams'
    },
    tmbId: {
      type: Schema.Types.ObjectId,
      ref: 'team_members'
    },
    source: {
      type: String,
      enum: Object.values(UsageSourceEnum)
    },
    appName: {
      type: String,
      default: ''
    },
    usageCategory: String,
    usageScene: String,
    sourceChannel: String,
    relatedObjectType: String,
    relatedObjectId: String,
    relatedObjectName: String,
    totalTokens: Number,
    totalPoints: Number,
    time: {
      type: Date,
      default: () => new Date()
    },
    appId: {
      type: Schema.Types.ObjectId,
      ref: 'apps'
    },
    skillId: {
      type: Schema.Types.ObjectId,
      ref: 'agent_skills'
    },
    datasetId: {
      type: Schema.Types.ObjectId,
      ref: 'datasets'
    },
    // 文档训练的单次认领跨关账保留，旧账单不能再次开启一轮训练。
    trainingCollectionId: {
      type: Schema.Types.ObjectId,
      select: false
    },
    list: {
      type: Array
    }
  },
  {
    timestamps: {
      updatedAt: 'time'
    }
  }
);

export const usageMongoCollection = defineMongoCollection<UsageMongoDoc>({
  name: UsageCollectionName,
  datasource: 'main',
  schema: UsageMongoSchema,
  indexes: [
    {
      key: { teamId: 1, tmbId: 1, source: 1, time: 1, appName: 1, _id: -1 }
    },
    {
      key: { time: 1 },
      options: { expireAfterSeconds: USAGE_TTL_SECONDS }
    }
  ]
});
