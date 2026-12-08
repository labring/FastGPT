import { z } from 'zod';
import { isValidEntityId } from '@fastgpt/global/common/string/entityId';
import { ObjectIdSchema } from '@fastgpt/global/common/type/mongo';
import { ChatSourceEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { ChatPublishSourceSchema } from '@fastgpt/global/core/chat/publishSource/type';
import { ChatSourceSchema } from '@fastgpt/global/core/chat/schema';
import { getChatSourceByPublishChannel } from '@fastgpt/global/core/chat/utils';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { Types, connectionMongo } from '@fastgpt/service/common/mongo';
import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';
import { AppCollectionName } from '@fastgpt/service/core/app/schema';
import { chatCollectionName } from '@fastgpt/service/core/chat/constants';

const OUT_LINK_COLLECTION_NAME = 'outlinks';

const RESTORABLE_OUTLINK_CHAT_SOURCES = new Set<ChatSourceEnum>([
  ChatSourceEnum.share,
  ChatSourceEnum.feishu,
  ChatSourceEnum.wecom,
  ChatSourceEnum.wechat,
  ChatSourceEnum.official_account,
  ChatSourceEnum.dingtalk
]);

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

const extractRawPublishSourceId = (publishSource: unknown): unknown =>
  typeof publishSource === 'object' && publishSource !== null && 'id' in publishSource
    ? publishSource.id
    : undefined;

// 与 20261104_backfill_chat_publish_source 保持同一严格校验口径，不把兜底解析视为有效来源。
const StoredPublishSourceSchema = ChatPublishSourceSchema.extend({
  type: ChatSourceSchema.unwrap()
});

const LegacyChatPreBindSchema = z.object({
  _id: ObjectIdSchema,
  teamId: ObjectIdSchema,
  appId: ObjectIdSchema,
  sourceType: z.unknown().optional(),
  source: ChatSourceSchema,
  shareId: z.string().nullish(),
  // sourceName 不参与渠道归属匹配，放宽读取类型以免脏值阻断跨团队渠道的来源绑定，CAS 仍按原值比较。
  sourceName: z.unknown().optional(),
  publishSource: ChatPublishSourceSchema.nullish()
});

type LegacyChatPreBindRecord = z.infer<typeof LegacyChatPreBindSchema>;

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

const getChatsCollection = () =>
  connectionMongo.connection.collection<RawLegacyChatDoc>(chatCollectionName);

const tryObjectId = (value: unknown): Types.ObjectId | null => {
  if (value instanceof Types.ObjectId) return value;
  if (typeof value === 'string' && isValidEntityId(value)) {
    return new Types.ObjectId(value);
  }
  return null;
};

const isExactObjectIdMatch = (value: unknown, expected: Types.ObjectId): boolean =>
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
const getRestorableOutLinkChatSource = (
  channelType: unknown
): { channelType: PublishChannelEnum; chatSource: ChatSourceEnum } | null =>
  typeof channelType === 'string'
    ? (RESTORABLE_OUTLINK_CHANNEL_SOURCE_MAP.get(channelType) ?? null)
    : null;

/** 复用与 v4.18.0 后台来源回填一致的团队、应用、资源类型与渠道类型匹配校验。 */
const matchesLegacyChatForOutLink = (
  record: LegacyChatPreBindRecord,
  expected: {
    teamId: string;
    appId: string;
    shareId: string;
    chatSource: ChatSourceEnum;
  }
): boolean =>
  (record.sourceType === undefined || record.sourceType === ChatSourceTypeEnum.app) &&
  record.shareId === expected.shareId &&
  record.teamId === expected.teamId &&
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

/** 校验已绑定 publishSource.id 的会话仍归属于待迁跨团队渠道的原团队、应用与有效资源类型。 */
const matchesBoundChatForOutLink = (
  raw: RawLegacyChatDoc,
  expected: {
    currentTeamOid: Types.ObjectId;
    currentAppOid: Types.ObjectId;
    outLinkId: Types.ObjectId;
    chatSource: ChatSourceEnum;
  }
): { rawPublishSourceId: unknown } | null => {
  if (raw.sourceType !== undefined && raw.sourceType !== ChatSourceTypeEnum.app) {
    return null;
  }
  const rawTeamOid = tryObjectId(raw.teamId);
  const rawAppOid = tryObjectId(raw.appId);
  if (
    rawTeamOid === null ||
    !rawTeamOid.equals(expected.currentTeamOid) ||
    rawAppOid === null ||
    !rawAppOid.equals(expected.currentAppOid)
  ) {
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

/**
 * Pass 1：在改写跨团队发布渠道的 `teamId` 前，按原 `(teamId, appId, shareId, source)` 为尚未回填的
 * 历史 `chats` 分批绑定 `publishSource = { type, id: outLinkId }` 并同步将 `teamId` 对齐到目标应用团队：
 * - 命中 `chats` 既有的局部索引 `{ shareId: 1, outLinkUid: 1, updateTime: -1 }`，仅扫描受影响渠道，避免全表阻塞启动；
 * - 严格保留团队、应用、`sourceType`（仅缺省或 `app`）与渠道类型匹配校验，不改动 `tmbId` / `outLinkUid`；
 * - 同一 CAS 原子写入 `publishSource` 与 `teamId`，与后续 `20261104_backfill_chat_publish_source` 及运行期 `updateChatPublishSource` 均保持不变量闭环。
 */
const preBindLegacyChatsForCrossTeamOutLink = async ({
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
  currentTeamOid: Types.ObjectId;
  targetTeamOid: Types.ObjectId;
  currentAppOid: Types.ObjectId;
  expectedChatSource: ChatSourceEnum;
  batchSize: number;
  assertActive?: () => Promise<void>;
  signal?: AbortSignal;
}): Promise<number> => {
  const chatsCollection = getChatsCollection();
  const expectedTeamId = String(currentTeamOid);
  const expectedAppId = String(currentAppOid);
  const normalizedBatchSize = Math.max(1, batchSize);
  let flushedBatches = 0;

  const flushBatch = async (docs: readonly RawLegacyChatDoc[]) => {
    signal?.throwIfAborted();
    await assertActive?.();

    const operations = docs.flatMap((raw) => {
      if (raw.publishSource !== undefined && raw.publishSource !== null) {
        return [];
      }
      const parsed = LegacyChatPreBindSchema.safeParse(raw);
      if (
        !parsed.success ||
        !matchesLegacyChatForOutLink(parsed.data, {
          teamId: expectedTeamId,
          appId: expectedAppId,
          shareId,
          chatSource: expectedChatSource
        })
      ) {
        return [];
      }

      return [
        {
          updateOne: {
            filter: {
              _id: raw._id,
              teamId: raw.teamId,
              appId: raw.appId,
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
        }
      ];
    });

    if (operations.length === 0) return;
    flushedBatches += 1;

    const result = await chatsCollection.bulkWrite(operations, { ordered: false });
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
        // 若并发由旧回填任务补齐了 publishSource 但尚未更新 teamId，紧随其后的 Pass 2 会按 publishSource.id 对齐 teamId。
        continue;
      }

      const parsed = LegacyChatPreBindSchema.safeParse(raw);
      if (
        parsed.success &&
        matchesLegacyChatForOutLink(parsed.data, {
          teamId: expectedTeamId,
          appId: expectedAppId,
          shareId,
          chatSource: expectedChatSource
        })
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
        teamId: { $in: [currentTeamOid, expectedTeamId] },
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

  return flushedBatches;
};

/**
 * Pass 2：在改写跨团队发布渠道 `teamId` 前，按既有局部索引
 * `{ 'publishSource.type': 1, 'publishSource.id': 1, outLinkUid: 1, updateTime: -1 }`
 * 分批对齐已回填及 v4.18.0（无 `shareId` 仅有 `publishSource.id`）关联 `chats` 的 `teamId` 至目标应用团队，
 * 避免渠道迁入团队 B 后，存量分享续聊及微信/企微/飞书/钉钉固定 `chatId` 对话在 `updateChatPublishSource` 触发 `unAuthChat`。
 */
const alignBoundChatsTeamForCrossTeamOutLink = async ({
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
  currentTeamOid: Types.ObjectId;
  targetTeamOid: Types.ObjectId;
  currentAppOid: Types.ObjectId;
  expectedChatSource: ChatSourceEnum;
  batchSize: number;
  assertActive?: () => Promise<void>;
  signal?: AbortSignal;
}): Promise<number> => {
  const chatsCollection = getChatsCollection();
  const expectedTeamId = String(currentTeamOid);
  const expectedAppId = String(currentAppOid);
  const expectedOutLinkId = String(outLinkId);
  const normalizedBatchSize = Math.max(1, batchSize);
  let flushedBatches = 0;

  const flushBatch = async (docs: readonly RawLegacyChatDoc[]) => {
    signal?.throwIfAborted();
    await assertActive?.();

    const operations = docs.flatMap((raw) => {
      const matched = matchesBoundChatForOutLink(raw, {
        currentTeamOid,
        currentAppOid,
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
              teamId: raw.teamId,
              appId: raw.appId,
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
        matchesBoundChatForOutLink(raw, {
          currentTeamOid,
          currentAppOid,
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
        teamId: { $in: [currentTeamOid, expectedTeamId] },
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

  return flushedBatches;
};

/**
 * 预检跨团队非 Playground 发布渠道是否存在 `shareId` 冲突，并在改写渠道归属前依次完成两遍关联会话对齐：
 * 1) Pass 1：为未回填历史会话预绑 `publishSource.id` 并同步迁入目标应用团队；
 * 2) Pass 2：为已回填及 v4.18.0（无 `shareId`）关联会话对齐 `teamId`；
 * 返回本次预对齐所依据的不可变快照（含 `targetTeamOid`）供事务内二次核验。
 */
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
}): Promise<{ snapshot: PreBindOutLinkSnapshot | null; boundBatches: number }> => {
  const outLinksCollection = getOutLinksCollection();
  const appsCollection = getAppsCollection();

  const current = await outLinksCollection.findOne(
    { _id: outLinkId },
    { projection: { _id: 1, shareId: 1, teamId: 1, appId: 1, type: 1 } }
  );
  if (!current || current.type === PublishChannelEnum.playground) {
    return { snapshot: null, boundBatches: 0 };
  }

  const currentAppOid = tryObjectId(current.appId);
  if (currentAppOid === null) {
    return { snapshot: null, boundBatches: 0 };
  }

  const currentApp = await appsCollection.findOne(
    { _id: currentAppOid },
    { projection: { _id: 1, teamId: 1, tmbId: 1 } }
  );
  if (!currentApp) {
    return { snapshot: null, boundBatches: 0 };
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
    return { snapshot: null, boundBatches: 0 };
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
    return { snapshot: null, boundBatches: 0 };
  }

  const pass1Batches =
    shareId !== null
      ? await preBindLegacyChatsForCrossTeamOutLink({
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
      : 0;

  const pass2Batches = await alignBoundChatsTeamForCrossTeamOutLink({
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
    boundBatches: pass1Batches + pass2Batches
  };
};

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
 * 原子对齐单条归属失配的 `outlinks` 记录：
 * - 跨团队非 Playground 可恢复发布渠道会先完成 `shareId` 冲突预检，并按两遍分批对齐关联 `chats`：
 *   Pass 1 为尚未回填的历史会话绑定 `publishSource = { type, id: outLink._id }` 并同步对齐 `teamId`，
 *   Pass 2 为已回填及 v4.18.0（无 `shareId`）会话对齐 `teamId`（保留团队、应用、`sourceType` 与渠道类型校验，不改动 `tmbId` / `outLinkUid`），
 *   再在事务内复验快照（含 `targetTeamOid`）并原子改写 `outlinks.teamId` / `tmbId`；
 * - `playground` 渠道遵循单应用单一配置不变量：目标团队尚无配置时原地迁入（完整保留原配置与 `shareId`），
 *   目标团队已有配置时保留既有目标记录并清理跨团队重复项，避免产生双份 Playground 配置；
 * - 其他发布渠道（`share` / 飞书 / 钉钉 / 企微 / 微信等）允许同应用多条渠道共存：校验目标团队无同 `shareId` 冲突且
 *   原团队/应用无歧义重复渠道后原地对齐 `teamId` 与 `tmbId`，完整保留原配置、第三方凭据与 `shareId`。
 */
const alignSingleMismatchedOutLink = async ({
  outLinkId,
  batchSize,
  assertActive,
  signal
}: {
  outLinkId: Types.ObjectId;
  batchSize: number;
  assertActive?: () => Promise<void>;
  signal?: AbortSignal;
}): Promise<SingleRecordAlignOutcome> => {
  const { snapshot: preBindSnapshot, boundBatches } = await prepareCrossTeamOutLinkPreBind({
    outLinkId,
    batchSize,
    assertActive,
    signal
  });

  if (boundBatches > 0) {
    signal?.throwIfAborted();
    await assertActive?.();
  }

  return mongoSessionRun(async (session) => {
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
      const outcome = await alignSingleMismatchedOutLink({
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
