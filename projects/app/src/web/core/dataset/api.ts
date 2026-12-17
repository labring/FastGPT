import { GET, POST, PUT, DELETE } from '@/web/common/api/request';
import { normalizeArrayResponse, normalizeListResponse } from '@/web/common/api/readBoundary';
import { normalizeFolderAccessModeItem } from '@/web/common/folder/readBoundary';
import { normalizeSourceMember } from '@/web/support/user/team/readBoundary';
import type {
  GetPathProps,
  ParentTreePathItemType
} from '@fastgpt/global/common/parentFolder/type';
import type { DatasetItemType } from '@fastgpt/global/core/dataset/type';
import type {
  PostDatasetSyncParams,
  CreateDatasetBody,
  CreateDatasetWithFilesBody,
  CreateDatasetWithFilesResponse,
  GetDatasetListBody,
  GetDatasetListResponse,
  GetDatasetListV2Body,
  GetDatasetListV2Response,
  UpdateDatasetBody,
  CreateDatasetFolderBody,
  GetDatasetPermissionResponse,
  ChangeDatasetOwnerBody,
  EnableCollectionPermissionBody,
  EnableCollectionPermissionResponse,
  DisableCollectionPermissionBody,
  DisableCollectionPermissionResponse
} from '@fastgpt/global/openapi/core/dataset/api';
import type {
  BatchResourceActionResponse,
  BatchResourceDeleteBody,
  BatchResourceMoveBody
} from '@fastgpt/global/openapi/common/batch/api';

import type {
  SearchDatasetBody,
  SearchDatasetResponse
} from '@fastgpt/global/openapi/core/dataset/search/api';

/* ======================== dataset ======================= */
/** @deprecated 使用 getDatasetsV2，并按分页协议获取列表。 */
export const getDatasets = async (data: GetDatasetListBody): Promise<GetDatasetListResponse> =>
  normalizeArrayResponse(
    await POST<GetDatasetListResponse>({
      url: `/core/dataset/list`,
      data,
      config: { maxQuantity: 1 }
    }),
    (item) => {
      const normalizedItem = normalizeFolderAccessModeItem(item, 'dataset list item');
      return {
        ...normalizedItem,
        ...(normalizedItem.sourceMember !== undefined
          ? {
              sourceMember: normalizeSourceMember(
                normalizedItem.sourceMember,
                'dataset sourceMember'
              )
            }
          : {})
      };
    }
  );

export const getDatasetsV2 = async (
  data: GetDatasetListV2Body,
  cancelToken?: AbortController
): Promise<GetDatasetListV2Response> =>
  normalizeListResponse(
    await POST<GetDatasetListV2Response>({
      url: `/core/dataset/listV2`,
      data,
      config: {
        maxQuantity: 1,
        cancelToken
      }
    }),
    (item) => {
      const normalizedItem = normalizeFolderAccessModeItem(item, 'dataset list item');
      return {
        ...normalizedItem,
        ...(normalizedItem.sourceMember !== undefined
          ? {
              sourceMember: normalizeSourceMember(
                normalizedItem.sourceMember,
                'dataset sourceMember'
              )
            }
          : {})
      };
    }
  );

/**
 * 获取当前筛选条件下的全部知识库，供需要跨页遍历资源的选择器使用。
 * @deprecated 使用 getDatasetsV2，并按需加载后续页。
 */
export const getAllDatasets = (data: GetDatasetListBody = {}) => getDatasets(data);

export const getDatasetPaths = async (data: GetPathProps): Promise<ParentTreePathItemType[]> => {
  if (!data.sourceId) return [];
  return normalizeArrayResponse(
    await GET<ParentTreePathItemType[]>({ url: '/core/dataset/paths', params: data }),
    (item) => normalizeFolderAccessModeItem(item, 'dataset path item')
  );
};

export const getDatasetById = (id: string) =>
  GET<DatasetItemType>({ url: `/core/dataset/detail?id=${id}` });

export const postCreateDataset = (data: CreateDatasetBody) =>
  POST<string>({ url: `/core/dataset/create`, data });

export const postCreateDatasetWithFiles = (data: CreateDatasetWithFilesBody) =>
  POST<CreateDatasetWithFilesResponse>({ url: `/core/dataset/createWithFiles`, data });

export const putDatasetById = (data: UpdateDatasetBody) =>
  PUT<void>({ url: `/core/dataset/update`, data });

export const batchMoveDatasets = (data: BatchResourceMoveBody) =>
  POST<BatchResourceActionResponse>({ url: '/core/dataset/batch/move', data });

export const batchDeleteDatasets = (data: BatchResourceDeleteBody) =>
  POST<BatchResourceActionResponse>({ url: '/core/dataset/batch/delete', data });

export const delDatasetById = (id: string) => DELETE({ url: `/core/dataset/delete?id=${id}` });

export const postDatasetSync = (data: PostDatasetSyncParams) =>
  POST({
    url: `/proApi/core/dataset/datasetSync`,
    data,
    config: {
      timeout: 600000
    }
  });

export const postCreateDatasetFolder = (data: CreateDatasetFolderBody) =>
  POST<void>({ url: `/core/dataset/folder/create`, data });

export const getDatasetPermission = (id?: string) =>
  GET<GetDatasetPermissionResponse>({ url: `/core/dataset/getPermission`, params: { id } });

export const resumeInheritPer = (datasetId: string) =>
  PUT({ url: `/core/dataset/resumeInheritPermission`, data: { datasetId } });

export const postChangeOwner = (data: ChangeDatasetOwnerBody) =>
  POST({ url: `/proApi/core/dataset/changeOwner`, data });

/* =========== collection permission switch ============ */
/**
 * 开启知识库的数据集权限：服务端在同一请求内同步物化全部 collection 权限快照，
 * 物化成功后才置位开关，因此耗时较长且失败时开关保持关闭。
 */
export const postEnableCollectionPermission = (data: EnableCollectionPermissionBody) =>
  POST<EnableCollectionPermissionResponse>({
    url: `/core/dataset/enableCollectionPermission`,
    data,
    config: {
      timeout: 600000
    }
  });

/**
 * 关闭知识库的数据集权限：服务端会删除全部 collection 协作者配置并重置为继承态，
 * 属于不可回退的破坏性操作，调用方必须二次确认。
 */
export const postDisableCollectionPermission = (data: DisableCollectionPermissionBody) =>
  POST<DisableCollectionPermissionResponse>({
    url: `/core/dataset/disableCollectionPermission`,
    data,
    config: {
      timeout: 600000
    }
  });

/** 知识库页面使用统一搜索协议，旧搜索测试路由仅用于兼容已有调用。 */
export const postDatasetSearch = (data: SearchDatasetBody) =>
  POST<SearchDatasetResponse>({ url: '/core/dataset/search', data });
