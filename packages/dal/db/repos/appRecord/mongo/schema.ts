import { Schema } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';

export const AppRecordCollectionName = 'app_records';

export type AppRecordMongoDoc = {
  tmbId: unknown;
  teamId: unknown;
  appId: unknown;
  lastUsedTime?: Date | null;
};

const AppRecordMongoSchema = new Schema(
  {
    tmbId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    teamId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    appId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    lastUsedTime: {
      type: Date,
      default: () => new Date()
    }
  },
  {
    timestamps: false,
    versionKey: false
  }
);

/** AppRecord MongoDB 纯声明式集合定义（零导入副作用，原样冻结全部 3 条存量索引）。 */
export const appRecordMongoCollection = defineMongoCollection<AppRecordMongoDoc>({
  name: AppRecordCollectionName,
  datasource: 'main',
  schema: AppRecordMongoSchema,
  indexes: [
    // 原样保留存量现行索引键名与选项，零重建兼容既有 Mongo 集群
    { key: { tmbId: 1, lastUsedTime: -1 } }, // 查询用户最近使用的应用
    // 新增覆盖 _id DESC 决胜副键，消除 findRecentByMember 确定性排序的内存 SORT（存量索引原地冻结）
    {
      key: { tmbId: 1, lastUsedTime: -1, _id: -1 },
      options: { name: 'fg_app_records_tmb_last' }
    },
    {
      key: { tmbId: 1, appId: 1 },
      options: { unique: true }
    }, // 防止重复记录
    { key: { teamId: 1, appId: 1 } } // 用于清理权限失效的记录
  ]
});
