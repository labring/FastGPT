import { Schema } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';

/** @deprecated v4.18.0 全文索引迁入迁移日志表，仅保留历史记录。 */
export const FullTextMigrationLogCollectionName = 'full_text_migration_logs';

export type FullTextMigrationLogMongoDoc = {
  migrationId: string;
  newEngine: 'milvus';
  status?: 'running' | 'done' | 'failed' | 'cancelled' | null;
  cursor?: string | null;
  totalCount?: number | null;
  processedCount?: number | null;
  skippedCount?: number | null;
  failedCount?: number | null;
  error?: string | null;
  updatedAt?: Date | null;
  createdAt?: Date | null;
};

const FullTextMigrationLogMongoSchema = new Schema(
  {
    migrationId: { type: String, required: true },
    newEngine: { type: String, required: true, enum: ['milvus'] },
    status: { type: String, enum: ['running', 'done', 'failed', 'cancelled'], default: 'running' },
    cursor: { type: String, default: '' },
    totalCount: { type: Number, default: 0 },
    processedCount: { type: Number, default: 0 },
    skippedCount: { type: Number, default: 0 },
    failedCount: { type: Number, default: 0 },
    error: { type: String },
    updatedAt: { type: Date },
    createdAt: { type: Date, default: () => new Date() }
  },
  {
    versionKey: false
  }
);

/**
 * FullTextMigrationLog MongoDB 纯声明式集合定义（零导入副作用）：
 * 原位冻结全部 3 条存量索引名、键与选项（含 `newEngine_1_status_running` 部分唯一索引），
 * 零重建兼容既有 Mongo 集群；Phase 1A 严禁新增 `running_engine` 等 OceanBase 哨兵列。
 */
export const fullTextMigrationLogMongoCollection =
  defineMongoCollection<FullTextMigrationLogMongoDoc>({
    name: FullTextMigrationLogCollectionName,
    datasource: 'main',
    schema: FullTextMigrationLogMongoSchema,
    indexes: [
      {
        key: { migrationId: 1 },
        options: { name: 'migrationId_1', unique: true }
      },
      // 同引擎同时只有一个 running 迁移：findOne 预检与 create/resume 之间的并发窗口由该部分唯一索引兜底。
      {
        key: { newEngine: 1 },
        options: {
          name: 'newEngine_1_status_running',
          unique: true,
          partialFilterExpression: { status: 'running' }
        }
      },
      {
        key: { status: 1, updatedAt: 1 },
        options: { name: 'status_1_updatedAt_1' }
      }
    ]
  });
