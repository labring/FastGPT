import { Schema } from 'mongoose';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import type {
  SystemMigrationError,
  SystemMigrationProgress,
  SystemMigrationResultData
} from '@fastgpt/global/migration/schema';
import { defineMongoCollection } from '../../../mongo/collection';

export const SystemMigrationStateCollectionName = 'system_migration_states';

/**
 * 系统升级任务持久化文档结构，`_id` 即静态任务 ID。
 * 静态名称、版本、顺序和调度模式不落库，避免发布后数据库元数据与代码注册表漂移。
 */
export type SystemMigrationStateMongoDoc = {
  _id: string;
  status: SystemMigrationStatusEnum;
  runId?: string | null;
  heartbeatAt?: Date | null;
  leaseExpireAt?: Date | null;
  checkpoint?: Record<string, unknown> | null;
  progress?: SystemMigrationProgress[] | null;
  result?: SystemMigrationResultData | null;
  lastError?: SystemMigrationError | null;
  startedAt?: Date | null;
  lastStartedAt?: Date | null;
  completedAt?: Date | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
};

const SystemMigrationErrorSubSchema = new Schema<SystemMigrationError>(
  {
    message: String,
    stageKey: String,
    runId: String,
    createdAt: Date
  },
  { _id: false }
);

const SystemMigrationProgressSubSchema = new Schema<SystemMigrationProgress>(
  {
    key: String,
    status: {
      type: String,
      enum: Object.values(SystemMigrationStatusEnum),
      required: true
    },
    params: Schema.Types.Mixed,
    current: Number,
    total: Number,
    updatedAt: Date,
    error: {
      type: SystemMigrationErrorSubSchema,
      default: undefined
    }
  },
  { _id: false }
);

const SystemMigrationStateMongoSchema = new Schema<SystemMigrationStateMongoDoc>(
  {
    _id: {
      type: String,
      required: true
    },
    status: {
      type: String,
      enum: Object.values(SystemMigrationStatusEnum),
      required: true,
      default: SystemMigrationStatusEnum.pending
    },
    runId: String,
    heartbeatAt: Date,
    leaseExpireAt: Date,
    checkpoint: Schema.Types.Mixed,
    progress: {
      type: [SystemMigrationProgressSubSchema],
      default: undefined
    },
    result: Schema.Types.Mixed,
    lastError: {
      type: SystemMigrationErrorSubSchema,
      default: undefined
    },
    startedAt: Date,
    lastStartedAt: Date,
    completedAt: Date,
    createdAt: {
      type: Date,
      required: true,
      default: () => new Date()
    },
    updatedAt: {
      type: Date,
      required: true,
      default: () => new Date()
    }
  },
  {
    minimize: false,
    versionKey: false
  }
);

/**
 * SystemMigrationState MongoDB 集合声明（零导入副作用）：
 * 依赖内建 `_id_` 主键唯一索引精确定位任务，不声明额外二级索引。
 */
export const systemMigrationStateMongoCollection =
  defineMongoCollection<SystemMigrationStateMongoDoc>({
    name: SystemMigrationStateCollectionName,
    datasource: 'main',
    schema: SystemMigrationStateMongoSchema,
    indexes: []
  });
