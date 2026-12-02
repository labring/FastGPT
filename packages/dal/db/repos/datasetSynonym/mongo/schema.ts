import { Schema } from 'mongoose';
import { DatasetSynonymSchemaVersion } from '@fastgpt/global/core/dataset/synonym';
import { defineMongoCollection } from '../../../mongo/collection';

export const DatasetSynonymCollectionName = 'dataset_synonyms';

export type DatasetSynonymMongoDoc = {
  teamId: unknown;
  datasetId: unknown;
  fileName?: string | null;
  size?: number | null;
  uploadTime?: Date | null;
  uploaderId?: unknown;
  version: number;
  enabled?: boolean | null;
  emptyVersions?: number[] | null;
  schemaVersion?: number | null;
  updateTime: Date;
};

const DatasetSynonymMongoSchema = new Schema(
  {
    teamId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    datasetId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    fileName: String,
    size: Number,
    uploadTime: Date,
    uploaderId: Schema.Types.ObjectId,
    version: {
      type: Number,
      required: true,
      default: 1
    },
    enabled: {
      type: Boolean,
      required: true,
      default: true
    },
    // 空词表版本：data.synonymVersion 命中时说明旧向量按原文生成，可安全差量比较。
    emptyVersions: {
      type: [Number],
      default: []
    },
    schemaVersion: {
      type: Number,
      required: true,
      default: DatasetSynonymSchemaVersion
    },
    updateTime: {
      type: Date,
      default: () => new Date()
    }
  },
  {
    timestamps: false,
    versionKey: false
  }
);

/** DatasetSynonym MongoDB 纯声明式集合定义（零导入副作用，原样冻结存量 `{ teamId: 1, datasetId: 1 }` 唯一索引）。 */
export const datasetSynonymMongoCollection = defineMongoCollection<DatasetSynonymMongoDoc>({
  name: DatasetSynonymCollectionName,
  datasource: 'main',
  schema: DatasetSynonymMongoSchema,
  indexes: [{ key: { teamId: 1, datasetId: 1 }, options: { unique: true } }]
});
