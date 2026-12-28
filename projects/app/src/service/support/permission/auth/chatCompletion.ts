import type { ChatAuthProxy } from '@fastgpt/global/support/permission/chat';
import { assertChatCustomUid, resolveChatProxyMember } from '@fastgpt/service/core/chat/identity';
import type { NextApiRequest } from 'next';
import type { AppEntityType } from '@fastgpt/global/core/app/type';
import type { AuthResponseType } from '@fastgpt/global/openapi/core/chat/completion/api';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import type { ChatAuthCheckDTO } from '@fastgpt/dal/db/repos/chat/repo.type';
import type { AuthOutLinkChatProps } from '@fastgpt/global/support/outLink/api';
import {
  AuthUserTypeEnum,
  ReadPermissionVal,
  ReadRoleVal
} from '@fastgpt/global/support/permission/constant';
import { assertChatPublishSource } from '@fastgpt/service/core/chat/publishSource/utils';
import {
  authOutLinkChatStart,
  type ResolveOutLinkChatQuestionFn
} from '@fastgpt/service/support/permission/publish/authChat';
import { authApp, authAppByTmbId } from '@fastgpt/service/support/permission/app/auth';
import { authCert } from '@fastgpt/service/support/permission/auth/common';
import { ChatSourceEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { assertApiKeyAppChatOwnership, isTestChatRecord } from '@fastgpt/service/core/chat/auth';
import {
  getStoredChatSandboxUserId,
  resolveAppApiKeySandboxUserId,
  resolveAppSandboxUserId,
  resolveShareSandboxUserId
} from '@fastgpt/service/core/ai/sandbox/utils/id';
import { UserError } from '@fastgpt/global/common/error/utils';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { getAppByApiKey } from '@fastgpt/service/support/openapi/auth';
import { AppPermission } from '@fastgpt/global/support/permission/app/controller';

type ChatCompletionAuthResult = Omit<AuthResponseType, 'app'> & {
  app: AppEntityType;
  isRoot?: boolean;
  isProxy?: boolean;
  apiKeyType?: ApiKeyTypeEnum;
  sandboxUserId?: string;
  chat?: ChatAuthCheckDTO | null;
  isTestChat: boolean;
  canWrite: boolean;
};

/**
 * 鉴权 Chat Completions 头部请求，并返回后续对话运行需要的应用、团队和成员上下文。
 *
 * API Key 先完成凭证鉴权；应用 Key 使用绑定应用，个人密钥按 body.appId > apiKey-appId > legacyAppId 解析。
 * 个人密钥（含 authProxy）按 effective tmbId 校验 ACL；应用 Key 只按可信绑定授权，
 * 不依赖归属成员 ACL，也不支持 authProxy。请求中的 appId 和 SDK 后缀均不覆盖应用 Key 的绑定。
 */
export const authChatCompletionHeaderRequest = async ({
  req,
  appId,
  chatId,
  authProxy,
  customUid,
  showSkillReferences
}: {
  req: NextApiRequest;
  appId?: string;
  chatId?: string;
  authProxy?: ChatAuthProxy;
  customUid?: string;
  showSkillReferences?: boolean;
}): Promise<ChatCompletionAuthResult> => {
  const {
    legacyAppId,
    parsedAppId,
    apiKeyAuthProxy,
    teamId,
    tmbId,
    isRoot,
    authType,
    sourceName,
    apikey,
    apiKeyId,
    apiKeyType,
    boundAppId
  } = await authCert({
    req,
    authToken: true,
    authApiKey: true,
    authAppApiKey: true
  });

  assertChatCustomUid({ customUid, authType, apiKeyType });

  const { tmbId: effectiveTmbId, isProxy } = await resolveChatProxyMember({
    authType,
    authProxy,
    teamId,
    tmbId,
    legacyAppId,
    apiKeyAuthProxy,
    apiKeyType
  });

  const currentAppId =
    apiKeyType === ApiKeyTypeEnum.app
      ? boundAppId
      : authType === AuthUserTypeEnum.apikey
        ? appId || parsedAppId || legacyAppId
        : appId;

  if (!currentAppId) {
    return Promise.reject(new UserError('appId is empty'));
  }

  const { app, permission } = await (async () => {
    if (apiKeyType === ApiKeyTypeEnum.app) {
      const app = await getAppByApiKey({ teamId, boundAppId });
      return { app, permission: new AppPermission({ role: ReadRoleVal }) };
    }
    if (authType === AuthUserTypeEnum.apikey) {
      const { app } = await authAppByTmbId({
        tmbId: effectiveTmbId,
        appId: currentAppId,
        per: ReadPermissionVal
      });

      return {
        app,
        permission: app.permission
      };
    }

    const { app, permission } = await authApp({
      req,
      authToken: true,
      appId: currentAppId,
      per: ReadPermissionVal
    });

    return {
      app,
      permission
    };
  })();

  appId = String(app._id);
  const chat = chatId
    ? await injectRepo(ChatRepoToken).findAuthCheckBySourceChatId({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId
      })
    : null;

  const effectiveIsRoot = isProxy ? false : isRoot;

  if (chat) {
    if (
      String(chat.teamId) !== teamId ||
      // 空字符串按旧协议属于默认身份；已有外部身份时省略或清空也不能改绑。
      (chat.outLinkUid || undefined) !== (customUid || undefined) ||
      (apiKeyType !== ApiKeyTypeEnum.app &&
        !effectiveIsRoot &&
        (!chat.tmbId || String(chat.tmbId) !== effectiveTmbId))
    ) {
      return Promise.reject(ChatErrEnum.unAuthChat);
    }

    assertApiKeyAppChatOwnership({
      chat,
      appId,
      authType,
      apiKeyType,
      tmbId: effectiveTmbId,
      customUid,
      isRoot: effectiveIsRoot,
      isProxy,
      enforceMemberCallers: true
    });
  }

  const sandboxUserId =
    apiKeyType === ApiKeyTypeEnum.app
      ? resolveAppApiKeySandboxUserId({ appId, customUid })
      : chat && effectiveIsRoot
        ? (getStoredChatSandboxUserId(chat.metadata) ??
          resolveAppSandboxUserId({
            type: 'member',
            tmbId: chat.tmbId ? String(chat.tmbId) : effectiveTmbId
          }))
        : resolveAppSandboxUserId({ type: 'member', tmbId: effectiveTmbId });

  return {
    teamId,
    tmbId: effectiveTmbId,
    app,
    apikey,
    authType,
    sourceName,
    publishSource:
      authType === AuthUserTypeEnum.apikey
        ? { type: ChatSourceEnum.api, id: apiKeyId }
        : { type: ChatSourceEnum.online },
    canReadModerationRecords: permission.hasWritePer,
    responseAllData: true,
    showCite: true,
    showSkillReferences,
    hasVerifiedMember: apiKeyType !== ApiKeyTypeEnum.app,
    isRoot: effectiveIsRoot,
    isProxy,
    apiKeyType,
    sandboxUserId,
    chat,
    isTestChat: isTestChatRecord(chat),
    canWrite: permission.hasWritePer
  };
};

/**
 * 统一鉴权外链（Share / OutLink）对话与交互提交请求，校验应用归属、发布来源与外部使用者身份。
 * 供 v1/v2 completions 与 `/api/core/chat/interrupt/submit` 共用，避免多份鉴权漂移。
 */
export const authShareChatRequest = async ({
  chatId,
  requestedSourceId,
  resolveQuestion,
  req,
  ...data
}: AuthOutLinkChatProps & {
  shareId: string;
  chatId?: string;
  requestedSourceId?: string;
  resolveQuestion?: ResolveOutLinkChatQuestionFn;
  req: NextApiRequest;
}): Promise<ChatCompletionAuthResult> => {
  const {
    teamId,
    tmbId,
    hasVerifiedMember,
    isRoot,
    appId,
    authType,
    showCite,
    showFullText,
    canDownloadSource,
    showRunningStatus,
    showSkillReferences,
    uid,
    publishSource,
    sourceName
  } = await authOutLinkChatStart({ ...data, resolveQuestion, req });

  if (requestedSourceId && requestedSourceId !== String(appId)) {
    return Promise.reject(ChatErrEnum.unAuthChat);
  }

  const app = await injectRepo(AppRepoToken).findById({ id: appId });
  if (!app) {
    return Promise.reject('app is empty');
  }

  const sandboxUserId = resolveShareSandboxUserId({
    hasVerifiedMember,
    tmbId,
    outLinkId: publishSource.id,
    uid
  });
  const chat = chatId
    ? await injectRepo(ChatRepoToken).findAuthCheckBySourceChatId({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: String(appId),
        chatId
      })
    : null;
  if (chat) {
    assertChatPublishSource({ previous: chat.publishSource, current: publishSource });
    if (chat.outLinkUid !== uid) {
      return Promise.reject(ChatErrEnum.unAuthChat);
    }
    const storedSandboxUserId = getStoredChatSandboxUserId(chat.metadata);
    if (storedSandboxUserId && storedSandboxUserId !== sandboxUserId) {
      return Promise.reject(ChatErrEnum.unAuthChat);
    }
  }

  return {
    publishSource,
    sourceName,
    teamId,
    tmbId,
    app,
    apikey: '',
    authType,
    canReadModerationRecords: false,
    // 外链请求绝不放行 responseAllData；工作流工具经 filterOutLinkPluginNodeResponseData 裁剪。
    responseAllData: false,
    showCite,
    showFullText: Boolean(showFullText),
    canDownloadSource: Boolean(canDownloadSource),
    outLinkUserId: uid,
    hasVerifiedMember,
    isRoot,
    isProxy: false,
    isAnonymousVisitor: !hasVerifiedMember,
    showRunningStatus,
    showSkillReferences,
    sandboxUserId,
    chat,
    isTestChat: isTestChatRecord(chat),
    canWrite: false
  };
};
