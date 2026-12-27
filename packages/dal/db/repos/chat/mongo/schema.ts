import { Schema, type Types } from 'mongoose';
import { ChatSourceEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { defineMongoCollection } from '../../../mongo/collection';

export const ChatCollectionName = 'chats';

export type ChatPublishSourceMongoDoc = {
  type: ChatSourceEnum | string;
  id?: Types.ObjectId | null;
};

export type ChatSummaryMongoDoc = {
  llmInputTokens?: number;
  llmOutputTokens?: number;
};

export type ChatMongoDoc = {
  _id: Types.ObjectId;
  chatId: string;
  teamId: Types.ObjectId;
  tmbId: Types.ObjectId;
  sourceType?: ChatSourceTypeEnum;
  /** 历史物理字段名，业务语义为 `sourceId`；App 场景才是真实 `appId`。 */
  appId: Types.ObjectId;
  appVersionId?: Types.ObjectId | null;
  createTime?: Date;
  updateTime?: Date;
  title?: string;
  customTitle?: string;
  top?: boolean;
  publishSource?: ChatPublishSourceMongoDoc | null;
  source: ChatSourceEnum | string;
  sourceName?: string | null;
  /** @deprecated 仅保留历史值，当前业务不再读写。 */
  shareId?: string | null;
  outLinkUid?: string | null;
  variableList?: unknown[];
  welcomeText?: string;
  variables?: Record<string, unknown>;
  pluginInputs?: unknown[];
  metadata?: Record<string, unknown>;
  hasGoodFeedback?: boolean;
  hasBadFeedback?: boolean;
  hasUnreadGoodFeedback?: boolean;
  hasUnreadBadFeedback?: boolean;
  errorCount?: number;
  summary?: ChatSummaryMongoDoc;
  searchKey?: string;
  deleteTime?: Date | null;
  /** 仅跨事务硬删期间存在，同一批会话共用一个不可复用的清理 ID。 */
  cleanupId?: string;
  hasBeenRead?: boolean;
  /** 当前活跃或最近一次收口的工作流运行 ID（多代次 CAS 高水位，终态保留不抹除，零存量回填）。 */
  genRunId?: string;
  /** 当前活跃或最近一次收口的工作流运行代次（0=preChatRound 已预锚定，>=1=Worker 已认领）。 */
  genEpoch?: number;
  /** 当前 `genRunId` 轮次是否已终态收口（终态置 true 防止同轮旧僵尸代次复活）。 */
  genFinalized?: boolean;
  /** @deprecated */
  userId?: Types.ObjectId;
};

/** 吸收自原 `publishSource/schema.ts` 的内嵌多态渠道引用子 Schema；名称仅在响应中扩展。 */
const ChatPublishSourceMongoSchema = new Schema<ChatPublishSourceMongoDoc>(
  {
    type: { type: String, enum: Object.values(ChatSourceEnum), required: true },
    id: Schema.Types.ObjectId
  },
  { _id: false }
);

const ChatMongoSchema = new Schema<ChatMongoDoc>(
  {
    chatId: {
      // 基线 Schema 误写为 require: true（Mongoose 未注册必填校验），物理层保持原校验语义，非空约束留在 WriteSchema。
      type: String
    },
    teamId: {
      type: Schema.Types.ObjectId,
      ref: 'teams',
      required: true
    },
    tmbId: {
      type: Schema.Types.ObjectId,
      ref: 'team_members',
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
    appVersionId: {
      type: Schema.Types.ObjectId,
      ref: 'app_versions'
    },
    createTime: {
      type: Date,
      default: () => new Date()
    },
    updateTime: {
      type: Date,
      default: () => new Date()
    },
    title: {
      type: String,
      trim: true,
      maxlength: [100, 'Title cannot exceed 100 characters'],
      default: ''
    },
    customTitle: {
      type: String
    },
    top: {
      type: Boolean,
      default: false
    },
    publishSource: { type: ChatPublishSourceMongoSchema },
    source: {
      type: String,
      required: true,
      enum: Object.values(ChatSourceEnum)
    },
    sourceName: String,
    /** @deprecated 仅保留历史值，当前业务不再读写。 */
    shareId: String,
    outLinkUid: {
      type: String
    },
    variableList: {
      type: Array
    },
    welcomeText: {
      type: String
    },
    variables: {
      type: Object,
      default: {}
    },
    pluginInputs: Array,
    metadata: {
      type: Object,
      default: {}
    },
    hasGoodFeedback: Boolean,
    hasBadFeedback: Boolean,
    hasUnreadGoodFeedback: Boolean,
    hasUnreadBadFeedback: Boolean,
    errorCount: {
      type: Number,
      default: 0
    },
    summary: {
      type: {
        llmInputTokens: {
          type: Number,
          default: 0
        },
        llmOutputTokens: {
          type: Number,
          default: 0
        }
      },
      _id: false,
      default: () => ({ llmInputTokens: 0, llmOutputTokens: 0 })
    },
    searchKey: String,
    cleanupId: { type: String, select: false },
    deleteTime: {
      type: Date,
      default: null,
      select: false
    },
    hasBeenRead: {
      type: Boolean,
      default: false
    },
    genRunId: String,
    genEpoch: Number,
    genFinalized: Boolean,
    /** @deprecated */
    userId: Schema.Types.ObjectId
  },
  {
    timestamps: false,
    versionKey: false
  }
);

/**
 * Chat MongoDB 纯声明式集合定义（主库 `main`，零导入副作用）。
 * 清理补偿使用部分索引，不为普通会话增加索引项。
 */
export const chatMongoCollection = defineMongoCollection<ChatMongoDoc>({
  name: ChatCollectionName,
  datasource: 'main',
  schema: ChatMongoSchema,
  indexes: [
    { key: { chatId: 1 } },
    // Delete by appid; init chat; update chat; auth chat;
    {
      key: { sourceType: 1, appId: 1, chatId: 1 },
      options: { unique: true }
    },
    {
      key: { cleanupId: 1 },
      options: {
        name: 'fg_chats_pending_cleanup',
        partialFilterExpression: { cleanupId: { $exists: true } }
      }
    },
    // timer, clear history
    { key: { updateTime: -1, teamId: 1 } },
    // 过期清理按 (teamId, updateTime, _id) 游标扫描，并前缀覆盖旧 (teamId, updateTime) 索引。
    { key: { teamId: 1, updateTime: -1, _id: -1 }, options: { name: 'fg_chats_retention_cursor' } },
    // get user history(Cookie)
    {
      key: { tmbId: 1, appId: 1, deleteTime: 1, top: -1, updateTime: -1 }
    },
    // Clear history(share), Init 4121
    {
      key: { appId: 1, outLinkUid: 1, tmbId: 1 },
      options: {
        partialFilterExpression: {
          outLinkUid: { $exists: true }
        }
      }
    },
    // 分享历史按发布渠道记录 ID 和访客身份查询。
    {
      key: { 'publishSource.type': 1, 'publishSource.id': 1, outLinkUid: 1, updateTime: -1 },
      options: { partialFilterExpression: { 'publishSource.id': { $exists: true } } }
    },
    // 1. Common get & cursor search, ordered by updateTime then _id.
    { key: { appId: 1, updateTime: -1, _id: -1 } },
    // Get history(tmbId)
    { key: { appId: 1, tmbId: 1, updateTime: -1 } },
    // clearHistory(API)
    {
      key: { appId: 1, source: 1, tmbId: 1, updateTime: -1 }
    },
    // 2. Has good feedback filter
    {
      key: {
        appId: 1,
        hasGoodFeedback: 1,
        updateTime: -1
      },
      options: {
        partialFilterExpression: {
          hasGoodFeedback: true
        }
      }
    },
    // Has bad feedback filter
    {
      key: {
        appId: 1,
        hasBadFeedback: 1,
        updateTime: -1
      },
      options: {
        partialFilterExpression: {
          hasBadFeedback: true
        }
      }
    },
    // 3. Has unread good feedback filter
    {
      key: {
        appId: 1,
        hasUnreadGoodFeedback: 1,
        updateTime: -1
      },
      options: {
        partialFilterExpression: {
          hasUnreadGoodFeedback: true
        }
      }
    },
    // Has unread bad feedback filter
    {
      key: {
        appId: 1,
        hasUnreadBadFeedback: 1,
        updateTime: -1
      },
      options: {
        partialFilterExpression: {
          hasUnreadBadFeedback: true
        }
      }
    },
    // Has error filter
    {
      key: {
        appId: 1,
        errorCount: 1,
        updateTime: -1
      },
      options: {
        partialFilterExpression: {
          errorCount: { $gt: 0 }
        }
      }
    }
  ]
});
