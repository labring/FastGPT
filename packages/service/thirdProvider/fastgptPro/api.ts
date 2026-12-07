import type { AxiosRequestConfig, Method } from 'axios';
import {
  AdminDatasetTrainingEnhanceResponseSchema,
  type AdminDatasetTrainingEnhanceBody,
  type AdminLlmParagraphBody,
  type AdminLlmParagraphResponse
} from '@fastgpt/global/openapi/admin/dataset/training/api';
import type {
  ConcatUsageProps,
  CreateUsageProps,
  PushUsageItemsProps
} from '@fastgpt/global/support/wallet/usage/api';
import type { SendInform2UserProps } from '@fastgpt/global/support/user/inform/type';
import { POST, plusRequest } from './plusRequest';
import type { ProHealthResponse } from '@fastgpt/global/openapi/common/system/api';

export type FastGPTProOutLinkRequest = {
  token: string;
  method?: string;
  params?: AxiosRequestConfig['params'];
  data?: unknown;
  headers?: AxiosRequestConfig['headers'];
};

export type CreateParagraphTitleRequest = Omit<AdminLlmParagraphBody, 'modelId'> & {
  modelId?: string;
};

export const postCreateUsage = (data: CreateUsageProps) =>
  POST<string>({ url: '/support/wallet/usage/createUsage', data });

export const postConcatUsage = (data: ConcatUsageProps) =>
  POST({ url: '/support/wallet/usage/concatUsage', data });

export const postPushUsageItems = (data: PushUsageItemsProps) =>
  POST({ url: '/support/wallet/usage/pushUsageItems', data });

export const postHealth = (config?: { timeout?: number }) =>
  POST<ProHealthResponse>({ url: '/health', data: {}, config });

export const postSendInform = (data: SendInform2UserProps) =>
  POST({ url: '/support/user/inform/create', data });

export const postCreateParagraphTitle = (data: CreateParagraphTitleRequest) =>
  POST<AdminLlmParagraphResponse>({
    url: '/core/dataset/training/llmPargraph',
    data,
    config: {
      timeout: 600000
    }
  });

/** 计算当前文档分块的增强结果，服务异常与成功返回的 skipped 分开处理。 */
export const postDatasetTrainingEnhance = async (data: AdminDatasetTrainingEnhanceBody) =>
  AdminDatasetTrainingEnhanceResponseSchema.parse(
    await POST<unknown>({
      url: '/core/dataset/training/enhance',
      data,
      config: { timeout: 600000 }
    })
  );

const forwardOutLink = ({
  path,
  token,
  method,
  params,
  data,
  headers
}: FastGPTProOutLinkRequest & { path: string }) =>
  plusRequest({
    method: method as Method,
    url: `${path}/${token}`,
    params,
    data,
    headers
  });

export const forwardOffiaccount = (request: FastGPTProOutLinkRequest) =>
  forwardOutLink({ ...request, path: 'support/outLink/offiaccount' });

export const forwardWecom = (request: FastGPTProOutLinkRequest) =>
  forwardOutLink({ ...request, path: 'support/outLink/wecom' });

export const postForwardFeishu = ({ token, data, headers }: FastGPTProOutLinkRequest) =>
  POST({ url: `/support/outLink/feishu/${token}`, data: data as any, config: { headers } });

export const postForwardDingtalk = ({ token, data, headers }: FastGPTProOutLinkRequest) =>
  POST({ url: `/support/outLink/dingtalk/${token}`, data: data as any, config: { headers } });
