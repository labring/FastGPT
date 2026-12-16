import { z } from 'zod';
import { ObjectIdSchema } from '@fastgpt/global/common/type/mongo';
import { IntSchema } from '@fastgpt/global/common/zod';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import type { SystemMigrationFailedRecord } from '@fastgpt/global/migration/schema';
import { systemMigrationBatchSize } from '@/migration/constants';
import type { SystemMigrationContext } from '@/migration/registry';
import {
  countRecoveredDraftVersionsInRange,
  readCandidateAppBatch,
  readCandidateAppBounds,
  readCandidateAppsByIds,
  type RawLegacyAppDocument
} from './mongo/legacyAppDraft';
import { backfillLegacyAppDraftBatch } from './service';

const STAGE_KEY = 'apps';

/** v4.17.0 固定的 10 个系统迁移任务 ID（v4.18.x 注册表已移除）；排除后即可定位首次升级至 >= v4.17.1 的时间点。 */
const V4170_SYSTEM_MIGRATION_IDS = [
  '20260907_cleanup_team_member_roles',
  '20260903_migrate_legacy_system_models',
  '20260903_backfill_model_permissions',
  '20260903_backfill_dataset_model_references',
  '20260903_backfill_evaluation_model_references',
  '20260903_backfill_app_model_references',
  '20260903_backfill_resource_create_time',
  '20260905_backfill_bill_metadata',
  '20260905_backfill_resource_owner_acl',
  '20260908_cleanup_legacy_invited_members'
] as const;

const LegacyAppDraftCheckpointSchema = z
  .object({
    version: z.literal(1),
    upgradeCutoffAt: z.iso.datetime(),
    endId: ObjectIdSchema.nullable(),
    lastId: ObjectIdSchema.nullable(),
    total: IntSchema,
    scannedCount: IntSchema,
    baselineRecoveredCount: IntSchema
  })
  .refine(({ endId, lastId }) => !lastId || (endId !== null && lastId <= endId), {
    message: 'Legacy app draft checkpoint cursor cannot exceed endId'
  });

type LegacyAppDraftCheckpoint = z.infer<typeof LegacyAppDraftCheckpointSchema>;

/**
 * 手动后台分批断点续跑迁移，用于恢复 v4.14.1 前自动保存或 v4.16.0~v4.17.0 转换流程留在 apps.modules
 * 且未同步到 app_versions 的旧草稿。选用分批断点续跑策略以控制工作流文档内存上界并隔离单条坏数据：
 * 1. 首次运行通过注入的只读状态查询回调定位升级分界时间 T_upgrade、固定 ObjectId 上界及初始已恢复基线数，持久化契约与 v4.17.9 完全一致；
 * 2. 续跑时优先重试上次遗留的 failedRecords，再沿不可变 _id 游标继续扫描；
 * 3. 每批先通过 reportFailedRecords 替换完整未解决错误快照，再推进 checkpoint，防止崩溃跳过坏数据；
 * 4. 以确定性主键在双文档写锁事务内幂等落库，完成时按不可变范围主键计数减去基线得出精确 recoveredCount。
 */
