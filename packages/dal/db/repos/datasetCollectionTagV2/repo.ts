import { defineRepoToken } from '../../container';
import { MongoDatasetCollectionTagV2Repository } from './mongo/repo';
import { OceanBaseDatasetCollectionTagV2Repository } from './oceanbase/repo';
import type { DatasetCollectionTagV2Repository } from './repo.type';

/** `dataset_collection_tags_v2` 领域仓储注入令牌。 */
export const DatasetCollectionTagV2RepoToken = defineRepoToken<DatasetCollectionTagV2Repository>(
  'DatasetCollectionTagV2Repository',
  {
    mongo: (runtime) => new MongoDatasetCollectionTagV2Repository(runtime),
    oceanbase: (runtime) => new OceanBaseDatasetCollectionTagV2Repository(runtime)
  }
);
