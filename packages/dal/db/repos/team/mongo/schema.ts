import type { PointReminder } from '@fastgpt/global/support/wallet/sub/type';
import type { PointNotice } from '../repo.type';
import { Schema } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';
import { DAL_MONGO_COLLECTION_NAMES } from '../../_catalog/mongoCollectionNames';

export const TeamCollectionName = DAL_MONGO_COLLECTION_NAMES.teams;

export type TeamMongoDoc = {
  _id: unknown;
  name: string;
  ownerId?: unknown;
  avatar?: string | null;
  createTime?: Date | null;
  balance?: number | null;
  limit?: {
    lastExportDatasetTime?: Date | null;
    lastWebsiteSyncTime?: Date | null;
  } | null;
  openaiAccount?: {
    key?: string | null;
    baseUrl?: string | null;
  } | null;
  externalWorkflowVariables?: Record<string, unknown> | null;
  pointReminder?: PointReminder;
  pointNotice?: PointNotice;
  notificationAccount?: string | null;
  meta?: Record<string, unknown> | null;
  deleteTime?: Date | null;
};

const TeamMongoSchema = new Schema(
  {
    name: {
      type: String,
      required: true
    },
    ownerId: {
      type: Schema.Types.ObjectId,
      ref: DAL_MONGO_COLLECTION_NAMES.users
    },
    avatar: {
      type: String,
      default: '/icon/logo.svg'
    },
    createTime: {
      type: Date,
      default: () => Date.now()
    },
    balance: Number,
    limit: {
      lastExportDatasetTime: {
        type: Date
      },
      lastWebsiteSyncTime: {
        type: Date
      }
    },
    openaiAccount: {
      type: {
        key: String,
        baseUrl: String
      }
    },
    externalWorkflowVariables: {
      type: Object,
      default: {}
    },
    pointReminder: Schema.Types.Mixed,
    pointNotice: Object,
    notificationAccount: {
      type: String,
      required: false
    },
    meta: {
      type: Object
    },
    deleteTime: {
      type: Date
    }
  },
  {
    versionKey: false
  }
);

/**
 * `teams` MongoDB 集合声明（原地冻结 4 条既有索引，不重命名、不新增墓碑）。
 */
export const teamMongoCollection = defineMongoCollection<TeamMongoDoc>({
  name: TeamCollectionName,
  datasource: 'main',
  schema: TeamMongoSchema,
  indexes: [
    {
      key: { name: 1 }
    },
    {
      key: { ownerId: 1 }
    },
    {
      key: { createTime: -1, _id: -1 }
    },
    {
      key: { 'meta.wecom.corpId': 1 },
      options: { sparse: true, unique: true }
    }
  ]
});
