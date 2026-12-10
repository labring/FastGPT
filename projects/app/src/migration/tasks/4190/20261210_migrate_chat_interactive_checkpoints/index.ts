import { z } from 'zod';
import { ObjectIdSchema } from '@fastgpt/global/common/type/mongo';
import { IntSchema } from '@fastgpt/global/common/zod';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import type { SystemMigrationFailedRecord } from '@fastgpt/global/migration/schema';
import { systemMigrationBatchSize } from '@/migration/constants';
import type { SystemMigrationContext } from '@/migration/registry';
import {
  migrateChatInteractiveByIds,
  migrateChatInteractiveDocs,
  readChatInteractiveValidationBatch,
  readChatItemMigrationBounds,
  readChatItemMigrationCursorBatch
} from './service';
import type { ChatInteractiveBatchStats } from './utils';

export const CHAT_INTERACTIVE_CHECKPOINTS_MIGRATION_ID =
  '20261210_migrate_chat_interactive_checkpoints';

const ScanCursorSchema = z.object({
  endId: ObjectIdSchema.nullable(),
  lastId: ObjectIdSchema.nullable(),
  total: IntSchema,
  scanned: IntSchema,
  migratedCheckpoints: IntSchema,
  expiredTails: IntSchema,
  shrunkItems: IntSchema,
  prunedMemoryItems: IntSchema,
  completed: z.boolean()
});

const ValidationCursorSchema = z.object({
  lastId: ObjectIdSchema.nullable(),
  scanned: IntSchema,
  completed: z.boolean()
});

const CheckpointSchema = z.object({
  scan: ScanCursorSchema,
  validation: ValidationCursorSchema.optional()
});

type MigrationCheckpoint = z.infer<typeof CheckpointSchema>;

/**
 * 迁移 `chatitems` 存量活跃末尾交互断点至 `chat_checkpoints`，并瘦身历史交互卡片与旧断点记忆以释放空间。
 *
 * - **恢复策略（分批断点续跑）**：按启动锁定的 `_id` 上界升序分批推进，单条异常隔离写入失败快照且先于
 *   `saveCheckpoint` 持久化，重跑时优先重试失败记录并校验全量归零。
 * - **调度模式（`delay: true` 后台延迟自动执行）**：`chatitems` 属于高容量历史表且不阻塞服务启动；
 *   多副本滚动升级可通过 `SYSTEM_MIGRATION_DELAY_SECONDS` 等待旧实例退出后再锁定上界（默认 `0` 秒直接执行），
 *   迁移窗口期尚未扫描到的旧未答尾卡按读边界呈现 `expired` 解锁对话，升级完成后新对话不受影响。
 */
