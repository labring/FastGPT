import { GET, POST, PUT, DELETE } from '@/web/common/api/request';
import { GetQuoteDataResponseSchema } from '@fastgpt/global/openapi/core/dataset/data/api';
import type { DatasetDataItemType } from '@fastgpt/global/core/dataset/type';
import type {
  GetDatasetDataListBody as GetDatasetDataListProps,
  GetDatasetDataListResponse as GetDatasetDataListRes,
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

export const getDatasetDataList = (data: GetDatasetDataListProps) =>
  POST<GetDatasetDataListRes>({ url: `/core/dataset/data/v2/list`, data });

export const getDatasetDataItemById = (id: string) =>
  GET<DatasetDataItemType>({ url: `/core/dataset/data/detail`, params: { id } });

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

export const createDatasetDataIndex = (data: CreateDatasetDataIndexBody) =>
  POST<DatasetDataIndexResponse>({ url: '/core/dataset/data/index/create', data });

export const updateDatasetDataIndex = (data: UpdateDatasetDataIndexBody) =>
  POST<DatasetDataIndexResponse>({ url: '/core/dataset/data/index/update', data });

/**
 * 删除一条知识库数据
 */
export const delOneDatasetDataById = (id: string) =>
  DELETE<string>({ url: `/core/dataset/data/delete`, data: { id } });

export const deleteDatasetDataIndex = (data: DeleteDatasetDataIndexBody) =>
  POST<DeleteDatasetDataIndexResponse>({ url: '/core/dataset/data/index/delete', data });

// Get quote data
export const getQuoteData = async (data: GetQuoteDataProps): Promise<GetQuoteDataResponse> =>
  GetQuoteDataResponseSchema.parse(
    await POST<GetQuoteDataResponse>({ url: `/core/dataset/data/getQuoteData`, data })
  );
