import { z } from 'zod';
import { ObjectIdSchema } from '@fastgpt/global/common/type/mongo';
import { IntSchema } from '@fastgpt/global/common/zod';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import type { SystemMigrationFailedRecord } from '@fastgpt/global/migration/schema';
import { systemMigrationBatchSize } from '@/migration/constants';
import type { SystemMigrationContext } from '@/migration/registry';
import {
  commitChatInteractiveBatch,
  prepareChatInteractiveBatch,
  prepareChatInteractiveBatchByIds,
  readChatItemMigrationCursorBatch,
  readChatItemMigrationEndId
} from './service';

export const CHAT_INTERACTIVE_CHECKPOINTS_MIGRATION_ID =
  '20261210_migrate_chat_interactive_checkpoints';

const CheckpointSchema = z.object({
  endId: ObjectIdSchema.nullable(),
  lastId: ObjectIdSchema.nullable(),
  scanned: IntSchema,
  shrunkItems: IntSchema,
  prunedMemoryItems: IntSchema,
  completed: z.boolean()
});

type MigrationCheckpoint = z.infer<typeof CheckpointSchema>;

/**
 * 瘦身 `chatitems` 历史交互卡片运行态字段并清理 4.18 旧断点/暂停 Agent 记忆以释放存储空间。
 *
 * - **调度模式（`manual: true` 手动触发）**：运行期读边界 `toClientInteractiveCard` 与写边界
 *   `sealLegacyTailInteractiveInTx` 已完整兼容 4.18 历史记录；管理员在确认所有旧版本（< 4.19）节点退出后
 *   按需于低峰期手动触发。任务仅原地瘦身历史卡片（未回答旧卡统一落盘为 `expired`）并清理旧记忆，不向
 *   `chat_checkpoints` 重建活跃断点，避免把已过期或陈年旧会话重新复活为 `pending`。
 * - **恢复策略（分批断点续跑）**：首次启动锁定 `_id` 上界（不跑全表 `countDocuments`）并按 `_id` 升序单遍
 *   分批推进；有变更批次在单一 MongoDB 短事务内原子提交卡片瘦身（`status: { $exists: false }` CAS）、
 *   版本受控的记忆清理（`__v` 乐观校验 + 冲突重读裁剪，若在线续跑在提交前读入旧记忆并于提交后写回，
 *   新增记忆保留、仅可能残余旧记忆键）与带计数的 `saveCheckpoint(next, tx)`；
 *   单条解析或版本异常隔离写入失败快照，新增失败先于游标推进落盘，重试修复在提交成功后再从失败列表移除。
 */
