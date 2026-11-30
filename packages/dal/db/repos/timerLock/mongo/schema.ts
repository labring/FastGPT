import { Schema } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';
import { TIMER_LOCK_MONGO_TTL_EXPIRE_AFTER_SECONDS } from '../repo.type';

export const TimerLockCollectionName = 'system_timer_locks';

export type TimerLockMongoDoc = {
  timerId: string;
  expiredTime: Date;
  ownerToken?: string;
};

const TimerLockMongoSchema = new Schema(
  {
    timerId: {
      type: String,
      required: true
    },
    expiredTime: {
      type: Date,
      required: true
    },
    ownerToken: {
      type: String
    }
  },
  { versionKey: false }
);

/** TimerLock MongoDB 纯声明式集合定义（零导入副作用，原样冻结存量索引，由 MongoRepositoryBase 构造期绑定 Model）。 */
export const timerLockMongoCollection = defineMongoCollection<TimerLockMongoDoc>({
  name: TimerLockCollectionName,
  datasource: 'main',
  schema: TimerLockMongoSchema,
  indexes: [
    // 原样保留存量现行索引键名（timerId_1 唯一键与 expiredTime_1 5s TTL），零重建兼容既有 Mongo 集群
    {
      key: { timerId: 1 },
      options: { unique: true }
    },
    {
      key: { expiredTime: 1 },
      options: { expireAfterSeconds: TIMER_LOCK_MONGO_TTL_EXPIRE_AFTER_SECONDS }
    }
  ]
});
