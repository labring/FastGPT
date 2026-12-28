import { authChatTargetCrud } from '@fastgpt/service/core/chat/auth';
import {
  AuthUserTypeEnum,
  ReadPermissionVal,
  WritePermissionVal
} from '@fastgpt/global/support/permission/constant';
import type { ApiRequestProps } from '@fastgpt/next/type';
import type { ChatAuthProxy, OutLinkChatAuthProps } from '@fastgpt/global/support/permission/chat';
import { getAgentSandboxProxyConfig } from '@fastgpt/service/core/ai/sandbox/config';
import { timingSafeEqual } from 'crypto';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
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
  exportDirectory?: boolean;
  verifiedShare?: { shareId: string; uid: string };
};

export type SandboxSessionAuthResult = {
  uid?: string;
  tmbId?: string;
  shareId?: string;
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
  per = ReadPermissionVal
}: AuthSandboxSessionParams): Promise<SandboxSessionAuthResult> {
  if (sourceType === ChatSourceTypeEnum.skillEdit && chatId !== EDIT_DEBUG_SANDBOX_CHAT_ID) {
    throw new Error('Skill edit sandbox only supports edit-debug chat');
  }

  // 普通 App 沙盒文件写操作区分于通用应用编辑权限：先在会话鉴权阶段按读权限解析可信凭据与绑定应用，
  // 再按实际凭据类型放行单应用 API Key 的绑定会话沙盒写，其余凭据继续严格校验应用权限，外链始终只读。
  const isAppSandboxFileWrite = sourceType === ChatSourceTypeEnum.app && per === WritePermissionVal;
  const authResult = await authChatTargetCrud(
    {
      allowMissingChat: true,
      req,
      authToken: true,
      authApiKey: true,
      sourceType,
      sourceId,
      chatId,
      customUid,
      authProxy,
      outLinkAuthData,
      per: isAppSandboxFileWrite && !authProxy ? ReadPermissionVal : per
    },
    ...(exportDirectory ? [{ verifiedShare }] : [])
  );
  if (
    exportDirectory &&
    authResult.authType === AuthUserTypeEnum.outLink &&
    (!authResult.chat || !authResult.canDownloadSource)
  )
    throw AppErrEnum.unAuthApp;

  if (
    sourceType === ChatSourceTypeEnum.app &&
    per !== ReadPermissionVal &&
    !authResult.isProxy &&
    !(per === WritePermissionVal && authResult.apiKeyType === ApiKeyTypeEnum.app) &&
    (authResult.authType === AuthUserTypeEnum.outLink || !authResult.canWrite)
  ) {
    throw AppErrEnum.unAuthApp;
  }

  return {
    ...(exportDirectory ? { tmbId: authResult.tmbId, shareId: authResult.publishSource?.id } : {}),
    uid: authResult.uid,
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
