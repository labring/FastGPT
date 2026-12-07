import { Schema } from 'mongoose';
import {
  OpsPerfDomainValues,
  OpsPerfErrorCodeValues,
  OpsPerfEventReasonValues,
  OpsPerfEventStatusValues
} from '@fastgpt/global/common/opsPerf/constants';
import { defineMongoCollection } from '../../../mongo/collection';

export const OpsPerfEventCollectionName = 'ops_perf_events';

export type OpsPerfEventMongoDoc = {
  schemaVersion?: number | null;
  domain: string;
  createTime: Date;
  expireAt: Date;
  reason: string;
  status: string;
  errorCode?: string | null;
  teamId?: unknown;
  resourceIds?: string[] | null;
  totalMs: number;
  dims?: Record<string, unknown> | null;
  stages?: Record<string, unknown> | null;
  detail?: Record<string, unknown> | null;
};

const OpsPerfEventMongoSchema = new Schema(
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
    createTime: {
      type: Date,
      required: true
    },
    expireAt: {
      type: Date,
      required: true
    },
    reason: {
      type: String,
      required: true,
      enum: OpsPerfEventReasonValues
    },
    status: {
      type: String,
      required: true,
      enum: OpsPerfEventStatusValues
    },
    errorCode: {
      type: String,
      enum: OpsPerfErrorCodeValues
    },
    teamId: {
      type: Schema.Types.ObjectId
    },
    resourceIds: {
      type: [String],
      default: []
    },
    totalMs: {
      type: Number,
      required: true,
      min: 0
    },
    dims: {
      type: Object,
      default: {}
    },
    stages: {
      type: Object,
      default: {}
    },
    detail: {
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
 * OpsPerfEvent MongoDB 纯声明式集合定义（日志数据源 `log`，零导入副作用，原样冻结全部 5 条存量索引）。
 */
export const opsPerfEventMongoCollection = defineMongoCollection<OpsPerfEventMongoDoc>({
  name: OpsPerfEventCollectionName,
  datasource: 'log',
  schema: OpsPerfEventMongoSchema,
  indexes: [
    // 默认时间倒序查询
    {
      key: { domain: 1, createTime: -1 }
    },
    // 按留痕原因（error/degraded/sample）过滤排查
    {
      key: { domain: 1, reason: 1, createTime: -1 }
    },
    // 按资源 ID（如 datasetId，multikey 覆盖多知识库检索）定位单次检索历史
    {
      key: { domain: 1, resourceIds: 1, createTime: -1 }
    },
    // 按团队维度下钻排查
    {
      key: { domain: 1, teamId: 1, createTime: -1 }
    },
    // TTL 自动过期索引（默认 7 天）
    {
      key: { expireAt: 1 },
      options: { expireAfterSeconds: 0 }
    },
    // 分页稳定排序（createTime: -1, _id: -1）配套复合索引（与存量索引共存，避免同毫秒顺序漂移与内存 SORT）
    {
      key: { domain: 1, createTime: -1, _id: -1 },
      options: { name: 'fg_ops_perf_evt_dom_ct_id' }
    },
    {
      key: { domain: 1, reason: 1, createTime: -1, _id: -1 },
      options: { name: 'fg_ops_perf_evt_dom_rsn_ct_id' }
    },
    {
      key: { domain: 1, resourceIds: 1, createTime: -1, _id: -1 },
      options: { name: 'fg_ops_perf_evt_dom_res_ct_id' }
    }
  ]
});
