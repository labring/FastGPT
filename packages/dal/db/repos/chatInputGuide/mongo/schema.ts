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

/** ChatInputGuide MongoDB 纯声明式集合定义（零导入副作用，原样冻结存量 `{ appId: 1, text: 1 }` 唯一索引）。 */
export const chatInputGuideMongoCollection = defineMongoCollection<ChatInputGuideMongoDoc>({
  name: ChatInputGuideCollectionName,
  datasource: 'main',
  schema: ChatInputGuideMongoSchema,
  indexes: [
    // 原样保留存量复合唯一索引与索引名，零漂移兼容既有 Mongo 集群
    { key: { appId: 1, text: 1 }, options: { unique: true } }
  ]
});
