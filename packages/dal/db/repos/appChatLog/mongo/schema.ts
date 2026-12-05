import { Schema, type Types } from 'mongoose';
import { ChatSourceEnum } from '@fastgpt/global/core/chat/constants';
import { defineMongoCollection } from '../../../mongo/collection';

export const AppChatLogCollectionName = 'app_chat_logs';

export type AppChatLogPublishSourceMongoDoc = {
  type: ChatSourceEnum | string;
  id?: Types.ObjectId | null;
};

export type AppChatLogMongoDoc = {
  _id: Types.ObjectId;
  teamId: Types.ObjectId;
  appId: Types.ObjectId;
  chatId: string;
  userId: string;
  publishSource?: AppChatLogPublishSourceMongoDoc | null;
  source: string;
  sourceName?: string | null;
  createTime: Date;
  updateTime: Date;
  chatItemCount?: number | null;
  errorCount?: number | null;
  totalPoints?: number | null;
  totalInputTokens?: number | null;
  totalOutputTokens?: number | null;
  goodFeedbackCount?: number | null;
  badFeedbackCount?: number | null;
  totalResponseTime?: number | null;
  isFirstChat?: boolean | null;
};

const AppChatLogPublishSourceMongoSchema = new Schema<AppChatLogPublishSourceMongoDoc>(
  {
    type: {
      type: String,
      enum: Object.values(ChatSourceEnum),
      required: true
    },
    id: Schema.Types.ObjectId
  },
  { _id: false }
);

const AppChatLogMongoSchema = new Schema<AppChatLogMongoDoc>(
  {
    teamId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    appId: {
      type: Schema.Types.ObjectId,
      ref: 'apps',
      required: true
    },
    chatId: {
      type: String,
      required: true
    },
    userId: {
      type: String,
      required: true
    },
    publishSource: { type: AppChatLogPublishSourceMongoSchema },
    source: {
      type: String,
      required: true
    },
    sourceName: {
      type: String
    },
    createTime: {
      type: Date,
      required: true
    },
    updateTime: {
      type: Date,
      required: true
    },
    // 累计统计字段
    chatItemCount: {
      type: Number,
      default: 0
    },
    errorCount: {
      type: Number,
      default: 0
    },
    totalPoints: {
      type: Number,
      default: 0
    },
    // 累计当前 workflow 轮次的 LLM token；由 workflowRuntimeSummary 写入。
    // 历史记录没有这两个字段，读取侧按 0 兜底。
    totalInputTokens: {
      type: Number,
      default: 0
    },
    totalOutputTokens: {
      type: Number,
      default: 0
    },
    goodFeedbackCount: {
      type: Number,
      default: 0
    },
    badFeedbackCount: {
      type: Number,
      default: 0
    },
    totalResponseTime: {
      type: Number,
      default: 0
    },
    isFirstChat: {
      type: Boolean,
      default: false
    }
  },
  {
    timestamps: false,
    versionKey: false
  }
);

/**
 * AppChatLog MongoDB 纯声明式集合定义（日志数据源 `log`，零导入副作用）。
 * 原样冻结存量 4 条业务索引，并新增 `fg_app_chat_logs_create_time` 覆盖管理后台全局趋势查询。
 */
export const appChatLogMongoCollection = defineMongoCollection<AppChatLogMongoDoc>({
  name: AppChatLogCollectionName,
  datasource: 'log',
  schema: AppChatLogMongoSchema,
  indexes: [
    // Get log users by app and time range; userId is included for the aggregation group key.
    { key: { teamId: 1, appId: 1, updateTime: -1, userId: 1 } },
    // Get chart data isFirstChat
    { key: { isFirstChat: 1, teamId: 1, appId: 1, source: 1, createTime: -1 } },
    // Detect previous chats by user and create time
    { key: { teamId: 1, appId: 1, userId: 1, createTime: 1 } },
    // Update record
    { key: { teamId: 1, appId: 1, chatId: 1 } },
    // Admin dashboard global chat trend query by createTime
    { key: { createTime: 1 }, options: { name: 'fg_app_chat_logs_create_time' } }
  ]
});
