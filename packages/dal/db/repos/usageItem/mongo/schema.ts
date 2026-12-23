import { Schema, type Types } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';

export const UsageItemCollectionName = 'usage_items';
export const USAGE_ITEM_TTL_SECONDS = 360 * 24 * 60 * 60;

export type UsageItemMongoDoc = {
  _id: Types.ObjectId;
  teamId?: Types.ObjectId;
  usageId: Types.ObjectId;
  name: string;
  amount?: number;
  relatedObjectType?: string;
  relatedObjectId?: string;
  multipleModels?: boolean;
  itemType?: number;
  time?: Date;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  charsLength?: number;
  duration?: number;
  pages?: number;
  count?: number;
  modelId?: string;
  model?: string;
};

const UsageItemMongoSchema = new Schema<UsageItemMongoDoc>(
  {
    teamId: {
      type: Schema.Types.ObjectId,
      ref: 'teams'
    },
    usageId: {
      type: Schema.Types.ObjectId,
      ref: 'usages',
      required: true
    },
    name: {
      type: String,
      required: true
    },
    amount: Number,
    relatedObjectType: String,
    relatedObjectId: String,
    multipleModels: Boolean,
    itemType: Number,
    time: {
      type: Date,
      default: () => new Date()
    },
    inputTokens: Number,
    outputTokens: Number,
    totalTokens: Number,
    cacheReadTokens: Number,
    cacheCreationTokens: Number,
    charsLength: Number,
    duration: Number,
    pages: Number,
    count: Number,
    modelId: {
      type: String
    },
    /** @deprecated 历史 usage 保留 model，不进行批量回填。 */
    model: String
  },
  {
    versionKey: false
  }
);

export const usageItemMongoCollection = defineMongoCollection<UsageItemMongoDoc>({
  name: UsageItemCollectionName,
  datasource: 'main',
  schema: UsageItemMongoSchema,
  indexes: [
    { key: { usageId: 'hashed' } },
    {
      key: { time: 1 },
      options: { expireAfterSeconds: USAGE_ITEM_TTL_SECONDS }
    }
  ]
});
