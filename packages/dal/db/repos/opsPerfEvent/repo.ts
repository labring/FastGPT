import { defineRepoToken } from '../../container';
import type { OpsPerfEventRepository } from './repo.type';
import { MongoOpsPerfEventRepository } from './mongo/repo';

/** OpsPerfEvent 仓储 DI Token（Phase 1A 仅提供 MongoDB 实现；未挂载伴生 Mongo 的纯 OceanBase 模式 fail-closed）。 */
export const OpsPerfEventRepoToken = defineRepoToken<OpsPerfEventRepository>(
  'OpsPerfEventRepository',
  {
    mongo: (runtime) => new MongoOpsPerfEventRepository(runtime)
  }
);
