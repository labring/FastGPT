import { defineRepoToken } from '../../container';
import type { DatasetRepository } from './repo.type';
import { MongoDatasetRepository } from './mongo/repo';

/** 知识库领域仓储 DI Token（Phase 1A Mongo 先行收口）。 */
export const DatasetRepoToken = defineRepoToken<DatasetRepository>('DatasetRepository', {
  mongo: (runtime) => new MongoDatasetRepository(runtime)
});
