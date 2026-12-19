import { defineRepoToken } from '../../container';
import type { DatasetSynonymMappingRepository } from './repo.type';
import { MongoDatasetSynonymMappingRepository } from './mongo/repo';
import { OceanBaseDatasetSynonymMappingRepository } from './oceanbase/repo';

/** DatasetSynonymMapping 仓储 DI Token。 */
export const DatasetSynonymMappingRepoToken = defineRepoToken<DatasetSynonymMappingRepository>(
  'DatasetSynonymMappingRepository',
  {
    mongo: (runtime) => new MongoDatasetSynonymMappingRepository(runtime),
    oceanbase: (runtime) => new OceanBaseDatasetSynonymMappingRepository(runtime)
  }
);
