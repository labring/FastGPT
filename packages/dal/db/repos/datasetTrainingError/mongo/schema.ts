import { Schema } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';
import { DAL_MONGO_COLLECTION_NAMES } from '../../_catalog/mongoCollectionNames';

export type DatasetTrainingErrorCollectionMongoDoc = {
  _id: unknown;
  teamId: unknown;
  datasetId: unknown;
  type?: string;
  name?: string;
  fileId?: string | null;
  rawLink?: string | null;
  externalFileId?: string | null;
  externalFileUrl?: string | null;
  apiFileId?: string | null;
  training?: Record<string, unknown>;
};

const DatasetTrainingErrorCollectionMongoSchema = new Schema(
  {
    teamId: { type: Schema.Types.ObjectId, required: true },
    datasetId: { type: Schema.Types.ObjectId, required: true },
    type: { type: String },
    name: { type: String },
    fileId: { type: String },
    rawLink: { type: String },
    externalFileId: { type: String },
    externalFileUrl: { type: String },
    apiFileId: { type: String },
    training: { type: Schema.Types.Mixed }
  },
  {
    versionKey: false,
    strict: false
  }
);

/**
 * 跨集合训练异常只读视图 Mongo 集合声明（独立 modelName 避免与存量 `MongoDatasetCollection` 及
 * `dal_dataset_collection_api_sync` 碰撞；本身为纯只读聚合视图，不拥有物理索引定义）。
 */
export const datasetTrainingErrorMongoCollection =
  defineMongoCollection<DatasetTrainingErrorCollectionMongoDoc>({
    name: DAL_MONGO_COLLECTION_NAMES.datasetCollections,
    modelName: 'dal_dataset_training_error_view',
    datasource: 'main',
    schema: DatasetTrainingErrorCollectionMongoSchema
  });
