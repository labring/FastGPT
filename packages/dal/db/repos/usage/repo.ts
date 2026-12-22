import { defineRepoToken } from '../../container';
import { UsageMongoRepository } from './mongo/repo';
import { OceanBaseUsageRepository } from './oceanbase/repo';
import type { UsageRepository } from './repo.type';

export const UsageRepoToken = defineRepoToken<UsageRepository>('UsageRepository', {
  mongo: (runtime) => new UsageMongoRepository({ runtime }),
  oceanbase: (runtime) => new OceanBaseUsageRepository({ runtime })
});
