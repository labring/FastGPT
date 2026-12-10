import { Schema, type Types } from 'mongoose';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  appReplaceableModelTypes,
  modelIssueStatuses,
  type AppModelIssue
} from '@fastgpt/global/core/ai/model/issue';
import { TeamMemberCollectionName } from '@fastgpt/global/support/user/team/constant';
import { defineMongoCollection } from '../../../mongo/collection';
import { DAL_MONGO_COLLECTION_NAMES } from '../../_catalog/mongoCollectionNames';

/** 物理集合名保持与旧 `getMongoModel('apps', AppSchema)` 完全一致。 */
export const AppCollectionName = DAL_MONGO_COLLECTION_NAMES.apps;

/** 与原 `packages/service/core/app/schema.ts` 完全一致的旧版 chatConfig 子结构定义（保留 `entryPoints: Array`）。 */
export const chatConfigType = {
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

export type AppMongoDoc = {
  _id: unknown;
  parentId?: Types.ObjectId | null;
  ancestorIds?: Types.ObjectId[];
  teamId: Types.ObjectId;
  tmbId: Types.ObjectId;
  name: string;
  type: AppTypeEnum;
  version?: 'v1' | 'v2' | null;
  avatar?: string | null;
  intro?: string | null;
  templateId?: string | null;
  updateTime?: Date | null;
  createTime?: Date | null;
  /** @deprecated 仅供旧版本兼容和回滚，正常工作流使用 app_versions.nodes */
  modules?: unknown[];
  /** @deprecated 仅供旧版本兼容和回滚，正常工作流使用 app_versions.edges */
  edges?: unknown[];
  /** @deprecated 仅供旧版本兼容和回滚，正常工作流使用 app_versions.chatConfig */
  chatConfig?: Record<string, unknown>;
  /** @deprecated 仅供旧版本兼容、回滚和资源迁移核对 */
  resourceRefs?: Record<string, unknown>;
  pluginData?: {
    nodeVersion?: string | null;
    pluginUniId?: string | null;
    apiSchemaStr?: string | null;
    customHeaders?: string | null;
  } | null;
  scheduledTriggerConfig?: {
    cronString?: unknown;
    timezone?: unknown;
    defaultPrompt?: unknown;
  } | null;
  scheduledTriggerNextTime?: Date | null;
  publishedVersionId?: Types.ObjectId | null;
  modelIssues?: AppModelIssue[];
  inheritPermission?: boolean | null;
  favourite?: boolean | null;
  quick?: boolean | null;
  isPinned?: boolean | null;
  pinnedAt?: Date | null;
  /** @deprecated */
  defaultPermission?: number | null;
  /** @deprecated */
  inited?: boolean | null;
  deleteTime?: Date | null;
};

const AppMongoSchema = new Schema<AppMongoDoc>(
  {
    parentId: {
      type: Schema.Types.ObjectId,
      ref: AppCollectionName,
      default: null
    },
    ancestorIds: {
      type: [{ type: Schema.Types.ObjectId, ref: AppCollectionName }],
      default: undefined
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
    name: {
      type: String,
      required: true
    },
    type: {
      type: String,
      default: AppTypeEnum.workflow,
      enum: Object.values(AppTypeEnum)
    },
    version: {
      type: String,
      enum: ['v1', 'v2']
    },
    avatar: String,
    intro: {
      type: String,
      default: ''
    },
    templateId: String,

    updateTime: {
      type: Date,
      default: () => new Date()
    },
    createTime: {
      type: Date,
      default: () => new Date()
    },

    /** @deprecated 仅供旧版本兼容和回滚，正常工作流使用 app_versions.nodes */
    modules: {
      type: Array,
      default: undefined
    },
    /** @deprecated 仅供旧版本兼容和回滚，正常工作流使用 app_versions.edges */
    edges: {
      type: Array,
      default: undefined
    },
    /** @deprecated 仅供旧版本兼容和回滚，正常工作流使用 app_versions.chatConfig */
    chatConfig: {
      type: chatConfigType,
      default: undefined
    },
    /** @deprecated 仅供旧版本兼容、回滚和资源迁移核对 */
    resourceRefs: {
      type: Object,
      default: undefined
    },

    // Tool config
    pluginData: {
      type: {
        nodeVersion: String,
        pluginUniId: String,
        apiSchemaStr: String, // http plugin
        customHeaders: String // http plugin
      }
    },

    scheduledTriggerConfig: {
      cronString: {
        type: String
      },
      timezone: {
        type: String
      },
      defaultPrompt: {
        type: String
      }
    },
    scheduledTriggerNextTime: {
      type: Date
    },
    publishedVersionId: {
      type: Schema.Types.ObjectId,
      ref: DAL_MONGO_COLLECTION_NAMES.appVersions
    },
    modelIssues: {
      type: [
        {
          _id: false,
          modelId: { type: String, required: true },
          status: { type: String, enum: modelIssueStatuses, required: true },
          modelType: { type: String, enum: appReplaceableModelTypes }
        }
      ],
      default: undefined
    },
    inheritPermission: {
      type: Boolean,
      default: true
    },

    // Chat setting
    favourite: Boolean,
    quick: Boolean,

    // 置顶。应用与文件夹共用，团队内共享
    isPinned: Boolean,
    pinnedAt: Date,

    /** @deprecated */
    defaultPermission: Number,
    inited: Boolean,

    // 软删除标记字段
    deleteTime: {
      type: Date,
      default: null // null表示未删除，有值表示删除时间
    }
  },
  {
    minimize: false
  }
);

/**
 * 应用集合完整 MongoDB 声明（零导入副作用）：
 * - 100% 原位冻结既有 12 条物理索引（键、名称与选项与历史集合完全一致）；
 * - 保持 `ancestorIds` 默认值为 `undefined` 与 `minimize: false`，防止非文件夹文档误入部分索引。
 */
export const appMongoCollection = defineMongoCollection<AppMongoDoc>({
  name: AppCollectionName,
  datasource: 'main',
  schema: AppMongoSchema,
  indexes: [
    { key: { teamId: 1, updateTime: -1 } },
    { key: { teamId: 1, createTime: 1 } },
    { key: { teamId: 1, type: 1 } },
    {
      key: { teamId: 1, deleteTime: 1, type: 1, updateTime: -1 },
      options: {
        name: 'fg_app_model_issues',
        partialFilterExpression: { 'modelIssues.0': { $exists: true } }
      }
    },
    { key: { teamId: 1, parentId: 1 } },
    {
      key: { teamId: 1, ancestorIds: 1 },
      options: { partialFilterExpression: { ancestorIds: { $exists: true } } }
    },
    {
      key: { teamId: 1, deleteTime: 1, publishedVersionId: 1 }
    },
    { key: { teamId: 1, deleteTime: 1, 'resourceRefs.skillIds': 1 } },
    {
      key: { scheduledTriggerConfig: 1, scheduledTriggerNextTime: -1 },
      options: {
        partialFilterExpression: {
          scheduledTriggerConfig: { $exists: true }
        }
      }
    },
    { key: { type: 1 } },
    { key: { deleteTime: 1 } },
    { key: { name: 1 } },
    { key: { tmbId: 1 } }
  ]
});
