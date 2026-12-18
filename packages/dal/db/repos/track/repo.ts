import { defineRepoToken } from '../../container';
import { MongoTrackRepository } from './mongo/repo';
import { OceanBaseTrackRepository } from './oceanbase/repo';
import type { TrackRepository } from './repo.type';

/** Track 仓储 DI Token（支持 MongoDB / OceanBase 双引擎路由至 `main` 数据源）。 */
export const TrackRepoToken = defineRepoToken<TrackRepository>('TrackRepository', {
  mongo: (runtime) => new MongoTrackRepository(runtime),
  oceanbase: (runtime) => new OceanBaseTrackRepository(runtime)
});
