import { defineRepoToken } from '../../container';
import { MongoAppRepository } from './mongo/repo';
import { OceanBaseAppRepository } from './oceanbase/repo';
import type { AppRepository } from './repo.type';

/** App 领域仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎）。 */
export const AppRepoToken = defineRepoToken<AppRepository>('AppRepository', {
  mongo: (runtime) => new MongoAppRepository(runtime),
  oceanbase: (runtime) => new OceanBaseAppRepository(runtime)
});
