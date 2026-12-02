import { Schema } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';
import type {
  S3MultipartUploadSessionDTO,
  S3UploadFileHintDTO,
  S3UploadPolicyDTO
} from '../repo.type';

export const S3UploadSessionCollectionName = 's3_upload_sessions';

/** S3 上传会话 MongoDB TTL 索引过期延迟（0 秒，即按 `expiresAt` 绝对时间点过期）。 */
const S3_UPLOAD_SESSION_MONGO_TTL_EXPIRE_AFTER_SECONDS = 0;

export type S3UploadSessionMongoDoc = {
  tokenHash: string;
  bucketName: string;
  objectKey: string;
  maxSize: number;
  uploadPolicy: S3UploadPolicyDTO;
  fileHint?: S3UploadFileHintDTO | null;
  metadata?: Record<string, string> | null;
  createTime: Date;
  expiresAt: Date;
  usedAt?: Date | null;
  revokedAt?: Date | null;
  multipart?: S3MultipartUploadSessionDTO | null;
};

const S3UploadSessionMongoSchema = new Schema(
  {
    tokenHash: {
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
    maxSize: {
      type: Number,
      required: true
    },
    uploadPolicy: {
      type: Object,
      required: true
    },
    fileHint: Object,
    metadata: Object,
    createTime: {
      type: Date,
      default: () => new Date()
    },
    expiresAt: {
      type: Date,
      required: true
    },
    usedAt: Date,
    revokedAt: Date,
    multipart: {
      type: Object,
      required: false
    }
  },
  { versionKey: false }
);

/** S3UploadSession MongoDB 纯声明式集合定义（零导入副作用，原样冻结全部 3 个存量索引，由 MongoRepositoryBase 构造期绑定 Model）。 */
export const s3UploadSessionMongoCollection = defineMongoCollection<S3UploadSessionMongoDoc>({
  name: S3UploadSessionCollectionName,
  datasource: 'main',
  schema: S3UploadSessionMongoSchema,
  indexes: [
    // 原样保留存量现行索引（tokenHash_1、expiresAt_1 TTL 与 bucketName_1_objectKey_1），零重建兼容既有 Mongo 集群
    {
      key: { tokenHash: 1 },
      options: { unique: true }
    },
    {
      key: { expiresAt: 1 },
      options: { expireAfterSeconds: S3_UPLOAD_SESSION_MONGO_TTL_EXPIRE_AFTER_SECONDS }
    },
    {
      key: { bucketName: 1, objectKey: 1 }
    }
  ]
});
