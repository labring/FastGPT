import { defineIndex, connectionMongo, getMongoModel } from '../../common/mongo';
const { Schema } = connectionMongo;
import { type ChatItemDBSchemaType } from '@fastgpt/global/core/chat/type';
import { ChatRoleMap, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import {
  TeamCollectionName,
  TeamMemberCollectionName
} from '@fastgpt/global/support/user/team/constant';
import { userCollectionName } from '../../support/user/schema';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { ChatItemCollectionName } from './constants';

const ChatItemSchema = new Schema({
  teamId: {
    type: Schema.Types.ObjectId,
    ref: TeamCollectionName,
    required: true
  },
  tmbId: {
    type: Schema.Types.ObjectId,
    ref: TeamMemberCollectionName,
    required: true
  },
  userId: {
    type: Schema.Types.ObjectId,
    ref: userCollectionName
  },
  chatId: {
    type: String,
    require: true
  },
  sourceType: {
    type: String,
    enum: Object.values(ChatSourceTypeEnum),
    required: true
  },
  dataId: {
    type: String,
    require: true,
    default: () => getNanoid(24)
  },
  // 历史物理字段名，业务语义为 sourceId；App 场景才是真实 appId。
  appId: {
    type: Schema.Types.ObjectId,
    required: true
  },
  time: {
    type: Date,
    default: () => new Date()
  },
  hideInUI: {
    type: Boolean,
    default: false
  },
  obj: {
    // chat role
    type: String,
    required: true,
    enum: Object.keys(ChatRoleMap)
  },
  value: {
    // chat content
    type: Array,
    default: []
  },

  // Field memory
  memories: Object,
  errorMsg: String,
  durationSeconds: Number,
  citeCollectionIds: [String],

  // Feedback
  userGoodFeedback: String,
  userBadFeedback: String,
  customFeedbacks: [String],
  adminFeedback: {
    type: {
      datasetId: String,
      collectionId: String,
      feedbackDataId: String,
      // 历史版本写入的字段名（对应 feedbackDataId），保留 schema path 以兼容存量数据读取。
      dataId: String,
      q: String,
      a: String
    }
  },
  isFeedbackRead: Boolean,
  deleteTime: {
    type: Date,
    default: null
  },

  /** @deprecated nodeResponses 已迁移到 chat_item_responses；保留 schema path 仅避免历史数据被误清理。 */
  [DispatchNodeResponseKeyEnum.nodeResponse]: {
    type: Array,
    default: undefined
  }
});

/* TODO: 未全面检查操作，所以这里暂时不加 sourceType 的索引。 */
/*
  delete by app;
  delete by chat id;
  close custom feedback;
*/
defineIndex(ChatItemSchema, { key: { appId: 1, chatId: 1, dataId: 1 } });
defineIndex(ChatItemSchema, {
  key: { sourceType: 1, appId: 1, chatId: 1, dataId: 1 }
});
// Get histories
defineIndex(ChatItemSchema, { key: { appId: 1, chatId: 1, deleteTime: 1 } });
defineIndex(ChatItemSchema, {
  key: { sourceType: 1, appId: 1, chatId: 1, deleteTime: 1 }
});
// get chatitem list,Anchor filter
defineIndex(ChatItemSchema, { key: { appId: 1, chatId: 1, _id: -1 } });
defineIndex(ChatItemSchema, {
  key: { sourceType: 1, appId: 1, chatId: 1, _id: -1 }
});
// Query by role (AI/Human), get latest chat item, permission check
defineIndex(ChatItemSchema, { key: { appId: 1, chatId: 1, obj: 1, _id: -1 } });
defineIndex(ChatItemSchema, {
  key: { sourceType: 1, appId: 1, chatId: 1, obj: 1, _id: -1 }
});

export const MongoChatItem = getMongoModel<ChatItemDBSchemaType>(
  ChatItemCollectionName,
  ChatItemSchema
);
