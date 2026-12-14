import { Schema, type Types } from 'mongoose';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import type { ModelDefaultIds } from '@fastgpt/global/core/ai/model/default';
import { defineMongoCollection } from '../../../mongo/collection';

/** 历史集合名保持不变，目录状态包含修订号与系统默认槽位。 */
export const AI_MODEL_CATALOG_COLLECTION_NAME = 'ai_default_models' as const;

export type AIModelCatalogMongoDoc = {
  _id: Types.ObjectId;
  scope: ModelScopeEnum;
  teamId?: Types.ObjectId;
  defaultModelIds: ModelDefaultIds;
  /** 与模型写入事务共同提交的目录修订号；历史数据按 0 处理。 */
  catalogRevision?: number;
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
    }
  ]
});
