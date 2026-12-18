import { defineRepoToken } from '../../container';
import { MongoEvalItemRepository } from './mongo/repo';
import { OceanBaseEvalItemRepository } from './oceanbase/repo';
import type { EvalItemRepository } from './repo.type';

/** EvalItem 仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎）。 */
export const EvalItemRepoToken = defineRepoToken<EvalItemRepository>('EvalItemRepository', {
  mongo: (runtime) => new MongoEvalItemRepository(runtime),
  oceanbase: (runtime) => new OceanBaseEvalItemRepository(runtime)
});
