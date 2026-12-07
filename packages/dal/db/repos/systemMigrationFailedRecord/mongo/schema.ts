import { Schema } from 'mongoose';
import type { SystemMigrationFailedRecord } from '@fastgpt/global/migration/schema';
import { defineMongoCollection } from '../../../mongo/collection';

export const SystemMigrationFailedRecordCollectionName = 'system_migration_failed_records';

export type SystemMigrationFailedRecordMongoDoc = SystemMigrationFailedRecord & {
  migrationId: string;
  runId: string;
  createdAt?: Date | null;
};

const SystemMigrationFailureDetailSubSchema = new Schema<SystemMigrationFailedRecord['reason']>(
  {
    message: String
  },
  { _id: false }
);

const SystemMigrationFailedRecordMongoSchema = new Schema<SystemMigrationFailedRecordMongoDoc>(
  {
    migrationId: {
      type: String,
      required: true
    },
    runId: {
      type: String,
      required: true
    },
    stageKey: {
      type: String,
      required: true
    },
    data: {
      type: Schema.Types.Mixed,
      required: true
    },
    reason: {
      type: SystemMigrationFailureDetailSubSchema,
      required: true
    },
    createdAt: {
      type: Date,
      required: true,
      default: () => new Date()
    }
  },
  {
    versionKey: false
  }
);

/**
 * SystemMigrationFailedRecord MongoDB 集合声明（零导入副作用）：
 * 原位冻结既有 `{ migrationId: 1, stageKey: 1 }` 索引，同时服务聚合计数与列表详情查询。
 */
export const systemMigrationFailedRecordMongoCollection =
  defineMongoCollection<SystemMigrationFailedRecordMongoDoc>({
    name: SystemMigrationFailedRecordCollectionName,
    datasource: 'main',
    schema: SystemMigrationFailedRecordMongoSchema,
    indexes: [{ key: { migrationId: 1, stageKey: 1 } }]
  });
