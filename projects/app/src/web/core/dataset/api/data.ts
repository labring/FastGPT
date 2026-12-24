import { GET, POST, PUT, DELETE } from '@/web/common/api/request';
import { normalizeListResponse } from '@/web/common/api/readBoundary';
import {
  normalizeDatasetDataIndexResponse,
  normalizeDatasetDataItem,
  normalizeDatasetDataListItem,
  normalizeQuoteDataResponse
} from '@/web/core/dataset/readBoundary';
import type { DatasetDataItemType } from '@fastgpt/global/core/dataset/type';
import type {
  GetDatasetDataListBody as GetDatasetDataListProps,
  GetDatasetDataListResponse as GetDatasetDataListRes,
  GetDatasetDataMediaTimelineBody,
  GetDatasetDataMediaTimelineResponse,
  GetQuoteDataBody as GetQuoteDataProps,
  GetQuoteDataResponse,
  InsertDataBody,
  InsertDataResponse,
  CreateDatasetDataIndexBody,
  DeleteDatasetDataIndexBody,
  DeleteDatasetDataIndexResponse,
  DatasetDataIndexResponse,
  UpdateDatasetDataIndexBody,
  UpdateDatasetDataBody,
  UpdateDatasetDataResponse
} from '@fastgpt/global/openapi/core/dataset/data/api';

export const getDatasetDataList = async (
  data: GetDatasetDataListProps,
  cancelToken?: AbortController
): Promise<GetDatasetDataListRes> =>
  normalizeListResponse(
    await POST<GetDatasetDataListRes>({
      config: { cancelToken },
      url: `/core/dataset/data/v2/list`,
      data
    }),
    normalizeDatasetDataListItem
  );

export const getDatasetCollectionMediaTimeline = (data: GetDatasetDataMediaTimelineBody) =>
  POST<GetDatasetDataMediaTimelineResponse>({ url: `/core/dataset/data/mediaTimeline`, data });

export type DatasetDataDetailType = DatasetDataItemType & {
  pageStart?: number | null;
  pageEnd?: number | null;
};

export const getDatasetDataItemById = async (id: string): Promise<DatasetDataDetailType> =>
  normalizeDatasetDataItem(
    await GET<DatasetDataDetailType>({ url: `/core/dataset/data/detail`, params: { id } })
  );

/**
 * insert one data to dataset (immediately insert)
 */
export const postInsertData2Dataset = (data: InsertDataBody) =>
  POST<InsertDataResponse>({ url: `/core/dataset/data/insertData`, data });

/**
 * update one datasetData by id
 */
export const putDatasetDataById = (data: UpdateDatasetDataBody) =>
  PUT<UpdateDatasetDataResponse>({ url: '/core/dataset/data/update', data });

export const createDatasetDataIndex = async (
  data: CreateDatasetDataIndexBody
): Promise<DatasetDataIndexResponse> =>
  normalizeDatasetDataIndexResponse(
    await POST<DatasetDataIndexResponse>({ url: '/core/dataset/data/index/create', data })
  );

export const updateDatasetDataIndex = async (
  data: UpdateDatasetDataIndexBody
): Promise<DatasetDataIndexResponse> =>
  normalizeDatasetDataIndexResponse(
    await POST<DatasetDataIndexResponse>({ url: '/core/dataset/data/index/update', data })
  );

/**
 * 删除一条知识库数据
 */
export const delOneDatasetDataById = (id: string) =>
  DELETE<string>({ url: `/core/dataset/data/delete`, data: { id } });

export const deleteDatasetDataIndex = (data: DeleteDatasetDataIndexBody) =>
  POST<DeleteDatasetDataIndexResponse>({ url: '/core/dataset/data/index/delete', data });

// Get quote data
export const getQuoteData = async (data: GetQuoteDataProps): Promise<GetQuoteDataResponse> =>
  normalizeQuoteDataResponse(
    await POST<GetQuoteDataResponse>({ url: `/core/dataset/data/getQuoteData`, data })
  );
