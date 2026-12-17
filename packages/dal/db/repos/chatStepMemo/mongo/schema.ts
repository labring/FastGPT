import { Schema } from 'mongoose';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { defineMongoCollection } from '../../../mongo/collection';

export const ChatStepMemoCollectionName = 'chat_step_memos';

export type ChatStepMemoMongoDoc = {
  teamId: unknown;
  sourceType: ChatSourceTypeEnum;
  sourceId: unknown;
  chatId: string;
  runId: string;
  epoch: number;
  memoKey: string;
  inputDigest: string;
  outputPayload?: Record<string, unknown>;
  spillRef?: string;
  nodeResponseId?: string;
  createdAt: Date;
  expiresAt: Date;
};

const ChatStepMemoMongoSchema = new Schema(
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
    runId: {
      type: String,
      required: true
    },
    epoch: {
      type: Number,
      required: true
    },
    memoKey: {
      type: String,
      required: true
    },
    inputDigest: {
      type: String,
      required: true
    },
    outputPayload: {
      type: Schema.Types.Mixed
    },
    spillRef: {
      type: String
    },
    nodeResponseId: {
      type: String
    },
    createdAt: {
      type: Date,
      required: true
    },
    expiresAt: {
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
 * ChatStepMemo MongoDB 纯声明式集合定义（物理隔离于 chat_checkpoints，零导入副作用）：
 * - fg_chat_memo_run_key_u (22B): (runId, memoKey) 唯一索引，支撑 O(1) 写入防重与按 runId 批量预加载；
 * - fg_chat_memo_expire_ttl (23B): expiresAt TTL 索引（0 秒延迟），最长 24h 自动回收；
 * - fg_chat_memo_chat_idx (21B): (sourceType, sourceId, chatId) 复合索引，支撑删会话与删应用级联清理。
 */
export const chatStepMemoMongoCollection = defineMongoCollection<ChatStepMemoMongoDoc>({
  name: ChatStepMemoCollectionName,
  datasource: 'main',
  schema: ChatStepMemoMongoSchema,
  indexes: [
    {
      key: { runId: 1, memoKey: 1 },
      options: {
        name: 'fg_chat_memo_run_key_u',
        unique: true
      }
    },
    {
      key: { expiresAt: 1 },
      options: {
        name: 'fg_chat_memo_expire_ttl',
        expireAfterSeconds: 0
      }
    },
    {
      key: { sourceType: 1, sourceId: 1, chatId: 1 },
      options: {
        name: 'fg_chat_memo_chat_idx'
      }
    }
  ]
});
