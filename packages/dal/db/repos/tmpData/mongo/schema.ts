import { Schema } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';

export const TmpDataCollectionName = 'tmp_datas';

export type TmpDataMongoDoc = {
  dataId: string;
  data?: unknown;
  expireAt: Date;
};

const TmpDataMongoSchema = new Schema(
  {
    dataId: {
      type: String,
      required: true
    },
    data: {
      type: Object
    },
    expireAt: {
      type: Date,
      required: true
    }
  },
  { versionKey: false }
);

/**
 * TmpData MongoDB 纯声明式集合定义（零导入副作用，原样冻结存量 4 个索引，
 * 由 MongoRepositoryBase 构造期绑定 Model）。
 */
export const tmpDataMongoCollection = defineMongoCollection<TmpDataMongoDoc>({
  name: TmpDataCollectionName,
  datasource: 'main',
  schema: TmpDataMongoSchema,
  indexes: [
    // 原样保留存量现行索引（dataId_1、dataId_-1、data.teamId_1_data.tmbId_1、expireAt_-1），零重建兼容既有 Mongo 集群
    {
      key: { dataId: 1 },
      options: { unique: true }
    },
    {
      key: { dataId: -1 }
    },
    {
      key: { 'data.teamId': 1, 'data.tmbId': 1 },
      options: {
        partialFilterExpression: {
          'data.teamId': { $exists: true },
          'data.tmbId': { $exists: true }
        }
      }
    },
    {
      key: { expireAt: -1 },
      options: { expireAfterSeconds: 5 }
    }
  ]
});
