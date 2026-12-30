import { Schema } from 'mongoose';
import {
  OpsEventDomainValues,
  OpsEventLevelValues
} from '@fastgpt/global/common/opsEvent/constants';
import { defineMongoCollection } from '../../../mongo/collection';

export const OpsEventCollectionName = 'ops_events' as const;

export type OpsEventMongoDoc = {
  schemaVersion: number;
  domain: string;
  createdAt: Date;
  expireAt: Date;
  level: string;
  operation: string;
  category: string;
  resourceType?: string | null;
  resourceId?: string | null;
  sourceType?: string | null;
  sourceId?: string | null;
  teamId?: string | null;
  userId?: string | null;
  message: string;
  traceId?: string | null;
  detail?: Record<string, unknown> | null;
};

const OpsEventMongoSchema = new Schema(
  {
    schemaVersion: {
      type: Number,
      default: 1
    },
    domain: {
      type: String,
      required: true,
      enum: [...OpsEventDomainValues, 'queue']
    },
    createdAt: {
      type: Date,
      required: true
    },
    expireAt: {
      type: Date,
      required: true
    },
    level: {
      type: String,
      required: true,
      enum: OpsEventLevelValues
    },
    operation: {
      type: String,
      required: true
    },
    category: {
      type: String,
      required: true
    },
    resourceType: {
      type: String
    },
    resourceId: {
      type: String
    },
    sourceType: {
      type: String
    },
    sourceId: {
      type: String
    },
    teamId: {
      type: String
    },
    userId: {
      type: String
    },
    message: {
      type: String,
      required: true
    },
    traceId: {
      type: String
    },
    detail: {
      type: Schema.Types.Mixed,
      default: () => ({})
    }
  },
  {
    minimize: false,
    timestamps: false,
    versionKey: false
  }
);

/**
 * 通用运维异常事件（`ops_events`）MongoDB 纯声明式集合定义（日志数据源 `log`，7 天默认 TTL，4 条精简索引）。
 */
export const opsEventMongoCollection = defineMongoCollection<OpsEventMongoDoc>({
  name: OpsEventCollectionName,
  datasource: 'log',
  schema: OpsEventMongoSchema,
  indexes: [
    // 文档级 TTL 自动过期清理（默认 7 天）
    {
      key: { expireAt: 1 },
      options: {
        name: 'fg_ops_evt_expire',
        expireAfterSeconds: 0
      }
    },
    // 按业务域时间倒序稳定分页与近 24h 汇总扫描
    {
      key: { domain: 1, createdAt: -1, _id: -1 },
      options: { name: 'fg_ops_evt_dom_ct_id' }
    },
    // 按业务域 + 资源 ID 倒序拉取单资源近期异常事件
    {
      key: { domain: 1, resourceId: 1, createdAt: -1, _id: -1 },
      options: { name: 'fg_ops_evt_dom_res_ct_id' }
    },
    // 按业务域 + 错误分类筛选时的倒序稳定分页
    {
      key: { domain: 1, category: 1, createdAt: -1, _id: -1 },
      options: { name: 'fg_ops_evt_dom_cat_ct_id' }
    }
  ]
});
