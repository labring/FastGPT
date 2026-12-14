import { defineRepoToken } from '../../container';
import { UsageMongoRepository } from './mongo/repo';
import type { UsageRepository } from './repo.type';

export const UsageRepoToken = defineRepoToken<UsageRepository>('UsageRepository', {
  mongo: (runtime) => new UsageMongoRepository({ runtime })
});
