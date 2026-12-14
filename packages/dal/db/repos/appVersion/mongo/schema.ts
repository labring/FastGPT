import { Schema, type Types } from 'mongoose';
import { TeamMemberCollectionName } from '@fastgpt/global/support/user/team/constant';
import { defineMongoCollection } from '../../../mongo/collection';
import { DAL_MONGO_COLLECTION_NAMES } from '../../_catalog/mongoCollectionNames';

/** 物理集合名保持与旧 `getMongoModel('app_versions', ...)` 完全一致。 */
export const AppVersionCollectionName = DAL_MONGO_COLLECTION_NAMES.appVersions;

export type AppVersionMongoDoc = {
  _id: unknown;
  /** 历史物理存储类型为 BSON String，原位保留不改为 ObjectId。 */
  tmbId: string;
  appId: Types.ObjectId;
  time?: Date | null;
  nodes?: unknown[] | null;
  edges?: unknown[] | null;
  referenceSnapshots?: unknown[] | null;
  chatConfig?: Record<string, unknown> | null;
  isPublish?: boolean | null;
  isAutoSave?: boolean | null;
  versionName?: string | null;
  resources?: unknown[] | null;
  /** @deprecated 仅供旧版本兼容、回滚和资源迁移核对 */
  resourceRefs?: unknown;
};

const chatConfigType = {
  welcomeText: String,
  welcomeConfig: Object,
  variables: Array,
  questionGuide: Object,
  ttsConfig: Object,
  whisperConfig: Object,
  scheduledTriggerConfig: Object,
  chatInputGuide: Object,
  fileSelectConfig: Object,
  entryPoints: Array,
  instruction: String,
  autoExecute: Object
};

const AppVersionMongoSchema = new Schema<AppVersionMongoDoc>(
  {
    tmbId: {
      type: String,
      ref: TeamMemberCollectionName,
      required: true
    },
    appId: {
      type: Schema.Types.ObjectId,
      ref: DAL_MONGO_COLLECTION_NAMES.apps,
      required: true
    },
    time: {
      type: Date,
      default: () => new Date()
    },
    nodes: {
      type: Array,
      default: []
    },
    edges: {
      type: Array,
      default: []
    },
    // 已删除引用来源的历史展示元数据；随版本一起保存，切版本时一并恢复。
    referenceSnapshots: {
      type: Array
    },
    chatConfig: {
      type: chatConfigType
    },
    isPublish: Boolean,
    isAutoSave: Boolean,
    versionName: String,
    resources: {
      type: Array
    },
    /** @deprecated 仅供旧版本兼容、回滚和资源迁移核对 */
    resourceRefs: {
      type: Object,
      default: undefined
    }
  },
  {
    // 保留空对象（如 chatConfig: {}）不被 Mongoose minimize 剔除，与存量 Schema 1:1 一致。
    minimize: false,
    versionKey: false
  }
);

/** AppVersion MongoDB 纯声明式集合定义（零导入副作用，原位冻结存量索引 `appId_1_time_-1`）。 */
export const appVersionMongoCollection = defineMongoCollection<AppVersionMongoDoc>({
  name: AppVersionCollectionName,
  datasource: 'main',
  schema: AppVersionMongoSchema,
  indexes: [
    { key: { appId: 1, time: -1 } },
    // 最新版本以 _id 打破同一毫秒的平局，按索引顺序读取到首个命中即可停止。
    { key: { appId: 1, time: -1, _id: -1 }, options: { name: 'fg_app_versions_latest' } }
  ]
});
