import { defineRepoToken } from '../../container';
import { MongoDatasetDataRepository } from './mongo/repo';
import { OceanBaseDatasetDataRepository } from './oceanbase/repo';
import type { DatasetDataRepository } from './repo.type';

/** dataset_datas 领域仓储依赖注入令牌（已支持 MongoDB 与 OceanBase 双引擎）。 */
export const DatasetDataRepoToken = defineRepoToken<DatasetDataRepository>(
  'DatasetDataRepository',
  {
    mongo: (runtime) => new MongoDatasetDataRepository(runtime),
    oceanbase: (runtime) => new OceanBaseDatasetDataRepository(runtime)
  }
);
