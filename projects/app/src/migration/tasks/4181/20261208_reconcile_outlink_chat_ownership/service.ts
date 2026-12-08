import {
  OutLinkOwnershipRecordError,
  alignBoundChatsTeamForOutLink,
  alignSingleMismatchedOutLink,
  getRestorableOutLinkChatSource,
  hasUnalignedBoundChatForOutLink,
  hasUnalignedLegacyShareChatForOutLink,
  isExactObjectIdMatch,
  loadOutLinksWithAppsByIds,
  loadOutLinksWithAppsInRange,
  preBindLegacyChatsForOutLink,
  tryObjectId,
  type OutLinkOwnershipValidationBatchResult,
  type OutLinkOwnershipValidationRecord
} from '../outlink_ownership_shared/service';

export type OutLinkChatOwnershipReconcileBatchResult = {
  alignedOutLinkCount: number;
  reconciledChatCount: number;
  deduplicatedCount: number;
  orphanCount: number;
  failures: Map<string, string>;
};

/**
 * 在旧版 App/Pro 节点退出后，按稳定 `_id` 批量收尾复核并修复发布渠道与关联会话的团队归属：
 * - 即使 `outlinks` 已属于目标应用团队（例如已由启动迁移对齐），对可恢复外部发布渠道仍按已绑定
 *   `publishSource.id`（及唯一可归属的未回填 `shareId`）修复滚动升级期间被旧节点 `finalizeChatRound`
 *   写回旧团队的在途会话；
 * - 若滚动升级窗口内旧节点在启动扫描上界之后又写入了新的跨团队渠道，一并原地对齐该渠道及其关联会话；
 * - Playground / APIKey 等不可恢复来源在渠道已对齐时跳过会话扫描；孤儿渠道保守跳过。
 */
export const reconcileOutLinkChatOwnershipBatch = async ({
  ids,
  batchSize = 200,
  assertActive,
  signal
}: {
  ids: readonly string[];
  batchSize?: number;
  assertActive?: () => Promise<void>;
  signal?: AbortSignal;
}): Promise<OutLinkChatOwnershipReconcileBatchResult> => {
  const failures = new Map<string, string>();
  let alignedOutLinkCount = 0;
  let reconciledChatCount = 0;
  let deduplicatedCount = 0;
  let orphanCount = 0;

  const { outLinks, appById } = await loadOutLinksWithAppsByIds(ids);
  if (outLinks.length === 0) {
    return {
      alignedOutLinkCount,
      reconciledChatCount,
      deduplicatedCount,
      orphanCount,
      failures
    };
  }

  for (const doc of outLinks) {
    signal?.throwIfAborted();

    const appOid = tryObjectId(doc.appId);
    if (appOid === null) {
      orphanCount += 1;
      continue;
    }

    const app = appById.get(String(appOid));
    if (!app) {
      orphanCount += 1;
      continue;
    }

    const appTeamOid = tryObjectId(app.teamId);
    const appTmbOid = tryObjectId(app.tmbId);
    if (appTeamOid === null || appTmbOid === null) {
      failures.set(String(doc._id), 'Associated app is missing valid teamId or tmbId ownership');
      continue;
    }

    const outLinkAlreadyAligned =
      isExactObjectIdMatch(doc.teamId, appTeamOid) && isExactObjectIdMatch(doc.appId, appOid);
    const restorable = getRestorableOutLinkChatSource(doc.type);

    try {
      if (!outLinkAlreadyAligned) {
        const aligned = await alignSingleMismatchedOutLink({
          outLinkId: doc._id,
          batchSize,
          assertActive,
          signal
        });
        reconciledChatCount += aligned.reconciledChatCount;
        if (aligned.outcome === 'aligned') {
          alignedOutLinkCount += 1;
        } else if (aligned.outcome === 'deduplicated') {
          deduplicatedCount += 1;
          continue;
        } else if (aligned.outcome === 'orphan') {
          orphanCount += 1;
          continue;
        }
      }

      if (restorable === null) {
        continue;
      }

      // 针对已对齐至目标团队的可恢复渠道，补扫被旧节点在途回答写回旧团队（或未回填）的关联会话。
      if (typeof doc.shareId === 'string' && doc.shareId.length > 0) {
        const preBind = await preBindLegacyChatsForOutLink({
          outLinkId: doc._id,
          shareId: doc.shareId,
          targetTeamOid: appTeamOid,
          currentAppOid: appOid,
          expectedChatSource: restorable.chatSource,
          batchSize,
          assertActive,
          signal
        });
        reconciledChatCount += preBind.updatedCount;
      }

      const bound = await alignBoundChatsTeamForOutLink({
        outLinkId: doc._id,
        targetTeamOid: appTeamOid,
        currentAppOid: appOid,
        expectedChatSource: restorable.chatSource,
        batchSize,
        assertActive,
        signal
      });
      reconciledChatCount += bound.updatedCount;
    } catch (error) {
      if (error instanceof OutLinkOwnershipRecordError) {
        failures.set(String(doc._id), error.message);
        continue;
      }
      throw error;
    }
  }

  return {
    alignedOutLinkCount,
    reconciledChatCount,
    deduplicatedCount,
    orphanCount,
    failures
  };
};