export const migrateChatInteractiveCheckpoints = async (context: SystemMigrationContext) => {
  const existingCheckpoint = await context.getCheckpoint(CheckpointSchema);
  let checkpoint: MigrationCheckpoint =
    existingCheckpoint ??
    (await (async () => {
      await context.reportProgress({ key: 'scan', status: SystemMigrationStatusEnum.running });
      context.signal.throwIfAborted();
      await context.assertActive();
      const { endId, total } = await readChatItemMigrationBounds();
      const initial: MigrationCheckpoint = {
        scan: {
          endId,
          lastId: null,
          total,
          scanned: 0,
          migratedCheckpoints: 0,
          expiredTails: 0,
          shrunkItems: 0,
          prunedMemoryItems: 0,
          completed: false
        }
      };
      await context.saveCheckpoint(initial);
      return initial;
    })());

  const scanFailures = new Map<string, SystemMigrationFailedRecord>();
  let validationFailures: SystemMigrationFailedRecord[] = [];
  for (const failure of await context.getFailedRecords()) {
    if (failure.stageKey === 'validation') {
      validationFailures.push(failure);
    } else {
      scanFailures.set(String(failure.data.id), failure);
    }
  }

  const getAllFailedRecords = (): SystemMigrationFailedRecord[] => [
    ...scanFailures.values(),
    ...validationFailures
  ];

  const mergeBatchStats = (delta: ChatInteractiveBatchStats) => {
    checkpoint = {
      ...checkpoint,
      scan: {
        ...checkpoint.scan,
        migratedCheckpoints: checkpoint.scan.migratedCheckpoints + delta.migratedCheckpoints,
        expiredTails: checkpoint.scan.expiredTails + delta.expiredTails,
        shrunkItems: checkpoint.scan.shrunkItems + delta.shrunkItems,
        prunedMemoryItems: checkpoint.scan.prunedMemoryItems + delta.prunedMemoryItems
      }
    };
  };

  await context.reportProgress({
    key: 'scan',
    status: SystemMigrationStatusEnum.running,
    current: checkpoint.scan.scanned,
    total: checkpoint.scan.total
  });

  // 1. 优先按批重试历史失败记录（含校验阶段发现的残留 ID），确保修复后自愈。
  const retryIds = Array.from(
    new Set([
      ...scanFailures.keys(),
      ...validationFailures.map((failure) => String(failure.data.id))
    ])
  );
  for (let offset = 0; offset < retryIds.length; offset += systemMigrationBatchSize) {
    context.signal.throwIfAborted();
    await context.assertActive();
    const batchIds = retryIds.slice(offset, offset + systemMigrationBatchSize);
    const retryResult = await migrateChatInteractiveByIds(batchIds);

    const retriedSet = new Set(batchIds);
    for (const id of batchIds) scanFailures.delete(id);
    validationFailures = validationFailures.filter(
      (failure) => !retriedSet.has(String(failure.data.id))
    );
    for (const [id, message] of retryResult.failures) {
      scanFailures.set(id, {
        stageKey: 'scan',
        data: { id },
        reason: { message: message.slice(0, 500) }
      });
    }

    mergeBatchStats(retryResult);
    await context.reportFailedRecords(getAllFailedRecords());
    await context.saveCheckpoint(checkpoint);
  }

  // 2. 按锁定上界 _id 升序分批扫描迁移。
  while (!checkpoint.scan.completed && checkpoint.scan.endId) {
    context.signal.throwIfAborted();
    await context.assertActive();

    const rawDocs = await readChatItemMigrationCursorBatch({
      endId: checkpoint.scan.endId,
      lastId: checkpoint.scan.lastId,
      limit: systemMigrationBatchSize
    });
    if (rawDocs.length === 0) break;

    const batchResult = await migrateChatInteractiveDocs(rawDocs);
    for (const doc of rawDocs) scanFailures.delete(String(doc._id));
    for (const [id, message] of batchResult.failures) {
      scanFailures.set(id, {
        stageKey: 'scan',
        data: { id },
        reason: { message: message.slice(0, 500) }
      });
    }

    if (scanFailures.size >= systemMigrationBatchSize * 10) {
      await context.fail({
        message:
          'Too many invalid chatitems encountered during interactive checkpoint migration; repair reported records before retrying',
        failedRecords: getAllFailedRecords()
      });
    }

    await context.reportFailedRecords(getAllFailedRecords());

    const nextScanned = checkpoint.scan.scanned + rawDocs.length;
    checkpoint = {
      ...checkpoint,
      scan: {
        ...checkpoint.scan,
        lastId: String(rawDocs.at(-1)!._id),
        scanned: nextScanned,
        total: Math.max(checkpoint.scan.total, nextScanned),
        migratedCheckpoints: checkpoint.scan.migratedCheckpoints + batchResult.migratedCheckpoints,
        expiredTails: checkpoint.scan.expiredTails + batchResult.expiredTails,
        shrunkItems: checkpoint.scan.shrunkItems + batchResult.shrunkItems,
        prunedMemoryItems: checkpoint.scan.prunedMemoryItems + batchResult.prunedMemoryItems
      }
    };
    await context.saveCheckpoint(checkpoint);
    await context.reportProgress({
      key: 'scan',
      status: SystemMigrationStatusEnum.running,
      current: checkpoint.scan.scanned,
      total: checkpoint.scan.total
    });
  }

  if (scanFailures.size > 0) {
    await context.fail({
      message:
        'Some chatitems failed during interactive checkpoint migration; repair reported records before retrying',
      failedRecords: getAllFailedRecords()
    });
  }

  if (!checkpoint.scan.completed || checkpoint.scan.total !== checkpoint.scan.scanned) {
    checkpoint = {
      ...checkpoint,
      scan: { ...checkpoint.scan, total: checkpoint.scan.scanned, completed: true }
    };
    await context.saveCheckpoint(checkpoint);
  }

  await context.reportProgress({
    key: 'scan',
    status: SystemMigrationStatusEnum.succeeded,
    current: checkpoint.scan.scanned,
    total: checkpoint.scan.total
  });

  // 3. 在锁定上界内复核零旧字段/旧记忆残留且活跃 pending 卡片断点一致。
  const validation = (checkpoint.validation ??= {
    lastId: null,
    scanned: 0,
    completed: false
  });
  await context.reportProgress({
    key: 'validation',
    status: SystemMigrationStatusEnum.running,
    current: validation.scanned,
    total: checkpoint.scan.total
  });

  while (!validation.completed && checkpoint.scan.endId) {
    context.signal.throwIfAborted();
    await context.assertActive();

    const batch = await readChatInteractiveValidationBatch({
      endId: checkpoint.scan.endId,
      lastId: validation.lastId,
      limit: systemMigrationBatchSize
    });
    if (batch.scanned === 0) break;

    if (batch.issues.length > 0) {
      await context.fail({
        message: 'Legacy interactive fields, checkpoint memories, or missing checkpoints remain',
        failedRecords: batch.issues.map((issue) => ({
          stageKey: 'validation',
          data: { id: issue.id },
          reason: { message: issue.message }
        }))
      });
    }

    validation.lastId = batch.lastId;
    validation.scanned += batch.scanned;
    checkpoint = { ...checkpoint, validation: { ...validation } };
    await context.saveCheckpoint(checkpoint);
    await context.reportProgress({
      key: 'validation',
      status: SystemMigrationStatusEnum.running,
      current: validation.scanned,
      total: Math.max(checkpoint.scan.total, validation.scanned)
    });
  }

  if (!validation.completed) {
    validation.completed = true;
    checkpoint = { ...checkpoint, validation: { ...validation } };
    await context.saveCheckpoint(checkpoint);
  }

  if (validationFailures.length > 0) {
    await context.fail({
      message: 'Previous validation failures still require resolution before retrying',
      failedRecords: validationFailures
    });
  }

  await context.reportProgress({
    key: 'validation',
    status: SystemMigrationStatusEnum.succeeded,
    current: validation.scanned,
    total: validation.scanned
  });

  return {
    scannedItems: checkpoint.scan.scanned,
    migratedCheckpoints: checkpoint.scan.migratedCheckpoints,
    expiredTails: checkpoint.scan.expiredTails,
    shrunkItems: checkpoint.scan.shrunkItems,
    prunedMemoryItems: checkpoint.scan.prunedMemoryItems
  };
};
