import { Schema } from 'mongoose';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { defineMongoCollection } from '../../../mongo/collection';

export const ChatCheckpointCollectionName = 'chat_checkpoints';

export type ChatCheckpointMongoDoc = {
  teamId: unknown;
  sourceType: ChatSourceTypeEnum;
  sourceId: unknown;
  chatId: string;
  aiChatItemDataId: string;
  usageId?: string | null;
  appVersionId?: string | null;
  scopes: Record<string, unknown>;
  pendingInterrupts: unknown[];
  version?: number;
  activeRun?: unknown;
  createdAt: Date;
  updatedAt: Date;
};

const ChatCheckpointMongoSchema = new Schema(
  {
    teamId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    sourceType: {
      type: String,
      enum: Object.values(ChatSourceTypeEnum),
      required: true
    },
    sourceId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    chatId: {
      type: String,
      required: true
    },
    aiChatItemDataId: {
      type: String,
      required: true
    },
    usageId: {
      type: String
    },
    appVersionId: {
      type: String
    },
    scopes: {
      type: Schema.Types.Mixed,
      required: true
    },
    pendingInterrupts: {
      type: [Schema.Types.Mixed],
      required: true
    },
    version: {
      type: Number
    },
    activeRun: {
      type: Schema.Types.Mixed
    },
    createdAt: {
      type: Date,
      required: true
    },
    updatedAt: {
      type: Date,
      required: true
    }
  },
  {
    minimize: false,
    timestamps: false,
    versionKey: false
  }
);

/**
 * ChatCheckpoint MongoDB 纯声明式集合定义（单条 fg_ 唯一索引，零导入副作用）：
 * 唯一索引 fg_chat_ckpt_chat_u 同时满足同一会话单活约束、O(1) 按会话读写删除，以及前导列覆盖 deleteByChats / deleteBySource。
 */
export const chatCheckpointMongoCollection = defineMongoCollection<ChatCheckpointMongoDoc>({
  name: ChatCheckpointCollectionName,
  datasource: 'main',
  schema: ChatCheckpointMongoSchema,
  indexes: [
    {
      key: { sourceType: 1, sourceId: 1, chatId: 1 },
      options: {
        name: 'fg_chat_ckpt_chat_u',
        unique: true
      }
    }
  ]
});
