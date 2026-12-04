import { z } from 'zod';
import { ObjectIdSchema } from '@fastgpt/global/common/type/mongo';
import { IntSchema } from '@fastgpt/global/common/zod';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import type { SystemMigrationFailedRecord } from '@fastgpt/global/migration/schema';
import { systemMigrationBatchSize } from '@/migration/constants';
import type { SystemMigrationContext } from '@/migration/registry';
import {
  backfillUserExternalAccountsBatch,
  readUserExternalAccountBackfillBatchIds,
  readUserExternalAccountBackfillBounds,
  readUserExternalAccountsValidationBatch,
  resolveBackfillEnvironmentFlags
} from './service';

const ValidationCursorSchema = z.object({
  lastId: ObjectIdSchema.nullable(),
  scanned: IntSchema,
  completed: z.boolean()
});

const CheckpointSchema = z.object({
  endId: ObjectIdSchema.nullable(),
  lastId: ObjectIdSchema.nullable(),
  scanned: IntSchema,
  backfilled: IntSchema,
  skippedAmbiguousWecom: IntSchema,
  total: IntSchema,
  completed: z.boolean(),
  hasSso: z.boolean(),
  hasSaasWecom: z.boolean(),
  validation: ValidationCursorSchema.optional()
});

type BackfillUserExternalAccountsCheckpoint = z.infer<typeof CheckpointSchema>;

/**
 * 独立后台分批断点回填存量外部认证用户至 `user_external_accounts` 绑定表。
 * - 首次初始化时固定 `users._id` 上界以及 `{ hasSso, hasSaasWecom }` 分类口径，确保断点续跑与最终校验一致；
 * - 仅追加绑定、不改写 `users.username`，滚动升级窗口内旧节点可安全继续读写；
 * - 遇到唯一键冲突时持久化脱敏失败快照后再推进断点，支持修复后安全重放并最终全量校验完成条件。
 */
