import { defineRepoToken } from '../../container';
import type { SystemModerationPluginRepository } from './repo.type';
import { MongoSystemModerationPluginRepository } from './mongo/repo';
import { OceanBaseSystemModerationPluginRepository } from './oceanbase/repo';

/**
 * SystemModerationPlugin 仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎）。
 */
export const SystemModerationPluginRepoToken = defineRepoToken<SystemModerationPluginRepository>(
  'SystemModerationPluginRepository',
  {
    mongo: (runtime) => new MongoSystemModerationPluginRepository(runtime),
    oceanbase: (runtime) => new OceanBaseSystemModerationPluginRepository(runtime)
  }
);
