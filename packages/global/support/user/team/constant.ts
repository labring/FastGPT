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
  // 不兼容旧版 Pro 读取：旧版 ListTeamMembersResponseSchema 仅接受 active/forbidden/leave/waiting，
  // 升级时必须先摘除全部旧 Pro 读流量并下线旧节点，再启用新版 Pro 同步与注销写入。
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
