import { Schema } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';

export const DatasetSynonymMappingCollectionName = 'dataset_synonym_mappings';

export type DatasetSynonymMappingMongoDoc = {
  logicalMappingId: unknown;
  teamId: unknown;
  datasetId: unknown;
  synonymFileId: unknown;
  fileVersion: number;
  standardizedTerm: string;
  normalizedStandardizedTerm: string;
  synonymTerms?: string[] | null;
  normalizedSynonymTerms?: string[] | null;
  allTerms: string;
  fingerprint: string;
  createTime: Date;
  updateTime: Date;
};

const DatasetSynonymMappingMongoSchema = new Schema(
  {
    logicalMappingId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    teamId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    datasetId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    synonymFileId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    fileVersion: {
      type: Number,
      required: true
    },
    standardizedTerm: {
      type: String,
      required: true
    },
    normalizedStandardizedTerm: {
      type: String,
      required: true
    },
    synonymTerms: {
      type: [String],
      required: true
    },
    normalizedSynonymTerms: {
      type: [String],
      required: true
    },
    allTerms: {
      type: String,
      required: true
    },
    fingerprint: {
      type: String,
      required: true
    },
    createTime: {
      type: Date,
      default: () => new Date()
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

/** DatasetSynonymMapping MongoDB 纯声明式集合定义（零导入副作用，原样冻结全部 4 条存量索引）。 */
export const datasetSynonymMappingMongoCollection =
  defineMongoCollection<DatasetSynonymMappingMongoDoc>({
    name: DatasetSynonymMappingCollectionName,
    datasource: 'main',
    schema: DatasetSynonymMappingMongoSchema,
    indexes: [
      {
        key: { teamId: 1, datasetId: 1, fileVersion: 1, normalizedStandardizedTerm: 1 },
        options: { unique: true }
      },
      {
        key: { teamId: 1, datasetId: 1, fileVersion: 1, logicalMappingId: 1 },
        options: { unique: true }
      },
      {
        key: { teamId: 1, datasetId: 1, fileVersion: 1 }
      },
      {
        key: { teamId: 1, synonymFileId: 1 }
      }
    ]
  });
