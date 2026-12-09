import { defineRepoToken } from '../../container';
import { MongoResourcePermissionRepository } from './mongo/repo';
import type { ResourcePermissionRepository } from './repo.type';

/** `resource_permissions` 领域仓储 DI Token（Phase 1A Mongo 先行收口，纯 OceanBase 模式 fail-closed）。 */
export const ResourcePermissionRepoToken = defineRepoToken<ResourcePermissionRepository>(
  'ResourcePermissionRepository',
  {
    mongo: (runtime) => new MongoResourcePermissionRepository(runtime)
  }
);
