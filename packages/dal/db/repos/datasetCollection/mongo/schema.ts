import { Schema, type Types } from 'mongoose';
import {
  ChunkSettingModeEnum,
  ChunkTriggerConfigTypeEnum,
  DataChunkSplitModeEnum,
  DatasetCollectionDataProcessModeEnum,
  DatasetCollectionTypeEnum,
  ParagraphChunkAIModeEnum,
  TrainingModeEnum
} from '@fastgpt/global/core/dataset/constants';
import {
  DatasetCollectionParseStatusSchema,
  DatasetCollectionTrainingStatusSchema,
  type CollectionTagValueType,
  type DatasetCollectionParsePayload,
  type DatasetCollectionParseStatus,
  type DatasetCollectionTrainingStatus
} from '@fastgpt/global/core/dataset/type';
import {
  DatasetPageInfoStatusSchema,
  type DatasetCollectionSystemPageInfo
} from '@fastgpt/global/core/dataset/pageRange';
import { defineMongoCollection, type MongoCollectionIndexDef } from '../../../mongo/collection';
import { DAL_MONGO_COLLECTION_NAMES } from '../../_catalog/mongoCollectionNames';

export const DatasetColCollectionName = DAL_MONGO_COLLECTION_NAMES.datasetCollections;

export type DatasetCollectionParseMongoDoc = {
  status: DatasetCollectionParseStatus;
  errorMsg?: string;
  rawTextS3Key?: string;
  pendingName?: string;
  clearBeforePromote?: boolean;
  retrainSettings?: DatasetCollectionParsePayload['retrainSettings'];
  parseRunId?: string;
  stagedCount?: number;
  nextPromoteSeq?: number;
  pendingHashRawText?: string;
  pendingSystemPageInfo?: DatasetCollectionSystemPageInfo | null;
};

export type DatasetCollectionTrainingMongoDoc = {
  status: DatasetCollectionTrainingStatus;
  pausedAt?: Date;
  parse?: DatasetCollectionParseMongoDoc;
  usageId: string;
  runId?: string;
  runningItems?: Map<string, TrainingModeEnum> | Record<string, TrainingModeEnum>;
  revision: number;
};

export type DatasetCollectionMongoDoc = {
  _id: Types.ObjectId;
  parentId?: Types.ObjectId | null;
  teamId: Types.ObjectId;
  tmbId: Types.ObjectId;
  datasetId: Types.ObjectId;

  type: DatasetCollectionTypeEnum;
  name: string;
  /** 内部排序索引键，不透出至对外读模型。 */
  nameSortKey?: string;
  tags?: Array<string | CollectionTagValueType>;

  createTime?: Date;
  updateTime?: Date;

  fileId?: string;
  chunkImagePrefixId?: string;
  rawLink?: string;
  apiFileId?: string;
  externalFileId?: string;
  externalFileUrl?: string;

  rawTextLength?: number;
  hashRawText?: string;
  parseIncomplete?: boolean;
  systemPageInfo?: DatasetCollectionSystemPageInfo;

  metadata?: Record<string, unknown>;
  deleteTime?: Date;
  forbid?: boolean;
  inheritPermission?: boolean;

  customPdfParse?: boolean;
  apiFileParentId?: string | null;
  syncChildren?: boolean;
  training?: DatasetCollectionTrainingMongoDoc;

  trainingType?: DatasetCollectionDataProcessModeEnum;
  chunkTriggerType?: ChunkTriggerConfigTypeEnum;
  chunkTriggerMinSize?: number;
  dataEnhanceCollectionName?: boolean;
  imageIndex?: boolean;
  autoIndexes?: boolean;
  indexPrefixTitle?: boolean;
  chunkSettingMode?: ChunkSettingModeEnum;
  chunkSplitMode?: DataChunkSplitModeEnum;
  paragraphChunkAIMode?: ParagraphChunkAIModeEnum;
  paragraphChunkDeep?: number;
  paragraphChunkMinSize?: number;
  chunkSize?: number;
  chunkSplitter?: string;
  indexSize?: number;
  qaPrompt?: string;
};

