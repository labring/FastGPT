import { POST } from '@/web/common/api/request';
import { assertResponseObject } from '@/web/common/api/readBoundary';
import {
  InferUrlFileTypeReadSchema,
  type InferUrlFileTypeBody,
  type InferUrlFileTypeResponse
} from '@fastgpt/global/openapi/common/file/api';
import type {
  PresignChatFileGetUrlParams,
  PresignChatFilePostUrlParams,
  PresignDraftChatFilePostUrlParams
} from '@fastgpt/global/openapi/core/chat/file/api';
import type {
  CreatePostPresignedUrlResponseType,
  PresignFileUploadParams
} from '@fastgpt/global/common/file/s3/type';

export const getUploadAvatarPresignedUrl = (
  params: PresignFileUploadParams & {
    autoExpired?: boolean;
  }
) => {
  return POST<CreatePostPresignedUrlResponseType>({
    url: '/common/file/presignAvatarPostUrl',
    data: params
  });
};

export const getUploadChatFilePresignedUrl = (
  params: PresignChatFilePostUrlParams,
  config?: Parameters<typeof POST>[0]['config']
) => {
  return POST<CreatePostPresignedUrlResponseType>({
    url: '/core/chat/file/presignChatFilePostUrl',
    data: params,
    config
  });
};

export const getUploadDraftChatFilePresignedUrl = (
  params: PresignDraftChatFilePostUrlParams,
  config?: Parameters<typeof POST>[0]['config']
) => {
  return POST<CreatePostPresignedUrlResponseType>({
    url: '/core/chat/file/presignDraftChatFilePostUrl',
    data: params,
    config
  });
};

export const getPresignedChatFileGetUrl = (params: PresignChatFileGetUrlParams) => {
  return POST<string>({ url: '/core/chat/file/presignChatFileGetUrl', data: params });
};

export const getUploadTempFilePresignedUrl = (
  params: PresignFileUploadParams,
  config?: Parameters<typeof POST>[0]['config']
) => {
  return POST<CreatePostPresignedUrlResponseType>({
    url: '/common/file/presignTempFilePostUrl',
    data: params,
    config
  });
};

export const inferUrlFileType = async (
  params: InferUrlFileTypeBody,
  config?: Parameters<typeof POST>[0]['config']
): Promise<InferUrlFileTypeResponse> => {
  const response = assertResponseObject(
    await POST<InferUrlFileTypeResponse>({
      url: '/common/file/inferUrlFileType',
      data: params,
      config
    }),
    'inferUrlFileType'
  );
  return {
    ...response,
    type: InferUrlFileTypeReadSchema.parse(response.type)
  };
};
