import { defineRepoToken } from '../../container';
import type { DatasetSynonymRepository } from './repo.type';
import { MongoDatasetSynonymRepository } from './mongo/repo';

/** DatasetSynonym 仓储 DI Token（Phase 1A 仅提供 MongoDB 实现；未挂载伴生 Mongo 的纯 OceanBase 模式 fail-closed）。 */
export const DatasetSynonymRepoToken = defineRepoToken<DatasetSynonymRepository>(
  'DatasetSynonymRepository',
  {
    mongo: (runtime) => new MongoDatasetSynonymRepository(runtime)
  }
);
