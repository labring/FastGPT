import { defineRepoToken } from '../../container';
import type { VectorTaskRepository } from './repo.type';
import { MongoVectorTaskRepository } from './mongo/repo';
import { OceanBaseVectorTaskRepository } from './oceanbase/repo';

export const VectorTaskRepoToken = defineRepoToken<VectorTaskRepository>('VectorTaskRepository', {
  mongo: (runtime) => new MongoVectorTaskRepository(runtime),
  oceanbase: (runtime) => new OceanBaseVectorTaskRepository(runtime)
});
