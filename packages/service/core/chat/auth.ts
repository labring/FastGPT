import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import type { ChatInitDetailDTO } from '@fastgpt/dal/db/repos/chat/repo.type';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import { parseHeaderCert } from '../../support/permission/auth/common';
import type { ChatPublishSourceType } from '@fastgpt/global/core/chat/publishSource/type';
import { assertChatPublishSource } from './publishSource/utils';
import {
  ChatSourceEnum,
  ChatSourceTypeEnum,
  chatSourceResponseOptions
} from '@fastgpt/global/core/chat/constants';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import {
  AuthUserTypeEnum,
  ReadPermissionVal,
  WritePermissionVal
} from '@fastgpt/global/support/permission/constant';
import type { ChatSchemaType } from '@fastgpt/global/core/chat/type';
import type { AuthModeType } from '../../support/permission/type';
import { authApp, authAppByTmbId } from '../../support/permission/app/auth';
import { resolveChatProxyMember } from './identity';
import { authSkill } from '../../support/permission/skill/auth';
import { authOutLink } from '../../support/permission/publish/authChat';
import { normalizeShareOutLinkAllowAnonymous } from '../../support/outLink/compatibility';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import type { ChatAuthProxy, OutLinkChatAuthProps } from '@fastgpt/global/support/permission/chat';
import { getChatPublishSourceType } from '@fastgpt/global/common/chat/publishSource';
import { MCP_PUBLISH_AUTH_PROXY_CHAT_METADATA_KEY } from '@fastgpt/global/core/ai/sandbox/constants';
import { resolveAppSandboxUserId, resolveShareSandboxUserId } from '../ai/sandbox/utils/id';

export const CHANNEL_CHAT_SOURCES: ReadonlySet<string> = new Set<string>([
  ChatSourceEnum.feishu,
  ChatSourceEnum.official_account,
  ChatSourceEnum.wecom,
  ChatSourceEnum.wechat,
  ChatSourceEnum.dingtalk
]);

