import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import type { SystemMigrationFailedRecord } from '@fastgpt/global/migration/schema';
import { systemMigrationBatchSize } from '@/migration/constants';
import type { SystemMigrationContext } from '@/migration/registry';
import { z } from 'zod';
import {
  backfillLegacyAppDraftBatch,
  countRecoveredDraftVersionsInRange,
  initializeLegacyDraftSnapshot,
  readLegacyDraftCandidateBatch,
  readLegacyDraftCandidateRecordsByIds,
  type LegacyAppDraftCandidate,
  type LegacyAppDraftFailure
} from './service';

const APPS_STAGE_KEY = 'apps';

const ObjectIdCursorSchema = z
  .string()
  .regex(/^[a-f0-9]{24}$/)
  .nullable();

const LegacyAppDraftCheckpointSchema = z
  .object({
    version: z.literal(1),
    upgradeCutoffAt: z.iso.datetime(),
    endId: ObjectIdCursorSchema,
    lastId: ObjectIdCursorSchema,
    total: z.number().int().nonnegative(),
    scannedCount: z.number().int().nonnegative(),
    baselineRecoveredCount: z.number().int().nonnegative()
  })
  .refine(({ endId, lastId }) => !lastId || (endId !== null && lastId <= endId));

type LegacyAppDraftCheckpoint = z.infer<typeof LegacyAppDraftCheckpointSchema>;

/**
 * 分批断点续跑恢复历史应用未同步草稿。
 * 候选应用量无固定上界，因此按不可变 ObjectId 游标固定 endId、T_upgrade 与基线恢复数并断点续跑；
 * 确定性恢复版本 _id、事务文档写锁与规范化深比较保证崩溃重放与并发写入天然幂等，且不覆盖升级后的新编辑。
 */
