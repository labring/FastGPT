import { Schema } from 'mongoose';
import {
  SandboxErrorCategoryValues,
  SandboxEventLevelValues,
  SandboxEventOperationValues,
  sandboxSourceTypeList
} from '@fastgpt/global/core/ai/sandbox/constants';
import { defineMongoCollection } from '../../../mongo/collection';

export const SandboxEventCollectionName = 'agent_sandbox_events' as const;

export type SandboxEventMongoDoc = {
  createdAt: Date;
  expireAt: Date;
  level: string;
  operation: string;
  phase?: string | null;
  previousStatus?: string | null;
  errorCategory: string;
  upstreamStatus?: number | null;
  upstreamCode?: string | null;
  message: string;
  sandboxId?: string | null;
  instanceId?: string | null;
  claimName?: string | null;
  sourceType?: string | null;
  sourceId?: string | null;
  teamId?: string | null;
  userId?: string | null;
  durationMs?: number | null;
  stages?: Record<string, number> | null;
  traceId?: string | null;
};

const SandboxEventMongoSchema = new Schema(
  {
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
      enum: SandboxEventLevelValues
    },
    operation: {
      type: String,
      required: true,
      enum: SandboxEventOperationValues
    },
    phase: {
      type: String
    },
    previousStatus: {
      type: String
    },
    errorCategory: {
      type: String,
      required: true,
      enum: SandboxErrorCategoryValues
    },
    upstreamStatus: {
      type: Number
    },
    upstreamCode: {
      type: String
    },
    message: {
      type: String,
      required: true
    },
    sandboxId: {
      type: String
    },
    instanceId: {
      type: String
    },
    claimName: {
      type: String
    },
    sourceType: {
      type: String,
      enum: sandboxSourceTypeList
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
    durationMs: {
      type: Number,
      min: 0
    },
    stages: {
      type: Schema.Types.Mixed
    },
    traceId: {
      type: String
    }
  },
  {
    minimize: false,
    timestamps: false,
    versionKey: false
  }
);

/**
 * Agent Sandbox 异常事件 MongoDB 纯声明式集合定义（日志数据源 `log`，14 天 TTL，4 条精简索引）。
 */
export const sandboxEventMongoCollection = defineMongoCollection<SandboxEventMongoDoc>({
  name: SandboxEventCollectionName,
  datasource: 'log',
  schema: SandboxEventMongoSchema,
  indexes: [
    // 文档级 TTL 自动过期清理（默认 14 天）
    {
      key: { expireAt: 1 },
      options: {
        name: 'fg_sandbox_evt_expire',
        expireAfterSeconds: 0
      }
    },
    // 全量事件时间倒序稳定分页与近 24h 汇总扫描
    {
      key: { createdAt: -1, _id: -1 },
      options: { name: 'fg_sandbox_evt_ct_id' }
    },
    // 单实例详情抽屉按 sandboxId 倒序拉取近期异常事件
    {
      key: { sandboxId: 1, createdAt: -1, _id: -1 },
      options: { name: 'fg_sandbox_evt_sbx_ct_id' }
    },
    // 按错误分类筛选时的倒序稳定分页
    {
      key: { errorCategory: 1, createdAt: -1, _id: -1 },
      options: { name: 'fg_sandbox_evt_cat_ct_id' }
    }
  ]
});
