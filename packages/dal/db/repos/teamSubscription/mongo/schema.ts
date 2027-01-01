import { Schema } from 'mongoose';
import {
  StandardSubLevelEnum,
  SubModeEnum,
  SubTypeEnum
} from '@fastgpt/global/support/wallet/sub/constants';
import { defineMongoCollection } from '../../../mongo/collection';
import { DAL_MONGO_COLLECTION_NAMES } from '../../_catalog/mongoCollectionNames';

export const TeamSubscriptionCollectionName = 'team_subscriptions';

export type TeamSubscriptionMongoDoc = {
  _id: unknown;
  teamId: unknown;
  type: string;
  startTime?: Date | null;
  expiredTime?: Date | null;

  currentMode?: string | null;
  nextMode?: string | null;
  currentSubLevel?: string | null;
  nextSubLevel?: string | null;

  maxTeamMember?: number | null;
  maxApp?: number | null;
  maxDataset?: number | null;

  requestsPerMinute?: number | null;
  teamModelRequestsPerMinute?: number | null;
  chatHistoryStoreDuration?: number | null;
  maxDatasetSize?: number | null;
  websiteSyncPerDataset?: number | null;
  appRegistrationCount?: number | null;
  auditLogStoreDuration?: number | null;
  ticketResponseTime?: number | null;
  customDomain?: number | null;

  maxUploadFileSize?: number | null;
  maxUploadFileCount?: number | null;

  canHideShareBrandOverride?: boolean | null;
  enableSandbox?: boolean | null;

  totalPoints?: number | null;
  surplusPoints?: number | null;

  currentExtraDatasetSize?: number | null;
};

const TeamSubscriptionMongoSchema = new Schema<TeamSubscriptionMongoDoc>(
  {
    teamId: {
      type: Schema.Types.ObjectId,
      ref: DAL_MONGO_COLLECTION_NAMES.teams,
      required: true
    },
    type: {
      type: String,
      enum: Object.values(SubTypeEnum),
      required: true
    },
    startTime: {
      type: Date,
      default: () => new Date()
    },
    expiredTime: {
      type: Date,
      required: true
    },

    // standard sub
    currentMode: {
      type: String,
      enum: Object.values(SubModeEnum)
    },
    nextMode: {
      type: String,
      enum: Object.values(SubModeEnum)
    },
    currentSubLevel: {
      type: String,
      enum: Object.values(StandardSubLevelEnum)
    },
    nextSubLevel: {
      type: String,
      enum: Object.values(StandardSubLevelEnum)
    },
    maxTeamMember: Number,
    maxApp: Number,
    maxDataset: Number,

    // custom level configurations
    requestsPerMinute: Number,
    teamModelRequestsPerMinute: Number,
    chatHistoryStoreDuration: Number,
    maxDatasetSize: Number,
    websiteSyncPerDataset: Number,
    appRegistrationCount: Number,
    auditLogStoreDuration: Number,
    ticketResponseTime: Number,
    customDomain: Number,

    maxUploadFileSize: Number,
    maxUploadFileCount: Number,

    canHideShareBrandOverride: Boolean,
    enableSandbox: Boolean,

    // stand sub and extra points sub. Plan total points
    totalPoints: Number,
    // plan surplus points
    surplusPoints: Number,

    // extra dataset size
    currentExtraDatasetSize: Number
  },
  {
    versionKey: false
  }
);

/**
 * 团队订阅 MongoDB 纯声明式集合定义（零导入副作用）：
 * 原位保留存量 5 个冻结索引（含 `type: 'standard'` 部分唯一索引），并增量补建 ESR 复合索引
 * `fg_tsub_type_lvl_exp_v1`，保证旧库零漂移原地升级。
 */
export const teamSubscriptionMongoCollection = defineMongoCollection<TeamSubscriptionMongoDoc>({
  name: TeamSubscriptionCollectionName,
  datasource: 'main',
  schema: TeamSubscriptionMongoSchema,
  indexes: [
    // Get plan by expiredTime
    {
      key: { expiredTime: -1, currentSubLevel: 1 }
    },
    // Admin plan list pagination.
    {
      key: { startTime: -1, _id: -1 }
    },
    // Get team plan
    {
      key: { teamId: 1, type: 1, expiredTime: -1 }
    },
    // timer task. Get extraPoints / expiring-soon plans by (type, expiredTime)
    {
      key: { type: 1, expiredTime: -1, currentSubLevel: 1 }
    },
    // ESR index for standard plan expiration scans/deletes filtered by currentSubLevel (avoids scanning expired free plans)
    {
      key: { type: 1, currentSubLevel: 1, expiredTime: -1 },
      options: { name: 'fg_tsub_type_lvl_exp_v1' }
    },
    // Unique standard plan per (teamId, currentSubLevel)
    {
      key: {
        teamId: 1,
        type: 1,
        currentSubLevel: 1
      },
      options: {
        unique: true,
        partialFilterExpression: { type: SubTypeEnum.standard }
      }
    }
  ]
});
