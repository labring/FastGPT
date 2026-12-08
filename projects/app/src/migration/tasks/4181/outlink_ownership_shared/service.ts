import { z } from 'zod';
import { isValidEntityId } from '@fastgpt/global/common/string/entityId';
import { type ChatSourceEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { getChatSourceByPublishChannel } from '@fastgpt/global/core/chat/utils';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { Types, connectionMongo } from '@fastgpt/service/common/mongo';
import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';
import { AppCollectionName } from '@fastgpt/service/core/app/schema';
import { chatCollectionName } from '@fastgpt/service/core/chat/constants';
import {
  LegacyPublishSourceRecordSchema,
  RESTORABLE_OUTLINK_CHAT_SOURCES,
  StoredPublishSourceSchema,
  canRestoreOutLinkReference
} from '../../4180/20261104_backfill_chat_publish_source/utils';

const OUT_LINK_COLLECTION_NAME = 'outlinks';

const RESTORABLE_OUTLINK_CHANNEL_SOURCE_MAP = new Map<
  string,
  { channelType: PublishChannelEnum; chatSource: ChatSourceEnum }
>(
  Object.values(PublishChannelEnum).flatMap((channelType) => {
    const chatSource = getChatSourceByPublishChannel(channelType);
    return RESTORABLE_OUTLINK_CHAT_SOURCES.has(chatSource)
      ? [[channelType, { channelType, chatSource }]]
      : [];
  })
);

const LEGACY_CHAT_PROJECTION = {
  _id: 1,
  teamId: 1,
  appId: 1,
  sourceType: 1,
  source: 1,
  shareId: 1,
  sourceName: 1,
  publishSource: 1
} as const;

const BOUND_CHAT_PROJECTION = {
  _id: 1,
  teamId: 1,
  appId: 1,
  sourceType: 1,
  publishSource: 1
} as const;

// 复用 4180 已发布的历史会话契约；sourceName 不参与渠道归属匹配，仅放宽该字段容错以免脏值阻断绑定，CAS 仍按原值比较。
const LegacyChatPreBindSchema = LegacyPublishSourceRecordSchema.extend({
  sourceName: z.unknown().optional()
});

type LegacyChatPreBindRecord = z.infer<typeof LegacyChatPreBindSchema>;

export type RawOutLinkOwnershipDoc = {
  _id: Types.ObjectId;
  shareId?: unknown;
  teamId?: unknown;
  tmbId?: unknown;
  appId?: unknown;
  type?: unknown;
};

export type RawAppOwnershipDoc = {
  _id: Types.ObjectId;
  teamId?: unknown;
  tmbId?: unknown;
};

type RawLegacyChatDoc = {
  _id: Types.ObjectId;
  teamId?: unknown;
  appId?: unknown;
  sourceType?: unknown;
  source?: unknown;
  shareId?: unknown;
  sourceName?: unknown;
  publishSource?: unknown;
};

type PreBindOutLinkSnapshot = {
  shareId: unknown;
  teamId: unknown;
  appId: unknown;
  targetTeamOid: Types.ObjectId;
  type: PublishChannelEnum;
};

export type SingleRecordAlignOutcome = 'noop' | 'aligned' | 'deduplicated' | 'orphan';

export type OutLinkOwnershipValidationRecord = {
  id: string;
  message: string;
};

export type OutLinkOwnershipValidationBatchResult = {
  lastId: string | null;
  scanned: number;
  invalidRecords: OutLinkOwnershipValidationRecord[];
};

/** 标识可归因到单条存量记录的数据异常，与底层数据库故障隔离以便分批上报失败快照。 */
export class OutLinkOwnershipRecordError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OutLinkOwnershipRecordError';
  }
}

const getOutLinksCollection = () =>
  connectionMongo.connection.collection<RawOutLinkOwnershipDoc>(OUT_LINK_COLLECTION_NAME);

const getAppsCollection = () =>
  connectionMongo.connection.collection<RawAppOwnershipDoc>(AppCollectionName);

const getChatsCollection = () =>
  connectionMongo.connection.collection<RawLegacyChatDoc>(chatCollectionName);

