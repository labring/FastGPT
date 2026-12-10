import { Schema } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';

/** @deprecated 历史集合标签集合名（v1），新业务已统一使用 `dataset_collection_tags_v2`。 */
export const DatasetCollectionTagCollectionName = 'dataset_collection_tags';

export type DatasetCollectionTagMongoDoc = {
  teamId: unknown;
  datasetId: unknown;
  tag: string;
};

const DatasetCollectionTagMongoSchema = new Schema<DatasetCollectionTagMongoDoc>(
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
    }
  },
  {
    versionKey: false
  }
);

/**
 * DatasetCollectionTag（v1 `dataset_collection_tags`）MongoDB 纯声明式集合定义
 * （零导入副作用，原样冻结存量 `teamId_1_datasetId_1_tag_1` 索引，由 `MongoRepositoryBase` 构造期绑定 Model）。
 */
export const datasetCollectionTagMongoCollection =
  defineMongoCollection<DatasetCollectionTagMongoDoc>({
    name: DatasetCollectionTagCollectionName,
    datasource: 'main',
    schema: DatasetCollectionTagMongoSchema,
    indexes: [
      {
        key: { teamId: 1, datasetId: 1, tag: 1 }
      }
    ]
  });