export const backfillLegacyAppDrafts = async (
  context: SystemMigrationContext,
  getUpgradeCutoffAt: () => Promise<Date | undefined>
): Promise<{ scannedCount: number; recoveredCount: number }> => {
  await context.reportProgress({
    key: APPS_STAGE_KEY,
    status: SystemMigrationStatusEnum.running
  });
  await context.assertActive();

  // 1. 读取或初始化断点，固定 T_upgrade、扫描上界与基线恢复数以保证重试结果确定。
  let checkpoint: LegacyAppDraftCheckpoint | undefined = await context.getCheckpoint(
    LegacyAppDraftCheckpointSchema
  );
  if (!checkpoint) {
    const [earliestPost4170At, snapshot] = await Promise.all([
      getUpgradeCutoffAt(),
      initializeLegacyDraftSnapshot()
    ]);
    const baselineRecoveredCount = await countRecoveredDraftVersionsInRange({
      endId: snapshot.endId,
      limit: systemMigrationBatchSize,
      signal: context.signal
    });
    checkpoint = {
      version: 1,
      upgradeCutoffAt: (earliestPost4170At ?? new Date()).toISOString(),
      endId: snapshot.endId,
      lastId: null,
      total: snapshot.total,
      scannedCount: 0,
      baselineRecoveredCount
    };
    await context.saveCheckpoint(checkpoint);
  }

  const upgradeCutoffAt = new Date(checkpoint.upgradeCutoffAt);
  await context.reportProgress({
    key: APPS_STAGE_KEY,
    status: SystemMigrationStatusEnum.running,
    current: Math.min(checkpoint.scannedCount, checkpoint.total),
    total: checkpoint.total
  });

  // 2. 维护完整未解决错误快照，重试时优先处理已跳过的坏记录。
  const failedRecordMap = new Map<string, SystemMigrationFailedRecord>(
    (await context.getFailedRecords()).map((record) => [String(record.data.appId), record])
  );
  let failedSnapshotDirty = false;

  const setFailedRecord = (failure: LegacyAppDraftFailure) => {
    const current = failedRecordMap.get(failure.appId);
    if (current?.stageKey === APPS_STAGE_KEY && current.reason.message === failure.message) {
      return;
    }
    failedRecordMap.set(failure.appId, {
      stageKey: APPS_STAGE_KEY,
      data: { appId: failure.appId },
      reason: { message: failure.message }
    });
    failedSnapshotDirty = true;
  };

  const deleteFailedRecord = (appId: string) => {
    if (failedRecordMap.delete(appId)) {
      failedSnapshotDirty = true;
    }
  };

  const syncBatchFailures = (
    records: LegacyAppDraftCandidate[],
    failures: LegacyAppDraftFailure[]
  ) => {
    const failureByAppId = new Map(failures.map((failure) => [failure.appId, failure]));
    for (const record of records) {
      const appId = String(record._id);
      const failure = failureByAppId.get(appId);
      if (failure) {
        setFailedRecord(failure);
      } else {
        deleteFailedRecord(appId);
      }
    }
  };

  const reportFailedRecordsIfChanged = async () => {
    if (!failedSnapshotDirty) return;
    await context.reportFailedRecords([...failedRecordMap.values()]);
    failedSnapshotDirty = false;
  };

  const previousFailures = [...failedRecordMap.values()];
  for (let index = 0; index < previousFailures.length; index += systemMigrationBatchSize) {
    context.signal.throwIfAborted();
    await context.assertActive();

    const slice = previousFailures.slice(index, index + systemMigrationBatchSize);
    const sliceAppIds = slice.map((record) => String(record.data.appId));
    const currentRecords = await readLegacyDraftCandidateRecordsByIds(sliceAppIds);
    const recordById = new Map(currentRecords.map((record) => [String(record._id), record]));

    for (const appId of sliceAppIds) {
      if (!recordById.has(appId)) {
        deleteFailedRecord(appId);
      }
    }

    const failures = await backfillLegacyAppDraftBatch({
      apps: currentRecords,
      upgradeCutoffAt,
      signal: context.signal
    });
    syncBatchFailures(currentRecords, failures);
    await reportFailedRecordsIfChanged();
  }

  // 3. 按不可变 _id 游标分批扫描候选应用至固定上界。
  while (checkpoint.endId && checkpoint.lastId !== checkpoint.endId) {
    context.signal.throwIfAborted();
    await context.assertActive();

    const apps = await readLegacyDraftCandidateBatch({
      lastId: checkpoint.lastId,
      endId: checkpoint.endId,
      limit: systemMigrationBatchSize
    });
    if (apps.length === 0) break;

    const failures = await backfillLegacyAppDraftBatch({
      apps,
      upgradeCutoffAt,
      signal: context.signal
    });
    syncBatchFailures(apps, failures);

    // 错误快照必须在 checkpoint 之前持久化，保证崩溃后不会永久跳过坏记录。
    await reportFailedRecordsIfChanged();
    checkpoint = {
      ...checkpoint,
      lastId: String(apps.at(-1)!._id),
      scannedCount: checkpoint.scannedCount + apps.length
    };
    await context.saveCheckpoint(checkpoint);
    await context.reportProgress({
      key: APPS_STAGE_KEY,
      status: SystemMigrationStatusEnum.running,
      current: Math.min(checkpoint.scannedCount, checkpoint.total),
      total: checkpoint.total
    });
  }

  // 4. 校验无残留失败项后，按确定性版本 ID 精确统计本轮恢复增量并返回标量汇总结果。
  await reportFailedRecordsIfChanged();
  if (failedRecordMap.size > 0) {
    await context.fail({
      message: `${failedRecordMap.size} legacy app drafts failed to backfill`,
      failedRecords: [...failedRecordMap.values()]
    });
  }

  await context.assertActive();
  const finalRecoveredCount = await countRecoveredDraftVersionsInRange({
    endId: checkpoint.endId,
    limit: systemMigrationBatchSize,
    signal: context.signal
  });
  const result = {
    scannedCount: checkpoint.scannedCount,
    recoveredCount: Math.max(0, finalRecoveredCount - checkpoint.baselineRecoveredCount)
  };
  context.logger.info('Legacy app drafts backfill completed', result);
  await context.reportProgress({
    key: APPS_STAGE_KEY,
    status: SystemMigrationStatusEnum.succeeded,
    current: checkpoint.total,
    total: checkpoint.total
  });
  return result;
};
