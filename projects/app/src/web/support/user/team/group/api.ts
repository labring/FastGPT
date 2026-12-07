import { DELETE, POST, PUT } from '@/web/common/api/request';
import { type GetGroupListBody } from '@fastgpt/global/support/permission/memberGroup/api';
import type { MemberGroupListItemType } from '@fastgpt/global/support/permission/memberGroup/type';
import type {
  postCreateGroupData,
  putUpdateGroupData
} from '@fastgpt/global/support/user/team/group/api';

export const getGroupList = <T extends boolean>(data: GetGroupListBody) =>
  POST<MemberGroupListItemType<T>[]>({ url: '/proApi/support/user/team/group/list', data });
export const postCreateGroup = (data: postCreateGroupData) =>
  POST({ url: '/proApi/support/user/team/group/create', data });

export const deleteGroup = (groupId: string) =>
  DELETE({ url: '/proApi/support/user/team/group/delete', data: { groupId } });

export const putUpdateGroup = (data: putUpdateGroupData) =>
  PUT({ url: '/proApi/support/user/team/group/update', data });

export const putGroupChangeOwner = (groupId: string, tmbId: string) =>
  PUT({ url: `/proApi/support/user/team/group/changeOwner`, data: { groupId, tmbId } });
