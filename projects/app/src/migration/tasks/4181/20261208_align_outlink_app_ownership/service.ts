import { isValidEntityId } from '@fastgpt/global/common/string/entityId';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { Types, connectionMongo } from '@fastgpt/service/common/mongo';
import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';
import { AppCollectionName } from '@fastgpt/service/core/app/schema';

const OUT_LINK_COLLECTION_NAME = 'outlinks';

type RawOutLinkOwnershipDoc = {
  _id: Types.ObjectId;
  shareId?: unknown;
  teamId?: unknown;
  tmbId?: unknown;
  appId?: unknown;
  type?: unknown;
};

type RawAppOwnershipDoc = {
  _id: Types.ObjectId;
  teamId?: unknown;
  tmbId?: unknown;
};

type SingleRecordAlignOutcome = 'noop' | 'aligned' | 'deduplicated' | 'orphan';

/** 标识可归因到单条存量记录的数据异常，与底层数据库故障隔离以便分批上报失败快照。 */
class OutLinkOwnershipRecordError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OutLinkOwnershipRecordError';
  }
}

export type OutLinkOwnershipAlignBatchResult = {
  alignedCount: number;
  deduplicatedCount: number;
  orphanCount: number;
  failures: Map<string, string>;
};

export type OutLinkOwnershipValidationRecord = {
  id: string;
  message: string;
};

export type OutLinkOwnershipValidationBatchResult = {
  lastId: string | null;
  scanned: number;
  invalidRecords: OutLinkOwnershipValidationRecord[];
};

const getOutLinksCollection = () =>
  connectionMongo.connection.collection<RawOutLinkOwnershipDoc>(OUT_LINK_COLLECTION_NAME);

const getAppsCollection = () =>
  connectionMongo.connection.collection<RawAppOwnershipDoc>(AppCollectionName);

const tryObjectId = (value: unknown): Types.ObjectId | null => {
  if (value instanceof Types.ObjectId) return value;
  if (typeof value === 'string' && isValidEntityId(value)) {
    return new Types.ObjectId(value);
  }
  return null;
};

const isExactObjectIdMatch = (value: unknown, expected: Types.ObjectId): boolean =>
  value instanceof Types.ObjectId && value.equals(expected);

const buildExactValueFilter = (value: unknown) =>
  value === undefined ? { $exists: false } : { $eq: value };

/**
 * 读取 `outlinks` 集合的固定 `_id` 上界与初始总量，用于分批断点续跑初始化。
 */
export const readOutLinkOwnershipAlignBounds = async (): Promise<{
  endId: string | null;
  total: number;
}> => {
  const collection = getOutLinksCollection();
  const last = await collection.findOne({}, { projection: { _id: 1 }, sort: { _id: -1 } });
  const endId = last ? String(last._id) : null;
  const total = endId
    ? await collection.countDocuments({ _id: { $lte: new Types.ObjectId(endId) } })
    : 0;
  return { endId, total };
};

/**
 * 在固定 `_id` 上界内按 `_id` 升序分批读取下一批待检查 `outlinks` 记录 ID。
 */
export const readOutLinkOwnershipBatchIds = async ({
  endId,
  lastId,
  limit
}: {
  endId: string;
  lastId: string | null;
  limit: number;
}): Promise<string[]> => {
  const records = await getOutLinksCollection()
    .find(
      {
        _id: {
          $lte: new Types.ObjectId(endId),
          ...(lastId ? { $gt: new Types.ObjectId(lastId) } : {})
        }
      },
      { projection: { _id: 1 } }
    )
    .sort({ _id: 1 })
    .hint({ _id: 1 })
    .limit(limit)
    .toArray();
  return records.map((record) => String(record._id));
};

/**
 * 在事务内原子对齐单条归属失配的 `outlinks` 记录：
 * - `playground` 渠道遵循单应用单一配置不变量：目标团队尚无配置时原地迁入（完整保留原配置与 `shareId`），
 *   目标团队已有配置时保留既有目标记录并清理跨团队重复项，避免产生双份 Playground 配置；
 * - 其他发布渠道（`share` / 飞书 / 钉钉 / 企微 / 微信等）允许同应用多条渠道共存：校验目标团队无同 `shareId` 冲突后
 *   原地对齐 `teamId` 与 `tmbId`，完整保留原配置、第三方凭据与 `shareId`。
 */
