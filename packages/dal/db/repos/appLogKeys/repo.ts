import { defineRepoToken } from '../../container';
import type { AppLogKeysRepository } from './repo.type';
import { MongoAppLogKeysRepository } from './mongo/repo';

/** AppLogKeys 仓储 DI Token（Phase 1A 仅提供 MongoDB 实现；未挂载伴生 Mongo 的纯 OceanBase 模式 fail-closed）。 */
export const AppLogKeysRepoToken = defineRepoToken<AppLogKeysRepository>('AppLogKeysRepository', {
  mongo: (runtime) => new MongoAppLogKeysRepository(runtime)
});
