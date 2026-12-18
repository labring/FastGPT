import { defineRepoToken } from '../../container';
import { MongoAppChatLogRepository } from './mongo/repo';
import { OceanBaseAppChatLogRepository } from './oceanbase/repo';
import type { AppChatLogRepository } from './repo.type';

/** AppChatLog 领域仓储 DI Token（支持 MongoDB / OceanBase 双引擎路由至 `log` 数据源）。 */
export const AppChatLogRepoToken = defineRepoToken<AppChatLogRepository>('AppChatLogRepository', {
  mongo: (runtime) => new MongoAppChatLogRepository(runtime),
  oceanbase: (runtime) => new OceanBaseAppChatLogRepository(runtime)
});
