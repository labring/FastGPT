import { defineRepoToken } from '../../container';
import { MongoTeamMemberRepository } from './mongo/repo';
import { OceanBaseTeamMemberRepository } from './oceanbase/repo';
import type { TeamMemberRepository } from './repo.type';

/** 团队成员领域仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎）。 */
export const TeamMemberRepoToken = defineRepoToken<TeamMemberRepository>('TeamMemberRepository', {
  mongo: (runtime) => new MongoTeamMemberRepository(runtime),
  oceanbase: (runtime) => new OceanBaseTeamMemberRepository(runtime)
});
