import { Schema, type Types } from 'mongoose';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import { defineMongoCollection } from '../../../mongo/collection';

export const AI_MODEL_COLLECTION_NAME = 'ai_models' as const;

type AIModelPriceTierMongoDoc = {
  /** @deprecated 历史阶梯上限字段，已由 maxInputTokensK 替代；计费仅使用 maxInputTokensK，保留字段标记弃用。 */
  maxInputTokens?: number;
  maxInputTokensK?: number;
  inputPrice?: number;
  outputPrice?: number;
  cacheReadPrice?: number;
  cacheCreationPrice?: number;
};

type AIModelPricingMongoDoc = {
  tiers?: AIModelPriceTierMongoDoc[];
  unitPrice?: number;
  inputPrice?: number;
  outputPrice?: number;
  type?: 'duration' | 'characters' | 'tokens';
};

export type AIModelMongoDoc = {
  _id: Types.ObjectId;
  model: string;
  type: string;
  provider: string;
  name: string;
  scope: ModelScopeEnum;
  sortOrder?: number;
  tmbId?: Types.ObjectId | null;
  teamId?: Types.ObjectId | null;
  isActive?: boolean;
  isUpcomingDeprecation?: boolean;
  plannedDeprecationAt?: Date | null;
  deleteTime?: Date | null;
  requestUrl?: string;
  requestAuth?: string;
  testMode?: boolean;
  pricing?: AIModelPricingMongoDoc;
  config: Record<string, unknown>;
};

const aiModelPricingSchema = new Schema(
  {
    tiers: {
      type: [
        {
          _id: false,
          /** @deprecated 历史阶梯上限字段，已由 maxInputTokensK 替代；计费仅使用 maxInputTokensK，保留字段标记弃用。 */
          maxInputTokens: Number,
          maxInputTokensK: Number,
          inputPrice: Number,
          outputPrice: Number,
          cacheReadPrice: Number,
          cacheCreationPrice: Number
        }
      ],
      default: undefined
    },
    unitPrice: Number,
    inputPrice: Number,
    outputPrice: Number,
    type: { type: String, enum: ['duration', 'characters', 'tokens'] }
  },
  { _id: false, minimize: false }
);

const aiModelSchema = new Schema<AIModelMongoDoc>(
  {
    model: {
      type: String,
      required: true
    },
    type: {
      type: String,
      required: true
    },
    provider: {
      type: String,
      required: true
    },
    name: {
      type: String,
      required: true
    },
    scope: {
      type: String,
      enum: Object.values(ModelScopeEnum),
      required: true,
      default: ModelScopeEnum.system
    },
    sortOrder: Number,
    tmbId: {
      type: Schema.Types.ObjectId,
      ref: 'team_members'
    },
    teamId: {
      type: Schema.Types.ObjectId,
      ref: 'teams'
    },
    isActive: Boolean,
    isUpcomingDeprecation: Boolean,
    plannedDeprecationAt: Date,
    deleteTime: Date,
    requestUrl: String,
    requestAuth: String,
    testMode: Boolean,
    pricing: {
      type: aiModelPricingSchema,
      default: undefined
    },
    config: {
      type: Schema.Types.Mixed,
      required: true,
      default: {}
    }
  },
  {
    minimize: false
  }
);

export const aiModelMongoCollection = defineMongoCollection<AIModelMongoDoc>({
  name: AI_MODEL_COLLECTION_NAME,
  datasource: 'main',
  schema: aiModelSchema,
  indexes: [
    {
      key: { scope: 1, isActive: 1, plannedDeprecationAt: 1 },
      options: {
        name: 'fg_ai_model_planned_deprecation',
        partialFilterExpression: {
          scope: ModelScopeEnum.system,
          deleteTime: null,
          isActive: true,
          plannedDeprecationAt: { $type: 'date' }
        }
      }
    },
    {
      key: { scope: 1, model: 1, deleteTime: 1 },
      options: {
        name: 'fg_ai_model_system_name',
        unique: true,
        partialFilterExpression: { scope: ModelScopeEnum.system, deleteTime: null }
      }
    },
    {
      key: { scope: 1, tmbId: 1, model: 1, deleteTime: 1 },
      options: {
        name: 'fg_ai_model_member_name',
        unique: true,
        partialFilterExpression: { scope: ModelScopeEnum.team, deleteTime: null }
      }
    },
    {
      key: { scope: 1, teamId: 1, model: 1 },
      options: {
        partialFilterExpression: { scope: ModelScopeEnum.team }
      }
    }
  ]
});
