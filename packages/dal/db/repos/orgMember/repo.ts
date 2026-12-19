import { defineRepoToken } from '../../container';
import type { OrgMemberRepository } from './repo.type';
import { MongoOrgMemberRepository } from './mongo/repo';
import { OceanBaseOrgMemberRepository } from './oceanbase/repo';

/** 组织成员关系领域仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎）。 */
export const OrgMemberRepoToken = defineRepoToken<OrgMemberRepository>('OrgMemberRepository', {
  mongo: (runtime) => new MongoOrgMemberRepository(runtime),
  oceanbase: (runtime) => new OceanBaseOrgMemberRepository(runtime)
});
