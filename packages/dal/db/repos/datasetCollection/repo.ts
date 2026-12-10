import { defineRepoToken } from '../../container';
import type { DatasetCollectionRepository } from './repo.type';
import { MongoDatasetCollectionRepository } from './mongo/repo';

/** DatasetCollection 领域仓储 DI Token（当前仅提供 MongoDB 实现）。 */
export const DatasetCollectionRepoToken = defineRepoToken<DatasetCollectionRepository>(
  'DatasetCollectionRepository',
  {
    mongo: (runtime) => new MongoDatasetCollectionRepository(runtime)
  }
);
