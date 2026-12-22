import { defineRepoToken } from '../../container';
import { MongoTeamAuditRepository } from './mongo/repo';
import { OceanBaseTeamAuditRepository } from './oceanbase/repo';
import type { TeamAuditRepository } from './repo.type';

/** TeamAudit 领域仓储 DI Token（支持 MongoDB / OceanBase 双引擎路由至 `log` 数据源）。 */
export const TeamAuditRepoToken = defineRepoToken<TeamAuditRepository>('TeamAuditRepository', {
  mongo: (runtime) => new MongoTeamAuditRepository(runtime),
  oceanbase: (runtime) => new OceanBaseTeamAuditRepository(runtime)
});
