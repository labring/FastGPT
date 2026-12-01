import { defineRepoToken } from '../../container';
import { MongoDatasetCollectionTagRepository } from './mongo/repo';
import type { DatasetCollectionTagRepository } from './repo.type';

/**
 * DatasetCollectionTag 仓储 DI Token
 * （Phase 1A 仅提供 MongoDB 实现；未挂载伴生 Mongo 的纯 OceanBase 模式 fail-closed）。
 */
export const DatasetCollectionTagRepoToken = defineRepoToken<DatasetCollectionTagRepository>(
  'DatasetCollectionTagRepository',
  {
    mongo: (runtime) => new MongoDatasetCollectionTagRepository(runtime)
  }
);