const extractRawPublishSourceId = (publishSource: unknown): unknown =>
  typeof publishSource === 'object' && publishSource !== null && 'id' in publishSource
    ? publishSource.id
    : undefined;

export const tryObjectId = (value: unknown): Types.ObjectId | null => {
  if (value instanceof Types.ObjectId) return value;
  if (typeof value === 'string' && isValidEntityId(value)) {
    return new Types.ObjectId(value);
  }
  return null;
};

export const isExactObjectIdMatch = (value: unknown, expected: Types.ObjectId): boolean =>
  value instanceof Types.ObjectId && value.equals(expected);

const isSameBsonScalar = (left: unknown, right: unknown): boolean => {
  if (left instanceof Types.ObjectId && right instanceof Types.ObjectId) {
    return left.equals(right);
  }
  return Object.is(left, right);
};

const buildExactValueFilter = (value: unknown) =>
  value === undefined ? { $exists: false } : { $eq: value };

/** 仅可恢复外链引用的发布渠道类型返回对应聊天来源，Playground / APIKey 等返回 null。 */
export const getRestorableOutLinkChatSource = (
  channelType: unknown
): { channelType: PublishChannelEnum; chatSource: ChatSourceEnum } | null =>
  typeof channelType === 'string'
    ? (RESTORABLE_OUTLINK_CHANNEL_SOURCE_MAP.get(channelType) ?? null)
    : null;

/** 复用 4180 来源恢复判定，校验未回填会话是否与目标发布渠道（及可选原团队）严格匹配。 */
const matchesLegacyChatForOutLink = (
  record: LegacyChatPreBindRecord,
  expected: {
    teamId?: string;
    appId: string;
    shareId: string;
    chatSource: ChatSourceEnum;
  }
): boolean =>
  canRestoreOutLinkReference(record) &&
  record.shareId === expected.shareId &&
  (expected.teamId === undefined || record.teamId === expected.teamId) &&
  record.appId === expected.appId &&
  record.source === expected.chatSource;

/** 校验目标团队无同 shareId 冲突，且原团队/应用下不存在多个同 shareId 歧义渠道。 */
const assertNoShareIdOwnershipConflict = ({
  relatedChannels,
  targetTeamOid,
  currentTeamOid,
  currentAppOid,
  sameTeam
}: {
  relatedChannels: readonly Pick<RawOutLinkOwnershipDoc, '_id' | 'teamId' | 'appId'>[];
  targetTeamOid: Types.ObjectId;
  currentTeamOid: Types.ObjectId | null;
  currentAppOid: Types.ObjectId;
  sameTeam: boolean;
}) => {
  for (const related of relatedChannels) {
    const relatedTeamOid = tryObjectId(related.teamId);
    if (relatedTeamOid !== null && relatedTeamOid.equals(targetTeamOid)) {
      throw new OutLinkOwnershipRecordError(
        'Conflicting target outlink already exists with the same shareId'
      );
    }
    if (
      !sameTeam &&
      currentTeamOid !== null &&
      relatedTeamOid !== null &&
      relatedTeamOid.equals(currentTeamOid)
    ) {
      const relatedAppOid = tryObjectId(related.appId);
      if (relatedAppOid !== null && relatedAppOid.equals(currentAppOid)) {
        throw new OutLinkOwnershipRecordError(
          'Legacy shareId matches multiple outlinks in the same team and app'
        );
      }
    }
  }
};

/** 校验会话的 sourceType、appId 与严格落库 publishSource 是否精确绑定至指定渠道。 */
const matchBoundChatChannelIdentity = (
  raw: RawLegacyChatDoc,
  expected: {
    appOid: Types.ObjectId;
    outLinkId: Types.ObjectId;
    chatSource: ChatSourceEnum;
  }
): { rawPublishSourceId: unknown } | null => {
  if (raw.sourceType !== undefined && raw.sourceType !== ChatSourceTypeEnum.app) {
    return null;
  }
  const rawAppOid = tryObjectId(raw.appId);
  if (rawAppOid === null || !rawAppOid.equals(expected.appOid)) {
    return null;
  }
  const parsedSource = StoredPublishSourceSchema.safeParse(raw.publishSource);
  if (!parsedSource.success || parsedSource.data.type !== expected.chatSource) {
    return null;
  }
  const sourceIdOid = tryObjectId(parsedSource.data.id);
  if (sourceIdOid === null || !sourceIdOid.equals(expected.outLinkId)) {
    return null;
  }
  return { rawPublishSourceId: extractRawPublishSourceId(raw.publishSource) };
};

