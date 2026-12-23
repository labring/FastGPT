import { defineRepoToken } from '../../container';
import type { TeamInstalledPluginRepository } from './repo.type';
import { MongoTeamInstalledPluginRepository } from './mongo/repo';
import { OceanBaseTeamInstalledPluginRepository } from './oceanbase/repo';

/**
 * TeamInstalledPlugin 仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎）。
 */
export const TeamInstalledPluginRepoToken = defineRepoToken<TeamInstalledPluginRepository>(
  'TeamInstalledPluginRepository',
  {
    mongo: (runtime) => new MongoTeamInstalledPluginRepository(runtime),
    oceanbase: (runtime) => new OceanBaseTeamInstalledPluginRepository(runtime)
  }
);
