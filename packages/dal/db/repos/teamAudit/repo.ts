import { defineRepoToken } from '../../container';
import { MongoTeamAuditRepository } from './mongo/repo';
import type { TeamAuditRepository } from './repo.type';

/** TeamAudit 领域仓储 DI Token（Phase 1A Mongo 先行收口，路由至 `log` 数据源，纯 OceanBase 下 fail-closed）。 */
export const TeamAuditRepoToken = defineRepoToken<TeamAuditRepository>('TeamAuditRepository', {
  mongo: (runtime) => new MongoTeamAuditRepository(runtime)
});