/** 校验已绑定 publishSource.id 的会话是否仍待对齐团队归属；收尾模式下对非法 teamId 显式报错。 */
const matchBoundChatForTeamAlignment = (
  raw: RawLegacyChatDoc,
  expected: {
    currentTeamOid?: Types.ObjectId;
    targetTeamOid: Types.ObjectId;
    appOid: Types.ObjectId;
    outLinkId: Types.ObjectId;
    chatSource: ChatSourceEnum;
  }
): { rawPublishSourceId: unknown } | null => {
  const identity = matchBoundChatChannelIdentity(raw, {
    appOid: expected.appOid,
    outLinkId: expected.outLinkId,
    chatSource: expected.chatSource
  });
  if (identity === null) {
    return null;
  }

  const rawTeamOid = tryObjectId(raw.teamId);
  if (expected.currentTeamOid !== undefined) {
    if (rawTeamOid === null || !rawTeamOid.equals(expected.currentTeamOid)) {
      return null;
    }
    return identity;
  }

  if (isExactObjectIdMatch(raw.teamId, expected.targetTeamOid)) {
    return null;
  }
  if (rawTeamOid === null) {
    throw new OutLinkOwnershipRecordError('Bound chat has invalid teamId ownership');
  }
  return identity;
};

/**
 * 为尚未回填 `publishSource` 的历史 `chats` 绑定 `{ type, id: outLinkId }` 并同步将 `teamId` 对齐至目标应用团队：
 * - 命中 `chats` 既有的局部索引 `{ shareId: 1, outLinkUid: 1, updateTime: -1 }`，仅扫描受影响渠道；
 * - 传入 `currentTeamOid` 时仅处理改写渠道前属于原团队的会话（启动预绑）；省略时用于旧节点退出后的收尾复核，
 *   并在命中未回填跨团队会话时校验不存在同 `shareId` 歧义渠道，fail-closed 拒绝猜测归属。
 */
