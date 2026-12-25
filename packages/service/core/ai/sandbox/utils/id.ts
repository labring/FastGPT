/**
 * 沙盒共用工具：根据标准 chat source 与鉴权主体计算运行态 sandboxUserId 与 sandboxId。
 *
 * 只处理主体命名空间映射与 app/skillEdit 的 id 规则，不查询数据库或 provider。
 */
import { createHash } from 'node:crypto';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { generateSandboxId } from '@fastgpt/global/core/ai/sandbox/constants';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { isAppSandboxSourceType } from '@fastgpt/global/common/chat/source';

export type AppSandboxPrincipal =
  | {
      type: 'member';
      tmbId: string;
    }
  | {
      type: 'share';
      outLinkId: string;
      outLinkUid: string;
    }
  | {
      type: 'channel';
      outLinkId: string;
      chatUserId?: string;
    }
  | {
      type: 'appApiKey';
      appId: string;
      apiKeyId?: string;
      customUid?: string;
    }
  | {
      type: 'personalApiKey';
      tmbId: string;
      apiKeyId?: string;
      customUid?: string;
    };

const sha256Prefix32 = (input: string) =>
  createHash('sha256').update(input).digest('hex').slice(0, 32);

const requireNonEmptyId = (value: string | undefined, label: string): string => {
  const normalized = value ? normalizeEntityId(String(value)) : '';
  if (!normalized) {
    throw new Error(`${label} is required to resolve sandbox principal`);
  }
  return normalized;
};

/**
 * 将 App 级调用主体映射为隔离的沙盒逻辑用户标识（单一事实源，API 与工作流运行时共用）：
 * - 站内已认证成员保留裸 `tmbId`（24 位 hex，不含 `:`），实现存量容器/PVC 零迁移；
 * - 所有外部外链、渠道、单应用 Key 与 `customUid` 平面使用带冒号前缀的定长 SHA-256 截断哈希
 *   （38–43 ASCII 字符，严格 ≤ 128 字符，以 `\0` 分隔防拼接碰撞，永不与 24 位 hex `tmbId` 碰撞）。
 */
export const resolveAppSandboxUserId = (principal: AppSandboxPrincipal): string => {
  switch (principal.type) {
    case 'member':
      return requireNonEmptyId(principal.tmbId, 'tmbId');
    case 'share': {
      const outLinkId = requireNonEmptyId(principal.outLinkId, 'outLinkId');
      if (!principal.outLinkUid) {
        throw new Error('outLinkUid is required to resolve share sandbox principal');
      }
      return `share:${sha256Prefix32(`${outLinkId}\0${principal.outLinkUid}`)}`;
    }
    case 'channel': {
      const outLinkId = requireNonEmptyId(principal.outLinkId, 'outLinkId');
      return `channel:${sha256Prefix32(`${outLinkId}\0${principal.chatUserId || 'anonymous'}`)}`;
    }
    case 'appApiKey': {
      if (principal.customUid) {
        const appId = requireNonEmptyId(principal.appId, 'appId');
        return `app-apikey:${sha256Prefix32(`${appId}\0${principal.customUid}`)}`;
      }
      const apiKeyId = requireNonEmptyId(principal.apiKeyId, 'apiKeyId');
      return `apikey:${sha256Prefix32(`${apiKeyId}\0default`)}`;
    }
    case 'personalApiKey': {
      if (principal.customUid) {
        const apiKeyId = requireNonEmptyId(principal.apiKeyId, 'apiKeyId');
        return `apikey:${sha256Prefix32(`${apiKeyId}\0${principal.customUid}`)}`;
      }
      return requireNonEmptyId(principal.tmbId, 'tmbId');
    }
    default: {
      const exhaustiveCheck: never = principal;
      throw new Error(`Unsupported sandbox principal: ${exhaustiveCheck}`);
    }
  }
};

/**
 * 网页外链沙盒主体解析：仅在服务端确认已认证站内成员（allowAnonymous === false）时复用裸 tmbId，
 * 其余公开/匿名/hookUrl 外链统一隔离到 `share:<hash>` 命名空间。
 */
export const resolveShareSandboxUserId = ({
  hasVerifiedMember,
  tmbId,
  outLinkId,
  outLinkUid
}: {
  hasVerifiedMember: boolean;
  tmbId: string;
  outLinkId: string;
  outLinkUid: string;
}): string =>
  hasVerifiedMember
    ? resolveAppSandboxUserId({ type: 'member', tmbId })
    : resolveAppSandboxUserId({
        type: 'share',
        outLinkId,
        outLinkUid
      });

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
