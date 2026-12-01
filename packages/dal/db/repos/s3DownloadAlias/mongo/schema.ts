import { Schema } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';

export const S3DownloadAliasCollectionName = 's3_download_aliases';

/** S3 下载别名 MongoDB TTL 索引过期延迟（0 秒，即按 `purgeAt` 绝对时间点过期）。 */
const S3_DOWNLOAD_ALIAS_MONGO_TTL_EXPIRE_AFTER_SECONDS = 0;

export type S3DownloadAliasMongoDoc = {
  aliasId: string;
  aliasKey: string;
  bucketName: string;
  objectKey: string;
  filename?: string | null;
  responseContentType?: string | null;
  createTime: Date;
  updateTime: Date;
  lastIssuedAt: Date;
  purgeAt: Date;
  disabledAt?: Date | null;
};

const S3DownloadAliasMongoSchema = new Schema(
  {
    aliasId: {
      type: String,
      required: true
    },
    aliasKey: {
      type: String,
      required: true
    },
    bucketName: {
      type: String,
      required: true
    },
    objectKey: {
      type: String,
      required: true
    },
    filename: String,
    responseContentType: String,
    createTime: {
      type: Date,
      default: () => new Date()
    },
    updateTime: {
      type: Date,
      default: () => new Date()
    },
    lastIssuedAt: {
      type: Date,
      required: true
    },
    purgeAt: {
      type: Date,
      required: true
    },
    disabledAt: Date
  },
  { versionKey: false }
);

/** S3DownloadAlias MongoDB 纯声明式集合定义（零导入副作用，原样冻结全部 4 个存量索引，由 MongoRepositoryBase 构造期绑定 Model）。 */
export const s3DownloadAliasMongoCollection = defineMongoCollection<S3DownloadAliasMongoDoc>({
  name: S3DownloadAliasCollectionName,
  datasource: 'main',
  schema: S3DownloadAliasMongoSchema,
  indexes: [
    // 原样保留存量现行索引（aliasId_1、aliasKey_1、purgeAt_1 TTL 与 bucketName_1_objectKey_1），零重建兼容既有 Mongo 集群
    {
      key: { aliasId: 1 },
      options: { unique: true }
    },
    {
      key: { aliasKey: 1 },
      options: { unique: true }
    },
    {
      key: { purgeAt: 1 },
      options: { expireAfterSeconds: S3_DOWNLOAD_ALIAS_MONGO_TTL_EXPIRE_AFTER_SECONDS }
    },
    {
      key: { bucketName: 1, objectKey: 1 }
    }
  ]
});
