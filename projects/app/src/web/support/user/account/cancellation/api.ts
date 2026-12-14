import { DELETE, GET, POST } from '@/web/common/api/request';
import { assertResponseObject } from '@/web/common/api/readBoundary';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import { AccountCancellationUnavailableReasonReadSchema } from '@fastgpt/global/support/user/account/cancellation/type';
import { AccountExternalVerificationMethodReadSchema } from '@fastgpt/global/support/user/account/verification/type';
import type {
  AccountCancellationStatusResponse,
  CreateAccountCancellationVerificationBody,
  CreateAccountCancellationVerificationResponse,
  SubmitAccountCancellationBody,
  SubmitAccountCancellationResponse
} from '@fastgpt/global/openapi/support/user/account/cancellation/api';

/**
 * 查询商业版账号注销状态。社区版没有对应路由，在客户端边界直接返回不可申请状态，
 * 避免请求落到未配置的 proApi 代理并产生无意义报错。
 */
export const getAccountCancellationStatus =
  async (): Promise<AccountCancellationStatusResponse> => {
    if (!useSystemStore.getState().feConfigs.isPlus) {
      return {
        status: 'none',
        canRequestCancellation: false,
        maskedAccount: ''
      };
    }

    const response = assertResponseObject(
      await GET<AccountCancellationStatusResponse>({
        url: '/proApi/support/user/account/cancellation/status',
        params: {},
        config: { maxQuantity: 1 }
      }),
      'account cancellation status'
    );
    if (response.status !== 'none') {
      return response;
    }
    return {
      ...response,
      ...(response.verificationMethod !== undefined
        ? {
            verificationMethod: AccountExternalVerificationMethodReadSchema.parse(
              response.verificationMethod
            )
          }
        : {}),
      ...(response.unavailableReason !== undefined
        ? {
            unavailableReason: AccountCancellationUnavailableReasonReadSchema.parse(
              response.unavailableReason
            )
          }
        : {})
    };
  };

export const createAccountCancellationVerification = (
  body: CreateAccountCancellationVerificationBody
) =>
  POST<CreateAccountCancellationVerificationResponse>({
    url: '/proApi/support/user/account/cancellation/verification/create',
    data: body
  });

export const submitAccountCancellation = (body: SubmitAccountCancellationBody) =>
  POST<SubmitAccountCancellationResponse>({
    url: '/proApi/support/user/account/cancellation/submit',
    data: body
  });

export const cancelAccountCancellation = () =>
  DELETE({ url: '/proApi/support/user/account/cancellation/cancel' });
