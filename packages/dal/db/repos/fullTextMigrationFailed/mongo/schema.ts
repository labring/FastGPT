import { Schema } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';

export const FullTextMigrationFailedCollectionName = 'full_text_migration_failed';

export type FullTextMigrationFailedMongoDoc = {
  migrationId: string;
  dataId: string;
  error?: string | null;
  createdAt?: Date | null;
};

const FullTextMigrationFailedMongoSchema = new Schema(
  {
    migrationId: { type: String, required: true },
    dataId: { type: String, required: true },
    error: { type: String },
    createdAt: { type: Date, default: () => new Date() }
  },
  {
    versionKey: false
  }
);

/**
 * FullTextMigrationFailed MongoDB 纯声明式集合定义（零导入副作用）：
 * 原位冻结存量 `migrationId_1_dataId_1` 唯一复合索引名、键与选项，零重建兼容既有 Mongo 集群。
 */
export const fullTextMigrationFailedMongoCollection =
  defineMongoCollection<FullTextMigrationFailedMongoDoc>({
    name: FullTextMigrationFailedCollectionName,
    datasource: 'main',
    schema: FullTextMigrationFailedMongoSchema,
    indexes: [
      {
        key: { migrationId: 1, dataId: 1 },
        options: { name: 'migrationId_1_dataId_1', unique: true }
      }
    ]
  });
