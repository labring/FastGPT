import { DbTransactionConflictError } from '@fastgpt/dal/db/errors';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { bridgeDbSessionToClientSession } from '@fastgpt/service/common/mongo/sessionRun';
import type { SystemMigrationContext } from '@/migration/registry';
import {
  buildChatItemCompactOperations,
  buildChatSourceAggregateMatch,
  buildMemoryMongoUpdate,
  isLegacyInteractiveValue,
  isPlainObject,
  needsNextVisibleItemLookup,
  parseChatItemChatScope,
  parseChatItemVersion,
  parseRequiredDataId,
  pruneLegacyMemories,
  type ChatInteractiveBatchStats,
  type ChatItemCardCompactOp,
  type ChatItemMemoryCompactOp,
  type RawProjectedChatItem
} from './utils';

/**
 * 仅投影瘦身所需的最小字段，跳过正文/思考/工具输出等大字段。
 * 使用 `$map` 保留 `value` 原始数组下标：MongoDB 点路径投影（`'value.interactive': 1`）会跳过 `null`/非对象元素导致下标前移错写。
 */
const CHAT_ITEM_MIGRATION_PROJECTION = {
  _id: 1,
  __v: 1,
  sourceType: 1,
  appId: 1,
  chatId: 1,
  dataId: 1,
  obj: 1,
  memories: 1,
  value: {
    $cond: {
      if: { $isArray: '$value' },
      then: {
        $map: {
          input: '$value',
          as: 'slot',
          in: {
            $cond: {
              if: { $eq: [{ $type: '$$slot' }, 'object'] },
              then: {
                displayOnly: '$$slot.displayOnly',
                interactive: '$$slot.interactive'
              },
              else: null
            }
          }
        }
      },
      else: '$value'
    }
  }
} as const;

type PreparedChatInteractiveBatch = {
  cardOps: ChatItemCardCompactOp[];
  memoryOps: ChatItemMemoryCompactOp[];
  failures: Map<string, string>;
};

const getChatItemCollection = () => connectionMongo.connection.collection('chatitems');

/** 锁定启动瞬间的 `_id` 上界作为固定扫描终点；不做全表 `countDocuments`，避免大表启动阻塞或超租约。 */
export const readChatItemMigrationEndId = async (): Promise<string | null> => {
  const last = await getChatItemCollection().findOne(
    {},
    { projection: { _id: 1 }, sort: { _id: -1 } }
  );
  return last ? String(last._id) : null;
};

/** 按固定 `_id` 升序游标读取单批保序投影记录。 */
export const readChatItemMigrationCursorBatch = async ({
  endId,
  lastId,
  limit
}: {
  endId: string;
  lastId: string | null;
  limit: number;
}): Promise<RawProjectedChatItem[]> =>
  getChatItemCollection()
    .find<RawProjectedChatItem>(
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
    .toArray();

/**
 * 事务外只读计算单批 `ChatItem` 的卡片瘦身与记忆清理写计划：
 * - 逐文档隔离解析异常，坏文档原样保留并记录至 `failures` 供修复后重试；
 * - 仅在尾槽为无 `submitted` 的旧 `userInput` 或 `agentAsk` / `workflowBuilderPreview` 时点查后续可见消息。
 */
export const prepareChatInteractiveBatch = async (
  rawDocs: readonly RawProjectedChatItem[]
): Promise<PreparedChatInteractiveBatch> => {
  const failures = new Map<string, string>();
  const cardOps: ChatItemCardCompactOp[] = [];
  const memoryOps: ChatItemMemoryCompactOp[] = [];
  const collection = getChatItemCollection();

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

      const chatItemDataId = hasLegacyInteractive ? parseRequiredDataId(rawDoc.dataId) : undefined;
      let nextVisibleItem: { obj?: unknown } | null = null;
      if (hasLegacyInteractive && needsNextVisibleItemLookup(rawValues)) {
        const chatScope = parseChatItemChatScope(rawDoc);
        nextVisibleItem = await collection.findOne<{ obj?: unknown }>(
          {
            ...buildChatSourceAggregateMatch({
              sourceType: chatScope.sourceType,
              sourceId: chatScope.sourceId
            }),
            chatId: chatScope.chatId,
            deleteTime: null,
            _id: { $gt: rawDoc._id }
          },
          { projection: { _id: 1, obj: 1 }, sort: { _id: 1 } }
        );
      }

      const { cardOp, memoryOp } = buildChatItemCompactOperations({
        rawId: rawDoc._id,
        rawVersion: rawDoc.__v,
        rawValues,
        memoriesCheck,
        chatItemDataId,
        hasMoreNext: Boolean(nextVisibleItem),
        hasFollowingHuman: nextVisibleItem?.obj === ChatRoleEnum.Human
      });

      if (cardOp) cardOps.push(cardOp);
      if (memoryOp) memoryOps.push(memoryOp);
    } catch (error) {
      failures.set(
        String(rawDoc._id),
        error instanceof Error ? error.message : 'Failed to compact legacy interactive ChatItem'
      );
    }
  }

  return { cardOps, memoryOps, failures };
};