export const preBindLegacyChatsForOutLink = async ({
  outLinkId,
  shareId,
  currentTeamOid,
  targetTeamOid,
  currentAppOid,
  expectedChatSource,
  batchSize,
  assertActive,
  signal
}: {
  outLinkId: Types.ObjectId;
  shareId: string;
  currentTeamOid?: Types.ObjectId;
  targetTeamOid: Types.ObjectId;
  currentAppOid: Types.ObjectId;
  expectedChatSource: ChatSourceEnum;
  batchSize: number;
  assertActive?: () => Promise<void>;
  signal?: AbortSignal;
}): Promise<{ flushedBatches: number; updatedCount: number }> => {
  const chatsCollection = getChatsCollection();
  const expectedTeamId = currentTeamOid ? String(currentTeamOid) : undefined;
  const expectedAppId = String(currentAppOid);
  const normalizedBatchSize = Math.max(1, batchSize);
  let flushedBatches = 0;
  let updatedCount = 0;
  let relatedChannelsCache:
    | readonly Pick<RawOutLinkOwnershipDoc, '_id' | 'teamId' | 'appId'>[]
    | undefined;

  const ensureNoAmbiguousRelatedOutLink = async (chatTeamId: string) => {
    relatedChannelsCache ??= await getOutLinksCollection()
      .find({ shareId, _id: { $ne: outLinkId } }, { projection: { _id: 1, teamId: 1, appId: 1 } })
      .toArray();
    const chatTeamOid = new Types.ObjectId(chatTeamId);
    for (const related of relatedChannelsCache) {
      const relatedAppOid = tryObjectId(related.appId);
      const relatedTeamOid = tryObjectId(related.teamId);
      if (
        (relatedAppOid !== null && relatedAppOid.equals(currentAppOid)) ||
        (relatedTeamOid !== null && relatedTeamOid.equals(chatTeamOid))
      ) {
        throw new OutLinkOwnershipRecordError(
          'Legacy shareId matches multiple outlinks; resolve conflict before retrying'
        );
      }
    }
  };

  const flushBatch = async (docs: readonly RawLegacyChatDoc[]) => {
    signal?.throwIfAborted();
    await assertActive?.();

    const operations = [];
    for (const raw of docs) {
      if (raw.publishSource !== undefined && raw.publishSource !== null) {
        continue;
      }
      const parsed = LegacyChatPreBindSchema.safeParse(raw);
      if (!parsed.success) {
        if (currentTeamOid === undefined) {
          throw new OutLinkOwnershipRecordError(
            'Legacy unbackfilled chat has invalid ownership fields'
          );
        }
        continue;
      }
      if (
        !matchesLegacyChatForOutLink(parsed.data, {
          teamId: expectedTeamId,
          appId: expectedAppId,
          shareId,
          chatSource: expectedChatSource
        }) ||
        isExactObjectIdMatch(raw.teamId, targetTeamOid)
      ) {
        continue;
      }
      if (currentTeamOid === undefined) {
        await ensureNoAmbiguousRelatedOutLink(parsed.data.teamId);
      }

      operations.push({
        updateOne: {
          filter: {
            _id: raw._id,
            teamId: buildExactValueFilter(raw.teamId),
            appId: buildExactValueFilter(raw.appId),
            sourceType: buildExactValueFilter(raw.sourceType),
            publishSource: null,
            source: { $eq: raw.source },
            shareId: { $eq: raw.shareId },
            sourceName: buildExactValueFilter(raw.sourceName)
          },
          update: {
            $set: {
              teamId: targetTeamOid,
              publishSource: {
                type: expectedChatSource,
                id: outLinkId
              }
            }
          }
        }
      });
    }

    if (operations.length === 0) return;
    flushedBatches += 1;

    const result = await chatsCollection.bulkWrite(operations, { ordered: false });
    updatedCount += result.modifiedCount;
    if (result.matchedCount === operations.length) return;

    const latest = await chatsCollection
      .find(
        { _id: { $in: operations.map(({ updateOne }) => updateOne.filter._id) } },
        { projection: LEGACY_CHAT_PROJECTION }
      )
      .toArray();

    for (const raw of latest) {
      if (raw.publishSource !== undefined && raw.publishSource !== null) {
        if (!StoredPublishSourceSchema.safeParse(raw.publishSource).success) {
          throw new OutLinkOwnershipRecordError(
            'Legacy chat has invalid publishSource while pre-binding outlink'
          );
        }
        // 若并发由旧回填任务补齐了 publishSource 但尚未更新 teamId，紧随其后的按 publishSource.id 扫描会继续对齐 teamId。
        continue;
      }

      const parsed = LegacyChatPreBindSchema.safeParse(raw);
      if (!parsed.success) {
        if (currentTeamOid === undefined) {
          throw new OutLinkOwnershipRecordError(
            'Legacy unbackfilled chat has invalid ownership fields'
          );
        }
        continue;
      }
      if (
        matchesLegacyChatForOutLink(parsed.data, {
          teamId: expectedTeamId,
          appId: expectedAppId,
          shareId,
          chatSource: expectedChatSource
        }) &&
        !isExactObjectIdMatch(raw.teamId, targetTeamOid)
      ) {
        throw new OutLinkOwnershipRecordError(
          'Legacy chat changed while pre-binding publishSource; retry required'
        );
      }
    }
  };

  const cursor = chatsCollection
    .find(
      {
        shareId: { $eq: shareId, $exists: true },
        publishSource: null,
        teamId: currentTeamOid
          ? { $in: [currentTeamOid, expectedTeamId!] }
          : { $ne: targetTeamOid },
        appId: { $in: [currentAppOid, expectedAppId] },
        source: expectedChatSource,
        $or: [{ sourceType: ChatSourceTypeEnum.app }, { sourceType: { $exists: false } }]
      },
      { projection: LEGACY_CHAT_PROJECTION }
    )
    .batchSize(normalizedBatchSize);

  let chunk: RawLegacyChatDoc[] = [];
  try {
    for await (const raw of cursor) {
      chunk.push(raw);
      if (chunk.length >= normalizedBatchSize) {
        await flushBatch(chunk);
        chunk = [];
      }
    }
    if (chunk.length > 0) {
      await flushBatch(chunk);
    }
  } finally {
    await cursor.close().catch(() => undefined);
  }

  return { flushedBatches, updatedCount };
};

