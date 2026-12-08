import {
  OutLinkOwnershipRecordError,
  alignSingleMismatchedOutLink,
  isExactObjectIdMatch,
  loadOutLinksWithAppsByIds,
  loadOutLinksWithAppsInRange,
  tryObjectId,
  type OutLinkOwnershipValidationBatchResult,
  type OutLinkOwnershipValidationRecord
} from '../outlink_ownership_shared/service';

export type OutLinkOwnershipAlignBatchResult = {
  alignedCount: number;
  deduplicatedCount: number;
  orphanCount: number;
  failures: Map<string, string>;
};

/**
 * 按稳定 `_id` 批量检查并对齐 `outlinks` 的应用团队归属：
 * - 已与所属 `apps.teamId` 对齐的记录零写入跳过；
 * - 所属应用已删除的孤儿记录保守跳过并计数，不阻断启动；
 * - 单条数据冲突记录结构化失败明细，底层数据库异常直接抛出以阻止推进断点。
 */
export const alignOutLinkAppOwnershipBatch = async ({
  ids,
  batchSize = 200,
  assertActive,
  signal
}: {
  ids: readonly string[];
  batchSize?: number;
  assertActive?: () => Promise<void>;
  signal?: AbortSignal;
}): Promise<OutLinkOwnershipAlignBatchResult> => {
  const failures = new Map<string, string>();
  let alignedCount = 0;
  let deduplicatedCount = 0;
  let orphanCount = 0;

  const { outLinks, appById } = await loadOutLinksWithAppsByIds(ids);
  if (outLinks.length === 0) {
    return { alignedCount, deduplicatedCount, orphanCount, failures };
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

    if (isExactObjectIdMatch(doc.teamId, appTeamOid) && isExactObjectIdMatch(doc.appId, appOid)) {
      continue;
    }

    try {
      const { outcome } = await alignSingleMismatchedOutLink({
        outLinkId: doc._id,
        batchSize,
        assertActive,
        signal
      });
      if (outcome === 'aligned') {
        alignedCount += 1;
      } else if (outcome === 'deduplicated') {
        deduplicatedCount += 1;
      } else if (outcome === 'orphan') {
        orphanCount += 1;
      }
    } catch (error) {
      if (error instanceof OutLinkOwnershipRecordError) {
        failures.set(String(doc._id), error.message);
        continue;
      }
      throw error;
    }
  }

  return { alignedCount, deduplicatedCount, orphanCount, failures };
};

/**
 * 在固定 `_id` 上界内分批复验所有关联存活应用的 `outlinks` 均已对齐至对应 `apps.teamId`。
 */
export const validateOutLinkAppOwnershipBatch = async ({
  endId,
  lastId,
  limit
}: {
  endId: string;
  lastId: string | null;
  limit: number;
}): Promise<OutLinkOwnershipValidationBatchResult> => {
  const { outLinks, appById } = await loadOutLinksWithAppsInRange({ endId, lastId, limit });
  if (outLinks.length === 0) {
    return { lastId: null, scanned: 0, invalidRecords: [] };
  }

  const invalidRecords: OutLinkOwnershipValidationRecord[] = [];
  for (const doc of outLinks) {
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
    }
  }

  return {
    lastId: String(outLinks.at(-1)!._id),
    scanned: outLinks.length,
    invalidRecords
  };
};
