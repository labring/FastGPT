import { Schema, type Types } from 'mongoose';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { defineMongoCollection } from '../../../mongo/collection';

export const ChatItemResponseCollectionName = 'chat_item_responses';

export type ChatItemResponseMongoDoc = {
  _id: Types.ObjectId;
  teamId: Types.ObjectId;
  sourceType?: ChatSourceTypeEnum;
  /** 历史物理字段名，业务语义为 `sourceId`（App 场景为 appId，Skill Edit 场景为 skillId）。 */
  appId: Types.ObjectId;
  chatId: string;
  chatItemDataId: string;
  data?: Record<string, unknown>;
  /** 本行超阈值字段直卸 S3 后登记的对象键列表，供回读防碰撞校验与删前精准回收。 */
  offloadKeys?: string[];
  time?: Date;
};

const ChatItemResponseMongoSchema = new Schema<ChatItemResponseMongoDoc>(
  {
    teamId: {
      type: Schema.Types.ObjectId,
      ref: 'teams',
      required: true
    },
    sourceType: {
      type: String,
      enum: Object.values(ChatSourceTypeEnum),
      required: true
    },
    // 历史物理字段名，业务语义为 sourceId；App 场景才是真实 appId。
    appId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    chatId: {
      type: String,
      required: true
    },
    chatItemDataId: {
      type: String,
      required: true
    },
    data: {
      type: Schema.Types.Mixed,
      default: () => ({})
    },
    offloadKeys: {
      type: [String],
      default: undefined
    },
    time: {
      type: Date,
      default: () => new Date()
    }
  },
  {
    versionKey: false
  }
);

export const chatItemResponseMongoCollection = defineMongoCollection<ChatItemResponseMongoDoc>({
  name: ChatItemResponseCollectionName,
  datasource: 'main',
  schema: ChatItemResponseMongoSchema,
  // 100% 原位冻结全部 3 个存量索引，保持升级期零索引重建与零选项漂移。
  indexes: [
    // 按 chat item 拉取完整 nodeResponse rows；复合索引包含 _id，避免详情读取时额外排序。
    { key: { appId: 1, chatId: 1, chatItemDataId: 1, _id: 1 } },
    {
      key: {
        sourceType: 1,
        appId: 1,
        chatId: 1,
        chatItemDataId: 1,
        _id: 1
      }
    },
    // Clear expired response
    { key: { teamId: 1, time: -1 } }
  ]
});
