import { defineRepoToken } from '../../container';
import { MongoTeamRepository } from './mongo/repo';
import type { TeamRepository } from './repo.type';

/** `teams` 领域仓储 DI Token（Phase 1A Mongo 先行收口）。 */
export const TeamRepoToken = defineRepoToken<TeamRepository>('TeamRepository', {
  mongo: (runtime) => new MongoTeamRepository(runtime)
});
