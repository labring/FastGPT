import { Schema, type Types } from 'mongoose';
import { DatasetDataIndexTypeEnum } from '@fastgpt/global/core/dataset/data/constants';
import type { DatasetDataSystemPageRange } from '@fastgpt/global/core/dataset/pageRange';
import type { DatasetDataDocumentTrainingStatus } from '@fastgpt/global/core/dataset/data/utils';
import { defineMongoCollection, type MongoCollectionIndexDef } from '../../../mongo/collection';
import { DAL_MONGO_COLLECTION_NAMES } from '../../_catalog/mongoCollectionNames';
import {
  DatasetParseChunkIndexStatusSchema,
  DatasetParseChunkTargetSchema,
  type DatasetParseChunkTarget
} from '../repo.type';

export const DatasetParseChunkCollectionName = DAL_MONGO_COLLECTION_NAMES.datasetParseChunks;

export type DatasetParseChunkDraftIndexMongoDoc = {
  type?: DatasetDataIndexTypeEnum | string;
  text: string;
};

export type DatasetParseChunkMongoDoc = {
  _id: Types.ObjectId;
  teamId: Types.ObjectId;
  tmbId: Types.ObjectId;
  datasetId: Types.ObjectId;
  collectionId: Types.ObjectId;
  parseRunId: string;
  trainingRunId?: string | null;
  target?: DatasetParseChunkTarget | null;
  seq: number;
  q?: string | null;
  a?: string | null;
  imageId?: string | null;
  metadata?: Record<string, unknown> | null;
  systemPageRange?: DatasetDataSystemPageRange | null;
  chunkIndex?: number | null;
  draftIndexes?: DatasetParseChunkDraftIndexMongoDoc[] | null;
  indexStatus?: DatasetDataDocumentTrainingStatus | null;
  synonymVersion?: number | null;
  trainingIndexSize?: number | null;
  createdAt: Date;
};

const draftIndexSchema = {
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

const DatasetParseChunkMongoSchema = new Schema<DatasetParseChunkMongoDoc>(
  {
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
    collectionId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    parseRunId: {
      type: String,
      required: true
    },
    trainingRunId: String,
    target: {
      type: String,
      enum: DatasetParseChunkTargetSchema.options,
      default: 'data'
    },
    seq: {
      type: Number,
      required: true
    },
    q: {
      type: String,
      default: ''
    },
    a: String,
    imageId: String,
    metadata: Object,
    systemPageRange: Object,
    chunkIndex: {
      type: Number,
      default: 0
    },
    draftIndexes: {
      type: [draftIndexSchema],
      default: undefined
    },
    indexStatus: {
      type: String,
      enum: DatasetParseChunkIndexStatusSchema.options
    },
    synonymVersion: Number,
    trainingIndexSize: Number,
    createdAt: {
      type: Date,
      required: true
    }
  },
  {
    timestamps: false,
    versionKey: false
  }
);

const DATASET_PARSE_CHUNK_MONGO_INDEXES: readonly MongoCollectionIndexDef[] = [
  // 支撑转正顺序分页读取、单批次清理及按知识库/集合范围前缀清理。
  {
    key: { teamId: 1, datasetId: 1, collectionId: 1, parseRunId: 1, seq: 1 },
    options: { name: 'fg_dpc_scope_run_seq' }
  },
  // 支撑定时孤儿回收按 (createdAt, _id) 稳定游标续扫超期未提交批次；不建自动 TTL，避免长期停机误删已提交待转正批次。
  {
    key: { createdAt: 1, _id: 1 },
    options: { name: 'fg_dpc_created_at' }
  }
];

/** `dataset_parse_chunks` 主库声明：物理隔离解析暂存行，避免影响正式表热查询与覆盖索引。 */
export const datasetParseChunkMongoCollection = defineMongoCollection<DatasetParseChunkMongoDoc>({
  name: DatasetParseChunkCollectionName,
  datasource: 'main',
  schema: DatasetParseChunkMongoSchema,
  indexes: DATASET_PARSE_CHUNK_MONGO_INDEXES
});