const ChunkSettingsMongoDefinition = {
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

const CollectionParseMongoSchema = new Schema(
  {
    status: {
      type: String,
      enum: DatasetCollectionParseStatusSchema.options,
      required: true
    },
    errorMsg: String,
    rawTextS3Key: String,
    pendingName: String,
    clearBeforePromote: Boolean,
    retrainSettings: new Schema(
      { ...ChunkSettingsMongoDefinition, customPdfParse: Boolean, metadata: Schema.Types.Mixed },
      { _id: false }
    ),
    parseRunId: String,
    stagedCount: Number,
    nextPromoteSeq: Number,
    pendingHashRawText: String,
    pendingSystemPageInfo: {
      type: new Schema(
        {
          boundaries: [Number],
          status: {
            type: String,
            enum: DatasetPageInfoStatusSchema.options,
            required: true
          }
        },
        { _id: false }
      ),
      default: undefined
    }
  },
  { _id: false }
);

const CollectionTrainingMongoSchema = new Schema(
  {
    status: {
      type: String,
      enum: DatasetCollectionTrainingStatusSchema.options,
      required: true
    },
    pausedAt: Date,
    parse: CollectionParseMongoSchema,
    usageId: {
      type: String,
      required: true
    },
    runId: String,
    runningItems: {
      type: Map,
      of: {
        type: String,
        enum: Object.values(TrainingModeEnum)
      }
    },
    revision: {
      type: Number,
      required: true
    }
  },
  { _id: false }
);

const DatasetCollectionMongoSchema = new Schema(
  {
    parentId: {
      type: Schema.Types.ObjectId,
      default: null
    },
    teamId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    tmbId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    datasetId: {
      type: Schema.Types.ObjectId,
      required: true
    },

    type: {
      type: String,
      enum: Object.values(DatasetCollectionTypeEnum),
      required: true
    },
    name: {
      type: String,
      required: true
    },
    /** 基于集合名生成的规范化拼音排序键，用于目录按名称索引分页；由写入入口显式维护。 */
    nameSortKey: {
      type: String
    },
    tags: {
      type: [],
      default: []
    },

    createTime: {
      type: Date,
      default: () => new Date()
    },
    updateTime: {
      type: Date,
      default: () => new Date()
    },

    fileId: String,
    chunkImagePrefixId: String,
    rawLink: String,
    apiFileId: String,
    externalFileId: String,
    externalFileUrl: String,

    rawTextLength: Number,
    hashRawText: String,
    parseIncomplete: Boolean,
    systemPageInfo: {
      type: new Schema(
        {
          boundaries: [Number],
          status: {
            type: String,
            enum: DatasetPageInfoStatusSchema.options,
            required: true
          }
        },
        { _id: false }
      )
    },

    metadata: {
      type: Object,
      default: {}
    },

    deleteTime: Date,
    forbid: Boolean,

    inheritPermission: {
      type: Boolean,
      default: true
    },

    customPdfParse: Boolean,
    apiFileParentId: String,
    syncChildren: Boolean,
    training: CollectionTrainingMongoSchema,

    ...ChunkSettingsMongoDefinition
  },
  { versionKey: false }
);

// 标记后立即退出业务读写。删除 Worker 显式指定 deleteTime，聚合和 bulkWrite 单独限定范围。
DatasetCollectionMongoSchema.pre(
  [
    'find',
    'findOne',
    'countDocuments',
    'distinct',
    'findOneAndUpdate',
    'updateOne',
    'updateMany',
    'deleteOne',
    'deleteMany'
  ],
  function () {
    const options = this.getOptions();
    if (options.includeDeleting) {
      delete options.includeDeleting;
      return;
    }
    if (!('deleteTime' in this.getFilter())) this.where({ deleteTime: null });
  }
);

const DATASET_COLLECTION_MONGO_INDEXES: readonly MongoCollectionIndexDef[] = [
  {
    key: { teamId: 1, datasetId: 1, deleteTime: 1, _id: 1 },
    options: { name: 'fg_dataset_col_rebuild_page' }
  },
  {
    key: { teamId: 1, datasetId: 1, deleteTime: 1 },
    options: {
      name: 'fg_dataset_col_pending_delete',
      partialFilterExpression: { deleteTime: { $type: 'date' } }
    }
  },
  // auth file
  { key: { teamId: 1, fileId: 1 } },
  // list collection; deep find collections
  {
    key: {
      teamId: 1,
      datasetId: 1,
      parentId: 1,
      updateTime: -1
    }
  },
  // 集合列表按名称拼音排序分页（目录浏览正向/逆向索引扫描，过渡期 null 探测复用同前缀）
  {
    key: {
      teamId: 1,
      datasetId: 1,
      parentId: 1,
      nameSortKey: 1,
      _id: 1
    },
    options: {
      name: 'fg_dataset_col_parent_name_sort',
      background: true
    }
  },
  // 文件夹枚举、非目录计数和根目录继承筛选共用；_id/parentId 投影可直接由索引返回。
  {
    key: {
      teamId: 1,
      datasetId: 1,
      type: 1,
      parentId: 1,
      inheritPermission: 1,
      _id: 1
    }
  },
  // 同一 tags 元素内按 ID 和值筛选，兼容标量和多选数组；同时前缀覆盖纯 tags.tagId 查询。
  {
    key: { teamId: 1, datasetId: 1, 'tags.tagId': 1, 'tags.value': 1 }
  },
  // create time filter
  {
    key: { teamId: 1, datasetId: 1, createTime: 1 }
  },
  // Get collection by external file id
  {
    key: { datasetId: 1, externalFileId: 1 },
    options: {
      unique: true,
      partialFilterExpression: {
        externalFileId: { $exists: true }
      }
    }
  },
  // 每次召回只读取禁用集合 ID；仅维护 forbid=true 的记录并覆盖查询投影。
  {
    key: { teamId: 1, datasetId: 1, forbid: 1, _id: 1 },
    options: { partialFilterExpression: { forbid: true } }
  },
  // 文档训练暂停/对账扫描部分索引
  {
    key: { 'training.status': 1, 'training.pausedAt': 1, _id: 1 },
    options: {
      name: 'fg_dataset_collection_training_pause',
      partialFilterExpression: { 'training.status': { $exists: true } }
    }
  }
];

/** dataset_collections 主库完整集合声明。 */
export const datasetCollectionMongoCollection = defineMongoCollection<DatasetCollectionMongoDoc>({
  name: DatasetColCollectionName,
  datasource: 'main',
  schema: DatasetCollectionMongoSchema,
  indexes: DATASET_COLLECTION_MONGO_INDEXES
});
