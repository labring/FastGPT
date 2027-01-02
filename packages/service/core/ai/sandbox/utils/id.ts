/**
 * 沙盒共用工具：根据标准 chat source 与鉴权主体计算运行态 sandboxUserId 与 sandboxId。
 *
 * 只处理主体命名空间映射与 app/skillEdit 的 id 规则，不查询数据库或 provider。
 */
import { createHash } from 'node:crypto';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import {
  generateSandboxId,
  SANDBOX_USER_ID_CHAT_METADATA_KEY
} from '@fastgpt/global/core/ai/sandbox/constants';
import { ChatSourceEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { isAppSandboxSourceType } from '@fastgpt/global/common/chat/source';

export type AppSandboxPrincipal =
  | { type: 'member'; tmbId: string }
  | { type: 'channel'; appId: string; outLinkId?: string; uid?: string }
  | { type: 'outlink'; outLinkId: string; uid?: string }
  | { type: 'appApiKey'; appId: string; customUid?: string };

/** 已隔离的站外 App 沙盒主体命名空间前缀（与 24-hex 成员 ID 及存量裸外部 ID 互斥）。 */
export const ISOLATED_SANDBOX_USER_ID_RE = /^(?:outlink|channel|app-apikey):/;

/** 归入 `channel:` 隔离命名空间的已知第三方发布渠道白名单（未回填/未知来源严格 fail-closed）。 */
export const SANDBOX_CHANNEL_CHAT_SOURCES = [
  ChatSourceEnum.feishu,
  ChatSourceEnum.official_account,
  ChatSourceEnum.wecom,
  ChatSourceEnum.wechat,
  ChatSourceEnum.dingtalk
] as const;

const SANDBOX_CHANNEL_CHAT_SOURCE_SET = new Set<string>(SANDBOX_CHANNEL_CHAT_SOURCES);

export const isSandboxChannelChatSource = (source?: string | null): boolean =>
  Boolean(source && SANDBOX_CHANNEL_CHAT_SOURCE_SET.has(source));

const sha256Prefix32 = (input: string) =>
  createHash('sha256').update(input).digest('hex').slice(0, 32);

const requireId = (value: string | undefined, label: string): string => {
  const normalized = value ? normalizeEntityId(String(value)) : '';
  if (!normalized) throw new Error(`${label} is required to resolve sandbox principal`);
  return normalized;
};

/** 映射 App 沙盒隔离主体（`member` / `channel` / `outlink` / `appApiKey`，非 `member` 均带冒号前缀且 ≤ 43 字符）。 */
export const resolveAppSandboxUserId = (principal: AppSandboxPrincipal): string => {
  if (principal.type === 'member') return requireId(principal.tmbId, 'tmbId');
  if (principal.type === 'channel') {
    const uid = principal.uid?.trim();
    if (uid) {
      return `channel:${sha256Prefix32(`${requireId(principal.appId, 'appId')}\0${uid}`)}`;
    }
    return `channel:${sha256Prefix32(`anonymous\0${requireId(principal.outLinkId, 'outLinkId')}`)}`;
  }
  if (principal.type === 'outlink') {
    const outLinkId = requireId(principal.outLinkId, 'outLinkId');
    return `outlink:${sha256Prefix32(`${outLinkId}\0${principal.uid || 'anonymous'}`)}`;
  }
  const appId = requireId(principal.appId, 'appId');
  const keyInput = principal.customUid ? `${appId}\0${principal.customUid}` : `default\0${appId}`;
  return `app-apikey:${sha256Prefix32(keyInput)}`;
};

/** 应用 API Key 沙盒主体解析（无 `customUid` 时按 `default\0appId` 归口，支持同应用 Key 轮换续聊）。 */
export const resolveAppApiKeySandboxUserId = (params: { appId: string; customUid?: string }) =>
  resolveAppSandboxUserId({
    type: 'appApiKey',
    appId: params.appId,
    customUid: params.customUid || undefined
  });

/** 网页外链沙盒主体解析：已认证登录成员复用裸 `tmbId`，公开/匿名/hookUrl 外链隔离到 `outlink:`。 */
export const resolveShareSandboxUserId = (p: {
  hasVerifiedMember: boolean;
  tmbId: string;
  outLinkId: string;
  uid: string;
}): string =>
  p.hasVerifiedMember
    ? resolveAppSandboxUserId({ type: 'member', tmbId: p.tmbId })
    : resolveAppSandboxUserId({ type: 'outlink', outLinkId: p.outLinkId, uid: p.uid });

/** 读取会话 metadata 中服务端落盘的非空不可变 `sandboxUserId`。 */
export const getStoredChatSandboxUserId = (
  metadata?: Record<string, unknown> | null
): string | undefined => {
  const value = metadata?.[SANDBOX_USER_ID_CHAT_METADATA_KEY];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
};

/** 将调用用户收敛为 v2 Sandbox 逻辑身份使用的 userId。 */
export const getSandboxUserId = ({
  sourceType,
  userId
}: {
  sourceType: ChatSourceTypeEnum;
  userId: string;
}) => {
  if (isAppSandboxSourceType(sourceType)) {
    return userId;
  }

  if (sourceType === ChatSourceTypeEnum.skillEdit) {
    return ChatSourceTypeEnum.skillEdit;
  }

  if (sourceType === ChatSourceTypeEnum.chatAgentHelper) {
    throw new Error('ChatAgentHelper source does not support sandbox identity');
  }

  const exhaustiveCheck: never = sourceType;
  throw new Error(`Unsupported chat source type: ${exhaustiveCheck}`);
};

/** 根据标准 chat source 语义计算本轮 Agent sandboxId。 */
export const getRunningSandboxId = ({
  sourceType,
  sourceId,
  userId
}: {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  userId: string;
}) => {
  return generateSandboxId({
    sourceType,
    sourceId,
    userId: getSandboxUserId({ sourceType, userId })
  });
};
