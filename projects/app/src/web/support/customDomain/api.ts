import {
  CustomDomainProviderReadSchema,
  CustomDomainStatusReadSchema,
  type CreateCustomDomainBody
} from '@fastgpt/global/support/customDomain/type';
import type { CustomDomainListResponseType } from '@fastgpt/global/openapi/support/customDomain/api';
import { DELETE, GET, POST } from '@/web/common/api/request';
import { normalizeArrayResponse } from '@/web/common/api/readBoundary';

/** 获取自定义域名列表，并在 HTTP 读边界归一化跨版本状态与提供商。 */
export const listCustomDomain = async (): Promise<CustomDomainListResponseType> => {
  const list = await GET<CustomDomainListResponseType>({
    url: '/proApi/support/customDomain/list'
  });
  return normalizeArrayResponse(list, (item) => ({
    ...item,
    status: CustomDomainStatusReadSchema.parse(item.status),
    provider: CustomDomainProviderReadSchema.parse(item.provider)
  }));
};

export const checkCustomDomainDNSResolve = (props: { domain: string; cnameDomain: string }) =>
  POST<{ success: boolean; message: string }>({
    url: '/proApi/support/customDomain/checkDNSResolve',
    data: props
  });

export const deleteCustomDomain = (domain: string) =>
  DELETE<{ success: boolean; message: string }>({
    url: '/proApi/support/customDomain/delete',
    data: {
      domain
    }
  });

export const createCustomDomain = (props: CreateCustomDomainBody) =>
  POST<{ success: boolean; message: string }>({
    url: '/proApi/support/customDomain/create',
    data: props
  });

export const activeCustomDomain = (domain: string) =>
  POST<{ success: boolean; message: string }>({
    url: '/proApi/support/customDomain/active',
    data: {
      domain
    }
  });

// TODO: verify files

export const updateCustomDomainVerifyFile = (props: {
  domain: string;
  path: string;
  content: string;
}) =>
  POST<{ success: boolean; message: string }>({
    url: '/proApi/support/customDomain/updateVerifyFile',
    data: props
  });
