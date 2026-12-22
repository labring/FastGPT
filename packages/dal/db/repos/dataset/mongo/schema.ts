import type { CollectionPermissionTask, DatasetRebuildTask } from '../repo.type';
import { Schema } from 'mongoose';
import {
  datasetModelSlotValues,
  modelIssueStatuses,
  type DatasetModelIssue
} from '@fastgpt/global/core/ai/model/issue';
import {
  ChunkSettingModeEnum,
  ChunkTriggerConfigTypeEnum,
  DataChunkSplitModeEnum,
  DatasetCollectionDataProcessModeEnum,
  DatasetTypeEnum,
  DatasetTypeMap,
  ParagraphChunkAIModeEnum
} from '@fastgpt/global/core/dataset/constants';
import type {
  APIFileServerType,
  ApiDatasetServerType,
  FeishuServerType,
  YuqueServerType
} from '@fastgpt/global/core/dataset/apiDataset/type';
import {
  DatasetCollectionTrainingPausedStatusSchema,
  type DatasetCollectionTrainingPausedStatus
} from '@fastgpt/global/core/dataset/type';
import type {
  ChunkSettingsType,
  IultmzhFileParseConfigType
} from '@fastgpt/global/core/dataset/type';
import {
  DatasetVectorIndexStateSchema,
  type DatasetVectorData
} from '@fastgpt/global/core/dataset/vectorData/type';
import { TeamMemberCollectionName } from '@fastgpt/global/support/user/team/constant';
import { defineMongoCollection } from '../../../mongo/collection';
import { DAL_MONGO_COLLECTION_NAMES } from '../../_catalog/mongoCollectionNames';

export const DatasetCollectionName = DAL_MONGO_COLLECTION_NAMES.datasets;

const UserCollectionName = 'users';

const DatasetChunkSettingsMongoSchema = {
  trainingType: {
    type: String,
    enum: Object.values(DatasetCollectionDataProcessModeEnum)
  },
  chunkTriggerType: {
    type: String,
    enum: Object.values(ChunkTriggerConfigTypeEnum)
  },
  chunkTriggerMinSize: Number,
  dataEnhanceCollectionName: Boolean,
  imageIndex: Boolean,
  autoIndexes: Boolean,
  indexPrefixTitle: Boolean,
  chunkSettingMode: {
    type: String,
    enum: Object.values(ChunkSettingModeEnum)
  },
  chunkSplitMode: {
    type: String,
    enum: Object.values(DataChunkSplitModeEnum)
  },
  paragraphChunkAIMode: {
    type: String,
    enum: Object.values(ParagraphChunkAIModeEnum)
  },
  paragraphChunkDeep: Number,
  paragraphChunkMinSize: Number,
  chunkSize: Number,
  chunkSplitter: String,
  indexSize: Number,
  qaPrompt: String
};

export type DatasetMongoDoc = {
  _id: unknown;
  parentId?: unknown;
  ancestorIds?: unknown[];
  userId?: unknown;
  teamId: unknown;
  tmbId: unknown;
  type: DatasetTypeEnum;
  avatar?: string | null;
  name: string;
  updateTime?: Date | null;
  createTime?: Date | null;
  vectorModel?: string | null;
  vectorModelId?: unknown;
  agentModel?: string | null;
  agentModelId?: unknown;
  vlmModel?: string | null;
  vlmModelId?: unknown;
  modelIssues?: DatasetModelIssue[];
  intro?: string | null;
  websiteConfig?: {
    url: string;
    selector?: string;
  } | null;
  websiteRebuildPending?: boolean;
  chunkSettings?: ChunkSettingsType | null;
  sangforFileParseConfig?: IultmzhFileParseConfigType | null;
  inheritPermission?: boolean | null;
  collectionPermissionEnabled?: boolean | null;
  collectionPermissionVersion?: number | null;
  rebuildTask?: DatasetRebuildTask & { updatedAt: Date };
  collectionPermissionTask?: CollectionPermissionTask & { updatedAt: Date };
  syncScopeVersion?: number | null;
  /** 团队额度暂停训练决策：临时写入团队内未删除知识库，分批暂停完成后清除。 */
  trainingPause?: {
    status: DatasetCollectionTrainingPausedStatus;
    pausedAt: Date;
  } | null;
  vectorData?: DatasetVectorData | null;
  apiDatasetServer?: ApiDatasetServerType | null;
  deleteTime?: Date | null;
  autoSync?: boolean | null;
  nextSyncAt?: Date | null;
  syncAll?: boolean | null;
  externalReadUrl?: string | null;
  defaultPermission?: number | null;
  apiServer?: APIFileServerType | null;
  feishuServer?: FeishuServerType | null;
  yuqueServer?: YuqueServerType | null;
};

