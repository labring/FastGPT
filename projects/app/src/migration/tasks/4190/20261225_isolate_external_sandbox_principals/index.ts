import { z } from 'zod';
import { getConfiguredDbRuntime } from '@fastgpt/dal/db/runtime';
import { ObjectIdSchema } from '@fastgpt/global/common/type/mongo';
import { IntSchema } from '@fastgpt/global/common/zod';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import type { SystemMigrationFailedRecord } from '@fastgpt/global/migration/schema';
import { systemMigrationBatchSize } from '@/migration/constants';
import type { SystemMigrationContext } from '@/migration/registry';
import {
  migrateSingleLegacySandbox,
  readLegacyExternalSandboxBatch,
  readSandboxCandidatesByIds
} from './service';

export const ISOLATE_EXTERNAL_SANDBOX_PRINCIPALS_MIGRATION_ID =
  '20261225_isolate_external_sandbox_principals';
const MAX_UNRESOLVED_FAILED_RECORDS = 200;

const CheckpointSchema = z.object({
  lastId: ObjectIdSchema.nullable(),
  scanned: IntSchema,
  migrated: IntSchema,
  skipped: IntSchema,
  completed: z.boolean(),
  settledFailedIds: z.array(ObjectIdSchema).optional()
});
const LIMIT_ERR_MSG = `Reached unresolved failure limit (${MAX_UNRESOLVED_FAILED_RECORDS}); resolve failed records and retry to resume`;
const INIT_CHECKPOINT = { lastId: null, scanned: 0, migrated: 0, skipped: 0, completed: false };
const toFailedRecord = (id: string, message: string): SystemMigrationFailedRecord => ({
  stageKey: 'migrate',
  data: { id },
  reason: { message: message.slice(0, 500) }
});

/**
 * 存量站外 App 沙盒隔离命名空间迁移（`manual: true`、`requiresLegacyMongo: true`）。
 * 管理员确认全部节点升级重启且旧写入退出后手动执行；OceanBase 主方言立即 fail-fast。
 * 改名 CAS 与断点计数同短 Mongo 事务提交，重试经 `settledFailedIds` 幂等结算，未解决失败有界停机续跑。
 */
