import { Schema } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';

export const ChatInputGuideCollectionName = 'chat_input_guides';

export type ChatInputGuideMongoDoc = {
  _id?: unknown;
  appId: unknown;
  text?: string | null;
};

const ChatInputGuideMongoSchema = new Schema(
  {
    appId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    text: {
      type: String,
      default: ''
    }
  },
  {
    timestamps: false,
    versionKey: false
  }
);

/** ChatInputGuide MongoDB 纯声明式集合定义（零导入副作用，原样冻结存量 `{ appId: 1, text: 1 }` 唯一索引并补齐按 `_id` 倒序分页索引）。 */
export const chatInputGuideMongoCollection = defineMongoCollection<ChatInputGuideMongoDoc>({
  name: ChatInputGuideCollectionName,
  datasource: 'main',
  schema: ChatInputGuideMongoSchema,
  indexes: [
    // 原样保留存量复合唯一索引与索引名，零漂移兼容既有 Mongo 集群
    { key: { appId: 1, text: 1 }, options: { unique: true } },
    // 消除 findPage / findRecentByAppId 按 `{ appId }` 过滤 + `{ _id: -1 }` 排序的内存 SORT
    { key: { appId: 1, _id: -1 }, options: { name: 'fg_chat_input_guide_app_id' } }
  ]
});
