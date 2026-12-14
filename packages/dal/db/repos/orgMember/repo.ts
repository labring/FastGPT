import { defineRepoToken } from '../../container';
import type { OrgMemberRepository } from './repo.type';
import { MongoOrgMemberRepository } from './mongo/repo';

/** 组织成员关系领域仓储 DI Token（Phase 1A Mongo 先行收口）。 */
export const OrgMemberRepoToken = defineRepoToken<OrgMemberRepository>('OrgMemberRepository', {
  mongo: (runtime) => new MongoOrgMemberRepository(runtime)
});
