import { Schema, type InferSchemaType } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';

export const S3TtlCollectionName = 's3_ttls' as const;

const S3MultipartTtlMongoSchema = new Schema(
  {
    uploadId: {
      type: String,
      required: true,
      trim: true
    },
    objectMarker: {
      type: String,
      required: false,
      trim: true
    },
    totalSize: {
      type: Number,
      required: false,
      min: 1
    }
  },
  { _id: false }
);

export const S3TtlMongoSchema = new Schema(
  {
    bucketName: {
      type: String,
      required: true
    },
    // minioKey / keys / prefixKey 三选一互斥；存量记录全部为 minioKey。
    minioKey: {
      type: String,
      required: false
    },
    keys: {
      type: [String],
      required: false,
      default: undefined
    },
    prefixKey: {
      type: String,
      required: false
    },
    expiredTime: {
      type: Date,
      required: true
    },
    multipart: {
      type: S3MultipartTtlMongoSchema,
      required: false
    },
    /** 已被回收调度器原子认领进入删除投递阶段；置为 true 后禁止被 `removeS3TTL` 业务转正。 */
    deleting: {
      type: Boolean,
      required: false
    }
  },
  {
    versionKey: false
  }
);

export type S3TtlMongoDoc = InferSchemaType<typeof S3TtlMongoSchema>;

export const s3TtlMongoCollection = defineMongoCollection<S3TtlMongoDoc>({
  name: S3TtlCollectionName,
  datasource: 'main',
  schema: S3TtlMongoSchema,
  // 冻结存量非前缀索引（绝不配置 Mongo TTL expireAfterSeconds），并新增 (expiredTime, _id) 托管复合索引以支持同毫秒固定大小游标。
  indexes: [
    {
      key: { expiredTime: 1 }
    },
    {
      key: { expiredTime: 1, _id: 1 },
      options: { name: 'fg_s3_ttls_expired_time_id' }
    },
    {
      key: { bucketName: 1, minioKey: 1 }
    }
  ]
});
