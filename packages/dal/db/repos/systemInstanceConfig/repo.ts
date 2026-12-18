import { defineRepoToken } from '../../container';
import type { SystemInstanceConfigRepository } from './repo.type';
import { MongoSystemInstanceConfigRepository } from './mongo/repo';
import { OceanBaseSystemInstanceConfigRepository } from './oceanbase/repo';

/**
 * SystemInstanceConfig 仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎）。
 */
export const SystemInstanceConfigRepoToken = defineRepoToken<SystemInstanceConfigRepository>(
  'SystemInstanceConfigRepository',
  {
    mongo: (runtime) => new MongoSystemInstanceConfigRepository(runtime),
    oceanbase: (runtime) => new OceanBaseSystemInstanceConfigRepository(runtime)
  }
);
