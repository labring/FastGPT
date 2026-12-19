import { defineRepoToken } from '../../container';
import type { UsageTaskRepository } from './repo.type';
import { MongoUsageTaskRepository } from './mongo/repo';
import { OceanBaseUsageTaskRepository } from './oceanbase/repo';

export const UsageTaskRepoToken = defineRepoToken<UsageTaskRepository>('UsageTaskRepository', {
  mongo: (runtime) => new MongoUsageTaskRepository(runtime),
  oceanbase: (runtime) => new OceanBaseUsageTaskRepository(runtime)
});