/**
 * 在固定 `_id` 上界内分批复验所有关联存活应用的 `outlinks` 及其可恢复渠道关联 `chats`
 * 均已最终对齐至对应 `apps.teamId`，防止旧节点尚未退出时提前将收尾任务标记为成功。
 */
export const validateOutLinkChatOwnershipBatch = async ({
  endId,
  lastId,
  limit,
  signal
}: {
  endId: string;
  lastId: string | null;
  limit: number;
  signal?: AbortSignal;
}): Promise<OutLinkOwnershipValidationBatchResult> => {
  const { outLinks, appById } = await loadOutLinksWithAppsInRange({ endId, lastId, limit });
  if (outLinks.length === 0) {
    return { lastId: null, scanned: 0, invalidRecords: [] };
  }

  const invalidRecords: OutLinkOwnershipValidationRecord[] = [];
  for (const doc of outLinks) {
    signal?.throwIfAborted();

    const appOid = tryObjectId(doc.appId);
    if (appOid === null) continue;

    const app = appById.get(String(appOid));
    if (!app) continue;

    const appTeamOid = tryObjectId(app.teamId);
    const appTmbOid = tryObjectId(app.tmbId);
    if (appTeamOid === null || appTmbOid === null) {
      invalidRecords.push({
        id: String(doc._id),
        message: 'Associated app is missing valid teamId or tmbId ownership'
      });
      continue;
    }

    if (!isExactObjectIdMatch(doc.teamId, appTeamOid) || !isExactObjectIdMatch(doc.appId, appOid)) {
      invalidRecords.push({
        id: String(doc._id),
        message: 'OutLink ownership is not aligned with its associated app team'
      });
      continue;
    }

    const restorable = getRestorableOutLinkChatSource(doc.type);
    if (restorable === null) continue;

    const hasBoundMismatch = await hasUnalignedBoundChatForOutLink({
      outLinkId: doc._id,
      targetTeamOid: appTeamOid,
      appOid,
      expectedChatSource: restorable.chatSource,
      signal
    });
    if (hasBoundMismatch) {
      invalidRecords.push({
        id: String(doc._id),
        message: 'Bound chats for outlink are not aligned with its associated app team'
      });
      continue;
    }

    if (typeof doc.shareId === 'string' && doc.shareId.length > 0) {
      const hasLegacyShareMismatch = await hasUnalignedLegacyShareChatForOutLink({
        shareId: doc.shareId,
        targetTeamOid: appTeamOid,
        appOid,
        expectedChatSource: restorable.chatSource,
        signal
      });
      if (hasLegacyShareMismatch) {
        invalidRecords.push({
          id: String(doc._id),
          message:
            'Legacy unbackfilled chats for outlink are not aligned with its associated app team'
        });
      }
    }
  }

  return {
    lastId: String(outLinks.at(-1)!._id),
    scanned: outLinks.length,
    invalidRecords
  };
};
