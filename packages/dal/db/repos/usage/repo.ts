import { defineRepoToken } from '../../container';
import { UsageMongoRepository } from './mongo/repo';
import { OceanBaseUsageRepository } from './oceanbase/repo';
import type { UsageRepository } from './repo.type';

export const UsageRepoToken = defineRepoToken<UsageRepository>('UsageRepository', {
  mongo: (runtime) => new UsageMongoRepository({ runtime }),
  oceanbase: (runtime) => new OceanBaseUsageRepository({ runtime })
});

/** 未实现明细能力的仓储不可回退到按团队全量查询。 */
export function supportsUsageDetails(repo: UsageRepository): repo is Required<UsageRepository> {
  return !!repo.findTeamUsage && !!repo.hasPlatformTitle;
}