export const backfillUserExternalAccounts = async (context: SystemMigrationContext) => {
  let checkpoint: BackfillUserExternalAccountsCheckpoint | undefined =
    await context.getCheckpoint(CheckpointSchema);

  if (!checkpoint) {
    await context.reportProgress({ key: 'users', status: SystemMigrationStatusEnum.running });
    await context.assertActive();
    const [{ endId, total }, { hasSso, hasSaasWecom }] = await Promise.all([
      readUserExternalAccountBackfillBounds(),
      resolveBackfillEnvironmentFlags()
    ]);
    checkpoint = {
      endId,
      lastId: null,
      scanned: 0,
      backfilled: 0,
      skippedAmbiguousWecom: 0,
      total,
      completed: false,
      hasSso,
      hasSaasWecom
    };
    await context.saveCheckpoint(checkpoint);
  }

  const userFailures = new Map<string, SystemMigrationFailedRecord>();
  let validationFailures: SystemMigrationFailedRecord[] = [];
  for (const failure of await context.getFailedRecords()) {
    if (failure.stageKey === 'validation') {
      validationFailures.push(failure);
    } else if (failure.stageKey === 'users') {
      userFailures.set(String(failure.data.id), failure);
    }
  }

  const allFailures = (): SystemMigrationFailedRecord[] => [
    ...userFailures.values(),
    ...validationFailures
  ];

  const processBatch = async (ids: string[]) => {
    context.signal.throwIfAborted();
    await context.assertActive();
    const result = await backfillUserExternalAccountsBatch({
      ids,
      hasSso: checkpoint!.hasSso,
      hasSaasWecom: checkpoint!.hasSaasWecom
    });
    for (const id of ids) {
      userFailures.delete(id);
    }
    for (const [id, message] of result.failures) {
      userFailures.set(id, {
        stageKey: 'users',
        data: { id },
        reason: { message: message.slice(0, 500) }
      });
    }
    return result;
  };

  await context.reportProgress({
    key: 'users',
    status: SystemMigrationStatusEnum.running,
    current: checkpoint.scanned,
    total: checkpoint.total
  });

  // 先重试上次遗留的本阶段失败记录以及校验阶段发现的缺失绑定用户，确保已被游标越过的记录可自愈。
  const retryIds = Array.from(
    new Set([
      ...userFailures.keys(),
      ...validationFailures.map((failure) => String(failure.data.id))
    ])
  );
  for (let offset = 0; offset < retryIds.length; offset += systemMigrationBatchSize) {
    const batchIds = retryIds.slice(offset, offset + systemMigrationBatchSize);
    const result = await processBatch(batchIds);
    const batchIdSet = new Set(batchIds);
    validationFailures = validationFailures.filter(
      (failure) => !batchIdSet.has(String(failure.data.id))
    );
    checkpoint = {
      ...checkpoint,
      backfilled: checkpoint.backfilled + result.backfilledCount
    };
    await context.reportFailedRecords(allFailures());
    await context.saveCheckpoint(checkpoint);
  }

  // 按 _id 升序游标分批推进至固定上界；错误快照始终先于 checkpoint 持久化。
  while (!checkpoint.completed && checkpoint.endId) {
    context.signal.throwIfAborted();
    await context.assertActive();
    const batchIds = await readUserExternalAccountBackfillBatchIds({
      endId: checkpoint.endId,
      lastId: checkpoint.lastId,
      limit: systemMigrationBatchSize
    });
    if (batchIds.length === 0) break;

    const result = await processBatch(batchIds);
    if (userFailures.size >= systemMigrationBatchSize * 10) {
      await context.fail({
        message:
          'Too many user external account backfill failures; inspect duplicate accounts before retrying',
        failedRecords: allFailures()
      });
    }

    await context.reportFailedRecords(allFailures());
    const nextScanned: number = checkpoint.scanned + batchIds.length;
    checkpoint = {
      ...checkpoint,
      lastId: batchIds.at(-1)!,
      scanned: nextScanned,
      backfilled: checkpoint.backfilled + result.backfilledCount,
      skippedAmbiguousWecom: checkpoint.skippedAmbiguousWecom + result.skippedAmbiguousWecomCount,
      total: Math.max(checkpoint.total, nextScanned)
    };
    await context.saveCheckpoint(checkpoint);
    await context.reportProgress({
      key: 'users',
      status: SystemMigrationStatusEnum.running,
      current: checkpoint.scanned,
      total: checkpoint.total
    });
  }

  if (userFailures.size > 0) {
    await context.fail({
      message:
        'Some users failed to backfill external account bindings; retry after resolving conflicts',
      failedRecords: allFailures()
    });
  }

  if (!checkpoint.completed || checkpoint.total !== checkpoint.scanned) {
    checkpoint = {
      ...checkpoint,
      total: checkpoint.scanned,
      completed: true
    };
    await context.saveCheckpoint(checkpoint);
  }

  await context.reportProgress({
    key: 'users',
    status: SystemMigrationStatusEnum.succeeded,
    current: checkpoint.scanned,
    total: checkpoint.total
  });

  // 完成校验：按 _id 升序独立分批核验固定上界内所有应归类用户均已有绑定记录。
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
    const batch = await readUserExternalAccountsValidationBatch({
      endId: checkpoint.endId,
      lastId: validation.lastId,
      limit: systemMigrationBatchSize,
      hasSso: checkpoint.hasSso,
      hasSaasWecom: checkpoint.hasSaasWecom
    });
    if (batch.scanned === 0) break;

    if (batch.missingIds.length > 0) {
      const missingRecords: SystemMigrationFailedRecord[] = batch.missingIds.map((id) => ({
        stageKey: 'validation',
        data: { id },
        reason: {
          message: 'User external account binding is missing after backfill; retry required'
        }
      }));
      await context.fail({
        message: 'User external account backfill validation failed',
        failedRecords: missingRecords
      });
    }

    validation.lastId = batch.lastId;
    validation.scanned += batch.scanned;
    checkpoint = {
      ...checkpoint,
      validation: { ...validation }
    };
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
    checkpoint = {
      ...checkpoint,
      validation: { ...validation }
    };
    await context.saveCheckpoint(checkpoint);
  }

  if (validationFailures.length > 0) {
    validationFailures = [];
    await context.reportFailedRecords([]);
  }

  await context.reportProgress({
    key: 'validation',
    status: SystemMigrationStatusEnum.succeeded,
    current: validation.scanned,
    total: Math.max(checkpoint.total, validation.scanned)
  });

  return {
    scannedCount: checkpoint.scanned,
    backfilledCount: checkpoint.backfilled,
    skippedAmbiguousWecomCount: checkpoint.skippedAmbiguousWecom
  };
};
