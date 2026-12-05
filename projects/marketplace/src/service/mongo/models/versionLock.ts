import { Schema } from 'mongoose';
import { getMongoModel } from '..';
import { defineIndex } from '@fastgpt/service/common/mongo/schemaIndexes';

export type MarketplaceVersionLockSchemaType = {
  _id: string;
  ownerToken: string;
  expiredTime: Date;
};

// 直接使用 _id 存储 lockKey，依托 MongoDB 集合创建即强制生效的内建 _id_ 唯一索引，
// 避免异步索引同步尚未完成或失败时出现重复锁文档破坏互斥。
const marketplaceVersionLockSchema = new Schema(
  {
    _id: { type: String, required: true },
    ownerToken: { type: String, required: true },
    expiredTime: { type: Date, required: true }
  },
  {
    versionKey: false
  }
);

// 后台 TTL 索引仅作崩溃残留文档的兜底清理；活跃判断与过期抢占均以服务端 $$NOW 为准。
defineIndex(marketplaceVersionLockSchema, {
  key: { expiredTime: 1 },
  options: { expireAfterSeconds: 0, name: 'fg_mp_ver_lock_expire' }
});

export const MongoMarketplaceVersionLock = getMongoModel(
  'marketplace_version_locks',
  marketplaceVersionLockSchema
);