/** 按会话与调用方凭据解析 App 沙盒隔离主体（仅沙盒入口按需调用，避免普通会话读路径额外查库）。 */
const resolveAppChatSandboxUserId = async ({
  sourceType,
  resolvedSourceId,
  uid,
  customUid,
  chat,
  resource
}: {
  sourceType: ChatSourceTypeEnum;
  resolvedSourceId: string;
  uid?: string;
  customUid?: string;
  chat?: ChatInitDetailDTO;
  resource: {
    teamId: string;
    tmbId: string;
    authType?: `${AuthUserTypeEnum}`;
    apiKeyType?: ApiKeyTypeEnum;
    apiKeyId?: string;
  };
}): Promise<string | undefined> => {
  if (sourceType !== ChatSourceTypeEnum.app) {
    return uid;
  }

  // 单应用 Key 永不回落归属成员或会话上的 chat.tmbId，严格按 App+customUid 或 apiKeyId 隔离；
  // 省略 customUid 回查已有 API 会话时，沿用会话已绑定的 outLinkUid（方案 A，对齐 getRecords_v2/chat/init 契约）。
  if (resource.apiKeyType === ApiKeyTypeEnum.app) {
    const chatSource = chat ? getChatPublishSourceType(chat) : undefined;
    const effectiveCustomUid =
      customUid ?? (chat && chatSource === ChatSourceEnum.api ? chat.outLinkUid : undefined);
    if (!effectiveCustomUid && !resource.apiKeyId) return undefined;
    return resolveAppSandboxUserId({
      type: 'appApiKey',
      appId: resolvedSourceId,
      apiKeyId: resource.apiKeyId,
      customUid: effectiveCustomUid
    });
  }

  // 个人 API Key 传入 customUid 时严格映射到 apikey 哈希命名空间，避免与任何站内 tmbId 碰撞。
  if (resource.authType === AuthUserTypeEnum.apikey && customUid) {
    if (!resource.apiKeyId) return undefined;
    return resolveAppSandboxUserId({
      type: 'personalApiKey',
      tmbId: resource.tmbId,
      apiKeyId: resource.apiKeyId,
      customUid
    });
  }

  // 站内已认证成员（Token / authProxy / 无 customUid 个人 Key）：
  // 查看日志中的外部会话时按原渠道命名空间还原；普通成员会话沿用裸 tmbId，缺身份的历史脏记录保持 undefined。
  if (!chat) {
    return resolveAppSandboxUserId({ type: 'member', tmbId: resource.tmbId });
  }

  const chatSource = getChatPublishSourceType(chat);
  const publishSourceId = chat.publishSource?.id ? String(chat.publishSource.id) : undefined;
  const chatTeamId = String(chat.teamId || resource.teamId);

  if (chatSource === ChatSourceEnum.share) {
    if (!publishSourceId) return undefined;
    const outLink = await injectRepo(OutLinkRepoToken).findByIdInTeam({
      id: publishSourceId,
      teamId: chatTeamId
    });
    // 仅当外链要求登录且历史会话确实属于已认证成员（outLinkUid === tmbId）时还原裸 tmbId，
    // 防止 allowAnonymous 从 true 切为 false 后把历史匿名会话误挂到外链创建者个人沙盒。
    if (
      outLink &&
      !normalizeShareOutLinkAllowAnonymous(outLink).allowAnonymous &&
      chat.tmbId &&
      chat.outLinkUid &&
      String(chat.outLinkUid) === String(chat.tmbId)
    ) {
      return resolveAppSandboxUserId({ type: 'member', tmbId: chat.tmbId });
    }
    return chat.outLinkUid
      ? resolveAppSandboxUserId({
          type: 'share',
          outLinkId: publishSourceId,
          outLinkUid: chat.outLinkUid
        })
      : undefined;
  }

  if (chatSource === ChatSourceEnum.mcpPublish) {
    if (chat.metadata?.[MCP_PUBLISH_AUTH_PROXY_CHAT_METADATA_KEY] === true) {
      return chat.tmbId
        ? resolveAppSandboxUserId({ type: 'member', tmbId: chat.tmbId })
        : undefined;
    }
    return publishSourceId
      ? resolveAppSandboxUserId({
          type: 'channel',
          outLinkId: publishSourceId
        })
      : undefined;
  }

  if (chatSource && CHANNEL_CHAT_SOURCES.has(chatSource)) {
    return publishSourceId
      ? resolveAppSandboxUserId({
          type: 'channel',
          outLinkId: publishSourceId,
          chatUserId: chat.outLinkUid
        })
      : undefined;
  }

  if (chatSource === ChatSourceEnum.api) {
    const apiKey = publishSourceId
      ? await injectRepo(OpenApiRepoToken).findByIdInTeam({
          id: publishSourceId,
          teamId: chatTeamId
        })
      : null;

    if (apiKey?.type === ApiKeyTypeEnum.app) {
      return resolveAppSandboxUserId({
        type: 'appApiKey',
        appId: resolvedSourceId,
        apiKeyId: publishSourceId,
        customUid: chat.outLinkUid
      });
    }
    if (apiKey?.type === ApiKeyTypeEnum.personal) {
      if (chat.outLinkUid) {
        return resolveAppSandboxUserId({
          type: 'personalApiKey',
          tmbId: chat.tmbId ?? resource.tmbId,
          apiKeyId: publishSourceId,
          customUid: chat.outLinkUid
        });
      }
      return chat.tmbId
        ? resolveAppSandboxUserId({ type: 'member', tmbId: chat.tmbId })
        : undefined;
    }

    // Key 记录已删除或历史缺少 publishSource.id：绝不回落裸 chat.tmbId 暴露创建者个人沙盒。
    if (!publishSourceId) return undefined;
    return chat.outLinkUid
      ? resolveAppSandboxUserId({
          type: 'personalApiKey',
          tmbId: resource.tmbId,
          apiKeyId: publishSourceId,
          customUid: chat.outLinkUid
        })
      : resolveAppSandboxUserId({
          type: 'appApiKey',
          appId: resolvedSourceId,
          apiKeyId: publishSourceId
        });
  }

  if (chat.outLinkUid) {
    return publishSourceId
      ? resolveAppSandboxUserId({
          type: 'personalApiKey',
          tmbId: resource.tmbId,
          apiKeyId: publishSourceId,
          customUid: chat.outLinkUid
        })
      : undefined;
  }
  return chat.tmbId ? resolveAppSandboxUserId({ type: 'member', tmbId: chat.tmbId }) : undefined;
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
  /** 仅初始化/首次上传等创建前入口可接受尚不存在的会话。 */
  allowMissingChat?: boolean;
  /** 仅沙盒鉴权入口传 true，按需解析隔离后的 sandboxUserId（避免非沙盒读路径额外查库）。 */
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
  /** 经命名空间隔离后的沙盒运行主体标识；与会话归属 `uid` 解耦，仅供沙盒链路消费。 */
  sandboxUserId?: string;
  chat?: ChatInitDetailDTO;
  /** 登录成员的访问范围；外链按已验证的 uid 和发布配置限制访问。 */
  scope?: ChatAccessScope;
  publishSource?: ChatPublishSourceType;
  isRoot: boolean;
  canWrite: boolean;
  authType?: `${AuthUserTypeEnum}`;
  apiKeyId?: string;
  apiKeyType?: ApiKeyTypeEnum;
  isProxy?: boolean;
} & (typeof chatSourceResponseOptions)[ChatSourceTypeEnum];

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
 * customUid 进一步限制 API 会话使用者；该模式缺失父会话默认拒绝，仅创建前入口显式放行。
 * 未传 customUid 保留缺失会话的兼容语义，需要已有会话的操作仍应检查返回的 chat。
 */
