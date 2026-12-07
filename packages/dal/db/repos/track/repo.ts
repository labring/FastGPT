import { defineRepoToken } from '../../container';
import { MongoTrackRepository } from './mongo/repo';
import type { TrackRepository } from './repo.type';

/**
 * Track 仓储 DI Token
 * （Phase 1A 仅提供 MongoDB 实现；未挂载伴生 Mongo 的纯 OceanBase 模式 fail-closed）。
 */
export const TrackRepoToken = defineRepoToken<TrackRepository>('TrackRepository', {
  mongo: (runtime) => new MongoTrackRepository(runtime)
});
