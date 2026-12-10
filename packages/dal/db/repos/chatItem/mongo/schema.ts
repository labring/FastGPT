import { Schema, type Types } from 'mongoose';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import {
  ChatRoleMap,
  ChatSourceTypeEnum,
  type ChatRoleEnum
} from '@fastgpt/global/core/chat/constants';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { defineMongoCollection } from '../../../mongo/collection';

/** 物理集合名保持历史原位 `chatitems`（禁止复数化或改名）。 */
export const ChatItemCollectionName = 'chatitems';

export type ChatItemAdminFeedbackMongoDoc = {
  datasetId?: string;
  collectionId?: string;
  feedbackDataId?: string;
  /** 历史版本写入的字段名（对应 feedbackDataId），保留兼容存量数据读取。 */
  dataId?: string;
  q?: string;
  a?: string;
};

export type ChatItemMongoDoc = {
  _id: Types.ObjectId;
  teamId: Types.ObjectId;
  tmbId: Types.ObjectId;
  userId?: Types.ObjectId;
  chatId: string;
  sourceType?: ChatSourceTypeEnum;
  dataId: string;
  /** 历史物理字段名，业务语义为 `sourceId`（App 场景为 appId，其他来源为对应资源 ID）。 */
  appId: Types.ObjectId;
  time?: Date;
  hideInUI?: boolean;
  obj: ChatRoleEnum;
  value?: unknown[];
  memories?: Record<string, unknown>;
  errorMsg?: string;
  durationSeconds?: number;
  citeCollectionIds?: string[];
  userGoodFeedback?: string | null;
  userBadFeedback?: string | null;
  customFeedbacks?: string[];
  adminFeedback?: ChatItemAdminFeedbackMongoDoc;
  isFeedbackRead?: boolean;
  deleteTime?: Date | null;
  /** 承载交互续跑数组乐观并发锁版本，与旧 Mongoose 默认 versionKey 双向互操作。 */
  __v?: number;
  /** @deprecated nodeResponses 已迁移到 chat_item_responses；保留 schema path 仅避免历史数据被误清理。 */
  [DispatchNodeResponseKeyEnum.nodeResponse]?: unknown[] | null;
};

const ChatItemMongoSchema = new Schema<ChatItemMongoDoc>(
  {
    teamId: {
      type: Schema.Types.ObjectId,
      ref: 'teams',
      required: true
    },
    tmbId: {
      type: Schema.Types.ObjectId,
      ref: 'team_members',
      required: true
    },
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'users'
    },
    chatId: {
      // 基线 Schema 误写为 require: true（Mongoose 未注册必填校验），物理层保持原校验语义，非空约束留在 CreateChatItemWriteSchema。
      type: String
    },
    sourceType: {
      type: String,
      enum: Object.values(ChatSourceTypeEnum),
      required: true
    },
    dataId: {
      // 基线 Schema 误写为 require: true（Mongoose 未注册必填校验），物理层保持原校验语义，非空约束留在 CreateChatItemWriteSchema。
      type: String,
      default: () => getNanoid(24)
    },
    // 历史物理字段名，业务语义为 sourceId；App 场景才是真实 appId。
    appId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    time: {
      type: Date,
      default: () => new Date()
    },
    hideInUI: {
      type: Boolean,
      default: false
    },
    obj: {
      type: String,
      required: true,
      enum: Object.keys(ChatRoleMap)
    },
    value: {
      type: Array,
      default: []
    },
    // Field memory
    memories: Object,
    errorMsg: String,
    durationSeconds: Number,
    citeCollectionIds: [String],
    // Feedback
    userGoodFeedback: String,
    userBadFeedback: String,
    customFeedbacks: [String],
    adminFeedback: {
      type: {
        datasetId: String,
        collectionId: String,
        feedbackDataId: String,
        // 历史版本写入的字段名（对应 feedbackDataId），保留 schema path 以兼容存量数据读取。
        dataId: String,
        q: String,
        a: String
      }
    },
    isFeedbackRead: Boolean,
    deleteTime: {
      type: Date,
      default: null
    },
    /** @deprecated nodeResponses 已迁移到 chat_item_responses；保留 schema path 仅避免历史数据被误清理。 */
    [DispatchNodeResponseKeyEnum.nodeResponse]: {
      type: Array,
      default: undefined
    }
  },
  {
    timestamps: false
  }
);

export const chatItemMongoCollection = defineMongoCollection<ChatItemMongoDoc>({
  name: ChatItemCollectionName,
  datasource: 'main',
  schema: ChatItemMongoSchema,
  // 100% 原位冻结全部 8 个存量索引，保持升级期零索引重建与零选项漂移。
  indexes: [
    // delete by app / delete by chat id / close custom feedback
    { key: { appId: 1, chatId: 1, dataId: 1 } },
    { key: { sourceType: 1, appId: 1, chatId: 1, dataId: 1 } },
    // Get histories
    { key: { appId: 1, chatId: 1, deleteTime: 1 } },
    { key: { sourceType: 1, appId: 1, chatId: 1, deleteTime: 1 } },
    // get chatitem list, anchor filter
    { key: { appId: 1, chatId: 1, _id: -1 } },
    { key: { sourceType: 1, appId: 1, chatId: 1, _id: -1 } },
    // Query by role (AI/Human), get latest chat item, permission check
    { key: { appId: 1, chatId: 1, obj: 1, _id: -1 } },
    { key: { sourceType: 1, appId: 1, chatId: 1, obj: 1, _id: -1 } }
  ]
});
