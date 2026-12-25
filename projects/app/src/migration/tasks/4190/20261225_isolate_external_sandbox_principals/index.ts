import { z } from 'zod';
import { getConfiguredDbRuntime } from '@fastgpt/dal/db/runtime';
import { ObjectIdSchema } from '@fastgpt/global/common/type/mongo';
import { IntSchema } from '@fastgpt/global/common/zod';
import { SandboxInstanceStatusEnum } from '@fastgpt/global/core/ai/sandbox/constants';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import type { SystemMigrationFailedRecord } from '@fastgpt/global/migration/schema';
import { systemMigrationBatchSize } from '@/migration/constants';
import type { SystemMigrationContext } from '@/migration/registry';
import {
  countIsolatedExternalSandboxes,
  migrateSingleSandboxCandidate,
  readIsolatedExternalSandboxBatch,
  readLegacyExternalSandboxBatch,
  readSandboxCandidatesByIds,
  type RawSandboxCandidateDoc
} from './service';
import {
  formatMigrationFailureMessage,
  isLegacyExternalSandboxUserId,
  validateIsolatedSandboxRecord
} from './utils';

export const EXTERNAL_SANDBOX_PRINCIPAL_MIGRATION_ID =
  '20261225_isolate_external_sandbox_principals';

const MIGRATE_STAGE_KEY = 'migrate';
const VALIDATION_STAGE_KEY = 'validation';

const CheckpointSchema = z.object({
  lastId: ObjectIdSchema.nullable(),
  scannedCount: IntSchema,
  migratedCount: IntSchema,
  archivedThenMigratedCount: IntSchema,
  replacedConflictCount: IntSchema,
  skippedCount: IntSchema,
  scanCompleted: z.boolean()
});
type MigrationCheckpoint = z.infer<typeof CheckpointSchema>;

/**
 * 将存量站外 App Agent Sandbox（外链/渠道/API Key customUid）的 `userId` 与 `sandboxId`
 * 无损迁移至隔离命名空间，保留站内 24-hex `tmbId` 不变。
 *
 * - **调度模式（`manual: true`）**：须在所有 App/Pro/Worker 节点升级重启后再手动执行。
 * - **恢复策略（分批断点续跑 + 持久化全量校验）**：归档/冲突清理严格在事务外执行，旧记录 CAS 改名与
 *   累计计数断点在同一 MongoDB 短事务内原子提交；失败记录先于游标推进落盘，重试优先处理已越过游标的
 *   未解决记录再续扫，最后按 `_id` 游标全量校验所有隔离记录。
 * - **主库边界**：仅支持 MongoDB 主库，主方言为 `oceanbase` 时直接失败退出防脑裂。
 */
