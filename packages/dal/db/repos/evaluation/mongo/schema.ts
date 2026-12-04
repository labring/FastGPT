import { Schema, type Types } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';
import { DAL_MONGO_COLLECTION_NAMES } from '../../_catalog/mongoCollectionNames';

export const EvaluationCollectionName = DAL_MONGO_COLLECTION_NAMES.evals;

export type EvaluationMongoDoc = {
  _id?: unknown;
  teamId: Types.ObjectId;
  tmbId: Types.ObjectId;
  appId: Types.ObjectId;
  usageId: Types.ObjectId;
  evalModel?: string | null;
  evalModelId?: string | null;
  name: string;
  createTime: Date;
  finishTime?: Date | null;
  score?: number | null;
  errorMessage?: string | null;
  dispatchPending?: boolean | null;
  dispatchDigest?: string | null;
};

const EvaluationMongoSchema = new Schema(
  {
    teamId: {
      type: Schema.Types.ObjectId,
      ref: 'teams',
      required: true
    },
    tmbId: {
      type: Schema.Types.ObjectId,
      ref: 'team_members',
      required: true
    },
    appId: {
      type: Schema.Types.ObjectId,
      ref: 'apps',
      required: true
    },
    usageId: {
      type: Schema.Types.ObjectId,
      ref: 'usages',
      required: true
    },
    evalModel: {
      type: String
    },
    evalModelId: {
      type: String
    },
    name: {
      type: String,
      required: true
    },
    createTime: {
      type: Date,
      required: true,
      default: () => new Date()
    },
    finishTime: Date,
    score: Number,
    errorMessage: String,
    // 创建事务提交后、入队未确认前的待投递标记与请求内容摘要；用于 Redis 短暂故障恢复后幂等补投并区分不同 CSV 提交。
    dispatchPending: Boolean,
    dispatchDigest: String
  },
  {
    versionKey: false
  }
);

/** Evaluation MongoDB 纯声明式集合定义（零导入副作用，原位冻结存量 `teamId_1` 索引）。 */
export const evaluationMongoCollection = defineMongoCollection<EvaluationMongoDoc>({
  name: EvaluationCollectionName,
  modelName: EvaluationCollectionName,
  datasource: 'main',
  schema: EvaluationMongoSchema,
  indexes: [
    // 原位冻结存量单列索引 `teamId_1`，零重建兼容既有 Mongo 集群。
    {
      key: { teamId: 1 }
    },
    // 消除 owner 列表分页按 `(teamId)` 过滤并按 `(createTime: -1, _id: -1)` 排序的内存 SORT。
    {
      key: { teamId: 1, createTime: -1, _id: -1 },
      options: { name: 'fg_evals_team_create_id' }
    },
    // 消除非 owner 列表分页按 `(teamId, tmbId)` 过滤并按 `(createTime: -1, _id: -1)` 排序的内存 SORT 与跨成员扫表。
    {
      key: { teamId: 1, tmbId: 1, createTime: -1, _id: -1 },
      options: { name: 'fg_evals_team_tmb_create_id' }
    },
    // 支持团队清理按 `(teamId, _id)` 有序 keyset 分批扫描。
    {
      key: { teamId: 1, _id: 1 },
      options: { name: 'fg_evals_team_id' }
    }
  ]
});
