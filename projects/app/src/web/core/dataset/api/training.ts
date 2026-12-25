import type { OffsetPaginationParams } from '@fastgpt/global/openapi/api';
import { GET, POST, PUT } from '@/web/common/api/request';
import { normalizeListResponse } from '@/web/common/api/readBoundary';
import {
  normalizeTrainingDataDetail,
  normalizeTrainingErrorGroup,
  normalizeTrainingErrorItem
} from '@/web/core/dataset/readBoundary';
import type {
  RebuildEmbeddingBody,
  GetDatasetTrainingQueueResponse,
  DeleteTrainingDataBody,
  UpdateTrainingDataBody,
  GetTrainingDataDetailBody,
  GetTrainingDataDetailResponse,
  GetTrainingErrorBody,
  GetTrainingErrorResponse,
  GetDatasetTrainingErrorBody,
  GetDatasetTrainingErrorResponse,
  HasDatasetTrainingErrorResponse
} from '@fastgpt/global/openapi/core/dataset/training/api';

export const postRebuildEmbedding = (data: RebuildEmbeddingBody) =>
  POST({ url: `/core/dataset/training/rebuildEmbedding`, data });

export const getDatasetTrainingQueue = (datasetId: string) =>
  GET<GetDatasetTrainingQueueResponse>({
    url: `/core/dataset/training/getDatasetTrainingQueue`,
    params: {
      datasetId
    }
  });

export const deleteTrainingData = (data: DeleteTrainingDataBody) =>
  POST({ url: `/core/dataset/training/deleteTrainingData`, data });

export const updateTrainingData = (data: UpdateTrainingDataBody) =>
  PUT({ url: `/core/dataset/training/updateTrainingData`, data });

export const getTrainingDataDetail = async (
  data: GetTrainingDataDetailBody
): Promise<GetTrainingDataDetailResponse> =>
  normalizeTrainingDataDetail(
    await POST<GetTrainingDataDetailResponse>({
      url: `/core/dataset/training/getTrainingDataDetail`,
      data
    })
  );

export const getTrainingError = async (
  data: GetTrainingErrorBody,
  cancelToken?: AbortController
): Promise<GetTrainingErrorResponse> =>
  normalizeListResponse(
    await POST<GetTrainingErrorResponse>({
      url: `/core/dataset/training/getTrainingError`,
      config: { cancelToken },
      data
    }),
    normalizeTrainingErrorItem
  );

export const getDatasetTrainingError = async (
  data: GetDatasetTrainingErrorBody,
  cancelToken?: AbortController
): Promise<GetDatasetTrainingErrorResponse> =>
  normalizeListResponse(
    await POST<GetDatasetTrainingErrorResponse>({
      url: `/core/dataset/training/getDatasetTrainingError`,
      config: { cancelToken },
      data
    }),
    normalizeTrainingErrorGroup
  );

// 组内分页以当前集合的异常记录数为总数，外层 total 只统计集合数。
export const getDatasetTrainingErrorItems = async (
  {
    datasetId,
    collectionId,
    offset,
    pageSize
  }: { datasetId: string; collectionId: string } & OffsetPaginationParams,
  cancelToken?: AbortController
) => {
  const {
    list: [group]
  } = await getDatasetTrainingError(
    {
      datasetId,
      collectionId,
      offset: 0,
      pageSize: 1,
      itemPagination: { offset, pageSize }
    },
    cancelToken
  );
  return {
    list: group?.items ?? [],
    total: group?.errorCount ?? 0,
    hasMore: group?.hasMoreItems ?? false
  };
};

export const hasDatasetTrainingError = (datasetId: string) =>
  GET<HasDatasetTrainingErrorResponse>({
    url: `/core/dataset/training/hasDatasetTrainingError`,
    params: {
      datasetId
    }
  });
