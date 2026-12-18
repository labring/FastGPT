import { defineRepoToken } from '../../container';
import { MongoTeamRepository } from './mongo/repo';
import { OceanBaseTeamRepository } from './oceanbase/repo';
import type { TeamRepository } from './repo.type';

/** `teams` 领域仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎）。 */
export const TeamRepoToken = defineRepoToken<TeamRepository>('TeamRepository', {
  mongo: (runtime) => new MongoTeamRepository(runtime),
  oceanbase: (runtime) => new OceanBaseTeamRepository(runtime)
});
