import type { UpdateTeamMemberInviteBodyType } from '../../../openapi/support/user/team/member/api';
import type { PointReminder } from '../../wallet/sub/type';
import type { TeamMetaType } from '../type';
import { type TeamMemberRoleEnum, TeamMemberStatusEnum } from './constant';
import type { TeamMemberSchema, TeamTmbItemType, ThirdPartyAccountType } from './type';

// 非活跃成员在团队列表中仍可能保留原管理权限，不能据此展示通知账号。
export const canManageTeamNotifications = ({
  status,
  permission
}: Pick<TeamTmbItemType, 'status' | 'permission'>) =>
  status === TeamMemberStatusEnum.active && permission.hasManagePer;

export type AuthTeamRoleProps = {
  teamId: string;
  tmbId: string;
  role?: `${TeamMemberRoleEnum}`;
};
export type CreateTeamProps = {
  name: string;
  avatar?: string;
  memberName?: string;
  memberAvatar?: string;
  notificationAccount?: string;
  meta?: TeamMetaType;
};
export type UpdateTeamProps = Omit<ThirdPartyAccountType, 'externalWorkflowVariable'> & {
  name?: string;
  avatar?: string;
  pointReminder?: PointReminder;
  externalWorkflowVariable?: { key: string; value: string };
};

/* ------------- member ----------- */
export type DelMemberProps = {
  tmbId: string;
};
export type UpdateTeamMemberProps = {
  teamId: string;
  memberId: string;
  role?: TeamMemberSchema['role'];
  status?: TeamMemberSchema['status'];
};
export type InviteMemberProps = {
  teamId: string;
  usernames: string[];
};
export type UpdateInviteProps = UpdateTeamMemberInviteBodyType;

export type InviteMemberResponse = Record<
  'invite' | 'inValid' | 'inTeam',
  { username: string; userId: string }[]
>;
