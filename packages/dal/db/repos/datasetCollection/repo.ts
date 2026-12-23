import { defineRepoToken } from '../../container';
import type { DatasetCollectionRepository } from './repo.type';
import { MongoDatasetCollectionRepository } from './mongo/repo';
import { OceanBaseDatasetCollectionRepository } from './oceanbase/repo';

/** DatasetCollection 领域仓储 DI Token。 */
export const DatasetCollectionRepoToken = defineRepoToken<DatasetCollectionRepository>(
  'DatasetCollectionRepository',
  {
    mongo: (runtime) => new MongoDatasetCollectionRepository(runtime),
    oceanbase: (runtime) => new OceanBaseDatasetCollectionRepository(runtime)
  }
);