/**
 * 按既有局部索引 `{ 'publishSource.type': 1, 'publishSource.id': 1, outLinkUid: 1, updateTime: -1 }`
 * 分批对齐已绑定发布渠道的关联 `chats.teamId` 至目标应用团队（不改动 `tmbId` / `outLinkUid`）：
 * - 传入 `currentTeamOid` 时仅扫描待迁跨团队渠道原团队的会话（启动 Pass 2）；
 * - 省略 `currentTeamOid` 时扫描所有 `teamId !== targetTeamOid` 的已绑定会话，用于旧节点退出后修复滚动升级期间
 *   被 v4.18.0 `finalizeChatRound` 写回旧团队的在途会话。
 */
export const alignBoundChatsTeamForOutLink = async ({
  outLinkId,
  currentTeamOid,
  targetTeamOid,
  currentAppOid,
  expectedChatSource,
  batchSize,
  assertActive,
  signal
}: {
  outLinkId: Types.ObjectId;
  currentTeamOid?: Types.ObjectId;
  targetTeamOid: Types.ObjectId;
  currentAppOid: Types.ObjectId;
  expectedChatSource: ChatSourceEnum;
  batchSize: number;
  assertActive?: () => Promise<void>;
  signal?: AbortSignal;
}): Promise<{ flushedBatches: number; updatedCount: number }> => {
  const chatsCollection = getChatsCollection();
  const expectedTeamId = currentTeamOid ? String(currentTeamOid) : undefined;
  const expectedAppId = String(currentAppOid);
  const expectedOutLinkId = String(outLinkId);
  const normalizedBatchSize = Math.max(1, batchSize);
  let flushedBatches = 0;
  let updatedCount = 0;

  const flushBatch = async (docs: readonly RawLegacyChatDoc[]) => {
    signal?.throwIfAborted();
    await assertActive?.();

    const operations = docs.flatMap((raw) => {
      const matched = matchBoundChatForTeamAlignment(raw, {
        currentTeamOid,
        targetTeamOid,
        appOid: currentAppOid,
        outLinkId,
        chatSource: expectedChatSource
      });
      if (matched === null) {
        return [];
      }

      return [
        {
          updateOne: {
            filter: {
              _id: raw._id,
              teamId: buildExactValueFilter(raw.teamId),
              appId: buildExactValueFilter(raw.appId),
              sourceType: buildExactValueFilter(raw.sourceType),
              'publishSource.type': expectedChatSource,
              'publishSource.id': matched.rawPublishSourceId
            },
            update: {
              $set: {
                teamId: targetTeamOid
              }
            }
          }
        }
      ];
    });

    if (operations.length === 0) return;
    flushedBatches += 1;

    const result = await chatsCollection.bulkWrite(operations, { ordered: false });
    updatedCount += result.modifiedCount;
    if (result.matchedCount === operations.length) return;

    const latest = await chatsCollection
      .find(
        { _id: { $in: operations.map(({ updateOne }) => updateOne.filter._id) } },
        { projection: BOUND_CHAT_PROJECTION }
      )
      .toArray();

    for (const raw of latest) {
      if (isExactObjectIdMatch(raw.teamId, targetTeamOid)) {
        continue;
      }
      if (
        matchBoundChatForTeamAlignment(raw, {
          currentTeamOid,
          targetTeamOid,
          appOid: currentAppOid,
          outLinkId,
          chatSource: expectedChatSource
        }) !== null
      ) {
        throw new OutLinkOwnershipRecordError(
          'Bound chat changed while aligning teamId; retry required'
        );
      }
    }
  };

  const cursor = chatsCollection
    .find(
      {
        'publishSource.type': expectedChatSource,
        'publishSource.id': { $in: [outLinkId, expectedOutLinkId], $exists: true },
        teamId: currentTeamOid
          ? { $in: [currentTeamOid, expectedTeamId!] }
          : { $ne: targetTeamOid },
        appId: { $in: [currentAppOid, expectedAppId] },
        $or: [{ sourceType: ChatSourceTypeEnum.app }, { sourceType: { $exists: false } }]
      },
      { projection: BOUND_CHAT_PROJECTION }
    )
    .batchSize(normalizedBatchSize);

  let chunk: RawLegacyChatDoc[] = [];
  try {
    for await (const raw of cursor) {
      chunk.push(raw);
      if (chunk.length >= normalizedBatchSize) {
        await flushBatch(chunk);
        chunk = [];
      }
    }
    if (chunk.length > 0) {
      await flushBatch(chunk);
    }
  } finally {
    await cursor.close().catch(() => undefined);
  }

  return { flushedBatches, updatedCount };
};

