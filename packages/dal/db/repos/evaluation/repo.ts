import { defineRepoToken } from '../../container';
import { MongoEvaluationRepository } from './mongo/repo';
import { OceanBaseEvaluationRepository } from './oceanbase/repo';
import type { EvaluationRepository } from './repo.type';

/** Evaluation 仓储 DI Token（支持 MongoDB 与 OceanBase 双引擎）。 */
export const EvaluationRepoToken = defineRepoToken<EvaluationRepository>('EvaluationRepository', {
  mongo: (runtime) => new MongoEvaluationRepository(runtime),
  oceanbase: (runtime) => new OceanBaseEvaluationRepository(runtime)
});
