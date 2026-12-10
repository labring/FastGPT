import { defineRepoToken } from '../../container';
import type { DatasetDataTextRepository } from './repo.type';
import { MongoDatasetDataTextRepository } from './mongo/repo';

/** DatasetDataText 仓储 DI Token（Phase 1A 仅提供 MongoDB 实现；未挂载伴生 Mongo 的纯 OceanBase 模式 fail-closed）。 */
export const DatasetDataTextRepoToken = defineRepoToken<DatasetDataTextRepository>(
  'DatasetDataTextRepository',
  {
    mongo: (runtime) => new MongoDatasetDataTextRepository(runtime)
  }
);