/** 校验指定渠道是否存在仍未对齐至目标应用团队的已绑定会话（命中局部索引，发现首条即停止）。 */
export const hasUnalignedBoundChatForOutLink = async ({
  outLinkId,
  targetTeamOid,
  appOid,
  expectedChatSource,
  signal
}: {
  outLinkId: Types.ObjectId;
  targetTeamOid: Types.ObjectId;
  appOid: Types.ObjectId;
  expectedChatSource: ChatSourceEnum;
  signal?: AbortSignal;
}): Promise<boolean> => {
  const cursor = getChatsCollection()
    .find(
      {
        'publishSource.type': expectedChatSource,
        'publishSource.id': { $in: [outLinkId, String(outLinkId)], $exists: true },
        teamId: { $ne: targetTeamOid },
        appId: { $in: [appOid, String(appOid)] },
        $or: [{ sourceType: ChatSourceTypeEnum.app }, { sourceType: { $exists: false } }]
      },
      { projection: BOUND_CHAT_PROJECTION }
    )
    .batchSize(1);

  try {
    for await (const raw of cursor) {
      signal?.throwIfAborted();
      if (
        matchBoundChatChannelIdentity(raw, {
          appOid,
          outLinkId,
          chatSource: expectedChatSource
        }) !== null &&
        !isExactObjectIdMatch(raw.teamId, targetTeamOid)
      ) {
        return true;
      }
    }
    return false;
  } finally {
    await cursor.close().catch(() => undefined);
  }
};

/** 校验指定渠道是否存在尚未回填且未对齐至目标应用团队的旧 `shareId` 会话（命中局部索引，发现首条即停止）。 */
export const hasUnalignedLegacyShareChatForOutLink = async ({
  shareId,
  targetTeamOid,
  appOid,
  expectedChatSource,
  signal
}: {
  shareId: string;
  targetTeamOid: Types.ObjectId;
  appOid: Types.ObjectId;
  expectedChatSource: ChatSourceEnum;
  signal?: AbortSignal;
}): Promise<boolean> => {
  const expectedAppId = String(appOid);
  const cursor = getChatsCollection()
    .find(
      {
        shareId: { $eq: shareId, $exists: true },
        publishSource: null,
        teamId: { $ne: targetTeamOid },
        appId: { $in: [appOid, expectedAppId] },
        source: expectedChatSource,
        $or: [{ sourceType: ChatSourceTypeEnum.app }, { sourceType: { $exists: false } }]
      },
      { projection: LEGACY_CHAT_PROJECTION }
    )
    .batchSize(1);

  try {
    for await (const raw of cursor) {
      signal?.throwIfAborted();
      if (raw.publishSource !== undefined && raw.publishSource !== null) {
        continue;
      }
      const parsed = LegacyChatPreBindSchema.safeParse(raw);
      if (!parsed.success) {
        return true;
      }
      if (
        matchesLegacyChatForOutLink(parsed.data, {
          appId: expectedAppId,
          shareId,
          chatSource: expectedChatSource
        }) &&
        !isExactObjectIdMatch(raw.teamId, targetTeamOid)
      ) {
        return true;
      }
    }
    return false;
  } finally {
    await cursor.close().catch(() => undefined);
  }
};

