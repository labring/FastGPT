import { defineRepoToken } from '../../container';
import type { DatasetApiSyncRepository, DatasetSearchRepository } from './repo.type';
import { MongoDatasetApiSyncRepository, MongoDatasetSearchRepository } from './mongo/repo';

/** Dataset API 同步仓储 DI Token（当前仅提供 MongoDB 实现）。 */
export const DatasetApiSyncRepoToken = defineRepoToken<DatasetApiSyncRepository>(
  'DatasetApiSyncRepository',
  {
    mongo: (runtime) => new MongoDatasetApiSyncRepository(runtime)
  }
);

/** Dataset 检索目标只读仓储 DI Token（当前仅提供 MongoDB 实现）。 */
export const DatasetSearchRepoToken = defineRepoToken<DatasetSearchRepository>(
  'DatasetSearchRepository',
  {
    mongo: (runtime) => new MongoDatasetSearchRepository(runtime)
  }
);
