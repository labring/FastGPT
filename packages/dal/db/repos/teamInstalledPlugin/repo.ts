import { defineRepoToken } from '../../container';
import type { TeamInstalledPluginRepository } from './repo.type';
import { MongoTeamInstalledPluginRepository } from './mongo/repo';

/**
 * TeamInstalledPlugin 仓储 DI Token
 * （Phase 1A 仅提供 MongoDB 实现；未挂载伴生 Mongo 的纯 OceanBase 模式 fail-closed）。
 */
export const TeamInstalledPluginRepoToken = defineRepoToken<TeamInstalledPluginRepository>(
  'TeamInstalledPluginRepository',
  {
    mongo: (runtime) => new MongoTeamInstalledPluginRepository(runtime)
  }
);
