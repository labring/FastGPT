import { defineRepoToken } from '../../container';
import { MongoAppVersionRepository } from './mongo/repo';
import { OceanBaseAppVersionRepository } from './oceanbase/repo';
import type { AppVersionRepository } from './repo.type';

/** 应用版本（`app_versions`）领域仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎）。 */
export const AppVersionRepoToken = defineRepoToken<AppVersionRepository>('AppVersionRepository', {
  mongo: (runtime) => new MongoAppVersionRepository(runtime),
  oceanbase: (runtime) => new OceanBaseAppVersionRepository(runtime)
});
