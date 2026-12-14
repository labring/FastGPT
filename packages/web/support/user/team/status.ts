import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';

export type InactiveTeamMemberStatusBadge = {
  labelKey: ReturnType<typeof i18nT>;
  colorSchema: 'gray';
};

/**
 * 统一非活跃团队成员（待交接 / 停用 / 离开 / 历史 waiting / 未知）的展示文案与标签色，
 * 供 `UserBox`、`MemberTable`、`UsageMember` 与审计 CSV 导出共用；
 * 待交接成员在界面中统一按「已离职」展示，历史 `waiting` 展示为「等待中」，未知跨版本状态按中性「未知」展示，绝不误判为活跃。
 */
export const INACTIVE_TEAM_MEMBER_STATUS_BADGE_MAP: Partial<
  Record<`${TeamMemberStatusEnum}` | 'waiting', InactiveTeamMemberStatusBadge>
> = {
  [TeamMemberStatusEnum.leave]: {
    labelKey: i18nT('common:user_leaved'),
    colorSchema: 'gray'
  },
  [TeamMemberStatusEnum.pendingLeave]: {
    labelKey: i18nT('common:user_leaved'),
    colorSchema: 'gray'
  },
  [TeamMemberStatusEnum.forbidden]: {
    labelKey: i18nT('account_team:forbidden'),
    colorSchema: 'gray'
  },
  waiting: {
    labelKey: i18nT('common:Waiting'),
    colorSchema: 'gray'
  }
};

const UNKNOWN_TEAM_MEMBER_STATUS_BADGE: InactiveTeamMemberStatusBadge = {
  labelKey: i18nT('common:UnKnow'),
  colorSchema: 'gray'
};

export const getInactiveTeamMemberStatusBadge = (
  status?: string
): InactiveTeamMemberStatusBadge | undefined => {
  if (!status || status === TeamMemberStatusEnum.active) return undefined;
  if (Object.hasOwn(INACTIVE_TEAM_MEMBER_STATUS_BADGE_MAP, status)) {
    return INACTIVE_TEAM_MEMBER_STATUS_BADGE_MAP[status as `${TeamMemberStatusEnum}` | 'waiting'];
  }
  return UNKNOWN_TEAM_MEMBER_STATUS_BADGE;
};
