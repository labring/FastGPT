import { GET, POST } from '@/web/common/api/request';
import { normalizeArrayResponse } from '@/web/common/api/readBoundary';
import {
  normalizeApiDatasetSyncState,
  normalizeApiFileItem
} from '@/web/core/dataset/readBoundary';
import type {
  GetApiDatasetCatalogBody,
  GetApiDatasetCatalogResponse,
  GetApiDatasetFileListBody,
  GetApiDatasetFileListExistIdQuery,
  GetApiDatasetFileListExistIdResponse,
  GetApiDatasetFileListResponse,
  GetApiDatasetPathNamesBody,
  GetApiDatasetPathNamesResponse,
  GetApiDatasetSyncStateQuery,
  GetApiDatasetSyncStateResponse
} from '@fastgpt/global/openapi/core/dataset/apiDataset/api';

export const getApiDatasetFileList = async (
  data: GetApiDatasetFileListBody
): Promise<GetApiDatasetFileListResponse> =>
  normalizeArrayResponse(
    await POST<GetApiDatasetFileListResponse>({ url: '/core/dataset/apiDataset/list', data }),
    normalizeApiFileItem
  );

export const getApiDatasetFileListExistId = (data: GetApiDatasetFileListExistIdQuery) =>
  GET<GetApiDatasetFileListExistIdResponse>({
    url: '/core/dataset/apiDataset/listExistId',
    params: data
  });

export const getApiDatasetSyncState = async (
  data: GetApiDatasetSyncStateQuery
): Promise<GetApiDatasetSyncStateResponse> =>
  normalizeApiDatasetSyncState(
    await GET<GetApiDatasetSyncStateResponse>({
      url: '/core/dataset/apiDataset/syncState',
      params: data
    })
  );

export const getApiDatasetCatalog = async (
  data: GetApiDatasetCatalogBody
): Promise<GetApiDatasetCatalogResponse> =>
  normalizeArrayResponse(
    await POST<GetApiDatasetCatalogResponse>({
      url: '/core/dataset/apiDataset/getCatalog',
      data
    }),
    normalizeApiFileItem
  );

export const getApiDatasetPaths = (data: GetApiDatasetPathNamesBody) =>
  POST<GetApiDatasetPathNamesResponse>({ url: '/core/dataset/apiDataset/getPathNames', data });