const prepareCrossTeamOutLinkPreBind = async ({
  outLinkId,
  batchSize,
  assertActive,
  signal
}: {
  outLinkId: Types.ObjectId;
  batchSize: number;
  assertActive?: () => Promise<void>;
  signal?: AbortSignal;
}): Promise<{
  snapshot: PreBindOutLinkSnapshot | null;
  boundBatches: number;
  reconciledChatCount: number;
}> => {
  const outLinksCollection = getOutLinksCollection();
  const appsCollection = getAppsCollection();

  const current = await outLinksCollection.findOne(
    { _id: outLinkId },
    { projection: { _id: 1, shareId: 1, teamId: 1, appId: 1, type: 1 } }
  );
  if (!current || current.type === PublishChannelEnum.playground) {
    return { snapshot: null, boundBatches: 0, reconciledChatCount: 0 };
  }

  const currentAppOid = tryObjectId(current.appId);
  if (currentAppOid === null) {
    return { snapshot: null, boundBatches: 0, reconciledChatCount: 0 };
  }

  const currentApp = await appsCollection.findOne(
    { _id: currentAppOid },
    { projection: { _id: 1, teamId: 1, tmbId: 1 } }
  );
  if (!currentApp) {
    return { snapshot: null, boundBatches: 0, reconciledChatCount: 0 };
  }

  const targetTeamOid = tryObjectId(currentApp.teamId);
  const targetTmbOid = tryObjectId(currentApp.tmbId);
  if (targetTeamOid === null || targetTmbOid === null) {
    throw new OutLinkOwnershipRecordError(
      'Associated app is missing valid teamId or tmbId ownership'
    );
  }

  const currentTeamOid = tryObjectId(current.teamId);
  const sameTeam = currentTeamOid !== null && currentTeamOid.equals(targetTeamOid);
  if (sameTeam || currentTeamOid === null) {
    return { snapshot: null, boundBatches: 0, reconciledChatCount: 0 };
  }

  const shareId =
    typeof current.shareId === 'string' && current.shareId.length > 0 ? current.shareId : null;
  if (shareId !== null) {
    const relatedChannels = await outLinksCollection
      .find({ shareId, _id: { $ne: current._id } }, { projection: { _id: 1, teamId: 1, appId: 1 } })
      .toArray();
    assertNoShareIdOwnershipConflict({
      relatedChannels,
      targetTeamOid,
      currentTeamOid,
      currentAppOid,
      sameTeam
    });
  }

  const restorable = getRestorableOutLinkChatSource(current.type);
  if (restorable === null) {
    return { snapshot: null, boundBatches: 0, reconciledChatCount: 0 };
  }

  const pass1 =
    shareId !== null
      ? await preBindLegacyChatsForOutLink({
          outLinkId: current._id,
          shareId,
          currentTeamOid,
          targetTeamOid,
          currentAppOid,
          expectedChatSource: restorable.chatSource,
          batchSize,
          assertActive,
          signal
        })
      : { flushedBatches: 0, updatedCount: 0 };

  const pass2 = await alignBoundChatsTeamForOutLink({
    outLinkId: current._id,
    currentTeamOid,
    targetTeamOid,
    currentAppOid,
    expectedChatSource: restorable.chatSource,
    batchSize,
    assertActive,
    signal
  });

  return {
    snapshot: {
      shareId: current.shareId,
      teamId: current.teamId,
      appId: current.appId,
      targetTeamOid,
      type: restorable.channelType
    },
    boundBatches: pass1.flushedBatches + pass2.flushedBatches,
    reconciledChatCount: pass1.updatedCount + pass2.updatedCount
  };
};

/**
 * 原子对齐单条归属失配的 `outlinks` 记录，并返回结果类型及预对齐阶段修复的关联会话数。
 */
