import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import { AuthUserTypeEnum, ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import type { ApiRequestProps } from '@fastgpt/next/type';
import type { ChatAuthProxy, OutLinkChatAuthProps } from '@fastgpt/global/support/permission/chat';
import { getAgentSandboxProxyConfig } from '@fastgpt/service/core/ai/sandbox/config';
import { timingSafeEqual } from 'crypto';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { ChatSourceEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { getChatPublishSourceType } from '@fastgpt/global/common/chat/publishSource';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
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
  /** 仅 `checkExist` 等创建前探活接口传 true；App 沙盒操作接口默认要求父会话已存在。 */
  allowMissingChat?: boolean;
};

export type SandboxSessionAuthResult = {
  uid?: string;
  teamId: string;
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chat?: ChatInitDetailDTO;
};

/**
 * 统一沙盒 API 会话访问控制鉴权。
 * API 边界已将 appId/skillId 转成 sourceType/sourceId；这里按标准 chat source
 * 分发到对应权限体系，并输出经命名空间隔离的 `uid`（`sandboxUserId`）。
 */
export async function authSandboxSession({
  req,
  sourceType,
  sourceId,
  chatId,
  customUid,
  authProxy,
  outLinkAuthData,
  per = ReadPermissionVal,
  allowMissingChat
}: AuthSandboxSessionParams): Promise<SandboxSessionAuthResult> {
  if (sourceType === ChatSourceTypeEnum.skillEdit && chatId !== EDIT_DEBUG_SANDBOX_CHAT_ID) {
    throw new Error('Skill edit sandbox only supports edit-debug chat');
  }

  // App 沙盒接口默认要求会话已落库（仅 checkExist 显式传 true）；skillEdit 固定使用 edit-debug 虚拟会话。
  const resolvedAllowMissingChat = allowMissingChat ?? sourceType !== ChatSourceTypeEnum.app;

  const authResult = await authChatTargetCrud({
    allowMissingChat: resolvedAllowMissingChat,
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
  });

  // App 沙盒边界：单应用 Key 与 customUid 调用只能访问匹配的 API 来源会话，
  // 禁止借已有 online/share 会话 ID 跨身份访问其他主体的沙盒或跨 Key 混用。
  // （显式 customUid 与 chat.outLinkUid 的匹配已由前置 assertChatAccess 统一拦截）
  if (sourceType === ChatSourceTypeEnum.app && authResult.chat) {
    const chatSource = getChatPublishSourceType(authResult.chat);
    if (authResult.apiKeyType === ApiKeyTypeEnum.app) {
      if (chatSource !== ChatSourceEnum.api) {
        throw ChatErrEnum.unAuthChat;
      }
      const effectiveCustomUid = customUid || authResult.chat.outLinkUid || undefined;
      if (
        !effectiveCustomUid &&
        authResult.chat.publishSource?.id &&
        authResult.apiKeyId &&
        String(authResult.chat.publishSource.id) !== String(authResult.apiKeyId)
      ) {
        throw ChatErrEnum.unAuthChat;
      }
    } else if (customUid !== undefined) {
      if (chatSource !== ChatSourceEnum.api) {
        throw ChatErrEnum.unAuthChat;
      }
      if (
        authResult.chat.publishSource?.id &&
        authResult.apiKeyId &&
        String(authResult.chat.publishSource.id) !== String(authResult.apiKeyId)
      ) {
        throw ChatErrEnum.unAuthChat;
      }
    }
  }

  // 外链会话始终只读，禁止通过写操作接口提权；其余鉴权模式已由 authChatTargetCrud 按 per 校验。
  if (
    sourceType === ChatSourceTypeEnum.app &&
    per !== ReadPermissionVal &&
    authResult.authType === AuthUserTypeEnum.outLink
  ) {
    throw AppErrEnum.unAuthApp;
  }

  return {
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
