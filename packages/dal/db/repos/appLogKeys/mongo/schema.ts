import { Schema } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';

export const AppLogKeysCollectionName = 'app_log_keys';

export type AppLogKeysMongoDoc = {
  teamId: unknown;
  appId: unknown;
  logKeys?: unknown[] | null;
};

const AppLogKeysMongoSchema = new Schema(
  {
    teamId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    appId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    logKeys: {
      type: Array,
      required: true
    }
  },
  {
    timestamps: false,
    versionKey: false
  }
);

/** AppLogKeys MongoDB 纯声明式集合定义（零导入副作用，原样冻结存量 `{ teamId: 1, appId: 1 }` 非唯一索引）。 */
export const appLogKeysMongoCollection = defineMongoCollection<AppLogKeysMongoDoc>({
  name: AppLogKeysCollectionName,
  datasource: 'main',
  schema: AppLogKeysMongoSchema,
  indexes: [
    // 原样保留存量现行非唯一索引，零漂移兼容既有 Mongo 集群（Phase 1A 严禁追加 unique: true）
    { key: { teamId: 1, appId: 1 } },
    // 消除 deleteByAppId（需跨团队清理 root 管理写入记录）的 COLLSCAN
    { key: { appId: 1 }, options: { name: 'fg_app_log_keys_app_id' } }
  ]
});
