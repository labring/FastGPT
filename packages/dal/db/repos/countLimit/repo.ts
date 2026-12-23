import { defineRepoToken } from '../../container';
import type { CountLimitRepository } from './repo.type';
import { MongoCountLimitRepository } from './mongo/repo';
import { OceanBaseCountLimitRepository } from './oceanbase/repo';

/** CountLimit 仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎运行）。 */
export const CountLimitRepoToken = defineRepoToken<CountLimitRepository>('CountLimitRepository', {
  mongo: (runtime) => new MongoCountLimitRepository(runtime),
  oceanbase: (runtime) => new OceanBaseCountLimitRepository(runtime)
});
