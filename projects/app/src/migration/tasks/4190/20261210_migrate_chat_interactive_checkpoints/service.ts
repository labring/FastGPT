import { injectRepo } from '@fastgpt/dal/db/container';
import { isDbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { bridgeDbSessionToClientSession } from '@fastgpt/service/common/mongo/sessionRun';
import { buildChatSourceAggregateMatch } from '@fastgpt/service/core/chat/source';
import { chatCheckpointService } from '@fastgpt/service/core/workflow/checkpoint/service';
import {
  buildChatItemCompactUpdate,
  findLastVisibleInteractiveIndex,
  inspectLegacyUnstatusedInteractive,
  isLegacyInteractiveValue,
  isPlainObject,
  parseChatItemScopeIdentity,
  parseRequiredDataId,
  pruneLegacyMemories,
  tryReconstructActiveTailCheckpoint,
  type ChatInteractiveBatchStats,
  type ChatItemMongoUpdate,
  type ChatItemScopeIdentity,
  type RawProjectedChatItem
} from './utils';

const EMPTY_BATCH_STATS: ChatInteractiveBatchStats = {
  migratedCheckpoints: 0,
  expiredTails: 0,
  shrunkItems: 0,
  prunedMemoryItems: 0
};

/** 仅投影判定、尾部重建与原地瘦身所需的最小字段，跳过正文/思考/工具输出等大字段。 */
const CHAT_ITEM_MIGRATION_PROJECTION = {
  _id: 1,
  teamId: 1,
  sourceType: 1,
  appId: 1,
  chatId: 1,
  dataId: 1,
  obj: 1,
  deleteTime: 1,
  'value.interactive': 1,
  'value.displayOnly': 1,
  memories: 1
} as const;

export type ChatInteractiveBatchResult = ChatInteractiveBatchStats & {
  failures: Map<string, string>;
};

export type ChatInteractiveValidationIssue = {
  id: string;
  message: string;
};

const CHAT_ITEM_COLLECTION_NAME = 'chatitems';

const getChatItemCollection = () =>
  connectionMongo.connection.collection(CHAT_ITEM_COLLECTION_NAME);

/** 锁定启动瞬间的 `_id` 上界与总文档数，作为固定扫描边界。 */
export const readChatItemMigrationBounds = async (): Promise<{
  endId: string | null;
  total: number;
}> => {
  const collection = getChatItemCollection();
  const last = await collection.findOne({}, { projection: { _id: 1 }, sort: { _id: -1 } });
  if (!last) return { endId: null, total: 0 };

  const endObjectId = new Types.ObjectId(String(last._id));
  const total = await collection.countDocuments({ _id: { $lte: endObjectId } });
  return { endId: String(endObjectId), total };
};

/** 按固定 `_id` 升序游标读取单批投影记录。 */
export const readChatItemMigrationCursorBatch = async ({
  endId,
  lastId,
  limit
}: {
  endId: string;
  lastId: string | null;
  limit: number;
}): Promise<RawProjectedChatItem[]> =>
  (await getChatItemCollection()
    .find(
      {
        _id: {
          $lte: new Types.ObjectId(endId),
          ...(lastId ? { $gt: new Types.ObjectId(lastId) } : {})
        }
      },
      { projection: CHAT_ITEM_MIGRATION_PROJECTION }
    )
    .sort({ _id: 1 })
    .hint({ _id: 1 })
    .limit(limit)
    .toArray()) as RawProjectedChatItem[];

/** 在单个 MongoDB 事务与 CAS 内原子迁移活跃未回答尾项至 `chat_checkpoints`，不可重建则安全定格。 */
const migrateActiveTailCandidateInTx = async ({
  rawId,
  chatIdentity
}: {
  rawId: Types.ObjectId;
  chatIdentity: ChatItemScopeIdentity;
}): Promise<ChatInteractiveBatchStats> =>
  runInTransaction(
    async (tx) => {
      const mongoSession = bridgeDbSessionToClientSession(tx);
      const collection = getChatItemCollection();
      const currentDoc = (await collection.findOne(
        { _id: rawId },
        { projection: CHAT_ITEM_MIGRATION_PROJECTION, session: mongoSession }
      )) as RawProjectedChatItem | null;

      if (!currentDoc || currentDoc.obj !== ChatRoleEnum.AI) {
        return EMPTY_BATCH_STATS;
      }

      const currentValues = Array.isArray(currentDoc.value) ? currentDoc.value : [];
      const currentHasLegacy = currentValues.some(
        (slot) =>
          isPlainObject(slot) &&
          slot.interactive !== undefined &&
          isLegacyInteractiveValue(slot.interactive)
      );
      const currentMemoriesCheck = pruneLegacyMemories(currentDoc.memories);
      if (!currentHasLegacy && !currentMemoriesCheck.hasLegacyMemories) {
        return EMPTY_BATCH_STATS;
      }

      const rawSourceFilter = buildChatSourceAggregateMatch({
        sourceType: chatIdentity.sourceType,
        sourceId: chatIdentity.sourceId
      });
      const newerVisibleItem = await collection.findOne(
        {
          ...rawSourceFilter,
          chatId: chatIdentity.chatId,
          deleteTime: null,
          _id: { $gt: rawId }
        },
        { projection: { _id: 1, obj: 1 }, sort: { _id: 1 }, session: mongoSession }
      );

      const currentTailIdx = findLastVisibleInteractiveIndex(currentValues);
      const currentTailRaw =
        currentTailIdx >= 0 && isPlainObject(currentValues[currentTailIdx])
          ? (currentValues[currentTailIdx] as Record<string, unknown>).interactive
          : undefined;
      const currentTailInfo = inspectLegacyUnstatusedInteractive(currentTailRaw);
      const isDocDeleted = currentDoc.deleteTime !== null && currentDoc.deleteTime !== undefined;

      if (isDocDeleted || newerVisibleItem || !currentTailInfo?.isLeafUnanswered) {
        const { update, hasCardMutation } = buildChatItemCompactUpdate({
          rawValues: currentValues,
          memoriesCheck: currentMemoriesCheck,
          chatItemDataId: chatIdentity.dataId,
          // 已软删且无后续可见消息的未答尾卡仍按尾项投影为 expired，避免误落盘为 submitted。
          isTailMessage: !newerVisibleItem,
          hasMoreNext: Boolean(newerVisibleItem),
          hasFollowingHuman: newerVisibleItem?.obj === ChatRoleEnum.Human
        });
        if (!update) return EMPTY_BATCH_STATS;
        const res = await collection.updateOne({ _id: rawId }, update, {
          session: mongoSession
        });
        const applied = res.matchedCount > 0;
        return {
          migratedCheckpoints: 0,
          expiredTails:
            applied &&
            isDocDeleted &&
            !newerVisibleItem &&
            Boolean(currentTailInfo?.isLeafUnanswered)
              ? 1
              : 0,
          shrunkItems: applied && hasCardMutation ? 1 : 0,
          prunedMemoryItems: applied && currentMemoriesCheck.hasLegacyMemories ? 1 : 0
        };
      }

      const applyExpireUpdate = async (): Promise<ChatInteractiveBatchStats> => {
        const { update, hasCardMutation } = buildChatItemCompactUpdate({
          rawValues: currentValues,
          memoriesCheck: currentMemoriesCheck,
          chatItemDataId: chatIdentity.dataId,
          isTailMessage: true,
          hasMoreNext: false,
          hasFollowingHuman: false
        });
        if (!update) return EMPTY_BATCH_STATS;
        const casRes = await collection.updateOne(
          {
            _id: rawId,
            [`value.${currentTailIdx}.interactive.status`]: { $exists: false }
          },
          update,
          { session: mongoSession }
        );
        if (casRes.matchedCount === 0) return EMPTY_BATCH_STATS;
        return {
          migratedCheckpoints: 0,
          expiredTails: 1,
          shrunkItems: hasCardMutation ? 1 : 0,
          prunedMemoryItems: currentMemoriesCheck.hasLegacyMemories ? 1 : 0
        };
      };

      const activeChatExists = await injectRepo(ChatRepoToken).existsByScope({
        sourceType: chatIdentity.sourceType,
        sourceId: chatIdentity.sourceId,
        chatId: chatIdentity.chatId,
        activeOnly: true,
        tx
      });
      if (!activeChatExists) return applyExpireUpdate();

      const existingCheckpoint = await chatCheckpointService.findByChat({
        sourceType: chatIdentity.sourceType,
        sourceId: chatIdentity.sourceId,
        chatId: chatIdentity.chatId,
        tx
      });
      // 同一事务内原子写入 ChatItem 与 chat_checkpoints；若已存在活跃断点说明会话已推进到更新轮次，安全定格旧尾卡。
      if (existingCheckpoint) {
        return applyExpireUpdate();
      }

      if (chatIdentity.dataId.length > 256) {
        throw new Error('ChatItem dataId exceeds 256 characters for chat_checkpoints');
      }

      const reconstructed = tryReconstructActiveTailCheckpoint({
        sourceType: chatIdentity.sourceType,
        sourceId: chatIdentity.sourceId,
        chatItemDataId: chatIdentity.dataId,
        valueIndex: currentTailIdx,
        rawInteractive: currentTailRaw,
        rawMemories: currentDoc.memories
      });
      if (reconstructed.kind === 'expire') return applyExpireUpdate();

      const { update } = buildChatItemCompactUpdate({
        rawValues: currentValues,
        memoriesCheck: currentMemoriesCheck,
        chatItemDataId: chatIdentity.dataId,
        isTailMessage: true,
        hasMoreNext: false,
        hasFollowingHuman: false,
        tailPendingOverride: { index: currentTailIdx, card: reconstructed.persistedCard }
      });
      if (!update) return EMPTY_BATCH_STATS;

      const casRes = await collection.updateOne(
        {
          _id: rawId,
          deleteTime: null,
          [`value.${currentTailIdx}.interactive.status`]: { $exists: false }
        },
        update,
        { session: mongoSession }
      );
      if (casRes.matchedCount === 0) return EMPTY_BATCH_STATS;

      await chatCheckpointService.saveSuspendedCheckpoint({
        teamId: chatIdentity.teamId,
        sourceType: chatIdentity.sourceType,
        sourceId: chatIdentity.sourceId,
        chatId: chatIdentity.chatId,
        aiChatItemDataId: chatIdentity.dataId,
        ...(reconstructed.usageId ? { usageId: reconstructed.usageId } : {}),
        scopes: reconstructed.scopes,
        pendingInterrupts: reconstructed.pendingInterrupts,
        tx
      });

      return {
        migratedCheckpoints: 1,
        expiredTails: 0,
        shrunkItems: 1,
        prunedMemoryItems: currentMemoriesCheck.hasLegacyMemories ? 1 : 0
      };
    },
    { dialect: 'mongo' }
  );

/**
 * 批量迁移一组 `ChatItem` 投影记录：
 * - 单文档边界内完成全部旧卡片与旧记忆判定（避免单条损坏记忆导致整批中断无失败 ID）；
 * - 活跃未回答尾项走单文档事务与 CAS 原子迁入 `chat_checkpoints`；
 * - 其余历史已完成/已过期交互卡片与旧断点记忆合并为一次 `bulkWrite(..., { ordered: false })`。
 */
export const migrateChatInteractiveDocs = async (
  rawDocs: readonly RawProjectedChatItem[]
): Promise<ChatInteractiveBatchResult> => {
  let migratedCheckpoints = 0;
  let expiredTails = 0;
  let shrunkItems = 0;
  let prunedMemoryItems = 0;
  const failures = new Map<string, string>();

  const bulkEntries: Array<{
    filter: { _id: Types.ObjectId };
    update: ChatItemMongoUpdate;
    shrunkDelta: number;
    prunedDelta: number;
    expiredTailDelta: number;
  }> = [];

  for (const rawDoc of rawDocs) {
    if (rawDoc.obj !== ChatRoleEnum.AI) continue;

    try {
      const rawValues = Array.isArray(rawDoc.value) ? rawDoc.value : [];
      const hasLegacyInteractive = rawValues.some(
        (slot) =>
          isPlainObject(slot) &&
          slot.interactive !== undefined &&
          isLegacyInteractiveValue(slot.interactive)
      );
      const memoriesCheck = pruneLegacyMemories(rawDoc.memories);
      if (!hasLegacyInteractive && !memoriesCheck.hasLegacyMemories) continue;

      if (!hasLegacyInteractive && memoriesCheck.hasLegacyMemories) {
        bulkEntries.push({
          filter: { _id: rawDoc._id },
          update: memoriesCheck.nextMemories
            ? { $set: { memories: memoriesCheck.nextMemories } }
            : { $unset: { memories: '' } },
          shrunkDelta: 0,
          prunedDelta: 1,
          expiredTailDelta: 0
        });
        continue;
      }

      const chatItemDataId = parseRequiredDataId(rawDoc.dataId);
      const lastVisibleIdx = findLastVisibleInteractiveIndex(rawValues);
      const tailRaw =
        lastVisibleIdx >= 0 && isPlainObject(rawValues[lastVisibleIdx])
          ? (rawValues[lastVisibleIdx] as Record<string, unknown>).interactive
          : undefined;
      const tailInfo = inspectLegacyUnstatusedInteractive(tailRaw);

      const needsNextItemLookup = rawValues.some(
        (slot) =>
          isPlainObject(slot) &&
          slot.interactive !== undefined &&
          isLegacyInteractiveValue(slot.interactive) &&
          Boolean(inspectLegacyUnstatusedInteractive(slot.interactive)?.isLeafUnanswered)
      );

      const chatIdentity = needsNextItemLookup ? parseChatItemScopeIdentity(rawDoc) : undefined;
      const nextVisibleItem = chatIdentity
        ? await getChatItemCollection().findOne(
            {
              ...buildChatSourceAggregateMatch({
                sourceType: chatIdentity.sourceType,
                sourceId: chatIdentity.sourceId
              }),
              chatId: chatIdentity.chatId,
              deleteTime: null,
              _id: { $gt: rawDoc._id }
            },
            { projection: { _id: 1, obj: 1 }, sort: { _id: 1 } }
          )
        : null;

      const isDocDeleted = rawDoc.deleteTime !== null && rawDoc.deleteTime !== undefined;

      if (!isDocDeleted && !nextVisibleItem && tailInfo?.isLeafUnanswered) {
        const txStats = await migrateActiveTailCandidateInTx({
          rawId: rawDoc._id,
          chatIdentity: chatIdentity ?? parseChatItemScopeIdentity(rawDoc)
        });
        migratedCheckpoints += txStats.migratedCheckpoints;
        expiredTails += txStats.expiredTails;
        shrunkItems += txStats.shrunkItems;
        prunedMemoryItems += txStats.prunedMemoryItems;
        continue;
      }

      const { update, hasCardMutation } = buildChatItemCompactUpdate({
        rawValues,
        memoriesCheck,
        chatItemDataId,
        // 已软删且无后续可见消息的未答尾卡仍按尾项投影为 expired，与 expiredTails 统计口径一致。
        isTailMessage: !nextVisibleItem,
        hasMoreNext: Boolean(nextVisibleItem),
        hasFollowingHuman: nextVisibleItem?.obj === ChatRoleEnum.Human
      });
      if (!update) continue;

      const isExpiredTail = isDocDeleted && !nextVisibleItem && Boolean(tailInfo?.isLeafUnanswered);

      bulkEntries.push({
        filter: { _id: rawDoc._id },
        update,
        shrunkDelta: hasCardMutation ? 1 : 0,
        prunedDelta: memoriesCheck.hasLegacyMemories ? 1 : 0,
        expiredTailDelta: isExpiredTail ? 1 : 0
      });
    } catch (error) {
      if (isDbTransactionOutcomeUnknownError(error)) throw error;
      failures.set(
        String(rawDoc._id),
        error instanceof Error ? error.message : 'Failed to migrate legacy interactive ChatItem'
      );
    }
  }

  if (bulkEntries.length > 0) {
    await getChatItemCollection().bulkWrite(
      bulkEntries.map((entry) => ({
        updateOne: { filter: entry.filter, update: entry.update }
      })),
      { ordered: false }
    );
    for (const entry of bulkEntries) {
      shrunkItems += entry.shrunkDelta;
      prunedMemoryItems += entry.prunedDelta;
      expiredTails += entry.expiredTailDelta;
    }
  }

  return { migratedCheckpoints, expiredTails, shrunkItems, prunedMemoryItems, failures };
};

/** 按指定 ID 列表批量重读并迁移历史失败记录（已物理删除记录自动跳过）。 */
export const migrateChatInteractiveByIds = async (
  ids: readonly string[]
): Promise<ChatInteractiveBatchResult> => {
  const preFailures = new Map<string, string>();
  const validObjectIds: Types.ObjectId[] = [];
  for (const id of ids) {
    if (!Types.ObjectId.isValid(id)) {
      preFailures.set(id, 'Invalid ChatItem ObjectId');
      continue;
    }
    validObjectIds.push(new Types.ObjectId(id));
  }

  if (validObjectIds.length === 0) {
    return { ...EMPTY_BATCH_STATS, failures: preFailures };
  }

  const rawDocs = (await getChatItemCollection()
    .find({ _id: { $in: validObjectIds } }, { projection: CHAT_ITEM_MIGRATION_PROJECTION })
    .sort({ _id: 1 })
    .toArray()) as RawProjectedChatItem[];

  const result = await migrateChatInteractiveDocs(rawDocs);
  for (const [id, message] of preFailures) {
    result.failures.set(id, message);
  }
  return result;
};

/**
 * 在固定 `_id` 范围内分批复核：零残留 4.18 旧交互卡与旧断点记忆，且活跃尾卡 `pending` 均对应 `chat_checkpoints`。
 */
export const readChatInteractiveValidationBatch = async ({
  endId,
  lastId,
  limit
}: {
  endId: string;
  lastId: string | null;
  limit: number;
}): Promise<{
  lastId: string | null;
  scanned: number;
  issues: ChatInteractiveValidationIssue[];
}> => {
  const rawDocs = await readChatItemMigrationCursorBatch({ endId, lastId, limit });
  if (rawDocs.length === 0) {
    return { lastId: null, scanned: 0, issues: [] };
  }

  const issues: ChatInteractiveValidationIssue[] = [];
  for (const rawDoc of rawDocs) {
    if (rawDoc.obj !== ChatRoleEnum.AI) continue;

    try {
      const rawValues = Array.isArray(rawDoc.value) ? rawDoc.value : [];
      if (
        rawValues.some(
          (slot) =>
            isPlainObject(slot) &&
            slot.interactive !== undefined &&
            isLegacyInteractiveValue(slot.interactive)
        )
      ) {
        issues.push({
          id: String(rawDoc._id),
          message: 'ChatItem still contains uncompacted legacy interactive fields'
        });
        continue;
      }

      if (pruneLegacyMemories(rawDoc.memories).hasLegacyMemories) {
        issues.push({
          id: String(rawDoc._id),
          message: 'ChatItem still contains legacy checkpoint memory keys'
        });
        continue;
      }

      const isDocDeleted = rawDoc.deleteTime !== null && rawDoc.deleteTime !== undefined;
      const hasPendingVisibleCard =
        !isDocDeleted &&
        rawValues.some(
          (slot) =>
            isPlainObject(slot) &&
            !slot.displayOnly &&
            isPlainObject(slot.interactive) &&
            slot.interactive.status === 'pending'
        );
      if (!hasPendingVisibleCard) continue;

      const chatIdentity = parseChatItemScopeIdentity(rawDoc);
      const checkpoint = await chatCheckpointService.findByChat({
        sourceType: chatIdentity.sourceType,
        sourceId: chatIdentity.sourceId,
        chatId: chatIdentity.chatId
      });
      if (checkpoint) continue;

      const collection = getChatItemCollection();
      const [activeChat, newerVisibleItem, latestSelf] = await Promise.all([
        injectRepo(ChatRepoToken).existsByScope({
          sourceType: chatIdentity.sourceType,
          sourceId: chatIdentity.sourceId,
          chatId: chatIdentity.chatId,
          activeOnly: true
        }),
        collection.findOne(
          {
            ...buildChatSourceAggregateMatch({
              sourceType: chatIdentity.sourceType,
              sourceId: chatIdentity.sourceId
            }),
            chatId: chatIdentity.chatId,
            deleteTime: null,
            _id: { $gt: rawDoc._id }
          },
          { projection: { _id: 1 }, sort: { _id: 1 } }
        ),
        collection.findOne(
          { _id: rawDoc._id },
          { projection: { deleteTime: 1, 'value.interactive': 1, 'value.displayOnly': 1 } }
        )
      ]);

      const stillPending =
        Boolean(latestSelf) &&
        (latestSelf!.deleteTime === null || latestSelf!.deleteTime === undefined) &&
        Array.isArray(latestSelf!.value) &&
        latestSelf!.value.some(
          (slot) =>
            isPlainObject(slot) &&
            !slot.displayOnly &&
            isPlainObject(slot.interactive) &&
            slot.interactive.status === 'pending'
        );

      if (activeChat && !newerVisibleItem && stillPending) {
        issues.push({
          id: String(rawDoc._id),
          message: 'Pending interactive card is missing its active chat_checkpoints record'
        });
      }
    } catch (error) {
      issues.push({
        id: String(rawDoc._id),
        message:
          error instanceof Error ? error.message : 'Failed to validate legacy interactive ChatItem'
      });
    }
  }

  return {
    lastId: String(rawDocs.at(-1)!._id),
    scanned: rawDocs.length,
    issues
  };
};
