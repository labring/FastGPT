import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import type { ChatAuthCheckDTO, ChatInitDetailDTO } from '@fastgpt/dal/db/repos/chat/repo.type';
import { parseHeaderCert } from '../../support/permission/auth/common';
import type { ChatPublishSourceType } from '@fastgpt/global/core/chat/publishSource/type';
import { assertChatPublishSource } from './publishSource/utils';
import {
  ChatSourceEnum,
  ChatSourceTypeEnum,
  chatSourceResponseOptions
} from '@fastgpt/global/core/chat/constants';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { ApiHttpError } from '../../common/http/apiError';
import {
  AuthUserTypeEnum,
  ReadPermissionVal,
  WritePermissionVal
} from '@fastgpt/global/support/permission/constant';
import type { ChatSchemaType } from '@fastgpt/global/core/chat/type';
import type { AuthModeType } from '../../support/permission/type';
import { authApp, authAppByTmbId } from '../../support/permission/app/auth';
import { assertChatCustomUid, resolveChatProxyMember } from './identity';
import { authSkill } from '../../support/permission/skill/auth';
import { authOutLink, recheckExportShare } from '../../support/permission/publish/authChat';
import { getChatPublishSourceType } from '@fastgpt/global/common/chat/publishSource';
import { isValidEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import type { ChatAuthProxy, OutLinkChatAuthProps } from '@fastgpt/global/support/permission/chat';
import {
  getStoredChatSandboxUserId,
  isSandboxChannelChatSource,
  resolveAppApiKeySandboxUserId,
  resolveAppSandboxUserId,
  resolveShareSandboxUserId
} from '../ai/sandbox/utils/id';

const KNOWN_INTERNAL_CHAT_SOURCES = new Set<string>([
  ChatSourceEnum.online,
  ChatSourceEnum.test,
  ChatSourceEnum.cronJob,
  ChatSourceEnum.mcp
]);
const LEGACY_MEMBER_CHAT_SOURCES = new Set<string>([
  ChatSourceEnum.online,
  ChatSourceEnum.test,
  ChatSourceEnum.api
]);
const memberSandboxId = (tmbId?: string) =>
  tmbId ? resolveAppSandboxUserId({ type: 'member', tmbId }) : undefined;

/** 纯内存解析 App 会话沙盒主体（0 跨表 DB IO；新会话直读 metadata，老会话按白名单 publishSource + outLinkUid 兜底）。 */
const resolveAppChatSandboxUserId = (p: {
  sourceType: ChatSourceTypeEnum;
  resolvedSourceId: string;
  uid?: string;
  customUid?: string;
  chat?: ChatInitDetailDTO;
  resource: { tmbId: string; apiKeyType?: ApiKeyTypeEnum };
}): string | undefined => {
  if (p.sourceType !== ChatSourceTypeEnum.app) return p.uid;
  if (p.resource.apiKeyType === ApiKeyTypeEnum.app)
    return resolveAppApiKeySandboxUserId({ appId: p.resolvedSourceId, customUid: p.customUid });
  if (!p.chat) return memberSandboxId(p.resource.tmbId);
  const stored = getStoredChatSandboxUserId(p.chat.metadata);
  if (stored) return stored;

  const chatSource = getChatPublishSourceType(p.chat);
  const psId = p.chat.publishSource?.id ? String(p.chat.publishSource.id) : undefined;
  const chatOutLinkUid = p.chat.outLinkUid || undefined;
  const chatTmbId = p.chat.tmbId ? normalizeEntityId(String(p.chat.tmbId)) : undefined;

  if (chatSource === ChatSourceEnum.api)
    return chatOutLinkUid
      ? resolveAppApiKeySandboxUserId({ appId: p.resolvedSourceId, customUid: chatOutLinkUid })
      : memberSandboxId(chatTmbId);
  if (chatSource === ChatSourceEnum.share) {
    if (
      chatOutLinkUid &&
      chatTmbId &&
      isValidEntityId(chatOutLinkUid) &&
      normalizeEntityId(chatOutLinkUid) === chatTmbId
    )
      return memberSandboxId(chatTmbId);
    return psId
      ? resolveAppSandboxUserId({ type: 'outlink', outLinkId: psId, uid: chatOutLinkUid })
      : undefined;
  }
  if (chatSource === ChatSourceEnum.mcpPublish)
    return psId ? resolveAppSandboxUserId({ type: 'outlink', outLinkId: psId }) : undefined;
  if (isSandboxChannelChatSource(chatSource)) {
    const trimmedUid = chatOutLinkUid?.trim();
    return trimmedUid || psId
      ? resolveAppSandboxUserId({
          type: 'channel',
          appId: p.resolvedSourceId,
          ...(trimmedUid ? { uid: trimmedUid } : { outLinkId: psId })
        })
      : undefined;
  }
  if (chatOutLinkUid || !chatSource || !KNOWN_INTERNAL_CHAT_SOURCES.has(chatSource))
    return undefined;
  return memberSandboxId(chatTmbId);
};

/** App 会话跨主体归属守卫（v1/v2 completions 与 App 沙盒共用，0 额外查库）。 */
export const assertApiKeyAppChatOwnership = (p: {
  chat: Pick<ChatInitDetailDTO, 'tmbId' | 'outLinkUid' | 'source' | 'publishSource' | 'metadata'>;
  appId: string;
  authType?: `${AuthUserTypeEnum}`;
  apiKeyType?: ApiKeyTypeEnum;
  tmbId?: string;
  customUid?: string;
  isRoot?: boolean;
  isProxy?: boolean;
  /** 对话写入口、沙盒写入口、authProxy 与无 ReadChatLog 登录态均传 true；仅具 ReadChatLog 登录态只读审计传 false。 */
  enforceMemberCallers?: boolean;
}): void => {
  const { chat, appId, authType, apiKeyType, tmbId, customUid, isRoot, isProxy } = p;
  if (
    !p.enforceMemberCallers &&
    apiKeyType !== ApiKeyTypeEnum.app &&
    authType !== AuthUserTypeEnum.apikey
  )
    return;
  if (apiKeyType !== ApiKeyTypeEnum.app && customUid !== undefined) throw ChatErrEnum.unAuthChat;

  const callerCustomUid = customUid || undefined;
  const effectiveIsRoot = Boolean(isRoot) && !isProxy;
  const stored = getStoredChatSandboxUserId(chat.metadata);
  if (stored) {
    if (apiKeyType !== ApiKeyTypeEnum.app && effectiveIsRoot && isValidEntityId(stored)) return;
    const caller =
      apiKeyType === ApiKeyTypeEnum.app
        ? resolveAppApiKeySandboxUserId({ appId, customUid: callerCustomUid })
        : memberSandboxId(tmbId);
    if (!caller || caller !== stored) throw ChatErrEnum.unAuthChat;
    return;
  }

  const chatSource = getChatPublishSourceType(chat);
  const chatOutLinkUid = chat.outLinkUid || undefined;
  if (apiKeyType === ApiKeyTypeEnum.app) {
    if (chatSource !== ChatSourceEnum.api || chatOutLinkUid !== callerCustomUid)
      throw ChatErrEnum.unAuthChat;
    return;
  }
  const ownerMismatch =
    !effectiveIsRoot &&
    (!tmbId ||
      !chat.tmbId ||
      normalizeEntityId(String(chat.tmbId)) !== normalizeEntityId(String(tmbId)));
  if (
    chatOutLinkUid !== undefined ||
    ownerMismatch ||
    !chatSource ||
    !LEGACY_MEMBER_CHAT_SOURCES.has(chatSource)
  )
    throw ChatErrEnum.unAuthChat;
};

/** 已通过资源鉴权的会话访问范围；省略成员表示允许同团队访问，outLinkUid 在该范围内进一步精确限制外部使用者。 */
export type ChatAccessScope = {
  teamId: string;
  tmbId?: string;
  outLinkUid?: string;
};

type ChatTargetAuthParams = AuthModeType & {
  sourceType: ChatSourceTypeEnum;
  sourceId?: string;
  chatId?: string;
  customUid?: string;
  authProxy?: ChatAuthProxy;
  /** 显式传 false 时全部鉴权分支均要求父会话已存在；true 放行缺失会话；省略保留历史兼容语义。 */
  allowMissingChat?: boolean;
  /** 是否同步解析经命名空间隔离的 `sandboxUserId`（仅沙盒入口启用）。 */
  resolveSandboxUserId?: boolean;
  outLinkAuthData?: OutLinkChatAuthProps;
};

type AuthChatTargetCrudResult = {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  /** 仅返回该来源已经加载的资源；外链鉴权不额外读取完整应用。 */
  app?: Awaited<ReturnType<typeof authApp>>['app'];
  skill?: Awaited<ReturnType<typeof authSkill>>['skill'];
  userId?: string;
  teamId: string;
  tmbId: string;
  uid?: string;
  sandboxUserId?: string;
  chat?: ChatInitDetailDTO;
  /** 登录成员的访问范围；外链按已验证的 uid 和发布配置限制访问。 */
  scope?: ChatAccessScope;
  publishSource?: ChatPublishSourceType;
  isRoot: boolean;
  canWrite: boolean;
  hasReadChatLogPer?: boolean;
  authType?: `${AuthUserTypeEnum}`;
  apiKeyType?: ApiKeyTypeEnum;
  isProxy?: boolean;
} & (typeof chatSourceResponseOptions)[ChatSourceTypeEnum];

/** 判断会话是否属于编辑器未发布调试（chatTest）会话（兼容 publishSource 与旧 source 字段）。 */
export const isTestChatRecord = (
  chat?: Pick<ChatAuthCheckDTO, 'publishSource' | 'source'> | null
): boolean =>
  Boolean(
    chat &&
    (chat.publishSource?.type === ChatSourceEnum.test || chat.source === ChatSourceEnum.test)
  );

/**
 * 校验未发布调试会话（chatTest）的写操作权限：
 * 与 `/api/core/chat/chatTest` 保持一致，仅允许直接登录态（非 API Key / 非 authProxy）且具备应用写权限的成员。
 */
export const assertTestChatWriteAccess = ({
  isTestChat,
  authType,
  isProxy,
  canWrite
}: {
  isTestChat: boolean;
  authType?: string;
  isProxy?: boolean;
  canWrite: boolean;
}): void => {
  if (!isTestChat) return;
  if (authType !== AuthUserTypeEnum.token || isProxy || !canWrite) {
    throw ChatErrEnum.unAuthChat;
  }
};

/**
 * 校验交互写入口（interrupt/submit、interrupt/cancel、v2/chat/stop）的会话操作归属：
 * 1. 未发布调试会话（chatTest）仅允许直接登录态且具备写权限的成员；
 * 2. 登录成员与个人 API Key 不得仅凭只读日志权限（ReadChatLog）跨人代写他人会话（isRoot 除外）；
 * 3. App API Key 仅允许操作 `api` 渠道会话，严禁跨渠道操作 `online`/`share`/`feishu` 等非 `api` 会话。
 */
export const assertChatInterruptWriteAccess = ({
  chat,
  isTestChat,
  authType,
  apiKeyType,
  tmbId,
  isRoot,
  isProxy,
  canWrite
}: {
  chat?: Pick<ChatAuthCheckDTO, 'tmbId' | 'publishSource' | 'source'> | null;
  isTestChat?: boolean;
  authType?: string;
  apiKeyType?: ApiKeyTypeEnum;
  tmbId: string;
  isRoot?: boolean;
  isProxy?: boolean;
  canWrite: boolean;
}): void => {
  assertTestChatWriteAccess({
    isTestChat: Boolean(isTestChat || isTestChatRecord(chat)),
    authType,
    isProxy,
    canWrite
  });
  if (!chat) return;
  if (authType === AuthUserTypeEnum.outLink) return;
  if (apiKeyType === ApiKeyTypeEnum.app) {
    const effectiveSource = chat.publishSource?.type ?? chat.source;
    if (effectiveSource && effectiveSource !== ChatSourceEnum.api) {
      throw ChatErrEnum.unAuthChat;
    }
    return;
  }
  if ((!isRoot || isProxy) && (!chat.tmbId || String(chat.tmbId) !== String(tmbId))) {
    throw ChatErrEnum.unAuthChat;
  }
};

/** 校验实际记录的归属；先查记录再检查，避免把无权访问的 chatId 当成新会话。 */
export const assertChatAccess = ({
  chat,
  scope
}: {
  chat: Pick<ChatSchemaType, 'teamId' | 'outLinkUid'> & { tmbId?: string };
  scope: ChatAccessScope;
}): void => {
  if (
    String(chat.teamId) !== String(scope.teamId) ||
    (scope.tmbId !== undefined && (!chat.tmbId || String(chat.tmbId) !== String(scope.tmbId))) ||
    (scope.outLinkUid !== undefined && chat.outLinkUid !== scope.outLinkUid)
  ) {
    throw ChatErrEnum.unAuthChat;
  }
};

/**
 * Chat 唯一业务鉴权入口，统一登录用户、API Key 和外链身份，供主站及 Pro 复用。
 * Builder 固定要求写权限且会话限本人；App/Helper 按日志权限决定跨成员访问，Skill 保留团队级访问。
 * 返回 App/Skill 元数据、可信身份、会话、访问范围和展示权限，调用方无需选择另一个入口。
 * 仅应用 Key 能用 customUid 限制会话使用者；该模式缺失父会话默认拒绝，仅创建前入口显式放行。
 * 未传 customUid 保留缺失会话的兼容语义，需要已有会话的操作仍应检查返回的 chat。
 */
export const authChatTargetCrud = async (
  {
    sourceType,
    sourceId,
    chatId,
    customUid,
    authProxy,
    allowMissingChat,
    resolveSandboxUserId = false,
    outLinkAuthData,
    per = ReadPermissionVal,
    ...props
  }: ChatTargetAuthParams,
  exportContext?: { verifiedShare?: { shareId: string; uid: string } }
): Promise<AuthChatTargetCrudResult> => {
  const verifiedShare = exportContext?.verifiedShare;
  const missingChatErr = () =>
    chatId?.trim()
      ? ChatErrEnum.unAuthChat
      : new ApiHttpError(400, 'common:api_error.validation_error');
  /** 资源 ID 已由权限或外链配置确认后再读取会话，空结果保留新会话语义。 */
  const loadChat = async (resolvedSourceId: string) =>
    chatId?.trim()
      ? ((await injectRepo(ChatRepoToken).findInitDetailBySourceChatId({
          sourceType,
          sourceId: resolvedSourceId,
          chatId
        })) ?? undefined)
      : undefined;

  // 使用者范围仅用于 API Key 的普通 App；不能在外链或辅助来源中被静默忽略。
  if (
    (customUid !== undefined || authProxy !== undefined) &&
    (sourceType !== ChatSourceTypeEnum.app || outLinkAuthData || verifiedShare)
  ) {
    throw ChatErrEnum.unAuthChat;
  }
  if (customUid !== undefined && authProxy !== undefined) throw ChatErrEnum.unAuthChat;

  if (
    sourceType === ChatSourceTypeEnum.app &&
    (verifiedShare || (outLinkAuthData?.shareId && outLinkAuthData.outLinkUid))
  ) {
    const { uid, appId, outLinkConfig } = verifiedShare
      ? await recheckExportShare(props.req, verifiedShare)
      : await authOutLink({
          ...outLinkAuthData!,
          req: props.req,
          ...(exportContext ? { checkExpiry: true } : {})
        });
    const resolvedSourceId = String(appId);
    if (sourceId && sourceId !== resolvedSourceId) throw ChatErrEnum.unAuthChat;
    const chat = await loadChat(resolvedSourceId);
    if (allowMissingChat === false && !chat) throw missingChatErr();
    if (chat && chat.outLinkUid !== uid) throw ChatErrEnum.unAuthChat;
    const publishSource = { type: ChatSourceEnum.share, id: String(outLinkConfig._id) };
    if (chat) assertChatPublishSource({ previous: chat.publishSource, current: publishSource });

    const storedSandboxUserId = getStoredChatSandboxUserId(chat?.metadata);
    const callerSandboxUserId =
      resolveSandboxUserId || storedSandboxUserId
        ? resolveShareSandboxUserId({
            hasVerifiedMember: outLinkConfig.allowAnonymous === false,
            tmbId: uid,
            outLinkId: publishSource.id,
            uid
          })
        : undefined;
    if (storedSandboxUserId && callerSandboxUserId && storedSandboxUserId !== callerSandboxUserId) {
      throw ChatErrEnum.unAuthChat;
    }

    return {
      sourceType,
      sourceId: resolvedSourceId,
      teamId: String(outLinkConfig.teamId),
      tmbId: String(outLinkConfig.tmbId),
      uid,
      sandboxUserId: resolveSandboxUserId ? callerSandboxUserId : undefined,
      publishSource,
      chat,
      isRoot: false,
      canWrite: false,
      hasReadChatLogPer: false,
      authType: AuthUserTypeEnum.outLink,
      showCite: outLinkConfig.showCite ?? false,
      showRunningStatus: outLinkConfig.showRunningStatus ?? true,
      showSkillReferences: outLinkConfig.showSkillReferences ?? false,
      showFullText: outLinkConfig.showFullText ?? false,
      canDownloadSource: outLinkConfig.canDownloadSource ?? false
    };
  }

  if (!sourceId && sourceType !== ChatSourceTypeEnum.app) throw ChatErrEnum.unAuthChat;

  const resource = await (async () => {
    if (authProxy) {
      // 先校验 Key，再以代理成员做 ACL；不能先要求 Key 创建人具有应用权限。
      const cert = await parseHeaderCert({
        req: props.req,
        authToken: true,
        authApiKey: true,
        authAppApiKey: props.authAppApiKey ?? true
      });
      const member = await resolveChatProxyMember({ ...cert, authProxy });
      if (!sourceId) throw ChatErrEnum.unAuthChat;
      const { app } = await authAppByTmbId({ tmbId: member.tmbId, appId: sourceId, per });
      return {
        ...cert,
        tmbId: member.tmbId,
        userId: member.userId!,
        isRoot: false,
        app,
        appId: String(app._id),
        skill: undefined,
        permission: app.permission,
        isProxy: true
      };
    }

    if (sourceType === ChatSourceTypeEnum.skillEdit) {
      const auth = await authSkill({ ...props, authAppApiKey: false, skillId: sourceId!, per });
      return { ...auth, app: undefined, isProxy: false };
    }

    const auth = await authApp({
      // 普通 App 保持旧入口同时支持 Token/API Key；辅助生成继续使用调用方指定的认证方式。
      ...(sourceType === ChatSourceTypeEnum.app
        ? {
            req: props.req,
            authToken: true,
            authApiKey: true,
            authAppApiKey: props.authAppApiKey ?? true
          }
        : { ...props, authAppApiKey: false }),
      appId: sourceId,
      per: sourceType === ChatSourceTypeEnum.workflowBuilder ? WritePermissionVal : per
    });
    if (sourceType === ChatSourceTypeEnum.chatAgentHelper && !auth.userId) {
      throw ChatErrEnum.unAuthChat;
    }
    return { ...auth, skill: undefined, isProxy: false };
  })();

  if (!sourceId && resource.apiKeyType !== ApiKeyTypeEnum.app) throw ChatErrEnum.unAuthChat;
  if (resource.apiKeyType === ApiKeyTypeEnum.app && sourceType !== ChatSourceTypeEnum.app)
    throw ChatErrEnum.unAuthChat;

  assertChatCustomUid({ customUid, authType: resource.authType, apiKeyType: resource.apiKeyType });

  const hasReadChatLogPer = Boolean(
    resource.permission &&
    'hasReadChatLogPer' in resource.permission &&
    resource.permission.hasReadChatLogPer
  );
  const memberOnly =
    sourceType === ChatSourceTypeEnum.workflowBuilder ||
    (sourceType !== ChatSourceTypeEnum.skillEdit &&
      resource.apiKeyType !== ApiKeyTypeEnum.app &&
      !hasReadChatLogPer);
  const scope: ChatAccessScope = {
    teamId: resource.teamId,
    ...(memberOnly ? { tmbId: resource.tmbId } : {}),
    ...(customUid !== undefined ? { outLinkUid: customUid } : {})
  };
  const resolvedSourceId = resource.app ? resource.appId! : sourceId!;
  const chat = await loadChat(resolvedSourceId);
  if (chat) assertChatAccess({ chat, scope });
  if (allowMissingChat === false && !chat) throw missingChatErr();
  if (allowMissingChat !== true && (customUid !== undefined || resource.isProxy) && chatId && !chat)
    throw ChatErrEnum.unAuthChat;

  const uid = (() => {
    if (customUid !== undefined) return customUid;
    if (sourceType === ChatSourceTypeEnum.app && chat) return chat.outLinkUid ?? chat.tmbId;
    if (sourceType === ChatSourceTypeEnum.chatAgentHelper && chat?.tmbId) return String(chat.tmbId);
    return resource.tmbId;
  })();

  const sandboxUserId = resolveSandboxUserId
    ? resolveAppChatSandboxUserId({
        sourceType,
        resolvedSourceId,
        uid,
        customUid,
        chat,
        resource
      })
    : undefined;

  return {
    sourceType,
    sourceId: resolvedSourceId,
    userId: resource.userId,
    teamId: resource.teamId,
    tmbId: resource.tmbId,
    uid,
    sandboxUserId,
    chat,
    scope,
    app: resource.app,
    skill: resource.skill,
    isRoot: resource.isRoot,
    // 缺少权限上下文时默认隐藏审核记录，不影响已有会话读取流程。
    canWrite: resource.permission?.hasWritePer ?? false,
    hasReadChatLogPer,
    authType: resource.authType,
    apiKeyType: resource.apiKeyType,
    isProxy: resource.isProxy,
    ...chatSourceResponseOptions[sourceType]
  };
};

/**
 * 引用接口同时支持直接访问知识库与对话上下文；仅可信应用 Key 可补出缺失的 App target。
 * 已提供的 Skill/外链/辅助来源保持原优先级；个人密钥和登录态不被改成应用会话。
 * 这里只解析身份，实际资源及会话权限仍由 authChatTargetCrud 重新确认。
 */
export const resolveOptionalAppApiKeyChatTarget = async ({
  req,
  sourceType,
  sourceId
}: {
  req: AuthModeType['req'];
  sourceType?: ChatSourceTypeEnum;
  sourceId?: string;
}) => {
  if (sourceType || sourceId || !req.headers?.authorization) return { sourceType, sourceId };
  const certificate = await parseHeaderCert({
    req,
    authToken: true,
    authApiKey: true,
    authAppApiKey: true
  });
  return certificate.apiKeyType === ApiKeyTypeEnum.app
    ? { sourceType: ChatSourceTypeEnum.app, sourceId: certificate.boundAppId }
    : { sourceType, sourceId };
};
