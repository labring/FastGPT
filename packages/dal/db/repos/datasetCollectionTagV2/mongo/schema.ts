import { DatasetCollectionTagTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { Schema, type Types } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';

export type DatasetCollectionTagV2MongoDoc = {
  _id: Types.ObjectId;
  teamId: Types.ObjectId;
  datasetId: Types.ObjectId;
  tag: string;
  tagType: DatasetCollectionTagTypeEnum;
  options?: string[];
  fromMigration: boolean;
};

const DatasetCollectionTagV2MongoSchema = new Schema<DatasetCollectionTagV2MongoDoc>(
  {
    teamId: {
      type: Schema.Types.ObjectId,
      ref: 'teams',
      required: true
    },
    datasetId: {
      type: Schema.Types.ObjectId,
      ref: 'datasets',
      required: true
    },
    tag: {
      type: String,
      required: true
    },
    tagType: {
      type: String,
      default: DatasetCollectionTagTypeEnum.string,
      enum: Object.values(DatasetCollectionTagTypeEnum)
    },
    options: {
      type: [String]
    },
    fromMigration: {
      type: Boolean,
      default: false
    }
  },
  {
    versionKey: false
  }
);

export const datasetCollectionTagV2MongoCollection =
  defineMongoCollection<DatasetCollectionTagV2MongoDoc>({
    name: 'dataset_collection_tags_v2',
    datasource: 'main',
    schema: DatasetCollectionTagV2MongoSchema,
    // 存量唯一索引保持原始自动命名 `teamId_1_datasetId_1_tag_1`，不改名也不增加额外索引。
    indexes: [{ key: { teamId: 1, datasetId: 1, tag: 1 }, options: { unique: true } }]
  });
