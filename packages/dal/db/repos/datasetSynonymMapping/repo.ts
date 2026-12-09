import { defineRepoToken } from '../../container';
import type { DatasetSynonymMappingRepository } from './repo.type';
import { MongoDatasetSynonymMappingRepository } from './mongo/repo';

/** DatasetSynonymMapping 仓储 DI Token（Phase 1A 仅提供 MongoDB 实现；未挂载伴生 Mongo 的纯 OceanBase 模式 fail-closed）。 */
export const DatasetSynonymMappingRepoToken = defineRepoToken<DatasetSynonymMappingRepository>(
  'DatasetSynonymMappingRepository',
  {
    mongo: (runtime) => new MongoDatasetSynonymMappingRepository(runtime)
  }
);
