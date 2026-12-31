import { defineRepoToken } from '../../container';
import { UsageMongoRepository } from './mongo/repo';
import { OceanBaseUsageRepository } from './oceanbase/repo';
import { EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { MAX_USAGE_PAGE_LIMIT, type UsageRepository, type UsageQueryScope } from './repo.type';
import type { DbReadOptions } from '../../types';

export const UsageRepoToken = defineRepoToken<UsageRepository>('UsageRepository', {
  mongo: (runtime) => new UsageMongoRepository({ runtime }),
  oceanbase: (runtime) => new OceanBaseUsageRepository({ runtime })
});

/** 未实现明细能力的仓储不可回退到按团队全量查询。 */
export function supportsUsageDetails(
  repo: UsageRepository
): repo is UsageRepository & Required<Pick<UsageRepository, 'findTeamUsage' | 'hasPlatformTitle'>> {
  return !!repo.findTeamUsage && !!repo.hasPlatformTitle;
}

/** 旧仓储的归属投影缺少成员和应用。先用降序排他游标定位订单当前的毫秒时间，
 * 再按调用方的读选项查询该毫秒的记录。结算会更新 time，不能用 ID 生成时间代替。 */
export async function findLegacyTeamUsage(
  repo: UsageRepository,
  {
    teamId,
    usageId,
    scope,
    ...readOptions
  }: { teamId: string; usageId: string; scope: UsageQueryScope } & DbReadOptions
) {
  const id = EntityIdStringSchema.parse(usageId);
  const filter = { teamId, scope, ...readOptions };
  const next = (BigInt('0x' + id) + BigInt(1)).toString(16).padStart(24, '0');
  const {
    items: [order]
  } = await repo.findTeamExportPage({
    ...filter,
    dateStart: new Date(0),
    dateEnd: new Date('9999-12-31T23:59:59.999Z'),
    cursor: next.length === 24 ? next : undefined,
    limit: 1
  });
  if (order?._id !== id) return null;
  for (let offset = 0; ; offset += MAX_USAGE_PAGE_LIMIT) {
    const { list, total } = await repo.findTeamPage({
      ...filter,
      dateStart: order.time,
      dateEnd: order.time,
      limit: MAX_USAGE_PAGE_LIMIT,
      offset
    });
    const row = list.find((row) => row._id === id);
    if (row) return row;
    if (!list.length || offset + MAX_USAGE_PAGE_LIMIT >= total) return null;
  }
}
