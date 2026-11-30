import { defineRepoToken } from '../../container';
import type { TimerLockRepository } from './repo.type';
import { MongoTimerLockRepository } from './mongo/repo';

/** TimerLock 仓储 DI Token（Phase 1A 仅提供 MongoDB 实现；未挂载伴生 Mongo 的纯 OceanBase 模式 fail-closed）。 */
export const TimerLockRepoToken = defineRepoToken<TimerLockRepository>('TimerLockRepository', {
  mongo: (runtime) => new MongoTimerLockRepository(runtime)
});