export const authChatTargetCrud = async ({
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
}: ChatTargetAuthParams): Promise<AuthChatTargetCrudResult> => {
  /** 资源 ID 已由权限或外链配置确认后再读取会话，空结果保留新会话语义。 */
  const loadChat = async (resolvedSourceId: string) =>
    chatId
      ? ((await injectRepo(ChatRepoToken).findInitDetailBySourceChatId({
          sourceType,
          sourceId: resolvedSourceId,
          chatId
        })) ?? undefined)
      : undefined;

  // 使用者范围仅用于 API Key 的普通 App；不能在外链或辅助来源中被静默忽略。
  if (
    (customUid !== undefined || authProxy !== undefined) &&
    (sourceType !== ChatSourceTypeEnum.app || outLinkAuthData)
  ) {
    throw ChatErrEnum.unAuthChat;
  }
  if (customUid !== undefined && authProxy !== undefined) throw ChatErrEnum.unAuthChat;

  if (
    sourceType === ChatSourceTypeEnum.app &&
    outLinkAuthData?.shareId &&
    outLinkAuthData.outLinkUid
  ) {
    const { uid, appId, outLinkConfig, hasVerifiedMember } = await authOutLink({
      ...outLinkAuthData,
      req: props.req
    });
    const resolvedSourceId = String(appId);
    if (sourceId && sourceId !== resolvedSourceId) throw ChatErrEnum.unAuthChat;
    const chat = await loadChat(resolvedSourceId);
    if (allowMissingChat === false && !chat) throw ChatErrEnum.unAuthChat;
    if (chat && chat.outLinkUid !== uid) throw ChatErrEnum.unAuthChat;
    const publishSource = { type: ChatSourceEnum.share, id: String(outLinkConfig._id) };
    if (chat) assertChatPublishSource({ previous: chat.publishSource, current: publishSource });

    const sandboxUserId = resolveSandboxUserId
      ? resolveShareSandboxUserId({
          hasVerifiedMember,
          tmbId: uid,
          outLinkId: String(outLinkConfig._id),
          outLinkUid: uid
        })
      : undefined;

    return {
      sourceType,
      sourceId: resolvedSourceId,
      teamId: String(outLinkConfig.teamId),
      tmbId: String(outLinkConfig.tmbId),
      uid,
      sandboxUserId,
      publishSource,
      chat,
      isRoot: false,
      canWrite: false,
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

  if (customUid !== undefined && resource.authType !== AuthUserTypeEnum.apikey)
    throw ChatErrEnum.unAuthChat;

  const memberOnly =
    sourceType === ChatSourceTypeEnum.workflowBuilder ||
    (sourceType !== ChatSourceTypeEnum.skillEdit &&
      resource.apiKeyType !== ApiKeyTypeEnum.app &&
      !('hasReadChatLogPer' in resource.permission && resource.permission.hasReadChatLogPer));
  const scope: ChatAccessScope = {
    teamId: resource.teamId,
    ...(memberOnly ? { tmbId: resource.tmbId } : {}),
    ...(customUid !== undefined ? { outLinkUid: customUid } : {})
  };
  const resolvedSourceId = resource.app ? resource.appId! : sourceId!;
  const chat = await loadChat(resolvedSourceId);
  if (chat) assertChatAccess({ chat, scope });
  if (allowMissingChat === false && !chat) throw ChatErrEnum.unAuthChat;
  if (allowMissingChat !== true && (customUid !== undefined || resource.isProxy) && chatId && !chat)
    throw ChatErrEnum.unAuthChat;

  const uid = (() => {
    if (customUid !== undefined) return customUid;
    if (sourceType === ChatSourceTypeEnum.app && chat) return chat.outLinkUid ?? chat.tmbId;
    if (sourceType === ChatSourceTypeEnum.chatAgentHelper && chat?.tmbId) return String(chat.tmbId);
    return resource.tmbId;
  })();

  const sandboxUserId = resolveSandboxUserId
    ? await resolveAppChatSandboxUserId({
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
    authType: resource.authType,
    apiKeyId: resource.apiKeyId,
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
