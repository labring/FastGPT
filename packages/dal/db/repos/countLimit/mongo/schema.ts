import { Schema } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';
import { COUNT_LIMIT_TTL_MS } from '../repo.type';

export const CountLimitCollectionName = 'system_count_limits';

/** 存量 MongoDB 后台 TTL 兜底过期秒数（30 天，原样冻结不改既有索引选项）。 */
const COUNT_LIMIT_MONGO_TTL_SECONDS = COUNT_LIMIT_TTL_MS / 1000;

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
      options: { expireAfterSeconds: COUNT_LIMIT_MONGO_TTL_SECONDS }
    },
    // 消除 findByKey（按 key 过滤 + type/_id 排序）与 deleteByKey 的 COLLSCAN 与内存 SORT
    {
      key: { key: 1, type: 1, _id: 1 },
      options: { name: 'fg_count_limit_key_type' }
    }
  ]
});
