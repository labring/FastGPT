import { Schema } from 'mongoose';
import {
  OpsPerfDomainValues,
  OpsPerfGranularityValues
} from '@fastgpt/global/common/opsPerf/constants';
import { defineMongoCollection } from '../../../mongo/collection';

export const OpsPerfBucketCollectionName = 'ops_perf_buckets';

export type OpsPerfBucketStageMongoDoc = {
  count?: number | null;
  errorCount?: number | null;
  sumMs?: number | null;
  maxMs?: number | null;
  hist?: Record<string, number | undefined> | null;
};

export type OpsPerfBucketMongoDoc = {
  schemaVersion?: number | null;
  domain: string;
  granularity: string;
  bucketTime: Date;
  expireAt: Date;
  dimKey: string;
  dims?: Record<string, unknown> | null;
  total?: OpsPerfBucketStageMongoDoc | null;
  stages?: Record<string, OpsPerfBucketStageMongoDoc | undefined> | null;
  metrics?: Record<string, number | undefined> | null;
};

const OpsPerfBucketMongoSchema = new Schema(
  {
    schemaVersion: {
      type: Number,
      default: 1
    },
    domain: {
      type: String,
      required: true,
      enum: OpsPerfDomainValues
    },
    granularity: {
      type: String,
      required: true,
      enum: OpsPerfGranularityValues,
      default: '1h'
    },
    bucketTime: {
      type: Date,
      required: true
    },
    expireAt: {
      type: Date,
      required: true
    },
    dimKey: {
      type: String,
      required: true
    },
    dims: {
      type: Object,
      default: {}
    },
    total: {
      count: { type: Number, default: 0 },
      errorCount: { type: Number, default: 0 },
      sumMs: { type: Number, default: 0 },
      maxMs: { type: Number, default: 0 },
      hist: { type: Object, default: {} }
    },
    stages: {
      type: Object,
      default: {}
    },
    metrics: {
      type: Object,
      default: {}
    }
  },
  {
    minimize: false,
    timestamps: false,
    versionKey: false
  }
);

/**
 * OpsPerfBucket MongoDB 纯声明式集合定义（日志数据源 `log`，零导入副作用，原样冻结全部 3 条存量索引）。
 */
export const opsPerfBucketMongoCollection = defineMongoCollection<OpsPerfBucketMongoDoc>({
  name: OpsPerfBucketCollectionName,
  datasource: 'log',
  schema: OpsPerfBucketMongoSchema,
  indexes: [
    // 多 Pod 原子 upsert 唯一键：按领域、粒度、整点桶与规范化维度键精确定位
    {
      key: { domain: 1, granularity: 1, bucketTime: 1, dimKey: 1 },
      options: { unique: true }
    },
    // 看板按领域 + 时间范围扫描聚合桶
    {
      key: { domain: 1, granularity: 1, bucketTime: -1 }
    },
    // 按文档独立 expireAt 自动清理过期桶，后续不同 domain/granularity 可配置不同保留期
    {
      key: { expireAt: 1 },
      options: { expireAfterSeconds: 0 }
    }
  ]
});
