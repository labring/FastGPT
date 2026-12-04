import { defineRepoToken } from '../../container';
import { MongoEvalItemRepository } from './mongo/repo';
import type { EvalItemRepository } from './repo.type';

/** EvalItem 仓储 DI Token（Phase 1A 仅提供 MongoDB 实现；纯 OceanBase 模式 fail-closed）。 */
export const EvalItemRepoToken = defineRepoToken<EvalItemRepository>('EvalItemRepository', {
  mongo: (runtime) => new MongoEvalItemRepository(runtime)
});