export const migrateChatInteractiveCheckpoints = async (context: SystemMigrationContext) => {
  const existingCheckpoint = await context.getCheckpoint(CheckpointSchema);
  let checkpoint: MigrationCheckpoint;
  if (existingCheckpoint) {
    checkpoint = existingCheckpoint;
  } else {
    await context.reportProgress({
      key: 'scan',
      status: SystemMigrationStatusEnum.running,
      current: 0
    });
    context.signal.throwIfAborted();
    await context.assertActive();
    checkpoint = {
      endId: await readChatItemMigrationEndId(),
      lastId: null,
      scanned: 0,
      shrunkItems: 0,
      prunedMemoryItems: 0,
      completed: false
    };
    await context.saveCheckpoint(checkpoint);
  }

  const scanFailures = new Map<string, SystemMigrationFailedRecord>();
  for (const failure of await context.getFailedRecords()) {
    scanFailures.set(String(failure.data.id), failure);
  }

  const syncBatchFailures = (
    processedIds: readonly string[],
    nextBatchFailures: ReadonlyMap<string, string>
  ): boolean => {
    let changed = false;
    for (const id of processedIds) {
      const nextMessage = nextBatchFailures.get(id)?.slice(0, 500);
      const prev = scanFailures.get(id);
      if (nextMessage === undefined) {
        if (prev !== undefined) {
          scanFailures.delete(id);
          changed = true;
        }
        continue;
      }
      if (prev?.reason.message !== nextMessage || prev.stageKey !== 'scan') {
        scanFailures.set(id, {
          stageKey: 'scan',
          data: { id },
          reason: { message: nextMessage }
        });
        changed = true;
      }
    }
    return changed;
  };

  await context.reportProgress({
    key: 'scan',
    status: SystemMigrationStatusEnum.running,
    current: checkpoint.scanned
  });

  // 1. 优先按批重试历史失败记录；必须先提交业务写入与计数，再移除已修复的失败记录，避免提交前崩溃永久漏掉该记录。
  const retryIds = Array.from(scanFailures.keys());
  for (let offset = 0; offset < retryIds.length; offset += systemMigrationBatchSize) {
    context.signal.throwIfAborted();
    await context.assertActive();
    const batchIds = retryIds.slice(offset, offset + systemMigrationBatchSize);
    const prepared = await prepareChatInteractiveBatchByIds(batchIds);

    if (prepared.cardOps.length > 0 || prepared.memoryOps.length > 0) {
      checkpoint = await commitChatInteractiveBatch({
        context,
        cardOps: prepared.cardOps,
        memoryOps: prepared.memoryOps,
        buildNextCheckpoint: (stats) => ({
          ...checkpoint,
          shrunkItems: checkpoint.shrunkItems + stats.shrunkItems,
          prunedMemoryItems: checkpoint.prunedMemoryItems + stats.prunedMemoryItems
        })
      });
    }

    const failuresChanged = syncBatchFailures(batchIds, prepared.failures);
    if (failuresChanged) {
      await context.reportFailedRecords(Array.from(scanFailures.values()));
    }
  }

  // 2. 按锁定上界 _id 升序单遍分批扫描瘦身。
  while (!checkpoint.completed && checkpoint.endId) {
    context.signal.throwIfAborted();
    await context.assertActive();

    const rawDocs = await readChatItemMigrationCursorBatch({
      endId: checkpoint.endId,
      lastId: checkpoint.lastId,
      limit: systemMigrationBatchSize
    });
    if (rawDocs.length === 0) break;

    const prepared = await prepareChatInteractiveBatch(rawDocs);
    const failuresChanged = syncBatchFailures(
      rawDocs.map((doc) => String(doc._id)),
      prepared.failures
    );

    if (scanFailures.size >= systemMigrationBatchSize * 10) {
      await context.fail({
        message:
          'Too many invalid chatitems encountered during interactive history compaction; repair reported records before retrying',
        failedRecords: Array.from(scanFailures.values())
      });
    }

    // 新增错误快照必须在推进游标 checkpoint 之前持久化，防止进程中断后坏记录被游标永久跳过。
    if (failuresChanged) {
      await context.reportFailedRecords(Array.from(scanFailures.values()));
    }

    const nextLastId = String(rawDocs.at(-1)!._id);
    const nextScanned = checkpoint.scanned + rawDocs.length;
    checkpoint = await commitChatInteractiveBatch({
      context,
      cardOps: prepared.cardOps,
      memoryOps: prepared.memoryOps,
      buildNextCheckpoint: (stats) => ({
        ...checkpoint,
        lastId: nextLastId,
        scanned: nextScanned,
        shrunkItems: checkpoint.shrunkItems + stats.shrunkItems,
        prunedMemoryItems: checkpoint.prunedMemoryItems + stats.prunedMemoryItems
      })
    });

    await context.reportProgress({
      key: 'scan',
      status: SystemMigrationStatusEnum.running,
      current: checkpoint.scanned
    });
  }

  if (scanFailures.size > 0) {
    await context.fail({
      message:
        'Some chatitems failed during interactive history compaction; repair reported records before retrying',
      failedRecords: Array.from(scanFailures.values())
    });
  }

  if (!checkpoint.completed) {
    checkpoint = { ...checkpoint, completed: true };
    await context.saveCheckpoint(checkpoint);
  }

  await context.reportProgress({
    key: 'scan',
    status: SystemMigrationStatusEnum.succeeded,
    current: checkpoint.scanned
  });

  return {
    scannedItems: checkpoint.scanned,
    shrunkItems: checkpoint.shrunkItems,
    prunedMemoryItems: checkpoint.prunedMemoryItems
  };
};
