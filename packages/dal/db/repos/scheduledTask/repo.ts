import { defineRepoToken } from '../../container';
import type { ScheduledTaskRepository } from './repo.type';
import { MongoScheduledTaskRepository } from './mongo/repo';
import { OceanBaseScheduledTaskRepository } from './oceanbase/repo';

/** ScheduledTask 仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎运行）。 */
export const ScheduledTaskRepoToken = defineRepoToken<ScheduledTaskRepository>(
  'ScheduledTaskRepository',
  {
    mongo: (runtime) => new MongoScheduledTaskRepository(runtime),
    oceanbase: (runtime) => new OceanBaseScheduledTaskRepository(runtime)
  }
);
