import { defineRepoToken } from '../../container';
import { MongoResourcePermissionRepository } from './mongo/repo';
import { OceanBaseResourcePermissionRepository } from './oceanbase/repo';
import type { ResourcePermissionRepository } from './repo.type';

/** `resource_permissions` 领域仓储 DI Token（按运行时方言路由至 MongoDB 或 OceanBase 实现）。 */
export const ResourcePermissionRepoToken = defineRepoToken<ResourcePermissionRepository>(
  'ResourcePermissionRepository',
  {
    mongo: (runtime) => new MongoResourcePermissionRepository(runtime),
    oceanbase: (runtime) => new OceanBaseResourcePermissionRepository(runtime)
  }
);
