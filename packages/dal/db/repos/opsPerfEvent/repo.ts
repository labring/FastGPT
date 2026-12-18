import { defineRepoToken } from '../../container';
import { MongoOpsPerfEventRepository } from './mongo/repo';
import { OceanBaseOpsPerfEventRepository } from './oceanbase/repo';
import type { OpsPerfEventRepository } from './repo.type';

/** OpsPerfEvent 仓储 DI Token（支持 MongoDB / OceanBase 双引擎路由至 `log` 数据源）。 */
export const OpsPerfEventRepoToken = defineRepoToken<OpsPerfEventRepository>(
  'OpsPerfEventRepository',
  {
    mongo: (runtime) => new MongoOpsPerfEventRepository(runtime),
    oceanbase: (runtime) => new OceanBaseOpsPerfEventRepository(runtime)
  }
);