export const alignSingleMismatchedOutLink = async ({
  outLinkId,
  batchSize,
  assertActive,
  signal
}: {
  outLinkId: Types.ObjectId;
  batchSize: number;
  assertActive?: () => Promise<void>;
  signal?: AbortSignal;
}): Promise<{ outcome: SingleRecordAlignOutcome; reconciledChatCount: number }> => {
  const {
    snapshot: preBindSnapshot,
    boundBatches,
    reconciledChatCount
  } = await prepareCrossTeamOutLinkPreBind({
    outLinkId,
    batchSize,
    assertActive,
    signal
  });

  if (boundBatches > 0) {
    signal?.throwIfAborted();
    await assertActive?.();
  }

  const outcome = await mongoSessionRun<SingleRecordAlignOutcome>(async (session) => {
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

    const restorable = getRestorableOutLinkChatSource(current.type);
    if (!sameTeam && currentTeamOid !== null && restorable !== null) {
      if (
        preBindSnapshot === null ||
        !isSameBsonScalar(preBindSnapshot.shareId, current.shareId) ||
        preBindSnapshot.type !== restorable.channelType ||
        !isSameBsonScalar(preBindSnapshot.teamId, current.teamId) ||
        !isSameBsonScalar(preBindSnapshot.appId, current.appId) ||
        !preBindSnapshot.targetTeamOid.equals(targetTeamOid)
      ) {
        throw new OutLinkOwnershipRecordError(
          'OutLink changed while pre-binding legacy chats; retry required'
        );
      }
    }

    if (typeof current.shareId === 'string' && current.shareId.length > 0) {
      const relatedChannels = await outLinksCollection
        .find(
          {
            shareId: current.shareId,
            _id: { $ne: current._id }
          },
          { projection: { _id: 1, teamId: 1, appId: 1 }, session }
        )
        .toArray();
      assertNoShareIdOwnershipConflict({
        relatedChannels,
        targetTeamOid,
        currentTeamOid,
        currentAppOid,
        sameTeam
      });
    }

    const updated = await outLinksCollection.updateOne(
      {
        ...casFilter,
        shareId: buildExactValueFilter(current.shareId),
        type: buildExactValueFilter(current.type)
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
  });

  return { outcome, reconciledChatCount };
};

/** 读取 `outlinks` 集合的固定 `_id` 上界与初始总量，供分批断点续跑初始化。 */
export const readOutLinkOwnershipBounds = async (): Promise<{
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

/** 在固定 `_id` 上界内按 `_id` 升序分批读取下一批待检查 `outlinks` 记录 ID。 */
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

const loadAppsByOutLinks = async (
  outLinks: readonly RawOutLinkOwnershipDoc[]
): Promise<Map<string, RawAppOwnershipDoc>> => {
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
  return new Map(apps.map((app) => [String(app._id), app]));
};

/** 批量读取指定 `_id` 的 `outlinks` 及其关联 `apps` 归属投影。 */
export const loadOutLinksWithAppsByIds = async (
  ids: readonly string[]
): Promise<{
  outLinks: RawOutLinkOwnershipDoc[];
  appById: Map<string, RawAppOwnershipDoc>;
}> => {
  const validOids = ids
    .map((id) => tryObjectId(id))
    .filter((oid): oid is Types.ObjectId => oid !== null);
  if (validOids.length === 0) {
    return { outLinks: [], appById: new Map() };
  }

  const outLinks = await getOutLinksCollection()
    .find(
      { _id: { $in: validOids } },
      { projection: { _id: 1, shareId: 1, teamId: 1, tmbId: 1, appId: 1, type: 1 } }
    )
    .sort({ _id: 1 })
    .toArray();
  if (outLinks.length === 0) {
    return { outLinks: [], appById: new Map() };
  }

  return { outLinks, appById: await loadAppsByOutLinks(outLinks) };
};

/** 在固定 `_id` 上界内按 `_id` 升序分批读取 `outlinks` 及其关联 `apps` 归属投影。 */
export const loadOutLinksWithAppsInRange = async ({
  endId,
  lastId,
  limit
}: {
  endId: string;
  lastId: string | null;
  limit: number;
}): Promise<{
  outLinks: RawOutLinkOwnershipDoc[];
  appById: Map<string, RawAppOwnershipDoc>;
}> => {
  const outLinks = await getOutLinksCollection()
    .find(
      {
        _id: {
          $lte: new Types.ObjectId(endId),
          ...(lastId ? { $gt: new Types.ObjectId(lastId) } : {})
        }
      },
      { projection: { _id: 1, shareId: 1, teamId: 1, appId: 1, type: 1 } }
    )
    .sort({ _id: 1 })
    .hint({ _id: 1 })
    .limit(limit)
    .toArray();
  if (outLinks.length === 0) {
    return { outLinks: [], appById: new Map() };
  }

  return { outLinks, appById: await loadAppsByOutLinks(outLinks) };
};