/** 按指定 ID 列表以相同的保序投影重读历史失败记录并计算写计划（已物理删除记录自动跳过）。 */
export const prepareChatInteractiveBatchByIds = async (
  ids: readonly string[]
): Promise<PreparedChatInteractiveBatch> => {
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
    return { cardOps: [], memoryOps: [], failures: preFailures };
  }

  const rawDocs = await getChatItemCollection()
    .find<RawProjectedChatItem>(
      { _id: { $in: validObjectIds } },
      { projection: CHAT_ITEM_MIGRATION_PROJECTION }
    )
    .sort({ _id: 1 })
    .toArray();

  const prepared = await prepareChatInteractiveBatch(rawDocs);
  for (const [id, message] of preFailures) {
    prepared.failures.set(id, message);
  }
  return prepared;
};

/**
 * 在单一 MongoDB 短事务内原子提交卡片瘦身、版本受控的旧记忆清理与带计数的 `checkpoint`：
 * - 无业务写入时直接推进 fenced `saveCheckpoint`，不开空事务；
 * - 任一步骤中止或失败时整体回滚，杜绝“卡片已瘦身但记忆失败/计数清零”的分裂状态；
 * - 记忆更新按 `__v` 校验并发修改，冲突时在当前事务快照内重读最新 `memories` 重新裁剪，保护在线续跑新增记忆。
 */
export const commitChatInteractiveBatch = async <TCheckpoint extends Record<string, unknown>>({
  context,
  cardOps,
  memoryOps,
  buildNextCheckpoint
}: {
  context: SystemMigrationContext;
  cardOps: readonly ChatItemCardCompactOp[];
  memoryOps: readonly ChatItemMemoryCompactOp[];
  buildNextCheckpoint: (stats: ChatInteractiveBatchStats) => TCheckpoint;
}): Promise<TCheckpoint> => {
  if (cardOps.length === 0 && memoryOps.length === 0) {
    const nextCheckpoint = buildNextCheckpoint({ shrunkItems: 0, prunedMemoryItems: 0 });
    await context.saveCheckpoint(nextCheckpoint);
    return nextCheckpoint;
  }

  context.signal.throwIfAborted();
  await context.assertActive();

  let committedCheckpoint: TCheckpoint | undefined;
  await runInTransaction(
    async (tx) => {
      const mongoSession = bridgeDbSessionToClientSession(tx);
      const collection = getChatItemCollection();

      context.signal.throwIfAborted();
      let shrunkItems = 0;
      if (cardOps.length > 0) {
        const cardRes = await collection.bulkWrite(
          cardOps.map((op) => ({ updateOne: { filter: op.filter, update: op.update } })),
          { ordered: false, session: mongoSession }
        );
        shrunkItems = cardRes.matchedCount;
      }

      context.signal.throwIfAborted();
      let prunedMemoryItems = 0;
      for (const op of memoryOps) {
        context.signal.throwIfAborted();
        const res = await collection.updateOne({ _id: op.id, __v: op.expectedVersion }, op.update, {
          session: mongoSession
        });
        if (res.matchedCount === 1) {
          prunedMemoryItems += 1;
          continue;
        }

        // 读取后在线续跑按 __v 写入了新记忆（或文档已删除）：重读当前事务快照重新裁剪，绝不用旧快照覆盖新记忆。
        const latest = await collection.findOne<{
          _id: Types.ObjectId;
          __v?: unknown;
          memories?: unknown;
        }>({ _id: op.id }, { projection: { _id: 1, __v: 1, memories: 1 }, session: mongoSession });
        if (!latest) continue;

        const latestMemoriesCheck = pruneLegacyMemories(latest.memories);
        if (!latestMemoriesCheck.hasLegacyMemories) continue;

        const latestVersion = parseChatItemVersion(latest.__v);
        const retryRes = await collection.updateOne(
          { _id: op.id, __v: latestVersion },
          buildMemoryMongoUpdate(latestMemoriesCheck),
          { session: mongoSession }
        );
        if (retryRes.matchedCount !== 1) {
          throw new DbTransactionConflictError(
            new Error(`Concurrent ChatItem memories version conflict: ${String(op.id)}`)
          );
        }
        prunedMemoryItems += 1;
      }

      context.signal.throwIfAborted();
      const nextCheckpoint = buildNextCheckpoint({ shrunkItems, prunedMemoryItems });
      await context.saveCheckpoint(nextCheckpoint, tx);
      committedCheckpoint = nextCheckpoint;
    },
    { dialect: 'mongo' }
  );

  return committedCheckpoint!;
};