const DatasetMongoSchema = new Schema<DatasetMongoDoc>(
  {
    parentId: {
      type: Schema.Types.ObjectId,
      ref: DatasetCollectionName,
      default: null
    },
    ancestorIds: {
      type: [{ type: Schema.Types.ObjectId, ref: DatasetCollectionName }],
      default: undefined
    },
    userId: {
      type: Schema.Types.ObjectId,
      ref: UserCollectionName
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
    type: {
      type: String,
      enum: Object.keys(DatasetTypeMap),
      required: true,
      default: DatasetTypeEnum.dataset
    },
    avatar: String,
    name: {
      type: String,
      required: true
    },
    updateTime: {
      type: Date,
      default: () => new Date()
    },
    createTime: {
      type: Date,
      default: () => new Date()
    },
    vectorModel: {
      type: String
    },
    vectorModelId: {
      type: String
    },
    agentModel: {
      type: String
    },
    agentModelId: {
      type: String
    },
    vlmModel: String,
    vlmModelId: {
      type: String
    },
    modelIssues: {
      type: [
        {
          _id: false,
          modelId: { type: String, required: true },
          status: { type: String, enum: modelIssueStatuses, required: true },
          slot: { type: String, enum: datasetModelSlotValues, required: true }
        }
      ],
      default: undefined
    },
    intro: {
      type: String,
      default: ''
    },
    websiteConfig: {
      type: {
        url: {
          type: String,
          required: true
        },
        selector: {
          type: String,
          default: 'body'
        }
      }
    },
    websiteRebuildPending: Boolean,
    chunkSettings: {
      type: DatasetChunkSettingsMongoSchema
    },
    // 外部文档解析服务开关，整体存取；缺失字段由读取层用固定默认值补全。
    sangforFileParseConfig: {
      type: {
        keep_header_footer: Boolean,
        keep_appendix: Boolean,
        image_analysis: Boolean,
        chart_analysis: Boolean
      }
    },
    inheritPermission: {
      type: Boolean,
      default: true
    },
    // collection 级权限开关（显式、可逆）：关闭态（默认，含存量数据）时 collection 可读性 == dataset 可读。
    collectionPermissionEnabled: {
      type: Boolean,
      default: false
    },
    rebuildTask: {
      type: new Schema(
        {
          runId: String,
          step: Number,
          kind: String,
          vectorModelId: String,
          tmbId: String,
          disableImageIndex: Boolean,
          synonymVersion: Number,
          collectionId: String,
          dataId: String,
          affectedDataCount: Number,
          updatedAt: Date
        },
        { _id: false }
      ),
      default: undefined
    },
    collectionPermissionTask: {
      type: new Schema(
        {
          enable: { type: Boolean, required: true },
          progress: {
            type: new Schema(
              {
                runId: { type: String, required: true },
                actorTmbId: String,
                step: { type: Number, required: true },
                cursor: String,
                offset: Number,
                building: Boolean,
                source: String,
                managed: {
                  type: new Schema({ patch: { type: Object, required: true } }, { _id: false }),
                  default: undefined
                }
              },
              { _id: false }
            ),
            required: true
          },
          updatedAt: { type: Date, required: true }
        },
        { _id: false }
      ),
      default: undefined
    },
    // 内部事务版本：创建 ACL 与权限启停写同一 dataset，避免关闭态新集合漏入启用快照。
    collectionPermissionVersion: {
      type: Number,
      default: 0
    },
    // 内部事务版本：同步范围变更（syncAll / syncChildren / 删除停同步）与 Pro 自动建档写同一 dataset。
    syncScopeVersion: {
      type: Number,
      default: 0
    },
    // 团队额度暂停训练决策：与知识库文档写锁同源，分批暂停完成后清除。
    trainingPause: {
      type: new Schema(
        {
          status: {
            type: String,
            enum: DatasetCollectionTrainingPausedStatusSchema.options,
            required: true
          },
          pausedAt: { type: Date, required: true }
        },
        { _id: false }
      ),
      default: undefined
    },
    // 整体可选；计数不持久化。索引建成并通过数据库目录核验后才能置为 ready。
    vectorData: {
      type: new Schema(
        {
          pgIndex: {
            type: String,
            enum: DatasetVectorIndexStateSchema.options
          },
          pgIndexCheckedAt: Date,
          openGaussIndex: {
            type: String,
            enum: DatasetVectorIndexStateSchema.options
          },
          openGaussIndexCheckedAt: Date
        },
        { _id: false }
      ),
      required: false
    },
    apiDatasetServer: Object,
    // 软删除标记字段：null 表示未删除，有值表示删除时间。
    deleteTime: {
      type: Date,
      default: null
    },
    autoSync: Boolean,
    nextSyncAt: Date,
    syncAll: {
      type: Boolean,
      default: false
    },
    /** @deprecated */
    externalReadUrl: String,
    /** @deprecated */
    defaultPermission: Number,
    /** @deprecated */
    apiServer: Object,
    /** @deprecated */
    feishuServer: Object,
    /** @deprecated */
    yuqueServer: Object
  },
  {
    versionKey: false
  }
);

/**
 * 知识库完整 MongoDB 集合声明（零导入副作用）：
 * - 100% 原位冻结既有 7 条物理索引（键、默认名、partialFilterExpression 与历史集合完全一致）；
 * - 严格保留 `ancestorIds` 默认值 `undefined`，防止非文件夹文档写入空数组落入部分索引。
 */
export const datasetMongoCollection = defineMongoCollection<DatasetMongoDoc>({
  name: DatasetCollectionName,
  datasource: 'main',
  schema: DatasetMongoSchema,
  indexes: [
    {
      key: { 'rebuildTask.updatedAt': 1 },
      options: {
        name: 'fg_dataset_rebuild_task',
        partialFilterExpression: { 'rebuildTask.updatedAt': { $exists: true } }
      }
    },
    {
      key: { 'collectionPermissionTask.updatedAt': 1 },
      options: {
        name: 'fg_dataset_permission_task',
        partialFilterExpression: { 'collectionPermissionTask.updatedAt': { $exists: true } }
      }
    },
    {
      key: { 'trainingPause.status': 1, teamId: 1, 'trainingPause.pausedAt': 1, _id: 1 },
      options: {
        name: 'fg_dataset_training_pause',
        partialFilterExpression: { 'trainingPause.status': { $exists: true } }
      }
    },
    { key: { teamId: 1, createTime: 1 } },
    { key: { teamId: 1, updateTime: -1 } },
    {
      key: { teamId: 1, deleteTime: 1, updateTime: -1 },
      options: {
        name: 'fg_dataset_model_issues',
        partialFilterExpression: { 'modelIssues.0': { $exists: true } }
      }
    },
    { key: { teamId: 1, parentId: 1 } },
    {
      key: { teamId: 1, ancestorIds: 1 },
      options: { partialFilterExpression: { ancestorIds: { $exists: true } } }
    },
    { key: { type: 1 } },
    { key: { deleteTime: 1 } },
    { key: { tmbId: 1 } }
  ]
});
