import { defineRepoToken } from '../../container';
import type { SystemMigrationStateRepository } from './repo.type';
import { MongoSystemMigrationStateRepository } from './mongo/repo';

/** SystemMigrationState 仓储 DI Token（Phase 1A 仅提供 MongoDB 实现；未挂载伴生 Mongo 的纯 OceanBase 模式 fail-closed）。 */
export const SystemMigrationStateRepoToken = defineRepoToken<SystemMigrationStateRepository>(
  'SystemMigrationStateRepository',
  {
    mongo: (runtime) => new MongoSystemMigrationStateRepository(runtime)
  }
);
