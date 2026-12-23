import { defineRepoToken } from '../../container';
import { UsageItemMongoRepository } from './mongo/repo';
import { OceanBaseUsageItemRepository } from './oceanbase/repo';
import type { UsageItemRepository } from './repo.type';

export const UsageItemRepoToken = defineRepoToken<UsageItemRepository>('UsageItemRepository', {
  mongo: (runtime) => new UsageItemMongoRepository({ runtime }),
  oceanbase: (runtime) => new OceanBaseUsageItemRepository({ runtime })
});
