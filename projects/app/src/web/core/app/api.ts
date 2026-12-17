import { GET, POST, DELETE, PUT } from '@/web/common/api/request';
import { normalizeArrayResponse, normalizeListResponse } from '@/web/common/api/readBoundary';
import { normalizeFolderAccessModeItem } from '@/web/common/folder/readBoundary';
import { normalizeSourceMember } from '@/web/support/user/team/readBoundary';
import type { AppPermissionCheckType } from '@fastgpt/global/support/permission/app/controller.schema';
import type {
  BatchResourceActionResponse,
  BatchResourceDeleteBody,
  BatchResourceMoveBody
} from '@fastgpt/global/openapi/common/batch/api';

import type {
  CreateAppBodyType,
  CreateAppResponseType,
  DeleteAppQueryType,
  DeleteAppResponseType,
  GetAppBasicInfoBodyType,
  GetAppBasicInfoResponseType,
  GetAppDetailQueryType,
  GetAppDetailResponseType,
  ListAppBodyType,
  ListAppResponseType,
  ListAppV2BodyType,
  ListAppV2ResponseType,
  UpdateAppQueryType,
  UpdateAppBodyType,
  UpdateAppResponseType
} from '@fastgpt/global/openapi/core/app/common/api';
import type {
  GetAppPermissionQueryType,
  ChangeAppOwnerBodyType,
  ChangeAppOwnerResponseType,
  ResumeInheritPermissionQueryType,
  ResumeInheritPermissionResponseType
} from '@fastgpt/global/openapi/core/app/permission/api';

/**
 * 获取应用列表
 * @deprecated 使用 getMyAppsV2，并按分页协议获取列表。
 */
export const getMyApps = async (data?: ListAppBodyType): Promise<ListAppResponseType> =>
  normalizeArrayResponse(
    await POST<ListAppResponseType>({
      url: '/core/app/list',
      data,
      config: {
        maxQuantity: 1
      }
    }),
    (item) => {
      const normalizedItem = normalizeFolderAccessModeItem(item, 'app list item');
      return {
        ...normalizedItem,
        ...(normalizedItem.sourceMember !== undefined
          ? {
              sourceMember: normalizeSourceMember(normalizedItem.sourceMember, 'app sourceMember')
            }
          : {})
      };
    }
  );

export const getMyAppsV2 = async (
  data?: ListAppV2BodyType,
  cancelToken?: AbortController
): Promise<ListAppV2ResponseType> =>
  normalizeListResponse(
    await POST<ListAppV2ResponseType>({
      url: '/core/app/listV2',
      data,
      config: {
        maxQuantity: 1,
        cancelToken
      }
    }),
    (item) => {
      const normalizedItem = normalizeFolderAccessModeItem(item, 'app list item');
      return {
        ...normalizedItem,
        ...(normalizedItem.sourceMember !== undefined
          ? {
              sourceMember: normalizeSourceMember(normalizedItem.sourceMember, 'app sourceMember')
            }
          : {})
      };
    }
  );

/**
 * 获取当前筛选条件下的全部应用，供需要跨页遍历资源的选择器使用。
 * @deprecated 使用 getMyAppsV2，并按需加载后续页。
 */
export const getAllApps = (data?: ListAppBodyType) => getMyApps(data);

/**
 * 创建一个应用
 */
export const postCreateApp = (data: CreateAppBodyType) =>
  POST<CreateAppResponseType>({ url: '/core/app/create', data });

/**
 * 根据 ID 删除应用
 */
export const delAppById = (id: DeleteAppQueryType['appId']) =>
  DELETE<DeleteAppResponseType>({ url: `/core/app/del?appId=${id}` });

/**
 * 根据 ID 获取应用
 */
export const getAppDetailById = (
  appId: GetAppDetailQueryType['appId'],
  version?: GetAppDetailQueryType['version']
) => GET<GetAppDetailResponseType>({ url: '/core/app/detail', params: { appId, version } });

/**
 * 根据 ID 更新应用
 */
export const putAppById = (id: UpdateAppQueryType['appId'], data: UpdateAppBodyType) =>
  PUT<UpdateAppResponseType>({ url: `/core/app/update?appId=${id}`, data });

export const batchMoveApps = (data: BatchResourceMoveBody) =>
  POST<BatchResourceActionResponse>({ url: '/core/app/batch/move', data });

export const batchDeleteApps = (data: BatchResourceDeleteBody) =>
  POST<BatchResourceActionResponse>({ url: '/core/app/batch/delete', data });

export const getAppPermission = (appId: GetAppPermissionQueryType['appId']) =>
  GET<AppPermissionCheckType>({ url: `/core/app/getPermission?appId=${appId}` });

/**
 * Get app basic info by ids
 */
export const getAppBasicInfoByIds = (ids: GetAppBasicInfoBodyType['ids']) =>
  POST<GetAppBasicInfoResponseType>({ url: `/core/app/getBasicInfo`, data: { ids } });

export const resumeInheritPer = (appId: ResumeInheritPermissionQueryType['appId']) =>
  PUT<ResumeInheritPermissionResponseType>({
    url: `/core/app/resumeInheritPermission?appId=${appId}`
  }).then(() => undefined);

export const changeOwner = (data: ChangeAppOwnerBodyType) =>
  POST<ChangeAppOwnerResponseType>({ url: `/proApi/core/app/changeOwner`, data });
