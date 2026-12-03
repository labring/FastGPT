import { GET, POST, PUT } from '@/web/common/api/request';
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

export const getTrainingDataDetail = (data: GetTrainingDataDetailBody) =>
  POST<GetTrainingDataDetailResponse>({
    url: `/core/dataset/training/getTrainingDataDetail`,
    data
  });

export const getTrainingError = (data: GetTrainingErrorBody) =>
  POST<GetTrainingErrorResponse>({ url: `/core/dataset/training/getTrainingError`, data });

export const getDatasetTrainingError = (data: GetDatasetTrainingErrorBody) =>
  POST<GetDatasetTrainingErrorResponse>({
    url: `/core/dataset/training/getDatasetTrainingError`,
    data
  });

export const hasDatasetTrainingError = (datasetId: string) =>
  GET<HasDatasetTrainingErrorResponse>({
    url: `/core/dataset/training/hasDatasetTrainingError`,
    params: {
      datasetId
    }
  });
