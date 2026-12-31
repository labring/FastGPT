import { z } from 'zod';
import { ObjectIdSchema } from '@fastgpt/global/common/type/mongo';
import { IntSchema } from '@fastgpt/global/common/zod';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import type { SystemMigrationFailedRecord } from '@fastgpt/global/migration/schema';
import { systemMigrationBatchSize } from '@/migration/constants';
import type { SystemMigrationContext } from '@/migration/registry';
import { SCHEDULED_TASK_VERSION_MIGRATION_ID } from './constants';
import {
  migrateScheduledTaskVersionApp,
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

const APPS_STAGE = 'apps';
const VALIDATION_STAGE = 'validation';

const failureKey = (record: SystemMigrationFailedRecord) =>
  record.stageKey + ':' + String(record.data.appId ?? '');

const toFailureMessage = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).slice(0, 500);

/**
 * 手动触发的分批回填（执行前提、顺序与回滚边界见注册表注释）：
 * 1. 旧 `apps.scheduledTriggerConfig` 单定时器迁移为版本下的独立定时任务并清空旧字段；
 * 2. 为无 `versionId` 的存量 `app_scheduled_tasks` 行按稳定 clientId 幂等回填到最新版本记录与已发布版本，
 *    并按发布语义标记。
 * 每个应用在独立事务内完成「重读核对 → 幂等合并 → 切换生效版 → 清理旧字段」；
 * 失败应用写入错误快照并优先重放，扫描结束仍有失败项时按快照失败，
 * 不会因少量失败而静默越过检查点。
 */
export const backfillScheduledTaskVersions = async (context: SystemMigrationContext) => {
  const assertActive = async () => {
    context.signal.throwIfAborted();
    await context.assertActive();
  };

  let checkpoint: ScheduledTaskVersionCheckpoint | undefined =
    await context.getCheckpoint(CheckpointSchema);

  if (!checkpoint) {
    await context.reportProgress({ key: APPS_STAGE, status: SystemMigrationStatusEnum.running });
    await assertActive();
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

  const previousFailures = await context.getFailedRecords();
  const failures = new Map<string, SystemMigrationFailedRecord>(
    previousFailures.map((record) => [failureKey(record), record])
  );

  let legacyMigratedCount = checkpoint.legacyMigrated;
  let backfilledCount = checkpoint.backfilled;

  const migrateApp = async (appId: string) => {
    try {
      const outcome = await migrateScheduledTaskVersionApp({ appId });
      failures.delete(APPS_STAGE + ':' + appId);
      if (outcome.legacyMigrated) legacyMigratedCount += 1;
      backfilledCount += outcome.backfilled;
    } catch (error) {
      failures.set(APPS_STAGE + ':' + appId, {
        stageKey: APPS_STAGE,
        data: { appId },
        reason: { message: toFailureMessage(error) }
      });
    }
  };

  // 优先重放上次失败的应用：游标已越过的坏数据必须先处理，否则会被永久跳过。
  const replayAppIds = [
    ...new Set(
      previousFailures
        .filter((record) => record.stageKey === APPS_STAGE && typeof record.data.appId === 'string')
        .map((record) => String(record.data.appId))
    )
  ];
  for (const appId of replayAppIds) {
    await assertActive();
    await migrateApp(appId);
  }
  if (replayAppIds.length > 0) {
    // 错误快照先于检查点持久化：进程在两者之间退出时，接管节点会从旧检查点重放该批。
    await context.reportFailedRecords([...failures.values()]);
  }

  await context.reportProgress({
    key: APPS_STAGE,
    status: SystemMigrationStatusEnum.running,
    current: checkpoint.scanned,
    total: checkpoint.total
  });

  while (!checkpoint.completed && checkpoint.endId) {
    await assertActive();
    const batch = await readScheduledTaskVersionBatchIds({
      endId: checkpoint.endId,
      lastId: checkpoint.lastId,
      limit: systemMigrationBatchSize
    });
    const lastId = batch[batch.length - 1];
    if (lastId === undefined) break;

    for (const appId of batch) {
      await assertActive();
      await migrateApp(appId);
    }

    // 错误快照先于检查点持久化：进程在两者之间退出时，接管节点会从旧检查点重放该批。
    await context.reportFailedRecords([...failures.values()]);
    checkpoint = {
      ...checkpoint,
      lastId,
      scanned: checkpoint.scanned + batch.length,
      total: Math.max(checkpoint.total, checkpoint.scanned + batch.length),
      legacyMigrated: legacyMigratedCount,
      backfilled: backfilledCount
    };
    await context.saveCheckpoint(checkpoint);
    await context.reportProgress({
      key: APPS_STAGE,
      status: SystemMigrationStatusEnum.running,
      current: checkpoint.scanned,
      total: checkpoint.total
    });
  }

  if (!checkpoint.completed) {
    checkpoint = { ...checkpoint, total: checkpoint.scanned, completed: true };
    await context.saveCheckpoint(checkpoint);
  }

  const appFailures = [...failures.values()].filter((record) => record.stageKey === APPS_STAGE);
  if (appFailures.length > 0) {
    // 应用阶段仍有失败：按完整快照失败，由管理员修复后重试（重试会优先重放这些应用）。
    return context.fail({
      message: 'Scheduled task version backfill has unresolved app failures: ' + appFailures.length,
      failedRecords: [...failures.values()]
    });
  }

  await context.reportProgress({
    key: APPS_STAGE,
    status: SystemMigrationStatusEnum.succeeded,
    current: checkpoint.scanned,
    total: checkpoint.total
  });

  // 完成校验：按 _id 升序独立分批核验旧字段已清空、任务行均完成版本绑定、启用发布行均有 nextRunAt。
  const validation = (checkpoint.validation ??= {
    lastId: null,
    scanned: 0,
    completed: false
  });
  for (const key of [...failures.keys()]) {
    if (key.startsWith(VALIDATION_STAGE + ':')) failures.delete(key);
  }

  await context.reportProgress({
    key: VALIDATION_STAGE,
    status: SystemMigrationStatusEnum.running,
    current: validation.scanned,
    total: Math.max(checkpoint.total, validation.scanned)
  });

  while (!validation.completed && checkpoint.endId) {
    await assertActive();
    const batch = await readScheduledTaskVersionValidationBatch({
      endId: checkpoint.endId,
      lastId: validation.lastId,
      limit: systemMigrationBatchSize
    });
    if (batch.scanned === 0) break;

    for (const appId of batch.violations) {
      failures.set(VALIDATION_STAGE + ':' + appId, {
        stageKey: VALIDATION_STAGE,
        data: { appId },
        reason: { message: 'Legacy trigger not cleared or task version binding missing' }
      });
    }

    validation.lastId = batch.lastId;
    validation.scanned += batch.scanned;
    checkpoint = { ...checkpoint, validation: { ...validation } };
    await context.reportFailedRecords([...failures.values()]);
    await context.saveCheckpoint(checkpoint);
    await context.reportProgress({
      key: VALIDATION_STAGE,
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

  if (failures.size > 0) {
    return context.fail({
      message: 'Scheduled task version backfill validation failed',
      failedRecords: [...failures.values()]
    });
  }

  await context.reportProgress({
    key: VALIDATION_STAGE,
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
