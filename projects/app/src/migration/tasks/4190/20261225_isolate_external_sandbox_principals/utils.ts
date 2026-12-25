import { getErrorMessage } from '@fastgpt/global/common/error/utils';
import { ENTITY_ID_REGEX, isValidEntityId } from '@fastgpt/global/common/string/entityId';
import {
  generateSandboxId,
  SandboxInstanceStatusEnum
} from '@fastgpt/global/core/ai/sandbox/constants';
import { ChatSourceEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { SandboxArchiveInfoReadSchema } from '@fastgpt/dal/db/repos/sandboxInstance/repo.type';
import { parseRestorableSandboxArchive } from '@fastgpt/service/core/ai/sandbox/application/archive';
import { resolveAppSandboxUserId } from '@fastgpt/service/core/ai/sandbox/utils/id';
import { CHANNEL_CHAT_SOURCES } from '@fastgpt/service/core/chat/auth';

const ISOLATED_PREFIX_PATTERN = `(?:${['share', 'channel', 'apikey', 'app-apikey'].join('|')}):`;
export const ISOLATED_SANDBOX_USER_PREFIX_RE = new RegExp(`^${ISOLATED_PREFIX_PATTERN}`);

/** 预筛选正则：仅排除精确 24-hex 站内 tmbId（带 `$` 锚点防漏迁 32-hex 外部 UID）及已隔离前缀。 */
export const LEGACY_EXTERNAL_USER_ID_EXCLUDE_RE = new RegExp(
  `^(?:${ENTITY_ID_REGEX.source.slice(1, -1)}$|${ISOLATED_PREFIX_PATTERN})`
);

export const isLegacyExternalSandboxUserId = (userId: string): boolean =>
  Boolean(userId) && !isValidEntityId(userId) && !ISOLATED_SANDBOX_USER_PREFIX_RE.test(userId);

export const isIsolatedSandboxUserId = (userId: string): boolean =>
  ISOLATED_SANDBOX_USER_PREFIX_RE.test(userId);

export type ChatPrincipalGroup = {
  source?: string | null;
  psType?: string | null;
  psId?: string | null;
};

export type ResolvedChatPublishOrigin = { type: string; id: string };

/**
 * 唯一性门禁：从 `(appId, outLinkUid)` 去重会话来源中提取唯一可信 `(publishSource.type, publishSource.id)`；
 * 任一匹配分组缺失完整渠道归属（缺 `publishSource.id`/`type`）、与 `source` 冲突或跨多来源/多渠道时返回 `null`。
 */
export const resolveUniqueChatPublishOrigin = (
  groups: readonly ChatPrincipalGroup[]
): ResolvedChatPublishOrigin | null => {
  if (groups.length === 0) return null;

  let origin: ResolvedChatPublishOrigin | null = null;
  for (const group of groups) {
    const source = typeof group.source === 'string' ? group.source.trim() : '';
    const psType = typeof group.psType === 'string' ? group.psType.trim() : '';
    const psId = typeof group.psId === 'string' ? group.psId.trim() : '';
    if (!psType || !psId || (source && source !== psType)) return null;
    if (!origin) {
      origin = { type: psType, id: psId };
    } else if (origin.type !== psType || origin.id !== psId) {
      return null;
    }
  }
  return origin;
};

/** 复用主业务 `resolveAppSandboxUserId` + `generateSandboxId` 映射隔离后的 `(userId, sandboxId)`。 */
export const resolveMigratedSandboxIdentity = ({
  sourceId,
  legacyUserId,
  origin,
  apiKey
}: {
  sourceId: string;
  legacyUserId: string;
  origin: ResolvedChatPublishOrigin;
  apiKey?: { type: ApiKeyTypeEnum; tmbId: string } | null;
}): { userId: string; sandboxId: string } | null => {
  const newUserId = (() => {
    if (origin.type === ChatSourceEnum.share) {
      return resolveAppSandboxUserId({
        type: 'share',
        outLinkId: origin.id,
        outLinkUid: legacyUserId
      });
    }
    if (CHANNEL_CHAT_SOURCES.has(origin.type)) {
      return resolveAppSandboxUserId({
        type: 'channel',
        outLinkId: origin.id,
        chatUserId: legacyUserId
      });
    }
    if (origin.type === ChatSourceEnum.api && apiKey) {
      if (apiKey.type === ApiKeyTypeEnum.app) {
        return resolveAppSandboxUserId({
          type: 'appApiKey',
          appId: sourceId,
          apiKeyId: origin.id,
          customUid: legacyUserId
        });
      }
      if (apiKey.type === ApiKeyTypeEnum.personal) {
        return resolveAppSandboxUserId({
          type: 'personalApiKey',
          tmbId: apiKey.tmbId,
          apiKeyId: origin.id,
          customUid: legacyUserId
        });
      }
    }
    return null;
  })();

  if (!newUserId || !isIsolatedSandboxUserId(newUserId)) return null;
  return {
    userId: newUserId,
    sandboxId: generateSandboxId({
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      userId: newUserId
    })
  };
};

/** 复用业务侧 `parseRestorableSandboxArchive` 严格校验 tar.zst 归档可恢复且 objectKey 非空。 */
export const hasRestorableArchive = (storage: unknown): boolean => {
  if (
    !storage ||
    typeof storage !== 'object' ||
    Array.isArray(storage) ||
    !('archive' in storage)
  ) {
    return false;
  }
  const parsed = SandboxArchiveInfoReadSchema.safeParse(storage.archive);
  if (!parsed.success) return false;
  const restorable = parseRestorableSandboxArchive(parsed.data);
  return Boolean(restorable && restorable.objectKey.trim().length > 0);
};

/** 校验隔离命名空间下的持久化沙盒不变量：sandboxId 与 (app, sourceId, userId) 一致，且已归档记录可恢复。 */
export const validateIsolatedSandboxRecord = (doc: {
  sourceId: string;
  userId: string;
  sandboxId: string;
  status: string;
  storage?: unknown;
}): string | null => {
  const expectedSandboxId = generateSandboxId({
    sourceType: ChatSourceTypeEnum.app,
    sourceId: doc.sourceId,
    userId: doc.userId
  });
  if (doc.sandboxId !== expectedSandboxId) {
    return 'Isolated sandboxId does not match expected app principal namespace';
  }
  if (doc.status === SandboxInstanceStatusEnum.archived && !hasRestorableArchive(doc.storage)) {
    return 'Archived isolated sandbox is missing restorable tar.zst archive metadata';
  }
  return null;
};

export const formatMigrationFailureMessage = (error: unknown, fallback: string): string => {
  const message = getErrorMessage(error, fallback).replace(/\s+/g, ' ').trim();
  return (message || fallback).slice(0, 500);
};
