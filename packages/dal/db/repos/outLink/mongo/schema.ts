import { Schema } from 'mongoose';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { TeamMemberCollectionName } from '@fastgpt/global/support/user/team/constant';
import { defineMongoCollection } from '../../../mongo/collection';
import { DAL_MONGO_COLLECTION_NAMES } from '../../_catalog/mongoCollectionNames';
import { OUT_LINK_DEFAULT_MAX_USAGE_POINTS, OUT_LINK_DEFAULT_QPM } from '../repo.type';

/** 物理集合名保持与旧 `getMongoModel('outlinks', ...)` 一致。 */
export const OutLinkCollectionName = 'outlinks';

export type OutLinkLimitMongoDoc = {
  maxUsagePoints?: number | null;
  expiredTime?: Date | null;
  QPM?: number | null;
  hookUrl?: string | null;
};

export type OutLinkMongoDoc = {
  _id: unknown;
  shareId: string;
  teamId: unknown;
  tmbId: unknown;
  appId: unknown;
  type: string;
  name: string;
  usagePoints?: number | null;
  lastTime?: Date | null;
  showRunningStatus?: boolean | null;
  showSkillReferences?: boolean | null;
  showCite?: boolean | null;
  showFullText?: boolean | null;
  canDownloadSource?: boolean | null;
  showWholeResponse?: boolean | null;
  isShowBrand?: boolean | null;
  allowAnonymous?: boolean | null;
  limit?: OutLinkLimitMongoDoc | null;
  app?: unknown;
  immediateResponse?: string | null;
  defaultResponse?: string | null;
  responseDetail?: boolean | null;
  showNodeStatus?: boolean | null;
  showRawSource?: boolean | null;
};

const OutLinkMongoSchema = new Schema<OutLinkMongoDoc>(
  {
    shareId: {
      type: String,
      required: true
    },
    teamId: {
      type: Schema.Types.ObjectId,
      ref: DAL_MONGO_COLLECTION_NAMES.teams,
      required: true
    },
    tmbId: {
      type: Schema.Types.ObjectId,
      ref: TeamMemberCollectionName,
      required: true
    },
    appId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    type: {
      type: String,
      required: true
    },
    name: {
      type: String,
      required: true
    },
    usagePoints: {
      type: Number,
      default: 0
    },
    lastTime: {
      type: Date
    },
    showRunningStatus: {
      type: Boolean,
      default: false
    },
    showSkillReferences: {
      type: Boolean,
      default: false
    },
    showCite: {
      type: Boolean,
      default: false
    },
    showFullText: {
      type: Boolean,
      default: false
    },
    canDownloadSource: {
      type: Boolean,
      default: false
    },
    showWholeResponse: {
      type: Boolean,
      default: true
    },
    isShowBrand: {
      type: Boolean
    },
    allowAnonymous: {
      type: Boolean
    },
    limit: {
      maxUsagePoints: {
        type: Number,
        default: OUT_LINK_DEFAULT_MAX_USAGE_POINTS
      },
      expiredTime: {
        type: Date
      },
      QPM: {
        type: Number,
        default: OUT_LINK_DEFAULT_QPM
      },
      hookUrl: {
        type: String
      }
    },
    // Third party app config (FeishuAppType | WecomAppType | WecomWebSocketAppType | WechatAppType | ...)
    app: {
      type: Object
    },
    immediateResponse: {
      type: String
    },
    defaultResponse: {
      type: String
    },
    // 历史废弃字段仅保留 Schema 兼容读取
    responseDetail: Boolean,
    showNodeStatus: Boolean,
    showRawSource: Boolean
  },
  {
    versionKey: false
  }
);

/**
 * OutLink MongoDB 纯声明式集合定义（零导入副作用，已彻底移除 `associatedApp` virtual）：
 * - 5 条存量索引 100% 按原键顺序、方向、命名与 partialFilterExpression 原位冻结，保证现网集合零漂移升级。
 */
export const outLinkMongoCollection = defineMongoCollection<OutLinkMongoDoc>({
  name: OutLinkCollectionName,
  datasource: 'main',
  schema: OutLinkMongoSchema,
  indexes: [
    { key: { shareId: -1 } },
    { key: { teamId: 1, tmbId: 1, appId: 1 } },
    { key: { teamId: 1, appId: 1, type: 1 } },
    // 应用配额包含管理员跨团队创建的链接，计数条件不含 teamId。
    { key: { appId: 1, type: 1 }, options: { name: 'fg_outlinks_app_type' } },
    // 一个 Bot 只能绑定一个长连接渠道；旧 Webhook 和其他类型不受此约束。
    {
      key: { 'app.botId': 1 },
      options: {
        unique: true,
        partialFilterExpression: { type: PublishChannelEnum.wecomWebsocket }
      }
    },
    // Wechat polling recovery: find online channels on startup
    {
      key: { type: 1, 'app.status': 1 },
      options: { partialFilterExpression: { type: 'wechat', 'app.status': 'online' } }
    }
  ]
});
