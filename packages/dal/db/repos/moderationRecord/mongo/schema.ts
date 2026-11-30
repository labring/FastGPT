import { Schema } from 'mongoose';
import {
  ModerationActionEnum,
  ModerationStageEnum
} from '@fastgpt/global/core/plugin/moderation/constants';
import { defineMongoCollection } from '../../../mongo/collection';

export const ModerationRecordCollectionName = 'system_moderation_records';

export type ModerationRecordMongoHitDoc = {
  label: string;
  providerLabel?: string | null;
  score?: number | null;
  keywords?: string[] | null;
};

export type ModerationRecordMongoDoc = {
  teamId?: string | null;
  tmbId?: string | null;
  appId?: string | null;
  chatId?: string | null;
  responseChatItemId?: string | null;
  requestId?: string | null;
  stage: string;
  nodeId?: string | null;
  nodeName?: string | null;
  targetField?: string | null;
  content: string;
  pluginId?: string | null;
  provider?: string | null;
  verdict: string;
  keywords?: string[] | null;
  hits?: ModerationRecordMongoHitDoc[] | null;
  errorMessage?: string | null;
  actionTaken: string;
  duration?: number | null;
  createTime: Date;
};

const ModerationRecordMongoSchema = new Schema(
  {
    teamId: { type: String },
    tmbId: { type: String },
    appId: { type: String },
    chatId: { type: String },
    responseChatItemId: { type: String },
    requestId: { type: String },
    stage: {
      type: String,
      enum: Object.values(ModerationStageEnum),
      required: true
    },
    nodeId: { type: String },
    nodeName: { type: String },
    targetField: { type: String },
    content: {
      type: String,
      required: true
    },
    pluginId: { type: String },
    provider: { type: String },
    verdict: {
      type: String,
      enum: ['pass', 'suspected', 'block', 'error'],
      required: true
    },
    keywords: {
      type: [String],
      default: []
    },
    hits: {
      type: Array,
      default: []
    },
    errorMessage: { type: String },
    actionTaken: {
      type: String,
      enum: Object.values(ModerationActionEnum),
      required: true
    },
    duration: { type: Number },
    createTime: {
      type: Date,
      default: () => new Date()
    }
  },
  { versionKey: false }
);

/** ModerationRecord MongoDB 纯声明式集合定义（零导入副作用，原样冻结全部 5 条存量索引）。 */
export const moderationRecordMongoCollection = defineMongoCollection<ModerationRecordMongoDoc>({
  name: ModerationRecordCollectionName,
  datasource: 'main',
  schema: ModerationRecordMongoSchema,
  indexes: [
    // 原样保留存量现行索引键名（createTime_-1 等），零重建兼容既有 Mongo 集群
    { key: { createTime: -1 } },
    { key: { teamId: 1, createTime: -1 } },
    { key: { verdict: 1, createTime: -1 } },
    { key: { stage: 1, createTime: -1 } },
    { key: { appId: 1, createTime: -1 } }
  ]
});