const alignSingleMismatchedOutLink = async (
  outLinkId: Types.ObjectId
): Promise<SingleRecordAlignOutcome> =>
  mongoSessionRun(async (session) => {
    const outLinksCollection = getOutLinksCollection();
    const appsCollection = getAppsCollection();

    const current = await outLinksCollection.findOne(
      { _id: outLinkId },
      { projection: { _id: 1, shareId: 1, teamId: 1, tmbId: 1, appId: 1, type: 1 }, session }
    );
    if (!current) return 'noop';

    const currentAppOid = tryObjectId(current.appId);
    if (currentAppOid === null) return 'orphan';

    const currentApp = await appsCollection.findOne(
      { _id: currentAppOid },
      { projection: { _id: 1, teamId: 1, tmbId: 1 }, session }
    );
    if (!currentApp) return 'orphan';

    const targetTeamOid = tryObjectId(currentApp.teamId);
    const targetTmbOid = tryObjectId(currentApp.tmbId);
    if (targetTeamOid === null || targetTmbOid === null) {
      throw new OutLinkOwnershipRecordError(
        'Associated app is missing valid teamId or tmbId ownership'
      );
    }

    if (
      isExactObjectIdMatch(current.teamId, targetTeamOid) &&
      isExactObjectIdMatch(current.appId, currentAppOid)
    ) {
      return 'noop';
    }

    // 若原本就在同一团队（例如仅历史存储类型为字符串），保留原成员归属；跨团队错挂则对齐到应用负责人。
    const currentTeamOid = tryObjectId(current.teamId);
    const sameTeam = currentTeamOid !== null && currentTeamOid.equals(targetTeamOid);
    const nextTmbOid = sameTeam ? (tryObjectId(current.tmbId) ?? targetTmbOid) : targetTmbOid;

    const casFilter = {
      _id: current._id,
      teamId: buildExactValueFilter(current.teamId),
      appId: buildExactValueFilter(current.appId)
    };

    if (current.type === PublishChannelEnum.playground) {
      const existingTarget = await outLinksCollection.findOne(
        {
          teamId: targetTeamOid,
          appId: currentAppOid,
          type: PublishChannelEnum.playground,
          _id: { $ne: current._id }
        },
        { projection: { _id: 1 }, session }
      );

      if (existingTarget !== null) {
        const deleted = await outLinksCollection.deleteOne(
          {
            ...casFilter,
            type: PublishChannelEnum.playground
          },
          { session }
        );
        return deleted.deletedCount === 1 ? 'deduplicated' : 'noop';
      }

      const updated = await outLinksCollection.updateOne(
        {
          ...casFilter,
          type: PublishChannelEnum.playground
        },
        {
          $set: {
            teamId: targetTeamOid,
            tmbId: nextTmbOid,
            appId: currentAppOid
          }
        },
        { session }
      );
      return updated.modifiedCount === 1 ? 'aligned' : 'noop';
    }

    if (typeof current.shareId === 'string' && current.shareId.length > 0) {
      const conflictingTarget = await outLinksCollection.findOne(
        {
          shareId: current.shareId,
          teamId: targetTeamOid,
          _id: { $ne: current._id }
        },
        { projection: { _id: 1 }, session }
      );
      if (conflictingTarget !== null) {
        throw new OutLinkOwnershipRecordError(
          'Conflicting target outlink already exists with the same shareId'
        );
      }
    }

    const updated = await outLinksCollection.updateOne(
      casFilter,
      {
        $set: {
          teamId: targetTeamOid,
          tmbId: nextTmbOid,
          appId: currentAppOid
        }
      },
      { session }
    );
    return updated.modifiedCount === 1 ? 'aligned' : 'noop';
  });

/**
 * 按稳定 `_id` 批量检查并对齐 `outlinks` 的应用团队归属：
 * - 已与所属 `apps.teamId` 对齐的记录零写入跳过；
 * - 所属应用已删除的孤儿记录保守跳过并计数，不阻断启动；
 * - 单条数据冲突记录结构化失败明细，底层数据库异常直接抛出以阻止推进断点。
 */
export const alignOutLinkAppOwnershipBatch = async ({
  ids,
  signal
}: {
  ids: readonly string[];
  signal?: AbortSignal;
}): Promise<OutLinkOwnershipAlignBatchResult> => {
  const failures = new Map<string, string>();
  let alignedCount = 0;
  let deduplicatedCount = 0;
  let orphanCount = 0;

  const validOids = ids
    .map((id) => tryObjectId(id))
    .filter((oid): oid is Types.ObjectId => oid !== null);
  if (validOids.length === 0) {
    return { alignedCount, deduplicatedCount, orphanCount, failures };
  }

  const outLinks = await getOutLinksCollection()
    .find(
      { _id: { $in: validOids } },
      { projection: { _id: 1, shareId: 1, teamId: 1, tmbId: 1, appId: 1, type: 1 } }
    )
    .sort({ _id: 1 })
    .toArray();
  if (outLinks.length === 0) {
    return { alignedCount, deduplicatedCount, orphanCount, failures };
  }

  const appOidByHex = new Map<string, Types.ObjectId>();
  for (const doc of outLinks) {
    const appOid = tryObjectId(doc.appId);
    if (appOid !== null) {
      appOidByHex.set(String(appOid), appOid);
    }
  }

  const apps =
    appOidByHex.size > 0
      ? await getAppsCollection()
          .find(
            { _id: { $in: [...appOidByHex.values()] } },
            { projection: { _id: 1, teamId: 1, tmbId: 1 } }
          )
          .toArray()
      : [];
  const appById = new Map(apps.map((app) => [String(app._id), app]));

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
      const outcome = await alignSingleMismatchedOutLink(doc._id);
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
  const outLinks = await getOutLinksCollection()
    .find(
      {
        _id: {
          $lte: new Types.ObjectId(endId),
          ...(lastId ? { $gt: new Types.ObjectId(lastId) } : {})
        }
      },
      { projection: { _id: 1, teamId: 1, appId: 1, type: 1 } }
    )
    .sort({ _id: 1 })
    .hint({ _id: 1 })
    .limit(limit)
    .toArray();

  if (outLinks.length === 0) {
    return { lastId: null, scanned: 0, invalidRecords: [] };
  }

  const appOidByHex = new Map<string, Types.ObjectId>();
  for (const doc of outLinks) {
    const appOid = tryObjectId(doc.appId);
    if (appOid !== null) {
      appOidByHex.set(String(appOid), appOid);
    }
  }

  const apps =
    appOidByHex.size > 0
      ? await getAppsCollection()
          .find(
            { _id: { $in: [...appOidByHex.values()] } },
            { projection: { _id: 1, teamId: 1, tmbId: 1 } }
          )
          .toArray()
      : [];
  const appById = new Map(apps.map((app) => [String(app._id), app]));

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
