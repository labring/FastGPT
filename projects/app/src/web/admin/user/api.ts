import { POST } from '@/web/admin/common/request';
import type {
  AddUserBodyType,
  GetUsersBodyType,
  GetUsersResponseType
} from '@fastgpt/global/openapi/admin/user/api';

export type AdminAddUserData = AddUserBodyType;

export type AdminUpdateUserData = {
  _id: string;
  username?: string;
  password?: string;
  status?: string;
};

export type AdminDeleteUserData = {
  username: string;
};

export const getUsers = (data: GetUsersBodyType) =>
  POST<GetUsersResponseType>({
    url: '/proApi/admin/user/getUsers',
    data,
    config: { maxQuantity: 1 }
  });

export const addUser = (data: AdminAddUserData) =>
  POST({ url: '/proApi/admin/user/addUser', data });

export const updateUser = (data: AdminUpdateUserData) =>
  POST({ url: '/proApi/admin/user/updateUser', data });

export const deleteUser = (data: AdminDeleteUserData) =>
  POST({ url: '/proApi/admin/user/delete', data });
