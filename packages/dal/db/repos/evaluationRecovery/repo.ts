import { defineRepoToken } from '../../container';
import type { EvaluationRecoveryRepository } from './repo.type';
import { MongoEvaluationRecoveryRepository } from './mongo/repo';
import { OceanBaseEvaluationRecoveryRepository } from './oceanbase/repo';

/** 评测补建跨集合只读查询。 */
export const EvaluationRecoveryRepoToken = defineRepoToken<EvaluationRecoveryRepository>(
  'EvaluationRecoveryRepository',
  {
    mongo: (runtime) => new MongoEvaluationRecoveryRepository(runtime),
    oceanbase: (runtime) => new OceanBaseEvaluationRecoveryRepository(runtime)
  }
);
