import { defineRepoToken } from '../../container';
import { MongoAppRepository } from './mongo/repo';
import type { AppRepository } from './repo.type';

/** App 领域仓储 DI Token（Phase 1A 先接入 MongoDB，Phase 1B 补齐 OceanBase）。 */
export const AppRepoToken = defineRepoToken<AppRepository>('AppRepository', {
  mongo: (runtime) => new MongoAppRepository(runtime)
});
