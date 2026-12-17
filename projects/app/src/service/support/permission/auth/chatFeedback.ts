import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import type { ChatAuthProxy, OutLinkChatAuthProps } from '@fastgpt/global/support/permission/chat';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import type { AuthModeType } from '@fastgpt/service/support/permission/type';

/**
 * 校验应用反馈管理接口权限：
 * - 一律拒绝外链（`outLinkAuthData`）及非 `app` 来源会话；
 * - 允许绑定该应用的单应用 API Key（`ApiKeyTypeEnum.app`），与日志查询和会话批量删除保持一致；
 * - 登录成员及个人 API Key（含代理成员）要求具备应用日志查看权限（`AppReadChatLogPerVal`），
 *   或仅在允许工作流测试标注时具备写权限（`canWrite`，且受 `authChatTargetCrud` 的本人会话范围约束）。
 */
export const authChatFeedbackManage = async ({
  req,
  sourceType,
  sourceId,
  chatId,
  customUid,
  authProxy,
  outLinkAuthData,
  allowWrite = false
}: {
  req: AuthModeType['req'];
  sourceType: ChatSourceTypeEnum;
  sourceId?: string;
  chatId?: string;
  customUid?: string;
  authProxy?: ChatAuthProxy;
  outLinkAuthData?: OutLinkChatAuthProps;
  allowWrite?: boolean;
}) => {
  if (outLinkAuthData || sourceType !== ChatSourceTypeEnum.app) {
    return Promise.reject(ChatErrEnum.unAuthChat);
  }

  const authRes = await authChatTargetCrud({
    customUid,
    authProxy,
    req,
    authToken: true,
    authApiKey: true,
    authAppApiKey: true,
    sourceType,
    sourceId,
    chatId
  });

  const hasReadChatLogPer = Boolean(authRes.app?.permission?.hasReadChatLogPer);
  const isAppApiKey = authRes.apiKeyType === ApiKeyTypeEnum.app;
  const isAuthorized =
    authRes.authType !== AuthUserTypeEnum.outLink &&
    (isAppApiKey || hasReadChatLogPer || (allowWrite && authRes.canWrite));

  if (!isAuthorized) {
    return Promise.reject(ChatErrEnum.unAuthChat);
  }

  return authRes;
};
