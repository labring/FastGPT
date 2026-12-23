import { Schema, type Types } from 'mongoose';
import {
  EvaluationStatusEnum,
  EvaluationStatusValues
} from '@fastgpt/global/core/app/evaluation/constants';
import { defineMongoCollection } from '../../../mongo/collection';
import { DAL_MONGO_COLLECTION_NAMES } from '../../_catalog/mongoCollectionNames';
import { DEFAULT_EVAL_ITEM_RETRY } from '../repo.type';

export const EvalItemCollectionName = DAL_MONGO_COLLECTION_NAMES.evalItems;

export type EvalItemMongoDoc = {
  _id?: unknown;
  evalId: Types.ObjectId;
  question: string;
  expectedResponse: string;
  history?: string | null;
  globalVariables?: Record<string, unknown> | null;
  response?: string | null;
  responseTime?: Date | null;
  status?: number | null;
  retry?: number | null;
  finishTime?: Date | null;
  accuracy?: number | null;
  relevance?: number | null;
  semanticAccuracy?: number | null;
  score?: number | null;
  errorMessage?: string | null;
  claimExpiredAt?: Date | null;
  claimToken?: string | null;
  claimModelId?: string | null;
};

const EvalItemMongoSchema = new Schema(
  {
    evalId: {
      type: Schema.Types.ObjectId,
      ref: DAL_MONGO_COLLECTION_NAMES.evals,
      required: true
    },
    question: {
      type: String,
      required: true
    },
    expectedResponse: {
      type: String,
      required: true
    },
    history: String,
    globalVariables: Schema.Types.Mixed,
    response: String,
    responseTime: Date,

    status: {
      type: Number,
      default: EvaluationStatusEnum.queuing,
      enum: EvaluationStatusValues
    },
    retry: {
      type: Number,
      default: DEFAULT_EVAL_ITEM_RETRY
    },
    finishTime: Date,

    accuracy: Number,
    relevance: Number,
    semanticAccuracy: Number,
    score: Number,

    errorMessage: String,
    // 原子抢占租约过期时间与持有凭据：防止并发 Worker 重抢与过期接管后旧 Worker 迟到写回，缺失时按可抢占/可恢复处理。
    claimExpiredAt: Date,
    claimModelId: String,
    claimToken: String
  },
  {
    versionKey: false
  }
);

/** EvalItem MongoDB 纯声明式集合定义（零导入副作用，原位冻结存量 `evalId_1_status_1` 索引）。 */
export const evalItemMongoCollection = defineMongoCollection<EvalItemMongoDoc>({
  name: EvalItemCollectionName,
  datasource: 'main',
  schema: EvalItemMongoSchema,
  indexes: [
    // 原位冻结存量复合索引 `evalId_1_status_1`，零重建兼容既有 Mongo 集群。
    {
      key: { evalId: 1, status: 1 }
    },
    // 支持导出 keyset 游标分页与队列抢占按 `(evalId, _id)` 有序扫描，消除内存 SORT。
    {
      key: { evalId: 1, _id: 1 },
      options: { name: 'fg_eval_items_eval_id' }
    }
  ]
});
