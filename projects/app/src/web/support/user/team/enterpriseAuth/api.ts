import { GET, POST } from '@/web/common/api/request';
import type {
  GetEnterpriseAuthBanksResponseType,
  GetEnterpriseAuthCurrentTaskDetailResponseType,
  GetEnterpriseAuthStatusResponseType,
  StartEnterpriseAuthBodyType,
  StartEnterpriseAuthResponseType,
  VerifyEnterpriseAuthAmountBodyType,
  VerifyEnterpriseAuthAmountResponseType
} from '@fastgpt/global/openapi/support/user/team/enterpriseAuth/api';

const baseUrl = '/proApi/support/user/team/enterpriseAuth';

export const getEnterpriseAuthStatus = () =>
  GET<GetEnterpriseAuthStatusResponseType>({ url: `${baseUrl}/status` });

export const getEnterpriseAuthCurrentTaskDetail = () =>
  GET<GetEnterpriseAuthCurrentTaskDetailResponseType>({ url: `${baseUrl}/currentTaskDetail` });

export const getEnterpriseAuthBanks = () =>
  GET<GetEnterpriseAuthBanksResponseType>({ url: `${baseUrl}/banks` });

export const startEnterpriseAuth = (data: StartEnterpriseAuthBodyType) =>
  POST<StartEnterpriseAuthResponseType>({ url: `${baseUrl}/start`, data });

export const verifyEnterpriseAuthAmount = (data: VerifyEnterpriseAuthAmountBodyType) =>
  POST<VerifyEnterpriseAuthAmountResponseType>({ url: `${baseUrl}/verifyAmount`, data });

export const resetEnterpriseAuthTask = () => POST({ url: `${baseUrl}/reset` });
