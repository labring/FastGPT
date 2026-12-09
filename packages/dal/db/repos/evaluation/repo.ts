import { defineRepoToken } from '../../container';
import { MongoEvaluationRepository } from './mongo/repo';
import type { EvaluationRepository } from './repo.type';

/** Evaluation 仓储 DI Token（Phase 1A 仅提供 MongoDB 实现；纯 OceanBase 模式 fail-closed）。 */
export const EvaluationRepoToken = defineRepoToken<EvaluationRepository>('EvaluationRepository', {
  mongo: (runtime) => new MongoEvaluationRepository(runtime)
});
