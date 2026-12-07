import { defineRepoToken } from '../../container';
import { MongoAppChatLogRepository } from './mongo/repo';
import type { AppChatLogRepository } from './repo.type';

/** AppChatLog 领域仓储 DI Token（Phase 1A Mongo 先行收口，路由至 `log` 数据源，纯 OceanBase 下 fail-closed）。 */
export const AppChatLogRepoToken = defineRepoToken<AppChatLogRepository>('AppChatLogRepository', {
  mongo: (runtime) => new MongoAppChatLogRepository(runtime)
});
