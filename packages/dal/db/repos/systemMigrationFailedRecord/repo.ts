import { defineRepoToken } from '../../container';
import { MongoSystemMigrationFailedRecordRepository } from './mongo/repo';
import { OceanBaseSystemMigrationFailedRecordRepository } from './oceanbase/repo';
import type { SystemMigrationFailedRecordRepository } from './repo.type';

/** SystemMigrationFailedRecord 仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎）。 */
export const SystemMigrationFailedRecordRepoToken =
  defineRepoToken<SystemMigrationFailedRecordRepository>('SystemMigrationFailedRecordRepository', {
    mongo: (runtime) => new MongoSystemMigrationFailedRecordRepository(runtime),
    oceanbase: (runtime) => new OceanBaseSystemMigrationFailedRecordRepository(runtime)
  });
