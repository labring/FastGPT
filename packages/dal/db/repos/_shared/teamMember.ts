import { ORDERED_TEAM_MEMBER_STATUSES, type TeamMemberStoredStatus } from '../teamMember/repo.type';

/**
 * 归一化团队成员状态过滤列表：传入 `statuses` 时去重并按 `ORDERED_TEAM_MEMBER_STATUSES` 固定桶序排列（Mongo 与 OceanBase 双端复用）。
 */
export const normalizeStatusesFilter = ({
  status,
  statuses
}: {
  status?: TeamMemberStoredStatus;
  statuses?: readonly TeamMemberStoredStatus[];
}): TeamMemberStoredStatus[] | undefined => {
  if (statuses !== undefined) {
    const unique = Array.from(new Set(statuses));
    const orderIndex = new Map<string, number>(
      ORDERED_TEAM_MEMBER_STATUSES.map((item, index) => [item, index])
    );
    return unique.sort((a, b) => (orderIndex.get(a) ?? 99) - (orderIndex.get(b) ?? 99));
  }
  return status !== undefined ? [status] : undefined;
};
