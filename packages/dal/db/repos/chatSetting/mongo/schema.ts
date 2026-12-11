import { Schema } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';
import { DAL_MONGO_COLLECTION_NAMES } from '../../_catalog/mongoCollectionNames';

export const ChatSettingCollectionName = 'chat_settings';

export type ChatSettingSelectedToolMongoDoc = {
  pluginId?: string | null;
  source?: string | null;
  inputs?: Record<string, unknown> | null;
};

export type ChatSettingFavouriteTagMongoDoc = {
  id?: string | null;
  name?: string | null;
};

export type ChatSettingMongoDoc = {
  _id: unknown;
  teamId: unknown;
  appId: unknown;
  enableHome?: boolean | null;
  slogan?: string | null;
  dialogTips?: string | null;
  selectedTools?: ChatSettingSelectedToolMongoDoc[] | null;
  homeTabTitle?: string | null;
  wideLogoUrl?: string | null;
  squareLogoUrl?: string | null;
  quickAppIds?: string[] | null;
  favouriteTags?: ChatSettingFavouriteTagMongoDoc[] | null;
};

const ChatSettingFavouriteTagMongoSchema = new Schema<ChatSettingFavouriteTagMongoDoc>(
  {
    id: String,
    name: String
  },
  {
    _id: false
  }
);

const ChatSettingMongoSchema = new Schema<ChatSettingMongoDoc>(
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
    enableHome: {
      type: Boolean,
      default: true
    },
    slogan: String,
    dialogTips: String,
    selectedTools: {
      type: Array,
      default: []
    },
    homeTabTitle: String,
    wideLogoUrl: String,
    squareLogoUrl: String,
    quickAppIds: {
      type: [String],
      default: []
    },
    favouriteTags: {
      type: [ChatSettingFavouriteTagMongoSchema],
      default: []
    }
  },
  {
    versionKey: false
  }
);

/**
 * ChatSetting MongoDB 纯声明式集合定义（零导入副作用）：
 * - 原样冻结存量 `{ teamId: 1 }` 非唯一索引与名称，避免现网重建冲突；
 * - 物理剔除旧 Mongoose `quickAppList` virtual populate，由上层按 `quickAppIds` 显式回表装配。
 */
export const chatSettingMongoCollection = defineMongoCollection<ChatSettingMongoDoc>({
  name: ChatSettingCollectionName,
  datasource: 'main',
  schema: ChatSettingMongoSchema,
  indexes: [{ key: { teamId: 1 } }]
});
