import { defineRepoToken } from '../../container';
import { MongoAdminTeamSelectorRepository } from './mongo/repo';
import { OceanBaseAdminTeamSelectorRepository } from './oceanbase/repo';
import type { AdminTeamSelectorRepository } from './repo.type';

/** 管理员团队选择器跨集合只读分页 DI Token（支持 MongoDB 与 OceanBase 双引擎）。 */
export const AdminTeamSelectorRepoToken = defineRepoToken<AdminTeamSelectorRepository>(
  'AdminTeamSelectorRepository',
  {
    mongo: (runtime) => new MongoAdminTeamSelectorRepository(runtime),
    oceanbase: (runtime) => new OceanBaseAdminTeamSelectorRepository(runtime)
  }
);
