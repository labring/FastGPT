import { connectionMongo, defineIndex, getMongoModel } from '../../../common/mongo';
import { AIModelCollectionName } from './constants';
const { Schema } = connectionMongo;
import type { AIModelSchemaType } from '../type';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';

const AIModelSchema = new Schema(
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
    requestUrl: String,
    requestAuth: String,
    testMode: Boolean,
    pricing: {
      type: new Schema(
        {
          tiers: {
            type: [
              {
                _id: false,
                /** @deprecated 保留历史阶梯上限，供 4.17.5 回退读取。新版计费用 maxInputTokensK。 */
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
      ),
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

defineIndex(AIModelSchema, {
  key: { scope: 1, model: 1 },
  options: {
    unique: true,
    partialFilterExpression: { scope: ModelScopeEnum.system }
  }
});

defineIndex(AIModelSchema, {
  key: { scope: 1, tmbId: 1, model: 1 },
  options: {
    unique: true,
    partialFilterExpression: { scope: ModelScopeEnum.team }
  }
});

defineIndex(AIModelSchema, {
  key: { scope: 1, teamId: 1, model: 1 },
  options: {
    partialFilterExpression: { scope: ModelScopeEnum.team }
  }
});

export const MongoAIModel = getMongoModel<AIModelSchemaType>(AIModelCollectionName, AIModelSchema);
