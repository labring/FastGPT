import { defineRepoToken } from '../../container';
import type { CountLimitRepository } from './repo.type';
import { MongoCountLimitRepository } from './mongo/repo';

/** CountLimit 仓储 DI Token（Phase 1A 仅提供 MongoDB 实现；未挂载伴生 Mongo 的纯 OceanBase 模式 fail-closed）。 */
export const CountLimitRepoToken = defineRepoToken<CountLimitRepository>('CountLimitRepository', {
  mongo: (runtime) => new MongoCountLimitRepository(runtime)
});
