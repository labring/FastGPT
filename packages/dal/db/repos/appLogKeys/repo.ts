import { defineRepoToken } from '../../container';
import type { AppLogKeysRepository } from './repo.type';
import { MongoAppLogKeysRepository } from './mongo/repo';
import { OceanBaseAppLogKeysRepository } from './oceanbase/repo';

/** AppLogKeys 仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎策略切换）。 */
export const AppLogKeysRepoToken = defineRepoToken<AppLogKeysRepository>('AppLogKeysRepository', {
  mongo: (runtime) => new MongoAppLogKeysRepository(runtime),
  oceanbase: (runtime) => new OceanBaseAppLogKeysRepository(runtime)
});
