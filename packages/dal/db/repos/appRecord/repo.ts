import { defineRepoToken } from '../../container';
import type { AppRecordRepository } from './repo.type';
import { MongoAppRecordRepository } from './mongo/repo';
import { OceanBaseAppRecordRepository } from './oceanbase/repo';

/** AppRecord 仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎策略切换）。 */
export const AppRecordRepoToken = defineRepoToken<AppRecordRepository>('AppRecordRepository', {
  mongo: (runtime) => new MongoAppRecordRepository(runtime),
  oceanbase: (runtime) => new OceanBaseAppRecordRepository(runtime)
});
