export const TeamCollectionName = 'teams';
export const TeamMemberCollectionName = 'team_members';
export const MAX_TEAM_OWNER_COUNT = 5;

export enum TeamMemberRoleEnum {
  owner = 'owner'
}

export const TeamMemberRoleMap = {
  [TeamMemberRoleEnum.owner]: {
    value: TeamMemberRoleEnum.owner,
    label: 'user.team.role.Owner'
  }
};

export enum TeamMemberStatusEnum {
  active = 'active',
  pendingLeave = 'pendingLeave',
  leave = 'leave',
  forbidden = 'forbidden'
}

export const TeamMemberStatusMap = {
  [TeamMemberStatusEnum.active]: {
    label: 'user.team.member.active',
    color: 'green.600'
  },
  [TeamMemberStatusEnum.pendingLeave]: {
    label: 'user.team.member.pendingLeave',
    color: 'yellow.600'
  },
  [TeamMemberStatusEnum.leave]: {
    label: 'user.team.member.leave',
    color: 'red.600'
  },
  [TeamMemberStatusEnum.forbidden]: {
    label: 'user.team.member.forbidden',
    color: 'red.600'
  }
};

/** 计入团队有效席位与在册成员的状态白名单（排除已离开与待确认离开）。 */
export const effectiveTeamMemberStatuses = [
  TeamMemberStatusEnum.active,
  TeamMemberStatusEnum.forbidden
] as const;

export const notLeaveStatus = {
  $eq: TeamMemberStatusEnum.active
};
