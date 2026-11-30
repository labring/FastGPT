import { Schema } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';
import { COUNT_LIMIT_TTL_SECONDS } from '../repo.type';

export const CountLimitCollectionName = 'system_count_limits';

export type CountLimitMongoDoc = {
  key: string;
  type: string;
  count: number;
  createTime: Date;
};

const CountLimitMongoSchema = new Schema(
  {
    key: {
      type: String,
      required: true
    },
    type: {
      type: String,
      required: true
    },
    count: {
      type: Number,
      required: true,
      default: 0
    },
    createTime: {
      type: Date,
      default: () => new Date()
    }
  },
  { versionKey: false }
);

/** CountLimit MongoDB 纯声明式集合定义（零导入副作用，原样冻结存量索引，由 MongoRepositoryBase 构造期绑定 Model）。 */
export const countLimitMongoCollection = defineMongoCollection<CountLimitMongoDoc>({
  name: CountLimitCollectionName,
  datasource: 'main',
  schema: CountLimitMongoSchema,
  indexes: [
    // 原样保留存量现行索引键名（type_1_key_1 唯一键与 createTime_1 30d TTL），零重建兼容既有 Mongo 集群
    {
      key: { type: 1, key: 1 },
      options: { unique: true }
    },
    {
      key: { createTime: 1 },
      options: { expireAfterSeconds: COUNT_LIMIT_TTL_SECONDS }
    }
  ]
});
