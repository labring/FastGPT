import { defineRepoToken } from '../../container';
import { MongoOpsEventRepository } from './mongo/repo';
import type { OpsEventRepository } from './repo.type';

/** OpsEvent 仓储 DI Token（Phase 1A 仅提供 MongoDB 实现，路由至 `log` 数据源；纯 OceanBase 无伴生 Mongo 模式 fail-closed）。 */
export const OpsEventRepoToken = defineRepoToken<OpsEventRepository>('OpsEventRepository', {
  mongo: (runtime) => new MongoOpsEventRepository(runtime)
});
