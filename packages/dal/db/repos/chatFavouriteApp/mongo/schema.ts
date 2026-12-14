import { Schema } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';
import { DAL_MONGO_COLLECTION_NAMES } from '../../_catalog/mongoCollectionNames';
import { CHAT_FAVOURITE_APP_DEFAULT_ORDER } from '../repo.type';

export const ChatFavouriteAppCollectionName = 'chat_favourite_apps';

export type ChatFavouriteAppMongoDoc = {
  _id: unknown;
  teamId: unknown;
  appId: unknown;
  favouriteTags?: string[] | null;
  order?: number | null;
};

const ChatFavouriteAppMongoSchema = new Schema<ChatFavouriteAppMongoDoc>(
  {
    teamId: {
      type: Schema.Types.ObjectId,
      ref: DAL_MONGO_COLLECTION_NAMES.teams,
      required: true
    },
    appId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    favouriteTags: {
      type: [String],
      default: []
    },
    order: {
      type: Number,
      default: CHAT_FAVOURITE_APP_DEFAULT_ORDER
    }
  },
  {
    versionKey: false
  }
);

/**
 * ChatFavouriteApp MongoDB 纯声明式集合定义（零导入副作用）：
 * - 原样冻结存量 `{ teamId: 1, appId: 1 }` 非唯一索引与名称，避免现网重建冲突。
 */
export const chatFavouriteAppMongoCollection = defineMongoCollection<ChatFavouriteAppMongoDoc>({
  name: ChatFavouriteAppCollectionName,
  datasource: 'main',
  schema: ChatFavouriteAppMongoSchema,
  indexes: [{ key: { teamId: 1, appId: 1 } }]
});
