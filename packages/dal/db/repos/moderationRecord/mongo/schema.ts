import { Schema } from 'mongoose';
import {
  ModerationActionEnum,
  ModerationStageEnum
} from '@fastgpt/global/core/plugin/moderation/constants';
import { ModerationRecordSchema } from '@fastgpt/global/core/plugin/moderation/type';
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
      enum: [...ModerationRecordSchema.shape.verdict.options],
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

/** ModerationRecord MongoDB 纯声明式集合定义（零导入副作用，声明带 `_id` 稳定副键的 5 条托管复合索引）。 */
export const moderationRecordMongoCollection = defineMongoCollection<ModerationRecordMongoDoc>({
  name: ModerationRecordCollectionName,
  datasource: 'main',
  schema: ModerationRecordMongoSchema,
  indexes: [
    // `system_moderation_records` 自 v4.18.0（#8240）引入，尚未随正式版本发布；
    // 直接替换为带 `_id: -1` 稳定副键的 `fg_` 托管超集索引（<= 28B），确保同毫秒分页严格确定且无内存 SORT。
    {
      key: { createTime: -1, _id: -1 },
      options: { name: 'fg_mod_rec_ctime_id' }
    },
    {
      key: { teamId: 1, createTime: -1, _id: -1 },
      options: { name: 'fg_mod_rec_team_ctime_id' }
    },
    {
      key: { verdict: 1, createTime: -1, _id: -1 },
      options: { name: 'fg_mod_rec_verdict_ctime_id' }
    },
    {
      key: { stage: 1, createTime: -1, _id: -1 },
      options: { name: 'fg_mod_rec_stage_ctime_id' }
    },
    {
      key: { appId: 1, createTime: -1, _id: -1 },
      options: { name: 'fg_mod_rec_app_ctime_id' }
    }
  ]
});