export const isolateExternalSandboxPrincipals = async (context: SystemMigrationContext) => {
  if (getConfiguredDbRuntime()?.dialect === 'oceanbase') {
    await context.fail({
      message: 'Legacy external sandbox principal isolation only supports MongoDB primary dialect'
    });
  }

  let checkpoint = (await context.getCheckpoint(CheckpointSchema)) ?? { ...INIT_CHECKPOINT };
  const settledSet = new Set(checkpoint.settledFailedIds ?? []);
  const failures = new Map<string, SystemMigrationFailedRecord>();
  let needsReconcile = settledSet.size > 0;
  for (const record of await context.getFailedRecords()) {
    const id = String(record.data.id);
    const orphan =
      !checkpoint.completed &&
      (!checkpoint.lastId || id.toLowerCase() > checkpoint.lastId.toLowerCase());
    if (orphan || settledSet.has(id)) needsReconcile = true;
    else failures.set(id, record);
  }
  const failRun = (message: string) =>
    context.fail({ message, failedRecords: Array.from(failures.values()) });
  const reportProgress = (
    status: SystemMigrationStatusEnum.running | SystemMigrationStatusEnum.succeeded
  ) => context.reportProgress({ key: 'migrate', status, current: checkpoint.scanned });
  const flushFailuresAndClearSettled = async () => {
    await context.reportFailedRecords(Array.from(failures.values()));
    if ((checkpoint.settledFailedIds?.length ?? 0) > 0) {
      checkpoint = { ...checkpoint, settledFailedIds: [] };
      await context.saveCheckpoint(checkpoint);
    }
  };
  if (needsReconcile) {
    await context.assertActive();
    await flushFailuresAndClearSettled();
  }
  await reportProgress(SystemMigrationStatusEnum.running);

  const runMigrate = (
    opts: Omit<Parameters<typeof migrateSingleLegacySandbox>[0], 'signal' | 'assertActive'>
  ) =>
    migrateSingleLegacySandbox({
      ...opts,
      signal: context.signal,
      assertActive: context.assertActive
    });

  // 1. 重试历史失败记录（均 `_id <= lastId` 且已计 `scanned`），经 `settledFailedIds` 防清表前崩溃重复结算。
  const retryIds = Array.from(failures.keys());
  for (let offset = 0; offset < retryIds.length; offset += systemMigrationBatchSize) {
    context.signal.throwIfAborted();
    await context.assertActive();
    const batchIds = retryIds.slice(offset, offset + systemMigrationBatchSize);
    const docsById = await readSandboxCandidatesByIds(batchIds);
    for (const id of batchIds) {
      context.signal.throwIfAborted();
      const doc = docsById.get(id);
      const settledFailedIds = [...(checkpoint.settledFailedIds ?? []), id];
      const nextMigrated = { ...checkpoint, migrated: checkpoint.migrated + 1, settledFailedIds };
      const outcome = doc
        ? await runMigrate({ doc, onRenameInTx: (tx) => context.saveCheckpoint(nextMigrated, tx) })
        : 'skipped';
      if (outcome === 'migrated') {
        checkpoint = nextMigrated;
        failures.delete(id);
      } else if (typeof outcome === 'object') {
        failures.set(id, toFailedRecord(id, outcome.failed));
      } else {
        const skipped = checkpoint.skipped + (outcome === 'skipped' ? 1 : 0);
        checkpoint = { ...checkpoint, skipped, settledFailedIds };
        await context.saveCheckpoint(checkpoint);
        failures.delete(id);
      }
    }
    await flushFailuresAndClearSettled();
  }
  if (failures.size >= MAX_UNRESOLVED_FAILED_RECORDS) await failRun(LIMIT_ERR_MSG);

  // 2. 按 `_id` 升序游标分批扫描；每条改名与 checkpoint 同短事务原子提交，达失败上限即安全停机。
  while (!checkpoint.completed) {
    context.signal.throwIfAborted();
    await context.assertActive();
    const batch = await readLegacyExternalSandboxBatch({
      lastId: checkpoint.lastId,
      limit: systemMigrationBatchSize
    });
    if (batch.length === 0) break;

    let [failedDirty, checkpointDirty, reachedLimit] = [false, false, false];
    for (const doc of batch) {
      context.signal.throwIfAborted();
      const id = String(doc._id);
      const nextMigrated = {
        ...checkpoint,
        lastId: id,
        scanned: checkpoint.scanned + 1,
        migrated: checkpoint.migrated + 1
      };
      const outcome = await runMigrate({
        doc,
        beforeCommit: async () => {
          if (!failedDirty) return;
          await context.reportFailedRecords(Array.from(failures.values()));
          failedDirty = false;
        },
        onRenameInTx: (tx) => context.saveCheckpoint(nextMigrated, tx)
      });
      if (outcome === 'migrated') {
        checkpoint = nextMigrated;
        checkpointDirty = false;
        continue;
      }
      const skipped = checkpoint.skipped + (outcome === 'skipped' ? 1 : 0);
      checkpoint = { ...checkpoint, lastId: id, scanned: checkpoint.scanned + 1, skipped };
      checkpointDirty = true;
      if (typeof outcome === 'object') {
        failures.set(id, toFailedRecord(id, outcome.failed));
        failedDirty = true;
        if (failures.size >= MAX_UNRESOLVED_FAILED_RECORDS) {
          reachedLimit = true;
          break;
        }
      }
    }
    if (failedDirty) await context.reportFailedRecords(Array.from(failures.values()));
    if (checkpointDirty) await context.saveCheckpoint(checkpoint);
    await reportProgress(SystemMigrationStatusEnum.running);
    if (reachedLimit) await failRun(LIMIT_ERR_MSG);
  }

  if (failures.size > 0) {
    await failRun(
      'Some legacy external sandboxes failed to migrate; inspect failed records and retry'
    );
  }
  if (!checkpoint.completed) {
    checkpoint = { ...checkpoint, completed: true };
    await context.saveCheckpoint(checkpoint);
  }
  await reportProgress(SystemMigrationStatusEnum.succeeded);
  const { scanned: scannedCount, migrated: migratedCount, skipped: skippedCount } = checkpoint;
  return { scannedCount, migratedCount, skippedCount };
};
