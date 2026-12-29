import { defineRepoToken } from '../../container';
import { MongoTeamMemberLeaveTaskRepository } from './mongo/repo';
import type { TeamMemberLeaveTaskRepository } from './repo.type';

/**
 * TeamMemberLeaveTask 仓储 DI Token（Phase 1A 仅提供 MongoDB 实现；OceanBase 过渡期通过 `supportsDialect` 短路）。
 */
export const TeamMemberLeaveTaskRepoToken = defineRepoToken<TeamMemberLeaveTaskRepository>(
  'TeamMemberLeaveTaskRepository',
  {
    mongo: (runtime) => new MongoTeamMemberLeaveTaskRepository(runtime)
  }
);