export const migrateExternalSandboxPrincipals = async (context: SystemMigrationContext) => {
  if (getConfiguredDbRuntime()?.dialect === 'oceanbase') {
    await context.fail({
      message:
        'External sandbox principal migration only supports MongoDB primary deployments and cannot run under OceanBase primary dialect'
    });
  }

  const existing = await context.getCheckpoint(CheckpointSchema);
  let checkpoint: MigrationCheckpoint = existing ?? {
    lastId: null,
    scannedCount: 0,
    migratedCount: 0,
    archivedThenMigratedCount: 0,
    replacedConflictCount: 0,
    skippedCount: 0,
    scanCompleted: false
  };

  await context.reportProgress({
    key: MIGRATE_STAGE_KEY,
    status: SystemMigrationStatusEnum.running,
    current: checkpoint.scannedCount
  });
  if (!existing) {
    context.signal.throwIfAborted();
    await context.assertActive();
    await context.saveCheckpoint(checkpoint);
  }

  const migrateFailures = new Map<string, SystemMigrationFailedRecord>();
  for (const record of await context.getFailedRecords()) {
    if (record.stageKey === MIGRATE_STAGE_KEY) {
      migrateFailures.set(String(record.data.id), record);
    }
  }

  let pendingScanned = 0;
  let pendingSkipped = 0;
  const saveCursorCheckpoint = async (lastId: string | null) => {
    checkpoint = {
      ...checkpoint,
      ...(lastId !== null ? { lastId } : {}),
      scannedCount: checkpoint.scannedCount + pendingScanned,
      skippedCount: checkpoint.skippedCount + pendingSkipped
    };
    pendingScanned = 0;
    pendingSkipped = 0;
    await context.saveCheckpoint(checkpoint);
  };

  /** 统一处理单条候选记录（重试与主扫描共用），保证改名与累计计数同事务提交且错误快照先于游标落盘。 */
  const processCandidate = async (candidate: RawSandboxCandidateDoc, isRetry: boolean) => {
    const id = String(candidate._id);
    let nextCheckpoint = checkpoint;
    const result = await migrateSingleSandboxCandidate({
      candidate,
      context,
      buildNextCheckpoint: (delta) => {
        nextCheckpoint = {
          ...checkpoint,
          ...(isRetry ? {} : { lastId: id }),
          scannedCount: checkpoint.scannedCount + pendingScanned,
          migratedCount: checkpoint.migratedCount + (delta.wasHot ? 0 : 1),
          archivedThenMigratedCount: checkpoint.archivedThenMigratedCount + (delta.wasHot ? 1 : 0),
          replacedConflictCount:
            checkpoint.replacedConflictCount + (delta.replacedConflict ? 1 : 0),
          skippedCount: checkpoint.skippedCount + pendingSkipped
        };
        return nextCheckpoint;
      }
    });

    if (result.outcome === 'migrated') {
      checkpoint = nextCheckpoint;
      pendingScanned = 0;
      pendingSkipped = 0;
      return migrateFailures.delete(id);
    }
    if (result.outcome === 'alreadyMigrated') {
      if (!isRetry) await saveCursorCheckpoint(id);
      return migrateFailures.delete(id);
    }
    if (result.outcome === 'skipped') {
      pendingSkipped += 1;
      return migrateFailures.delete(id);
    }
    const nextMsg = formatMigrationFailureMessage(result.message, 'Sandbox migration failed');
    const prev = migrateFailures.get(id);
    const changed = prev?.reason.message !== nextMsg || prev.data.sandboxId !== candidate.sandboxId;
    if (changed) {
      migrateFailures.set(id, {
        stageKey: MIGRATE_STAGE_KEY,
        data: { id, sandboxId: candidate.sandboxId },
        reason: { message: nextMsg }
      });
    }
    if (!isRetry) {
      // 新增错误快照必须先于游标 checkpoint 持久化，防止中断后坏记录被游标永久跳过。
      await context.reportFailedRecords(Array.from(migrateFailures.values()));
      await saveCursorCheckpoint(id);
      return false;
    }
    return changed;
  };

  // 1. 优先重试已被主游标越过的历史失败记录（未越过游标的留给阶段 2 自然扫到，避免 scannedCount 偏差）。
  const retryIds = Array.from(migrateFailures.keys()).filter(
    (id) => checkpoint.scanCompleted || (checkpoint.lastId !== null && id <= checkpoint.lastId)
  );
  for (let offset = 0; offset < retryIds.length; offset += systemMigrationBatchSize) {
    context.signal.throwIfAborted();
    await context.assertActive();
    const batchIds = retryIds.slice(offset, offset + systemMigrationBatchSize);
    const docsById = await readSandboxCandidatesByIds(batchIds);
    let failuresChanged = false;

    for (const id of batchIds) {
      context.signal.throwIfAborted();
      const candidate = docsById.get(id);
      if (!candidate || !isLegacyExternalSandboxUserId(candidate.userId)) {
        failuresChanged = migrateFailures.delete(id) || failuresChanged;
        continue;
      }
      failuresChanged = (await processCandidate(candidate, true)) || failuresChanged;
    }
    if (pendingSkipped > 0) await saveCursorCheckpoint(null);
    if (failuresChanged) await context.reportFailedRecords(Array.from(migrateFailures.values()));
  }

  // 2. 按稳定 `_id` 游标续扫剩余历史候选。
  while (!checkpoint.scanCompleted) {
    context.signal.throwIfAborted();
    await context.assertActive();
    const batch = await readLegacyExternalSandboxBatch({
      lastId: checkpoint.lastId,
      limit: systemMigrationBatchSize
    });
    if (batch.length === 0) {
      checkpoint = { ...checkpoint, scanCompleted: true };
      await context.saveCheckpoint(checkpoint);
      break;
    }

    let batchLastId = checkpoint.lastId;
    let failuresChanged = false;
    for (const candidate of batch) {
      context.signal.throwIfAborted();
      batchLastId = String(candidate._id);
      if (!isLegacyExternalSandboxUserId(candidate.userId)) continue;
      pendingScanned += 1;
      failuresChanged = (await processCandidate(candidate, false)) || failuresChanged;
    }
    if (
      batchLastId !== null &&
      (batchLastId !== checkpoint.lastId || pendingScanned > 0 || pendingSkipped > 0)
    ) {
      await saveCursorCheckpoint(batchLastId);
    }
    if (failuresChanged) await context.reportFailedRecords(Array.from(migrateFailures.values()));
    await context.reportProgress({
      key: MIGRATE_STAGE_KEY,
      status: SystemMigrationStatusEnum.running,
      current: checkpoint.scannedCount
    });
  }

  if (migrateFailures.size > 0) {
    const finalFailures = Array.from(migrateFailures.values());
    await context.fail({
      message: `Failed to migrate ${finalFailures.length} external sandbox instance(s); inspect failed records and retry`,
      failedRecords: finalFailures
    });
  }
  await context.reportProgress({
    key: MIGRATE_STAGE_KEY,
    status: SystemMigrationStatusEnum.succeeded,
    current: checkpoint.scannedCount
  });

  // 3. 持久化全量不变量扫描：按 `_id` 游标分批校验所有隔离命名空间记录。
  const validationTotal = await countIsolatedExternalSandboxes();
  await context.reportProgress({
    key: VALIDATION_STAGE_KEY,
    status: SystemMigrationStatusEnum.running,
    current: 0,
    total: validationTotal
  });

  const validationFailures: SystemMigrationFailedRecord[] = [];
  let validatedCount = 0;
  let validationLastId: string | null = null;
  while (true) {
    context.signal.throwIfAborted();
    await context.assertActive();
    const batch = await readIsolatedExternalSandboxBatch({
      lastId: validationLastId,
      limit: systemMigrationBatchSize
    });
    if (batch.length === 0) break;

    let batchFailuresAdded = false;
    for (const doc of batch) {
      context.signal.throwIfAborted();
      validationLastId = String(doc._id);
      validatedCount += 1;
      if (doc.status === SandboxInstanceStatusEnum.deleting) continue;
      const validationError = validateIsolatedSandboxRecord(doc);
      if (validationError) {
        validationFailures.push({
          stageKey: VALIDATION_STAGE_KEY,
          data: { id: validationLastId, sandboxId: doc.sandboxId },
          reason: { message: validationError }
        });
        batchFailuresAdded = true;
      }
    }
    if (batchFailuresAdded) await context.reportFailedRecords(validationFailures);
    await context.reportProgress({
      key: VALIDATION_STAGE_KEY,
      status: SystemMigrationStatusEnum.running,
      current: validatedCount,
      total: Math.max(validationTotal, validatedCount)
    });
  }

  if (validationFailures.length > 0) {
    await context.fail({
      message: `Validation failed for ${validationFailures.length} isolated sandbox instance(s); inspect failed records and retry`,
      failedRecords: validationFailures
    });
  }
  await context.reportProgress({
    key: VALIDATION_STAGE_KEY,
    status: SystemMigrationStatusEnum.succeeded,
    current: validatedCount,
    total: Math.max(validationTotal, validatedCount)
  });

  return {
    scannedCount: checkpoint.scannedCount,
    migratedCount: checkpoint.migratedCount,
    archivedThenMigratedCount: checkpoint.archivedThenMigratedCount,
    replacedConflictCount: checkpoint.replacedConflictCount,
    skippedCount: checkpoint.skippedCount
  };
};
