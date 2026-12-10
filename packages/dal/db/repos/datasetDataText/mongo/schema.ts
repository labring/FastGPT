import { Schema, type Types } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';

/** @deprecated 4.18.0 迁移前旧版 MongoDB 全文索引集合（保留历史表定义，不再执行运行期双写或回退读）。 */
export const DatasetDataTextCollectionName = 'dataset_data_texts';

export type DatasetDataTextMongoDoc = {
  _id?: Types.ObjectId;
  teamId: Types.ObjectId;
  datasetId: Types.ObjectId;
  collectionId: Types.ObjectId;
  dataId: Types.ObjectId;
  fullTextToken?: string | null;
};

const DatasetDataTextMongoSchema = new Schema(
  {
    teamId: {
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
    dataId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    fullTextToken: String
  },
  {
    versionKey: false
  }
);

/**
 * DatasetDataText MongoDB 纯声明式集合定义（零导入副作用）：
 * 原位冻结存量 3 条索引（复合 text 索引 `teamId_1_fullTextToken_text` 含 `default_language: 'none'`、
 * 复合作用域索引 `teamId_1_datasetId_1_collectionId_1` 与 `dataId` 哈希索引 `dataId_hashed`），零重建兼容既有集群。
 */
export const datasetDataTextMongoCollection = defineMongoCollection<DatasetDataTextMongoDoc>({
  name: DatasetDataTextCollectionName,
  datasource: 'main',
  schema: DatasetDataTextMongoSchema,
  indexes: [
    {
      key: { teamId: 1, fullTextToken: 'text' },
      options: {
        name: 'teamId_1_fullTextToken_text',
        default_language: 'none'
      }
    },
    {
      key: { teamId: 1, datasetId: 1, collectionId: 1 }
    },
    {
      key: { dataId: 'hashed' }
    }
  ]
});
