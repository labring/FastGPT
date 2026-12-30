import { z } from 'zod';
import { ObjectIdSchema } from '@fastgpt/global/common/type/mongo';
import { IntSchema } from '@fastgpt/global/common/zod';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import { systemMigrationBatchSize } from '@/migration/constants';
import type { SystemMigrationContext } from '@/migration/registry';
import { SCHEDULED_TASK_VERSION_MIGRATION_ID } from './constants';
import {
  processScheduledTaskVersionBatch,
  readScheduledTaskVersionBatchIds,
  readScheduledTaskVersionBounds,
  readScheduledTaskVersionValidationBatch
} from './service';

const CheckpointSchema = z.object({
  endId: ObjectIdSchema.nullable(),
  lastId: ObjectIdSchema.nullable(),
  scanned: IntSchema,
  total: IntSchema,
  legacyMigrated: IntSchema,
  backfilled: IntSchema,
  completed: z.boolean(),
  validation: z
    .object({
      lastId: ObjectIdSchema.nullable(),
      scanned: IntSchema,
      completed: z.boolean()
    })
    .optional()
});

type ScheduledTaskVersionCheckpoint = z.infer<typeof CheckpointSchema>;

/**
 * 独立后台分批任务：
 * 1. 将旧 `apps.scheduledTriggerConfig` 单定时器迁移为版本下的独立定时任务并清空旧字段；
 * 2. 为无 `versionId` 的存量 `app_scheduled_tasks` 行复制绑定到最新版本记录与已发布版本，并按发布语义标记。
 * 全部写入幂等，可断点续跑；结束后按批校验旧字段已清空、任务行均完成版本绑定、启用发布行均有 nextRunAt。
 */
export const backfillScheduledTaskVersions = async (context: SystemMigrationContext) => {
  let checkpoint: ScheduledTaskVersionCheckpoint | undefined =
    await context.getCheckpoint(CheckpointSchema);

  if (!checkpoint) {
    await context.reportProgress({ key: 'apps', status: SystemMigrationStatusEnum.running });
    await context.assertActive();
    const { endId, total } = await readScheduledTaskVersionBounds();
    checkpoint = {
      endId,
      lastId: null,
      scanned: 0,
      total,
      legacyMigrated: 0,
      backfilled: 0,
      completed: false
    };
    await context.saveCheckpoint(checkpoint);
  }

  const processBatch = async (
    apps: Awaited<ReturnType<typeof readScheduledTaskVersionBatchIds>>
  ) => {
    context.signal.throwIfAborted();
    await context.assertActive();
    return processScheduledTaskVersionBatch({ apps });
  };

  await context.reportProgress({
    key: 'apps',
    status: SystemMigrationStatusEnum.running,
    current: checkpoint.scanned,
    total: checkpoint.total
  });

  while (!checkpoint.completed && checkpoint.endId) {
    context.signal.throwIfAborted();
    await context.assertActive();
    const batch = await readScheduledTaskVersionBatchIds({
      endId: checkpoint.endId,
      lastId: checkpoint.lastId,
      limit: systemMigrationBatchSize
    });
    if (batch.length === 0) break;

    const result = await processBatch(batch);
    if (result.failures.size >= systemMigrationBatchSize) {
      await context.fail({
        message:
          'Too many scheduled task version backfill failures; inspect failing apps before retrying',
        failedRecords: Array.from(result.failures.entries()).map(([appId, message]) => ({
          stageKey: 'apps',
          data: { appId },
          reason: { message: message.slice(0, 500) }
        }))
      });
    }

    const scanned: number = checkpoint.scanned + batch.length;
    checkpoint = {
      ...checkpoint,
      lastId: batch.at(-1)!.appId,
      scanned,
      total: Math.max(checkpoint.total, scanned),
      legacyMigrated: checkpoint.legacyMigrated + result.legacyMigratedCount,
      backfilled: checkpoint.backfilled + result.backfilledCount
    };
    await context.saveCheckpoint(checkpoint);
    await context.reportProgress({
      key: 'apps',
      status: SystemMigrationStatusEnum.running,
      current: checkpoint.scanned,
      total: checkpoint.total
    });
  }

  if (!checkpoint.completed) {
    checkpoint = { ...checkpoint, total: checkpoint.scanned, completed: true };
    await context.saveCheckpoint(checkpoint);
  }

  await context.reportProgress({
    key: 'apps',
    status: SystemMigrationStatusEnum.succeeded,
    current: checkpoint.scanned,
    total: checkpoint.total
  });

  // 完成校验：按 _id 升序独立分批核验旧字段已清空、已发布应用的任务均完成版本绑定。
  const validation = (checkpoint.validation ??= {
    lastId: null,
    scanned: 0,
    completed: false
  });

  await context.reportProgress({
    key: 'validation',
    status: SystemMigrationStatusEnum.running,
    current: validation.scanned,
    total: Math.max(checkpoint.total, validation.scanned)
  });

  while (!validation.completed && checkpoint.endId) {
    context.signal.throwIfAborted();
    await context.assertActive();
    const batch = await readScheduledTaskVersionValidationBatch({
      endId: checkpoint.endId,
      lastId: validation.lastId,
      limit: systemMigrationBatchSize
    });
    if (batch.scanned === 0) break;

    if (batch.violations.length > 0) {
      await context.fail({
        message: 'Scheduled task version backfill validation failed',
        failedRecords: batch.violations.map((appId) => ({
          stageKey: 'validation',
          data: { appId },
          reason: { message: 'Legacy trigger not cleared or task version binding missing' }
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
      total: Math.max(checkpoint.total, validation.scanned)
    });
  }

  if (!validation.completed) {
    validation.completed = true;
    checkpoint = { ...checkpoint, validation: { ...validation } };
    await context.saveCheckpoint(checkpoint);
  }

  await context.reportProgress({
    key: 'validation',
    status: SystemMigrationStatusEnum.succeeded,
    current: validation.scanned,
    total: Math.max(checkpoint.total, validation.scanned)
  });

  return {
    scannedApps: checkpoint.scanned,
    legacyMigratedCount: checkpoint.legacyMigrated,
    backfilledCount: checkpoint.backfilled
  };
};

export { SCHEDULED_TASK_VERSION_MIGRATION_ID };
