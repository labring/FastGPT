import { defineRepoToken } from '../../container';
import { MongoOpsEventRepository } from './mongo/repo';
import { OceanBaseOpsEventRepository } from './oceanbase/repo';
import type { OpsEventRepository } from './repo.type';

/** OpsEvent 仓储 DI Token（支持 MongoDB / OceanBase 双引擎路由至 `log` 数据源）。 */
export const OpsEventRepoToken = defineRepoToken<OpsEventRepository>('OpsEventRepository', {
  mongo: (runtime) => new MongoOpsEventRepository(runtime),
  oceanbase: (runtime) => new OceanBaseOpsEventRepository(runtime)
});
