import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import type {
  UsageFilterContext,
  UsageSubjectFilter
} from '@fastgpt/global/support/wallet/usage/filter';

/** 构造使用记录查询与筛选项接口返回的权限与主体上下文。 */
export const contextFor = (
  subjectFilter: UsageSubjectFilter = { type: 'member', ids: [] },
  manage = true
): UsageFilterContext => ({
  canManageMembers: manage,
  scope: manage ? 'team' : 'self',
  subjectFilter: manage ? subjectFilter : { type: 'member', ids: [] },
  selectedItems: !manage
    ? []
    : subjectFilter.ids.map((id) => ({ id, name: id, status: TeamMemberStatusEnum.active })),
  notices: [],
  selectionChanged: false,
  scopeChanged: false,
  resetPagination: false
});
