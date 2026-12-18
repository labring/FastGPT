import { defineRepoToken } from '../../container';
import { MongoSystemMigrationStateRepository } from './mongo/repo';
import { OceanBaseSystemMigrationStateRepository } from './oceanbase/repo';
import type { SystemMigrationStateRepository } from './repo.type';

/** SystemMigrationState 仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎）。 */
export const SystemMigrationStateRepoToken = defineRepoToken<SystemMigrationStateRepository>(
  'SystemMigrationStateRepository',
  {
    mongo: (runtime) => new MongoSystemMigrationStateRepository(runtime),
    oceanbase: (runtime) => new OceanBaseSystemMigrationStateRepository(runtime)
  }
);
