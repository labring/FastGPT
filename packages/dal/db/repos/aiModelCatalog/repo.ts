import { defineRepoToken } from '../../container';
import { MongoAIModelCatalogRepository } from './mongo/repo';
import type { AIModelCatalogRepository } from './repo.type';

/**
 * AIModelCatalog 仓储 DI Token
 * （Phase 1A 仅提供 MongoDB 实现；未挂载伴生 Mongo 的纯 OceanBase 模式 fail-closed）。
 */
export const AIModelCatalogRepoToken = defineRepoToken<AIModelCatalogRepository>(
  'AIModelCatalogRepository',
  {
    mongo: (runtime) => new MongoAIModelCatalogRepository(runtime)
  }
);
