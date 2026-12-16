import { defineRepoToken } from '../../container';
import type { UsageTaskRepository } from './repo.type';
import { MongoUsageTaskRepository } from './mongo/repo';

export const UsageTaskRepoToken = defineRepoToken<UsageTaskRepository>('UsageTaskRepository', {
  mongo: (runtime) => new MongoUsageTaskRepository(runtime)
});
