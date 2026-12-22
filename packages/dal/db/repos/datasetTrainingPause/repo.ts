import { defineRepoToken } from '../../container';
import type { DatasetTrainingPauseRepository } from './repo.type';
import { MongoDatasetTrainingPauseRepository } from './mongo/repo';
import { OceanBaseDatasetTrainingPauseRepository } from './oceanbase/repo';

/** 团队训练暂停决定领域仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎）。 */
export const DatasetTrainingPauseRepoToken = defineRepoToken<DatasetTrainingPauseRepository>(
  'DatasetTrainingPauseRepository',
  {
    mongo: (runtime) => new MongoDatasetTrainingPauseRepository(runtime),
    oceanbase: (runtime) => new OceanBaseDatasetTrainingPauseRepository(runtime)
  }
);
