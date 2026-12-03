import { POST } from '@/web/common/api/request';
import type {
  GetSearchTestImagePreviewUrlsBody,
  GetSearchTestImagePreviewUrlsResponse,
  GetPreviewChunksBody,
  GetPreviewChunksResponse,
  GetRawTextPreviewChunksBody,
  GetRawTextPreviewChunksResponse,
  PresignDatasetFilePostUrlBody,
  PresignDatasetFilePostUrlResponse,
  PresignSearchTestImageBody,
  PresignSearchTestImageResponse
} from '@fastgpt/global/openapi/core/dataset/file/api';

export const getUploadDatasetFilePresignedUrl = (
  params: PresignDatasetFilePostUrlBody,
  config?: Parameters<typeof POST>[0]['config']
) =>
  POST<PresignDatasetFilePostUrlResponse>({
    url: '/core/dataset/file/presignDatasetFilePostUrl',
    data: params,
    config
  });

export const getPreviewChunks = (data: GetPreviewChunksBody) =>
  POST<GetPreviewChunksResponse>({
    url: '/core/dataset/file/getPreviewChunks',
    data,
    config: {
      maxQuantity: 1,
      timeout: 600000
    }
  });

export const getRawTextPreviewChunks = (data: GetRawTextPreviewChunksBody) =>
  POST<GetRawTextPreviewChunksResponse>({
    url: '/core/dataset/file/getRawTextPreviewChunks',
    data,
    config: {
      maxQuantity: 1,
      timeout: 600000
    }
  });

export const getUploadSearchTestImagePresignedUrl = (data: PresignSearchTestImageBody) =>
  POST<PresignSearchTestImageResponse>({ url: '/core/dataset/file/presignSearchTestImage', data });

export const postGetSearchTestImagePreviewUrls = (data: GetSearchTestImagePreviewUrlsBody) =>
  POST<GetSearchTestImagePreviewUrlsResponse>({
    url: '/core/dataset/file/getSearchTestImagePreviewUrls',
    data
  });
