import { defineRepoToken } from '../../container';
import type { OpenApiTagRepository } from './repo.type';
import { MongoOpenApiTagRepository } from './mongo/repo';

/** OpenApiTag 仓储 DI Token（Phase 1A 仅提供 MongoDB 实现；未挂载伴生 Mongo 的纯 OceanBase 模式 fail-closed）。 */
export const OpenApiTagRepoToken = defineRepoToken<OpenApiTagRepository>('OpenApiTagRepository', {
  mongo: (runtime) => new MongoOpenApiTagRepository(runtime)
});
