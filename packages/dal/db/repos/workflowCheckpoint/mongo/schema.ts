import { Schema } from 'mongoose';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { defineMongoCollection } from '../../../mongo/collection';
import { WorkflowCheckpointStatusValues } from '../repo.type';

export const WorkflowCheckpointCollectionName = 'workflow_checkpoints';

export type WorkflowCheckpointMongoDoc = {
  teamId: unknown;
  sourceType: ChatSourceTypeEnum;
  sourceId: unknown;
  chatId: string;
  aiChatItemDataId: string;
  usageId?: string | null;
  status: (typeof WorkflowCheckpointStatusValues)[number];
  answeredByDataId?: string | null;
  scopes: Record<string, unknown>;
  pendingInterrupts: unknown[];
  createdAt: Date;
  updatedAt: Date;
  expiresAt: Date;
};

const WorkflowCheckpointMongoSchema = new Schema(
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
    status: {
      type: String,
      enum: WorkflowCheckpointStatusValues,
      required: true
    },
    answeredByDataId: {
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
    createdAt: {
      type: Date,
      required: true
    },
    updatedAt: {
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

/** WorkflowCheckpoint MongoDB 纯声明式集合定义（4 条 fg_ 托管索引，零导入副作用）。 */
export const workflowCheckpointMongoCollection = defineMongoCollection<WorkflowCheckpointMongoDoc>({
  name: WorkflowCheckpointCollectionName,
  datasource: 'main',
  schema: WorkflowCheckpointMongoSchema,
  indexes: [
    // 1. 强不变量 + 活跃断点 O(1) 查询：同一会话同一时刻最多 1 条 active 断点（23B）
    {
      key: { sourceType: 1, sourceId: 1, chatId: 1 },
      options: {
        name: 'fg_wf_ckpt_one_active_u',
        unique: true,
        partialFilterExpression: { status: 'active' }
      }
    },
    // 2. 软删原 AI 提问定位；同时前导列天然覆盖 deleteBySource 与 deleteByChats（18B）
    {
      key: { sourceType: 1, sourceId: 1, chatId: 1, aiChatItemDataId: 1 },
      options: { name: 'fg_wf_ckpt_ai_item' }
    },
    // 3. query 模式软删回复消息时 O(1) 反查对应 consumed 断点（19B）
    {
      key: { sourceType: 1, sourceId: 1, chatId: 1, answeredByDataId: 1 },
      options: { name: 'fg_wf_ckpt_answered', sparse: true }
    },
    // 4. 按文档动态 expiresAt 自动过期清理（14B）
    {
      key: { expiresAt: 1 },
      options: { name: 'fg_wf_ckpt_ttl', expireAfterSeconds: 0 }
    }
  ]
});
