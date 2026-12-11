import { POST } from '@/web/admin/common/request';
import { assertResponseObject, normalizeListResponse } from '@/web/common/api/readBoundary';
import { UserStatusReadSchema } from '@fastgpt/global/support/user/type';
import type {
  AddUserBodyType,
  GetUsersBodyType,
  GetUsersResponseType,
  UpdateUserBodyType
} from '@fastgpt/global/openapi/admin/user/api';

export type AdminAddUserData = AddUserBodyType;

export type AdminUpdateUserData = UpdateUserBodyType;

export type AdminDeleteUserData = {
  username: string;
};

export const getUsers = async (data: GetUsersBodyType): Promise<GetUsersResponseType> => {
  const response = await POST<GetUsersResponseType>({
    url: '/proApi/admin/user/getUsers',
    data,
    config: { maxQuantity: 1 }
  });
  return normalizeListResponse(response, (item) => ({
    ...assertResponseObject(item, 'admin user item'),
    status: UserStatusReadSchema.parse(item.status)
  }));
};

export const addUser = (data: AdminAddUserData) =>
  POST({ url: '/proApi/admin/user/addUser', data });

export const updateUser = (data: AdminUpdateUserData) =>
  POST({ url: '/proApi/admin/user/updateUser', data });

export const deleteUser = (data: AdminDeleteUserData) =>
  POST({ url: '/proApi/admin/user/delete', data });
