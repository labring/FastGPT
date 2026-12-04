import { defineRepoToken } from '../../container';
import type { OpsPerfBucketRepository } from './repo.type';
import { MongoOpsPerfBucketRepository } from './mongo/repo';

/** OpsPerfBucket 仓储 DI Token（Phase 1A 仅提供 MongoDB 实现；未挂载伴生 Mongo 的纯 OceanBase 模式 fail-closed）。 */
export const OpsPerfBucketRepoToken = defineRepoToken<OpsPerfBucketRepository>(
  'OpsPerfBucketRepository',
  {
    mongo: (runtime) => new MongoOpsPerfBucketRepository(runtime)
  }
);
