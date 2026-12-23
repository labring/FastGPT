import { defineRepoToken } from '../../container';
import type { DatasetRepository } from './repo.type';
import { MongoDatasetRepository } from './mongo/repo';
import { OceanBaseDatasetRepository } from './oceanbase/repo';

/** 知识库领域仓储 DI Token。 */
export const DatasetRepoToken = defineRepoToken<DatasetRepository>('DatasetRepository', {
  mongo: (runtime) => new MongoDatasetRepository(runtime),
  oceanbase: (runtime) => new OceanBaseDatasetRepository(runtime)
});
