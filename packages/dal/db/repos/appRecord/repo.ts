import { defineRepoToken } from '../../container';
import type { AppRecordRepository } from './repo.type';
import { MongoAppRecordRepository } from './mongo/repo';

/** AppRecord 仓储 DI Token（Phase 1A 仅提供 MongoDB 实现；未挂载伴生 Mongo 的纯 OceanBase 模式 fail-closed）。 */
export const AppRecordRepoToken = defineRepoToken<AppRecordRepository>('AppRecordRepository', {
  mongo: (runtime) => new MongoAppRecordRepository(runtime)
});
