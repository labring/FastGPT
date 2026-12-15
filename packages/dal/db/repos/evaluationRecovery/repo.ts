import { defineRepoToken } from '../../container';
import type { EvaluationRecoveryRepository } from './repo.type';
import { MongoEvaluationRecoveryRepository } from './mongo/repo';

/** 评测补建跨集合只读查询。 */
export const EvaluationRecoveryRepoToken = defineRepoToken<EvaluationRecoveryRepository>(
  'EvaluationRecoveryRepository',
  { mongo: (runtime) => new MongoEvaluationRecoveryRepository(runtime) }
);
