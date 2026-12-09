import { DELETE, POST, PUT } from '@/web/common/api/request';
import type {
  CreateOrgBodyType,
  ListOrgBodyType,
  MoveOrgBodyType,
  UpdateOrgBodyType,
  UpdateOrgMembersBodyType
} from '@fastgpt/global/openapi/support/user/team/org/api';
import type { OrgListItemType } from '@fastgpt/global/support/user/team/org/type';

export const getOrgList = (params: ListOrgBodyType) =>
  POST<OrgListItemType[]>({ url: `/proApi/support/user/team/org/list`, data: params });

export const postCreateOrg = (data: CreateOrgBodyType) =>
  POST({ url: '/proApi/support/user/team/org/create', data });

export const deleteOrg = (orgId: string) =>
  DELETE({ url: '/proApi/support/user/team/org/delete', data: { orgId } });

export const putMoveOrg = (data: MoveOrgBodyType) =>
  PUT({ url: '/proApi/support/user/team/org/move', data });

export const putUpdateOrg = (data: UpdateOrgBodyType) =>
  PUT({ url: '/proApi/support/user/team/org/update', data });

// org members
export const putUpdateOrgMembers = (data: UpdateOrgMembersBodyType) =>
  PUT({ url: '/proApi/support/user/team/org/updateMembers', data });

export const deleteOrgMember = (orgId: string, tmbId: string) =>
  DELETE({ url: '/proApi/support/user/team/org/deleteMember', data: { orgId, tmbId } });
