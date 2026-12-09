import { defineRepoToken } from '../../container';
import { MongoAppVersionRepository } from './mongo/repo';
import type { AppVersionRepository } from './repo.type';

/** 应用版本（`app_versions`）领域仓储 Token（Phase 1A 仅提供 Mongo 实现，纯 OceanBase 模式下 fail-closed）。 */
export const AppVersionRepoToken = defineRepoToken<AppVersionRepository>('AppVersionRepository', {
  mongo: (runtime) => new MongoAppVersionRepository(runtime)
});
