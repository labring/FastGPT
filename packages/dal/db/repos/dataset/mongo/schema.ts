import type { ApiDatasetServerType } from '@fastgpt/global/core/dataset/apiDataset/type';
import { Schema } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';

export const DatasetCollectionName = 'datasets';

export type DatasetApiSyncMongoDoc = {
  _id: unknown;
  teamId: unknown;
  tmbId?: unknown;
  apiDatasetServer?: ApiDatasetServerType;
  collectionPermissionVersion?: number;
  collectionPermissionEnabled?: boolean;
  syncAll?: boolean;
  syncScopeVersion?: number;
};

const DatasetApiSyncMongoSchema = new Schema(
  {
    teamId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    tmbId: {
      type: Schema.Types.ObjectId
    },
    apiDatasetServer: {
      type: Schema.Types.Mixed
    },
    collectionPermissionVersion: {
      type: Number
    },
    collectionPermissionEnabled: {
      type: Boolean
    },
    syncAll: {
      type: Boolean
    },
    syncScopeVersion: {
      type: Number
    }
  },
  {
    versionKey: false,
    strict: false
  }
);

/**
 * Dataset API 同步窄视图 Mongo 集合声明（渐进迁移期使用独立 modelName，避免与旧 MongoDataset 抢占模型缓存）。
 */
export const datasetApiSyncMongoCollection = defineMongoCollection<DatasetApiSyncMongoDoc>({
  name: DatasetCollectionName,
  modelName: 'dal_dataset_api_sync',
  datasource: 'main',
  schema: DatasetApiSyncMongoSchema
});

export type DatasetSearchMongoDoc = {
  _id: unknown;
  teamId: unknown;
  name?: string;
  type?: string;
  vectorModelId?: string | null;
  vectorModel?: string | null;
  vlmModelId?: string | null;
  vlmModel?: string | null;
  deleteTime?: Date | null;
};

const DatasetSearchMongoSchema = new Schema(
  {
    teamId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    name: {
      type: String
    },
    type: {
      type: String
    },
    vectorModelId: {
      type: String
    },
    vectorModel: {
      type: String
    },
    vlmModelId: {
      type: String
    },
    vlmModel: {
      type: String
    },
    deleteTime: {
      type: Date,
      default: null
    }
  },
  {
    versionKey: false,
    strict: false
  }
);

/**
 * Dataset 检索目标窄视图 Mongo 集合声明（渐进迁移期使用独立 modelName，避免与旧 MongoDataset 抢占模型缓存）。
 */
export const datasetSearchMongoCollection = defineMongoCollection<DatasetSearchMongoDoc>({
  name: DatasetCollectionName,
  modelName: 'dal_dataset_search',
  datasource: 'main',
  schema: DatasetSearchMongoSchema
});
