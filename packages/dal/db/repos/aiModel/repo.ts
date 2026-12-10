import { defineRepoToken } from '../../container';
import { MongoAIModelRepository } from './mongo/repo';
import type { AIModelRepository } from './repo.type';

/**
 * AIModel 仓储 DI Token
 * （Phase 1A 仅提供 MongoDB 实现；未挂载伴生 Mongo 的纯 OceanBase 模式 fail-closed）。
 */
export const AIModelRepoToken = defineRepoToken<AIModelRepository>('AIModelRepository', {
  mongo: (runtime) => new MongoAIModelRepository(runtime)
});
