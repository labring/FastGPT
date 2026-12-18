import { Schema, type Types } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';

export const UsageItemCollectionName = 'usage_items';
export const USAGE_ITEM_TTL_SECONDS = 360 * 24 * 60 * 60;

export type UsageItemMongoDoc = {
  _id: Types.ObjectId;
  teamId: Types.ObjectId;
  usageId: Types.ObjectId;
  name: string;
  amount?: number;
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
  /** 可选：工作流节点级计费幂等去重键；仅写入时赋值，存量 99% 文档缺失该字段。 */
  dedupeKey?: string;
};

const UsageItemMongoSchema = new Schema<UsageItemMongoDoc>(
  {
    teamId: {
      type: Schema.Types.ObjectId,
      ref: 'teams',
      required: true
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
    amount: {
      type: Number,
      default: 0
    },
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
    model: String,
    dedupeKey: String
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
    },
    // 局部唯一索引仅索引携带 string 类型 dedupeKey 的新明细，与 99% 存量无 dedupeKey 文档完全兼容。
    {
      key: { dedupeKey: 1 },
      options: {
        name: 'fg_usage_item_dedupe_u',
        unique: true,
        partialFilterExpression: { dedupeKey: { $type: 'string' } }
      }
    }
  ]
});
