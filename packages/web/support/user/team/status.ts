import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';

export type InactiveTeamMemberStatusBadge = {
  labelKey: ReturnType<typeof i18nT>;
  colorSchema: 'gray' | 'yellow';
};

/**
 * 统一非活跃团队成员（待确认离开 / 停用 / 离开）的展示文案与标签色，
 * 供 `UserBox` 与审计 CSV 导出共用，避免页面与导出状态展示不一致。
 */
export const INACTIVE_TEAM_MEMBER_STATUS_BADGE_MAP: Partial<
  Record<`${TeamMemberStatusEnum}`, InactiveTeamMemberStatusBadge>
> = {
  [TeamMemberStatusEnum.leave]: {
    labelKey: i18nT('common:user_leaved'),
    colorSchema: 'gray'
  },
  [TeamMemberStatusEnum.pendingLeave]: {
    labelKey: i18nT('account_team:pending_leave'),
    colorSchema: 'yellow'
  },
  [TeamMemberStatusEnum.forbidden]: {
    labelKey: i18nT('account_team:forbidden'),
    colorSchema: 'gray'
  }
};

export const getInactiveTeamMemberStatusBadge = (
  status?: string
): InactiveTeamMemberStatusBadge | undefined => {
  if (!status) return undefined;
  return INACTIVE_TEAM_MEMBER_STATUS_BADGE_MAP[status as `${TeamMemberStatusEnum}`];
};
