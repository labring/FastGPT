import { defineRepoToken } from '../../container';
import type { DatasetSynonymRepository } from './repo.type';
import { MongoDatasetSynonymRepository } from './mongo/repo';
import { OceanBaseDatasetSynonymRepository } from './oceanbase/repo';

/** DatasetSynonym 仓储 DI Token。 */
export const DatasetSynonymRepoToken = defineRepoToken<DatasetSynonymRepository>(
  'DatasetSynonymRepository',
  {
    mongo: (runtime) => new MongoDatasetSynonymRepository(runtime),
    oceanbase: (runtime) => new OceanBaseDatasetSynonymRepository(runtime)
  }
);
