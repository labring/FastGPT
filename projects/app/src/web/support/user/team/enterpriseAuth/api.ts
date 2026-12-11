import { GET, POST } from '@/web/common/api/request';
import { assertResponseObject } from '@/web/common/api/readBoundary';
import {
  TeamEnterpriseAuthStatusReadSchema,
  TeamEnterpriseAuthTaskStatusReadSchema
} from '@fastgpt/global/support/user/team/enterpriseAuth/constant';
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

const normalizeLightTask = <T extends { status: unknown }>(task: T) => ({
  ...assertResponseObject(task, 'enterprise auth currentTask'),
  status: TeamEnterpriseAuthTaskStatusReadSchema.parse(task.status)
});

/** 获取企业认证状态，并在读边界归一化跨版本认证状态与任务状态。 */
export const getEnterpriseAuthStatus = async (): Promise<GetEnterpriseAuthStatusResponseType> => {
  const response = assertResponseObject(
    await GET<GetEnterpriseAuthStatusResponseType>({ url: `${baseUrl}/status` }),
    'enterprise auth status'
  );
  return {
    ...response,
    ...(response.status !== undefined
      ? { status: TeamEnterpriseAuthStatusReadSchema.parse(response.status) }
      : {}),
    ...(response.currentTask !== undefined
      ? { currentTask: normalizeLightTask(response.currentTask) }
      : {})
  };
};

export const getEnterpriseAuthCurrentTaskDetail =
  async (): Promise<GetEnterpriseAuthCurrentTaskDetailResponseType> => {
    const response = assertResponseObject(
      await GET<GetEnterpriseAuthCurrentTaskDetailResponseType>({
        url: `${baseUrl}/currentTaskDetail`
      }),
      'enterprise auth task detail'
    );
    return {
      ...response,
      status: TeamEnterpriseAuthTaskStatusReadSchema.parse(response.status)
    };
  };

export const getEnterpriseAuthBanks = () =>
  GET<GetEnterpriseAuthBanksResponseType>({ url: `${baseUrl}/banks` });

export const startEnterpriseAuth = async (
  data: StartEnterpriseAuthBodyType
): Promise<StartEnterpriseAuthResponseType> => {
  const response = assertResponseObject(
    await POST<StartEnterpriseAuthResponseType>({ url: `${baseUrl}/start`, data }),
    'start enterprise auth'
  );
  return {
    ...response,
    status: TeamEnterpriseAuthStatusReadSchema.parse(response.status),
    ...(response.currentTask !== undefined
      ? { currentTask: normalizeLightTask(response.currentTask) }
      : {})
  };
};

export const verifyEnterpriseAuthAmount = async (
  data: VerifyEnterpriseAuthAmountBodyType
): Promise<VerifyEnterpriseAuthAmountResponseType> => {
  const response = assertResponseObject(
    await POST<VerifyEnterpriseAuthAmountResponseType>({ url: `${baseUrl}/verifyAmount`, data }),
    'verify enterprise auth amount'
  );
  return {
    ...response,
    status: TeamEnterpriseAuthStatusReadSchema.parse(response.status)
  };
};

export const resetEnterpriseAuthTask = () => POST({ url: `${baseUrl}/reset` });
