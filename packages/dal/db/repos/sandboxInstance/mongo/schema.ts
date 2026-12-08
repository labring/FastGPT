import { Schema, type InferSchemaType } from 'mongoose';
import {
  expectedOperationByStatus,
  SANDBOX_PROVIDER,
  sandboxStableStatusList
} from '@fastgpt/global/core/ai/sandbox/constants';
import {
  SandboxInstanceStatusSchema,
  SandboxOperationTypeSchema,
  SandboxSourceTypeSchema
} from '@fastgpt/global/core/ai/sandbox/type';
import { defineMongoCollection } from '../../../mongo/collection';

/**
 * 4.18.0 sandbox 实例记录集合（与 4.17.x `agent_sandbox_instances_v2` 双表隔离）。
 *
 * 记录 FastGPT 业务归属和远端 provider 资源的映射关系，远端资源本身不在 Mongo 中保存。
 */
export const SandboxInstanceCollectionName = 'agent_sandbox_instances_v3' as const;

const SandboxOperationMongoSchema = new Schema(
  {
    id: { type: String, required: true },
    type: { type: String, enum: SandboxOperationTypeSchema.options, required: true },
    phase: { type: String, required: true },
    previousStatus: { type: String, enum: [...sandboxStableStatusList] },
    startedAt: { type: Date, required: true },
    heartbeatAt: { type: Date, required: true },
    failedAt: Date,
    retryAfter: Date,
    error: String
  },
  { _id: false, strict: 'throw' }
);

const SandboxLimitMongoSchema = new Schema(
  {
    cpuCount: Number,
    memoryMiB: Number
  },
  { _id: false }
);

export const SandboxInstanceMongoSchema = new Schema(
  {
    provider: {
      type: String,
      enum: [SANDBOX_PROVIDER],
      default: SANDBOX_PROVIDER,
      required: true
    },
    // 物理 OpenSandbox 容器/Pod ID（激活进入 running 时原子持久化，用于 skipHealthCheck 快路径直连）
    instanceId: {
      type: String
    },
    // sourceType 前缀 + sourceId/userId hash，和 Provider 物理资源 ID 保持一致。
    sandboxId: {
      type: String,
      required: true
    },
    sourceType: {
      type: String,
      enum: SandboxSourceTypeSchema.options,
      required: true
    },
    sourceId: {
      type: String,
      required: true
    },
    userId: {
      type: String,
      required: true
    },
    status: {
      type: String,
      enum: SandboxInstanceStatusSchema.options,
      required: true
    },
    lastActiveAt: {
      type: Date,
      default: () => new Date(),
      required: true
    },
    createdAt: {
      type: Date,
      default: () => new Date(),
      required: true
    },
    limit: SandboxLimitMongoSchema,
    storage: {
      type: Schema.Types.Mixed
    },
    teamId: String,
    image: {
      type: String,
      trim: true
    },
    versionId: String,
    operation: SandboxOperationMongoSchema
  },
  {
    strict: 'throw',
    versionKey: false
  }
);

SandboxInstanceMongoSchema.pre('validate', function validateLifecycleState() {
  const status = this.get('status');
  if (typeof status !== 'string' || !Object.hasOwn(expectedOperationByStatus, status)) {
    return;
  }
  const operationType = this.get('operation.type');
  const expectedOperation =
    expectedOperationByStatus[status as keyof typeof expectedOperationByStatus];

  if (!expectedOperation && operationType) {
    throw new Error(`Stable status ${status} must not keep an operation`);
  }
  if (expectedOperation && operationType !== expectedOperation) {
    throw new Error(`Status ${status} requires ${expectedOperation} operation`);
  }
});

export type SandboxInstanceMongoDoc = InferSchemaType<typeof SandboxInstanceMongoSchema>;

export const sandboxInstanceMongoCollection = defineMongoCollection<SandboxInstanceMongoDoc>({
  name: SandboxInstanceCollectionName,
  datasource: 'main',
  schema: SandboxInstanceMongoSchema,
  // 原地冻结全部 7 个存量索引声明，保持升级期零索引重建与零选项漂移。
  indexes: [
    {
      key: { provider: 1, sandboxId: 1 },
      options: { unique: true }
    },
    {
      key: { sourceType: 1, sourceId: 1, userId: 1 },
      options: { unique: true }
    },
    {
      key: { teamId: 1, status: 1 }
    },
    {
      key: { status: 1, lastActiveAt: 1 }
    },
    {
      key: { status: 1, 'operation.heartbeatAt': 1 }
    },
    {
      key: { 'storage.volumes.claimName': 1 },
      options: { name: 'fg_sandbox_inst_claim_name' }
    },
    {
      key: { lastActiveAt: -1, _id: -1 },
      options: { name: 'fg_sandbox_inst_last_active' }
    }
  ]
});
