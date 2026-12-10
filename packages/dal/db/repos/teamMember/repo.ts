import { defineRepoToken } from '../../container';
import type { TeamMemberRepository } from './repo.type';
import { MongoTeamMemberRepository } from './mongo/repo';

/** 团队成员领域仓储 DI Token（Phase 1A Mongo 先行收口）。 */
export const TeamMemberRepoToken = defineRepoToken<TeamMemberRepository>('TeamMemberRepository', {
  mongo: (runtime) => new MongoTeamMemberRepository(runtime)
});
