import { Schema } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';

/**
 * 存量 `getMongoModel('image', ImageSchema)` 未传第三参数时由 Mongoose 自动复数化为物理集合 `images`。
 * DAL `createMongoRuntimeDeps` 显式传入 `def.name` 禁止复数化，因此此处必须冻结为 `'images'` 以保持零漂移。
 */
export const ImageCollectionName = 'images';

/** 存量 MongoDB 临时图片 TTL 索引过期秒数（60 分钟，原样冻结不改既有索引选项）。 */
const IMAGE_MONGO_TTL_EXPIRE_AFTER_SECONDS = 60 * 60;

export type ImageMongoDoc = {
  teamId: unknown;
  createTime?: Date | null;
  expiredTime?: Date | null;
  binary: Buffer;
  metadata?: Record<string, unknown> | null;
};

const ImageMongoSchema = new Schema(
  {
    teamId: {
      type: Schema.Types.ObjectId,
      ref: 'teams',
      required: true
    },
    createTime: {
      type: Date,
      default: () => new Date()
    },
    expiredTime: Date,
    binary: Buffer,
    metadata: Schema.Types.Mixed
  },
  { minimize: false, versionKey: false }
);

/** Image MongoDB 纯声明式集合定义（零导入副作用，原样冻结 4 条存量索引，由 MongoRepositoryBase 构造期绑定 Model）。 */
export const imageMongoCollection = defineMongoCollection<ImageMongoDoc>({
  name: ImageCollectionName,
  datasource: 'main',
  schema: ImageMongoSchema,
  indexes: [
    // 原样保留存量现行全部索引定义与选项，零重建兼容既有 Mongo 集群
    {
      key: { expiredTime: 1 },
      options: { expireAfterSeconds: IMAGE_MONGO_TTL_EXPIRE_AFTER_SECONDS }
    },
    {
      key: { type: 1 }
    },
    {
      key: { teamId: 1, 'metadata.relatedId': 1 }
    },
    {
      key: { createTime: 1 },
      options: { partialFilterExpression: { 'metadata.relatedId': { $exists: true } } }
    }
  ]
});
