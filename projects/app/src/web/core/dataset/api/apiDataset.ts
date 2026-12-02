import { GET, POST } from '@/web/common/api/request';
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

export const getApiDatasetFileList = (data: GetApiDatasetFileListBody) =>
  POST<GetApiDatasetFileListResponse>({ url: '/core/dataset/apiDataset/list', data });

export const getApiDatasetFileListExistId = (data: GetApiDatasetFileListExistIdQuery) =>
  GET<GetApiDatasetFileListExistIdResponse>({
    url: '/core/dataset/apiDataset/listExistId',
    params: data
  });

export const getApiDatasetSyncState = (data: GetApiDatasetSyncStateQuery) =>
  GET<GetApiDatasetSyncStateResponse>({ url: '/core/dataset/apiDataset/syncState', params: data });

export const getApiDatasetCatalog = (data: GetApiDatasetCatalogBody) =>
  POST<GetApiDatasetCatalogResponse>({ url: '/core/dataset/apiDataset/getCatalog', data });

export const getApiDatasetPaths = (data: GetApiDatasetPathNamesBody) =>
  POST<GetApiDatasetPathNamesResponse>({ url: '/core/dataset/apiDataset/getPathNames', data });
