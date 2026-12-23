import { defineRepoToken } from '../../container';
import type { TimerLockRepository } from './repo.type';
import { MongoTimerLockRepository } from './mongo/repo';
import { OceanBaseTimerLockRepository } from './oceanbase/repo';

/** TimerLock 仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎运行）。 */
export const TimerLockRepoToken = defineRepoToken<TimerLockRepository>('TimerLockRepository', {
  mongo: (runtime) => new MongoTimerLockRepository(runtime),
  oceanbase: (runtime) => new OceanBaseTimerLockRepository(runtime)
});
