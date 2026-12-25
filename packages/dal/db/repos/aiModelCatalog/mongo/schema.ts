import { Schema, type Types } from 'mongoose';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import type { ModelDefaultIds } from '@fastgpt/global/core/ai/model/default';
import { defineMongoCollection } from '../../../mongo/collection';
import type { PendingChannelCleanup, PendingModelIssueScan } from '../repo.type';

/** 历史集合名保持不变，目录状态包含修订号与系统默认槽位。 */
export const AI_MODEL_CATALOG_COLLECTION_NAME = 'ai_default_models' as const;

export type AIModelCatalogMongoDoc = {
  _id: Types.ObjectId;
  scope: ModelScopeEnum;
  teamId?: Types.ObjectId;
  defaultModelIds: ModelDefaultIds;
  /** 与模型写入事务共同提交的目录修订号；历史数据按 0 处理。 */
  catalogRevision?: number;
  pendingIssueScans?: PendingModelIssueScan[];
  /** 待清理的 AI Proxy 成员分组记录列表（outbox，含不可变 `createdAt` 截止时间）；清空后移除字段以释放部分索引。 */
  pendingChannelCleanups?: PendingChannelCleanup[];
};

const defaultModelIdsSchema = new Schema(
  {
    llm: String,
    embedding: String,
    tts: String,
    stt: String,
    rerank: String,
    datasetTextLLM: String,
    datasetImageLLM: String,
    chatTitleLLM: String
  },
  { _id: false }
);

const aiModelCatalogSchema = new Schema<AIModelCatalogMongoDoc>({
  catalogRevision: { type: Number, default: 0 },
  pendingIssueScans: {
    type: [
      new Schema(
        {
          revision: { type: Number, required: true },
          createdAt: Number,
          dueAt: Number,
          changes: {
            type: [
              new Schema(
                {
                  modelId: { type: String, required: true },
                  modelScope: { type: String, required: true },
                  revision: { type: Number, required: true },
                  initialStatus: { type: String, required: true },
                  nextStatus: { type: String, required: true }
                },
                { _id: false }
              )
            ],
            required: true
          }
        },
        { _id: false }
      )
    ],
    default: undefined
  },
  pendingChannelCleanups: {
    type: [
      new Schema(
        {
          groupId: { type: String, required: true },
          createdAt: { type: Number, required: true }
        },
        { _id: false }
      )
    ],
    default: undefined
  },
  scope: {
    type: String,
    enum: Object.values(ModelScopeEnum),
    required: true
  },
  teamId: {
    type: Schema.Types.ObjectId,
    required(this: AIModelCatalogMongoDoc) {
      return this.scope === ModelScopeEnum.team;
    }
  },
  defaultModelIds: {
    type: defaultModelIdsSchema,
    required: true,
    default: () => ({})
  }
});

export const aiModelCatalogMongoCollection = defineMongoCollection<AIModelCatalogMongoDoc>({
  name: AI_MODEL_CATALOG_COLLECTION_NAME,
  datasource: 'main',
  schema: aiModelCatalogSchema,
  indexes: [
    // 系统目录只有一条状态记录，同时保存系统默认模型配置。
    {
      key: { scope: 1 },
      options: {
        unique: true,
        partialFilterExpression: { scope: ModelScopeEnum.system }
      }
    },
    // 每个团队独立保存目录修订号；团队运行时默认槽位继续继承系统配置。
    {
      key: { scope: 1, teamId: 1 },
      options: {
        unique: true,
        partialFilterExpression: {
          scope: ModelScopeEnum.team,
          teamId: { $exists: true }
        }
      }
    },
    {
      key: { scope: 1, teamId: 1, _id: 1 },
      options: {
        name: 'fg_ai_model_catalog_pending_scan',
        partialFilterExpression: { pendingIssueScans: { $exists: true } }
      }
    },
    {
      key: { scope: 1, teamId: 1, _id: 1 },
      options: {
        name: 'fg_ai_model_catalog_pending_cleanup',
        partialFilterExpression: { pendingChannelCleanups: { $exists: true } }
      }
    }
  ]
});
