import { defineRepoToken } from '../../container';
import type { DatasetQaTrainingRepository } from './repo.type';
import { MongoDatasetQaTrainingRepository } from './mongo/repo';
import { OceanBaseDatasetQaTrainingRepository } from './oceanbase/repo';

/** DatasetQaTraining 仓储 DI Token（已支持 MongoDB 与 OceanBase 双引擎）。 */
export const DatasetQaTrainingRepoToken = defineRepoToken<DatasetQaTrainingRepository>(
  'DatasetQaTrainingRepository',
  {
    mongo: (runtime) => new MongoDatasetQaTrainingRepository(runtime),
    oceanbase: (runtime) => new OceanBaseDatasetQaTrainingRepository(runtime)
  }
);
