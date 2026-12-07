import { defineRepoToken } from '../../container';
import type { SystemMigrationFailedRecordRepository } from './repo.type';
import { MongoSystemMigrationFailedRecordRepository } from './mongo/repo';

/** SystemMigrationFailedRecord 仓储 DI Token（Phase 1A 仅提供 MongoDB 实现；未挂载伴生 Mongo 的纯 OceanBase 模式 fail-closed）。 */
export const SystemMigrationFailedRecordRepoToken =
  defineRepoToken<SystemMigrationFailedRecordRepository>('SystemMigrationFailedRecordRepository', {
    mongo: (runtime) => new MongoSystemMigrationFailedRecordRepository(runtime)
  });
