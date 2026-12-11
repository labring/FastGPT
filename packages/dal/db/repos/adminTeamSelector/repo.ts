import { defineRepoToken } from '../../container';
import type { AdminTeamSelectorRepository } from './repo.type';
import { MongoAdminTeamSelectorRepository } from './mongo/repo';

/** 管理员团队选择器跨集合只读分页 DI Token（Phase 1A 仅提供 MongoDB 实现）。 */
export const AdminTeamSelectorRepoToken = defineRepoToken<AdminTeamSelectorRepository>(
  'AdminTeamSelectorRepository',
  {
    mongo: (runtime) => new MongoAdminTeamSelectorRepository(runtime)
  }
);
