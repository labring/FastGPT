import { defineRepoToken } from '../../container';
import { MongoOpenApiRepository } from './mongo/repo';
import { OceanBaseOpenApiRepository } from './oceanbase/repo';
import type { OpenApiRepository } from './repo.type';

/** OpenAPI Key 仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎）。 */
export const OpenApiRepoToken = defineRepoToken<OpenApiRepository>('OpenApiRepository', {
  mongo: (runtime) => new MongoOpenApiRepository(runtime),
  oceanbase: (runtime) => new OceanBaseOpenApiRepository(runtime)
});
