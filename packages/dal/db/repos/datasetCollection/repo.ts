import { defineRepoToken } from '../../container';
import type {
  DatasetCollectionApiSyncRepository,
  DatasetCollectionSearchRepository
} from './repo.type';
import {
  MongoDatasetCollectionApiSyncRepository,
  MongoDatasetCollectionSearchRepository
} from './mongo/repo';

/** DatasetCollection API 同步仓储 DI Token（当前仅提供 MongoDB 实现）。 */
export const DatasetCollectionApiSyncRepoToken =
  defineRepoToken<DatasetCollectionApiSyncRepository>('DatasetCollectionApiSyncRepository', {
    mongo: (runtime) => new MongoDatasetCollectionApiSyncRepository(runtime)
  });

/** DatasetCollection 检索只读仓储 DI Token（当前仅提供 MongoDB 实现）。 */
export const DatasetCollectionSearchRepoToken = defineRepoToken<DatasetCollectionSearchRepository>(
  'DatasetCollectionSearchRepository',
  {
    mongo: (runtime) => new MongoDatasetCollectionSearchRepository(runtime)
  }
);
