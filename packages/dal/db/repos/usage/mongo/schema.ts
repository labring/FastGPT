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
  relatedObjectNameIsKey?: boolean;
  sourceChannel?: string;
  totalTokens?: number;
  totalPoints?: number;
  time: Date;
  appId?: Types.ObjectId;
  skillId?: Types.ObjectId;
  datasetId?: Types.ObjectId;
  trainingCollectionId?: Types.ObjectId;
  createdAt?: Date;
  __v?: number;
};

/**
 * 保持与存量 `usages` 物理模型完全一致：
 * - 保留默认 `versionKey`（`__v`），供训练账单零积分写入与明细补齐共享文档级锁；
 * - 保留 `timestamps: { updatedAt: 'time' }`，与旧写入路径语义等价；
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
    relatedObjectNameIsKey: Boolean,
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
