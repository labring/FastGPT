import { defineRepoToken } from '../../container';
import { MongoDatasetDataRepository } from './mongo/repo';
import type { DatasetDataRepository } from './repo.type';

/** dataset_datas 领域仓储依赖注入令牌（Phase 1A 仅配置 Mongo 实现，纯 OB 下按基座 fail-closed）。 */
export const DatasetDataRepoToken = defineRepoToken<DatasetDataRepository>(
  'DatasetDataRepository',
  {
    mongo: (runtime) => new MongoDatasetDataRepository(runtime)
  }
);
