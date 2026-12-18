import { defineRepoToken } from '../../container';
import { MongoAIModelCatalogRepository } from './mongo/repo';
import { OceanBaseAIModelCatalogRepository } from './oceanbase/repo';
import type { AIModelCatalogRepository } from './repo.type';

/** AIModelCatalog 仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎）。 */
export const AIModelCatalogRepoToken = defineRepoToken<AIModelCatalogRepository>(
  'AIModelCatalogRepository',
  {
    mongo: (runtime) => new MongoAIModelCatalogRepository(runtime),
    oceanbase: (runtime) => new OceanBaseAIModelCatalogRepository(runtime)
  }
);
