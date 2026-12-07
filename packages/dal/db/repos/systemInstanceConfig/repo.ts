import { defineRepoToken } from '../../container';
import type { SystemInstanceConfigRepository } from './repo.type';
import { MongoSystemInstanceConfigRepository } from './mongo/repo';

/**
 * SystemInstanceConfig 仓储 DI Token
 * （Phase 1A 仅提供 MongoDB 实现；未挂载伴生 Mongo 的纯 OceanBase 模式 fail-closed）。
 */
export const SystemInstanceConfigRepoToken = defineRepoToken<SystemInstanceConfigRepository>(
  'SystemInstanceConfigRepository',
  {
    mongo: (runtime) => new MongoSystemInstanceConfigRepository(runtime)
  }
);
