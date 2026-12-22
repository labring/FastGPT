import { defineRepoToken } from '../../container';
import { MongoOpsPerfBucketRepository } from './mongo/repo';
import { OceanBaseOpsPerfBucketRepository } from './oceanbase/repo';
import type { OpsPerfBucketRepository } from './repo.type';

/** OpsPerfBucket 仓储 DI Token（支持 MongoDB / OceanBase 双引擎路由至 `log` 数据源）。 */
export const OpsPerfBucketRepoToken = defineRepoToken<OpsPerfBucketRepository>(
  'OpsPerfBucketRepository',
  {
    mongo: (runtime) => new MongoOpsPerfBucketRepository(runtime),
    oceanbase: (runtime) => new OceanBaseOpsPerfBucketRepository(runtime)
  }
);
