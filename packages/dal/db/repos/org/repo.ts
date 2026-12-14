import { defineRepoToken } from '../../container';
import type { OrgRepository } from './repo.type';
import { MongoOrgRepository } from './mongo/repo';

/** 团队组织（部门）领域仓储 DI Token（Phase 1A Mongo 先行收口）。 */
export const OrgRepoToken = defineRepoToken<OrgRepository>('OrgRepository', {
  mongo: (runtime) => new MongoOrgRepository(runtime)
});
