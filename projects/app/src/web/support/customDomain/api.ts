import type {
  CreateCustomDomainBody,
  CustomDomainType
} from '@fastgpt/global/support/customDomain/type';
import { DELETE, GET, POST } from '@/web/common/api/request';

export const listCustomDomain = () =>
  GET<CustomDomainType[]>({ url: '/proApi/support/customDomain/list' });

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
