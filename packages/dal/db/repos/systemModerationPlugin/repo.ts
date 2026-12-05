import { defineRepoToken } from '../../container';
import type { SystemModerationPluginRepository } from './repo.type';
import { MongoSystemModerationPluginRepository } from './mongo/repo';

/**
 * SystemModerationPlugin 仓储 DI Token
 * （Phase 1A 仅提供 MongoDB 实现；未挂载伴生 Mongo 的纯 OceanBase 模式 fail-closed）。
 */
export const SystemModerationPluginRepoToken = defineRepoToken<SystemModerationPluginRepository>(
  'SystemModerationPluginRepository',
  {
    mongo: (runtime) => new MongoSystemModerationPluginRepository(runtime)
  }
);
