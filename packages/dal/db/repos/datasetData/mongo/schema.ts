import { Schema, type Types } from 'mongoose';
import { BoolSchema } from '@fastgpt/global/common/zod';
import {
  DatasetDataIndexStageEnum,
  DatasetDataIndexStatusEnum,
  DatasetDataIndexTypeEnum,
  type DatasetDataStoredIndexStatus
} from '@fastgpt/global/core/dataset/data/constants';
import { TeamMemberCollectionName } from '@fastgpt/global/support/user/team/constant';
import type { DatasetDataSystemPageRange } from '@fastgpt/global/core/dataset/pageRange';
import { defineMongoCollection, type MongoCollectionIndexDef } from '../../../mongo/collection';
import { DAL_MONGO_COLLECTION_NAMES } from '../../_catalog/mongoCollectionNames';

export const DatasetDataCollectionName = DAL_MONGO_COLLECTION_NAMES.datasetDatas;

export type DatasetDataHistoryMongoDoc = {
  q?: string | null;
  a?: string | null;
  updateTime?: Date | null;
};

export type DatasetDataIndexMongoDoc = {
  defaultIndex?: boolean;
  type?: DatasetDataIndexTypeEnum | string;
  text: string;
  dataId: string;
};

export type DatasetDataDraftIndexMongoDoc = {
  type?: DatasetDataIndexTypeEnum | string;
  text: string;
};

export type DatasetDataMongoDoc = {
  _id: Types.ObjectId;
  teamId: Types.ObjectId;
  tmbId: Types.ObjectId;
  datasetId: Types.ObjectId;
  collectionId: Types.ObjectId;
  q?: string | null;
  a?: string | null;
  imageId?: string | null;
  imageDescMap?: Record<string, string> | null;
  metadata?: Record<string, unknown> | null;
  systemPageRange?: DatasetDataSystemPageRange | null;
  history?: DatasetDataHistoryMongoDoc[] | null;
  indexes?: DatasetDataIndexMongoDoc[] | null;
  draftIndexes?: DatasetDataDraftIndexMongoDoc[] | null;
  createTime?: Date | null;
  updateTime?: Date | null;
  chunkIndex?: number | null;
  indexStatus?: DatasetDataStoredIndexStatus | string | null;
  indexError?: boolean | null;
  indexErrorMsg?: string | null;
  trainingIndexSize?: number | null;
  synonymVersion?: number | null;
  synonymRebuildingVersion?: number | null;
  // Abandon legacy fields preserved on schema for read/upgrade compatibility
  fullTextToken?: string | null;
  initFullText?: boolean | null;
  initJieba?: boolean | null;
};

const indexFields = {
  type: {
    type: String,
    enum: Object.values(DatasetDataIndexTypeEnum),
    default: DatasetDataIndexTypeEnum.custom
  },
  text: {
    type: String,
    required: true
  }
};

const DatasetDataMongoSchema = new Schema<DatasetDataMongoDoc>(
  {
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
    datasetId: {
      type: Schema.Types.ObjectId,
      ref: DAL_MONGO_COLLECTION_NAMES.datasets,
      required: true
    },
    collectionId: {
      type: Schema.Types.ObjectId,
      ref: DAL_MONGO_COLLECTION_NAMES.datasetCollections,
      required: true
    },
    q: String,
    a: {
      type: String
    },
    imageId: String,
    imageDescMap: Object,
    metadata: {
      type: Object
    },
    systemPageRange: {
      type: Object
    },
    history: {
      type: [
        {
          q: String,
          a: String,
          updateTime: Date
        }
      ]
    },
    indexes: {
      type: [
        {
          // Abandon
          defaultIndex: {
            type: Boolean
          },
          ...indexFields,
          dataId: {
            type: String,
            required: true
          }
        }
      ],
      default: []
    },
    // 首次训练提交正式索引时删除草稿。
    draftIndexes: {
      type: [indexFields],
      default: undefined
    },
    createTime: {
      type: Date,
      default: () => new Date()
    },
    updateTime: {
      type: Date,
      default: () => new Date()
    },
    chunkIndex: {
      type: Number,
      default: 0
    },
    indexStatus: {
      type: String,
      // 新写入只使用工作阶段，兼容读取迁移前的历史记录。
      enum: [
        ...Object.values(DatasetDataIndexStageEnum),
        ...Object.values(DatasetDataIndexStatusEnum)
      ]
    },
    indexError: Boolean,
    indexErrorMsg: String,
    trainingIndexSize: Number,
    synonymVersion: Number,
    synonymRebuildingVersion: Number,

    // Abandon
    fullTextToken: String,
    initFullText: Boolean,
    initJieba: Boolean
  },
  {
    timestamps: false,
    versionKey: false
  }
);

const DATASET_DATA_STATIC_INDEXES: readonly MongoCollectionIndexDef[] = [
  {
    key: { teamId: 1, datasetId: 1, collectionId: 1, _id: 1 },
    options: { name: 'fg_dataset_data_rebuild_page' }
  },
  // list collection and count data; list data; delete collection(relate data)
  {
    key: {
      teamId: 1,
      datasetId: 1,
      collectionId: 1,
      chunkIndex: 1,
      updateTime: -1
    }
  },
  // Recall vectors after data matching
  {
    key: { teamId: 1, datasetId: 1, collectionId: 1, 'indexes.dataId': 1 }
  },
  // rebuild data
  {
    key: { indexStatus: 1, teamId: 1, datasetId: 1 }
  },
  // 集合列表统计数量和重建状态时直接读取索引，避免读取 q/a、indexes 等完整文档。
  {
    key: { teamId: 1, datasetId: 1, collectionId: 1, indexStatus: 1 }
  },
  // 全库备份导出游标分批扫描：按 (teamId, datasetId, _id) 索引有序扫描并覆盖 { _id, collectionId } 投影，避免跨团队扫 _id_、阻塞 SORT 与多余回表
  {
    key: { teamId: 1, datasetId: 1, _id: 1, collectionId: 1 },
    options: { name: 'fg_dataset_data_backup_cursor' }
  },
  // 音视频轻量时间轴查询：按 (teamId, datasetId, collectionId, chunkIndex, _id) 索引有序扫描，避免长文件截断查询触发阻塞 SORT
  {
    key: { teamId: 1, datasetId: 1, collectionId: 1, chunkIndex: 1, _id: 1 },
    options: { name: 'fg_dataset_data_media_timeline' }
  },
  // Cron clear invalid data
  {
    key: { updateTime: 1 }
  }
];

/**
 * dataset_datas 主库完整集合声明（零导入副作用，原样冻结全部 5 条历史静态索引，新增 1 条备份游标索引与 1 条同义词条件索引）。
 *
 * 同义词复合索引仅在启动/索引同步期按 `DATASET_SYNONYM_ENABLED` 求值声明（schema 求值早于实例配置加载），
 * 避免模块导入期耦合业务 env 模块。
 */
export const datasetDataMongoCollection = defineMongoCollection<DatasetDataMongoDoc>({
  name: DatasetDataCollectionName,
  datasource: 'main',
  schema: DatasetDataMongoSchema,
  indexes: DATASET_DATA_STATIC_INDEXES,
  resolveDynamicIndexes: () => {
    const parsed = BoolSchema.safeParse(process.env.DATASET_SYNONYM_ENABLED);
    return parsed.success && parsed.data
      ? [{ key: { teamId: 1, datasetId: 1, synonymVersion: 1, synonymRebuildingVersion: 1 } }]
      : [];
  }
});
