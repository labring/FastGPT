import { defineRepoToken } from '../../container';
import { MongoAIModelRepository } from './mongo/repo';
import { OceanBaseAIModelRepository } from './oceanbase/repo';
import type { AIModelRepository } from './repo.type';

/** AIModel 仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎策略）。 */
export const AIModelRepoToken = defineRepoToken<AIModelRepository>('AIModelRepository', {
  mongo: (runtime) => new MongoAIModelRepository(runtime),
  oceanbase: (runtime) => new OceanBaseAIModelRepository(runtime)
});
