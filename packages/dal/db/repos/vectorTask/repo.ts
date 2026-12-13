import { defineRepoToken } from '../../container';
import type { VectorTaskRepository } from './repo.type';
import { MongoVectorTaskRepository } from './mongo/repo';

export const VectorTaskRepoToken = defineRepoToken<VectorTaskRepository>('VectorTaskRepository', {
  mongo: (runtime) => new MongoVectorTaskRepository(runtime)
});