export const backfillLegacyAppDrafts = async (
  context: SystemMigrationContext,
  getEarliestStateCreatedAt: (excludeIds: readonly string[]) => Promise<Date | undefined>
) => {
  await context.reportProgress({ key: STAGE_KEY, status: SystemMigrationStatusEnum.running });

  // 1. 读取或初始化断点，固定升级分界时间 T_upgrade、候选应用上界与初始基线恢复数。
  const existingCheckpoint = await context.getCheckpoint(LegacyAppDraftCheckpointSchema);
  let checkpoint: LegacyAppDraftCheckpoint;
  if (existingCheckpoint) {
    checkpoint = existingCheckpoint;
  } else {
    context.signal.throwIfAborted();
    await context.assertActive();
    const upgradeCutoffAt =
      (await getEarliestStateCreatedAt(V4170_SYSTEM_MIGRATION_IDS)) ?? new Date();
    const { endId, total } = await readCandidateAppBounds();
    const baselineRecoveredCount = await countRecoveredDraftVersionsInRange({
      endId,
      batchSize: systemMigrationBatchSize,
      signal: context.signal
    });
    checkpoint = {
      version: 1,
      upgradeCutoffAt: upgradeCutoffAt.toISOString(),
      endId,
      lastId: null,
      total,
      scannedCount: 0,
      baselineRecoveredCount
    };
    await context.saveCheckpoint(checkpoint);
  }

  const upgradeCutoffAt = new Date(checkpoint.upgradeCutoffAt);
  const failures = new Map<string, SystemMigrationFailedRecord>();
  for (const failure of await context.getFailedRecords()) {
    const appId = typeof failure.data.appId === 'string' ? failure.data.appId : '';
    if (appId) {
      failures.set(appId, {
        ...failure,
        stageKey: STAGE_KEY,
        data: { appId }
      });
    }
  }

  await context.reportProgress({
    key: STAGE_KEY,
    status: SystemMigrationStatusEnum.running,
    current: Math.min(checkpoint.scannedCount, checkpoint.total),
    total: checkpoint.total
  });

  const processBatch = async (appIds: string[], apps: RawLegacyAppDocument[]) => {
    context.signal.throwIfAborted();
    await context.assertActive();
    const result = await backfillLegacyAppDraftBatch({
      apps,
      upgradeCutoffAt,
      signal: context.signal
    });
    let failuresChanged = false;
    for (const appId of appIds) {
      if (failures.delete(appId)) {
        failuresChanged = true;
      }
    }
    for (const [appId, message] of result.failures) {
      failures.set(appId, {
        stageKey: STAGE_KEY,
        data: { appId },
        reason: { message }
      });
      failuresChanged = true;
    }
    return { failuresChanged };
  };

  // 2. 重试时优先处理已被游标越过的失败记录，已修复或已删除/不再符合条件的记录将自动移出错误快照。
  const retryIds = [...failures.keys()];
  for (let offset = 0; offset < retryIds.length; offset += systemMigrationBatchSize) {
    context.signal.throwIfAborted();
    await context.assertActive();
    const batchIds = retryIds.slice(offset, offset + systemMigrationBatchSize);
    const apps = await readCandidateAppsByIds(batchIds);
    const { failuresChanged } = await processBatch(batchIds, apps);
    if (failuresChanged) {
      await context.reportFailedRecords([...failures.values()]);
    }
  }

  // 3. 按不可变 ObjectId 升序分批扫描至固定上界；错误快照严格先于 checkpoint 持久化。
  while (checkpoint.endId && checkpoint.lastId !== checkpoint.endId) {
    context.signal.throwIfAborted();
    await context.assertActive();
    const apps = await readCandidateAppBatch({
      endId: checkpoint.endId,
      lastId: checkpoint.lastId,
      limit: systemMigrationBatchSize
    });
    if (apps.length === 0) break;

    const batchIds = apps.map((app) => String(app._id));
    const { failuresChanged } = await processBatch(batchIds, apps);
    if (failuresChanged) {
      await context.reportFailedRecords([...failures.values()]);
    }

    checkpoint = {
      ...checkpoint,
      lastId: batchIds.at(-1)!,
      scannedCount: checkpoint.scannedCount + apps.length
    };
    await context.saveCheckpoint(checkpoint);
    await context.reportProgress({
      key: STAGE_KEY,
      status: SystemMigrationStatusEnum.running,
      current: Math.min(checkpoint.scannedCount, checkpoint.total),
      total: checkpoint.total
    });
  }

  // 4. 完成校验：扫描结束后若仍有未解决错误则显式失败并保留完整错误快照，绝不标记成功。
  if (failures.size > 0) {
    await context.fail({
      message: `Failed to recover ${failures.size} legacy app draft(s); inspect failed records before retrying`,
      failedRecords: [...failures.values()]
    });
  }

  context.signal.throwIfAborted();
  await context.assertActive();
  const finalRecoveredCount = await countRecoveredDraftVersionsInRange({
    endId: checkpoint.endId,
    batchSize: systemMigrationBatchSize,
    signal: context.signal
  });
  const recoveredCount = Math.max(0, finalRecoveredCount - checkpoint.baselineRecoveredCount);

  await context.reportProgress({
    key: STAGE_KEY,
    status: SystemMigrationStatusEnum.succeeded,
    current: checkpoint.total,
    total: checkpoint.total
  });

  return {
    scannedCount: checkpoint.scannedCount,
    recoveredCount
  };
};
