import { defineRepoToken } from '../../container';
import type { PluginToolSecretRepository } from './repo.type';
import { MongoPluginToolSecretRepository } from './mongo/repo';
import { OceanBasePluginToolSecretRepository } from './oceanbase/repo';

/**
 * PluginToolSecret 仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎）。
 */
export const PluginToolSecretRepoToken = defineRepoToken<PluginToolSecretRepository>(
  'PluginToolSecretRepository',
  {
    mongo: (runtime) => new MongoPluginToolSecretRepository(runtime),
    oceanbase: (runtime) => new OceanBasePluginToolSecretRepository(runtime)
  }
);
