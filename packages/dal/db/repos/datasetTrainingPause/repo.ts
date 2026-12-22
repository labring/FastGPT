import { defineRepoToken } from '../../container';
import type { DatasetTrainingPauseRepository } from './repo.type';
import { MongoDatasetTrainingPauseRepository } from './mongo/repo';

/** 团队训练暂停决定领域仓储 DI Token（Phase 1A Mongo 先行收口）。 */
export const DatasetTrainingPauseRepoToken = defineRepoToken<DatasetTrainingPauseRepository>(
  'DatasetTrainingPauseRepository',
  {
    mongo: (runtime) => new MongoDatasetTrainingPauseRepository(runtime)
  }
);
