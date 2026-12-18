import { defineRepoToken } from '../../container';
import { MongoOpenApiTagRepository } from './mongo/repo';
import { OceanBaseOpenApiTagRepository } from './oceanbase/repo';
import type { OpenApiTagRepository } from './repo.type';

/** OpenApiTag 仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎）。 */
export const OpenApiTagRepoToken = defineRepoToken<OpenApiTagRepository>('OpenApiTagRepository', {
  mongo: (runtime) => new MongoOpenApiTagRepository(runtime),
  oceanbase: (runtime) => new OceanBaseOpenApiTagRepository(runtime)
});
