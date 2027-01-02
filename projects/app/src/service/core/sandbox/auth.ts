import {
  assertApiKeyAppChatOwnership,
  assertTestChatWriteAccess,
  authChatTargetCrud,
  isTestChatRecord
} from '@fastgpt/service/core/chat/auth';
import { AuthUserTypeEnum, ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import type { ApiRequestProps } from '@fastgpt/next/type';
import type { ChatAuthProxy, OutLinkChatAuthProps } from '@fastgpt/global/support/permission/chat';
import { getAgentSandboxProxyConfig } from '@fastgpt/service/core/ai/sandbox/config';
import { timingSafeEqual } from 'crypto';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { EDIT_DEBUG_SANDBOX_CHAT_ID } from '@fastgpt/service/core/ai/skill/edit/config';
import type { ChatInitDetailDTO } from '@fastgpt/dal/db/repos/chat/repo.type';

export type AuthSandboxSessionParams = {
  req: ApiRequestProps;
  sourceType: ChatSourceTypeEnum;
  sourceId?: string;
  chatId: string;
  customUid?: string;
  authProxy?: ChatAuthProxy;
  outLinkAuthData?: OutLinkChatAuthProps;
  per?: number;
  exportDirectory?: boolean;
  verifiedShare?: { shareId: string; uid: string };
  /** 仅 `checkExist` 等创建前探活接口传 true；App 沙盒操作接口默认要求父会话已存在。 */
  allowMissingChat?: boolean;
};

export type SandboxSessionAuthResult = {
  uid?: string;
  tmbId?: string;
  shareId?: string;
  /** 仅 `exportDirectory` 外链分支返回已校验原始外链 `uid`，严禁与隔离后的 `sandboxUserId` (`uid`) 混用。 */
  shareUid?: string;
  teamId: string;
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chat?: ChatInitDetailDTO;
};

/**
 * 统一沙盒 API 会话访问控制鉴权。
 * API 边界已将 appId/skillId 转成 sourceType/sourceId；这里按标准 chat source
 * 分发到对应权限体系。Workflow Builder 复用 App 写权限，但保留独立聊天和 Sandbox 身份。
 */
export async function authSandboxSession({
  req,
  sourceType,
  sourceId,
  chatId,
  customUid,
  authProxy,
  outLinkAuthData,
  exportDirectory,
  verifiedShare,
  per = ReadPermissionVal,
  allowMissingChat
}: AuthSandboxSessionParams): Promise<SandboxSessionAuthResult> {
  if (sourceType === ChatSourceTypeEnum.skillEdit && chatId !== EDIT_DEBUG_SANDBOX_CHAT_ID) {
    throw new Error('Skill edit sandbox only supports edit-debug chat');
  }

  // App 沙盒接口默认要求父会话已存在（仅 checkExist 显式传 true）；skillEdit 固定使用 edit-debug 虚拟会话。
  const authResult = await authChatTargetCrud(
    {
      allowMissingChat: allowMissingChat ?? sourceType !== ChatSourceTypeEnum.app,
      resolveSandboxUserId: true,
      req,
      authToken: true,
      authApiKey: true,
      sourceType,
      sourceId,
      chatId,
      customUid,
      authProxy,
      outLinkAuthData,
      per
    },
    ...(exportDirectory ? [{ verifiedShare }] : [])
  );
  const isOutLink = authResult.authType === AuthUserTypeEnum.outLink;
  // authChatTargetCrud 的外链分支不校验 per；普通 App 非读操作与目录导出缺失会话在此拒绝外链。
  if (
    isOutLink &&
    ((exportDirectory && !authResult.chat) ||
      (sourceType === ChatSourceTypeEnum.app && per !== ReadPermissionVal))
  )
    throw AppErrEnum.unAuthApp;

  if (sourceType === ChatSourceTypeEnum.app && authResult.chat) {
    // 未发布调试会话（chatTest）无论读写均仅限直连登录态且具备应用写权限的成员，与 chatTest/resume/completions 对齐。
    assertTestChatWriteAccess({
      isTestChat: isTestChatRecord(authResult.chat),
      authType: authResult.authType,
      isProxy: authResult.isProxy,
      canWrite: authResult.canWrite
    });
    if (!isOutLink) {
      const isReadOnlyLogAuditor =
        per === ReadPermissionVal &&
        authResult.authType === AuthUserTypeEnum.token &&
        !authResult.isProxy &&
        Boolean(authResult.hasReadChatLogPer);
      assertApiKeyAppChatOwnership({
        chat: authResult.chat,
        appId: authResult.sourceId,
        authType: authResult.authType,
        apiKeyType: authResult.apiKeyType,
        tmbId: authResult.tmbId,
        customUid,
        isRoot: authResult.isRoot,
        isProxy: authResult.isProxy,
        enforceMemberCallers: !isReadOnlyLogAuditor
      });
    }
  }

  return {
    ...(exportDirectory
      ? {
          tmbId: authResult.tmbId,
          shareId: authResult.publishSource?.id,
          ...(isOutLink ? { shareUid: authResult.uid } : {})
        }
      : {}),
    uid: authResult.sandboxUserId,
    teamId: authResult.teamId,
    sourceType: authResult.sourceType,
    sourceId: authResult.sourceId,
    chat: authResult.chat
  };
}

export const AGENT_SANDBOX_PROXY_HEADER = 'x-proxy-token';

/**
 * 校验 agent-sandbox-proxy 调用主站内部 API 的共享密钥。
 * 这层只服务 proxy 到 Next API 的反向通道，浏览器侧访问仍走 ticket 鉴权。
 */
export function authAgentSandboxProxy(req: ApiRequestProps): string {
  const { secret } = getAgentSandboxProxyConfig();
  if (!secret) {
    throw new Error('Agent Sandbox proxy secret is not configured');
  }

  const proxyToken = req.headers[AGENT_SANDBOX_PROXY_HEADER];
  if (typeof proxyToken !== 'string') {
    throw new Error(ERROR_ENUM.unAuthorization);
  }

  const expected = Buffer.from(secret);
  const actual = Buffer.from(proxyToken);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new Error(ERROR_ENUM.unAuthorization);
  }

  return secret;
}
