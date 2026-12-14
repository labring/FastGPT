import { defineRepoToken } from '../../container';
import type { PluginToolSecretRepository } from './repo.type';
import { MongoPluginToolSecretRepository } from './mongo/repo';

/**
 * PluginToolSecret 仓储 DI Token
 * （Phase 1A 仅提供 MongoDB 实现；未挂载伴生 Mongo 的纯 OceanBase 模式 fail-closed）。
 */
export const PluginToolSecretRepoToken = defineRepoToken<PluginToolSecretRepository>(
  'PluginToolSecretRepository',
  {
    mongo: (runtime) => new MongoPluginToolSecretRepository(runtime)
  }
);
