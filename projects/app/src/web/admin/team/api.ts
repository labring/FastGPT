import { GET, POST } from '@/web/admin/common/request';
import { GET as appGET, PUT as appPUT } from '@/web/common/api/request';
import type {
  AdminSwitchTeamBodyType,
  AdminSwitchTeamResponseType,
  AdminTeamSelectorQueryType,
  AdminTeamSelectorResponseType,
  GetTeamMembersResponseType,
  GetTeamsBodyType,
  GetTeamsResponseType
} from '@fastgpt/global/openapi/admin/team/api';

export const getTeams = (data: GetTeamsBodyType) =>
  POST<GetTeamsResponseType>({
    url: '/proApi/admin/team/getTeams',
    data,
    config: { maxQuantity: 1 }
  });

export const getTeamMembers = (teamId: string) =>
  GET<GetTeamMembersResponseType>({
    url: '/proApi/admin/team/getTeamMembers',
    params: { teamId },
    config: { fallback: { members: [], team: { _id: teamId, name: '' } } }
  });

export const putAdminSwitchTeam = (data: AdminSwitchTeamBodyType) =>
  appPUT<AdminSwitchTeamResponseType>({ url: '/admin/team/switch', data });

export const getAdminTeamSelectorList = (
  params?: AdminTeamSelectorQueryType,
  cancelToken?: AbortController
) =>
  appGET<AdminTeamSelectorResponseType>({
    url: '/admin/team/list',
    params,
    config: { cancelToken }
  });
