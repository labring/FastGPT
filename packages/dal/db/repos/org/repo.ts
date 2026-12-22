import { defineRepoToken } from '../../container';
import type { OrgRepository } from './repo.type';
import { MongoOrgRepository } from './mongo/repo';
import { OceanBaseOrgRepository } from './oceanbase/repo';

/** 团队组织（部门）领域仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎）。 */
export const OrgRepoToken = defineRepoToken<OrgRepository>('OrgRepository', {
  mongo: (runtime) => new MongoOrgRepository(runtime),
  oceanbase: (runtime) => new OceanBaseOrgRepository(runtime)
});
