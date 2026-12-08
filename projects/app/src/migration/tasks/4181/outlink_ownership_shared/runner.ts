import { z } from 'zod';
import { ObjectIdSchema } from '@fastgpt/global/common/type/mongo';
import { IntSchema } from '@fastgpt/global/common/zod';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import type {
  SystemMigrationFailedRecord,
  SystemMigrationResultData
} from '@fastgpt/global/migration/schema';
import { systemMigrationBatchSize } from '@/migration/constants';
import type { SystemMigrationContext } from '@/migration/registry';
import {
  readOutLinkOwnershipBatchIds,
  readOutLinkOwnershipBounds,
  type OutLinkOwnershipValidationBatchResult
} from './service';

const ValidationCursorSchema = z.object({
  lastId: ObjectIdSchema.nullable(),
  scanned: IntSchema,
  completed: z.boolean()
});

type PrimaryBatchOutput = {
  failures: Map<string, string>;
};

/**
 * 复用「固定 `_id` 上界分批游标 + 失败快照先于断点持久化 + 独立完成校验」框架，
 * 供启动期渠道归属对齐与升级后关联会话收尾复核共用，避免双份编排状态机漂移。
 */
export const runOutLinkOwnershipCursorMigration = async <
  TCounters extends Record<string, number>,
  TBatchResult extends PrimaryBatchOutput
>({
  context,
  primaryStageKey,
  countersSchema,
  initialCounters,
  mergeCounters,
  processBatch: runBatch,
  validateBatch,
  buildResult,
  messages
}: {
  context: SystemMigrationContext;
  primaryStageKey: string;
  countersSchema: z.ZodType<TCounters>;
  initialCounters: () => TCounters;
  mergeCounters: (previous: TCounters, batch: TBatchResult) => TCounters;
  processBatch: (params: {
    ids: readonly string[];
    batchSize: number;
    assertActive: () => Promise<void>;
    signal: AbortSignal;
  }) => Promise<TBatchResult>;
  validateBatch: (params: {
    endId: string;
    lastId: string | null;
    limit: number;
    signal: AbortSignal;
  }) => Promise<OutLinkOwnershipValidationBatchResult>;
  buildResult: (params: { scanned: number; counters: TCounters }) => SystemMigrationResultData;
  messages: {
    tooManyFailures: string;
    stageFailed: string;
    validationFailed: string;
  };
}): Promise<SystemMigrationResultData> => {
  const CheckpointSchema = z.object({
    primary: z.object({
      endId: ObjectIdSchema.nullable(),
      lastId: ObjectIdSchema.nullable(),
      scanned: IntSchema,
      total: IntSchema,
      completed: z.boolean(),
      counters: countersSchema
    }),
    validation: ValidationCursorSchema.optional()
  });

  // 1. 初始化或恢复断点，固定 outlinks 的 _id 上界与初始总量。
  let checkpoint = await context.getCheckpoint(CheckpointSchema);
  if (!checkpoint) {
    await context.reportProgress({
      key: primaryStageKey,
      status: SystemMigrationStatusEnum.running
    });
    context.signal.throwIfAborted();
    await context.assertActive();
    const { endId, total } = await readOutLinkOwnershipBounds();
    checkpoint = {
      primary: {
        endId,
        lastId: null,
        scanned: 0,
        total,
        completed: false,
        counters: initialCounters()
      }
    };
    await context.saveCheckpoint(checkpoint);
  }

  const primaryFailures = new Map<string, SystemMigrationFailedRecord>();
  let validationFailures: SystemMigrationFailedRecord[] = [];
  for (const failure of await context.getFailedRecords()) {
    if (failure.stageKey === 'validation') {
      validationFailures.push(failure);
    } else if (failure.stageKey === primaryStageKey) {
      primaryFailures.set(String(failure.data.id), failure);
    }
  }

  const allFailures = (): SystemMigrationFailedRecord[] => [
    ...primaryFailures.values(),
    ...validationFailures
  ];

  let stage = checkpoint.primary;
  await context.reportProgress({
    key: primaryStageKey,
    status: SystemMigrationStatusEnum.running,
    current: stage.scanned,
    total: stage.total
  });

  const executeBatch = async (ids: string[]) => {
    context.signal.throwIfAborted();
    await context.assertActive();
    const result = await runBatch({
      ids,
      batchSize: systemMigrationBatchSize,
      assertActive: context.assertActive,
      signal: context.signal
    });
    for (const id of ids) {
      primaryFailures.delete(id);
    }
    for (const [id, message] of result.failures) {
      primaryFailures.set(id, {
        stageKey: primaryStageKey,
        data: { id },
        reason: { message: message.slice(0, 500) }
      });
    }
    return result;
  };

  // 2. 先重试上次遗留的失败项与校验阶段发现的异常记录，确保已被游标越过的记录可自愈。
  const retryIds = Array.from(
    new Set([
      ...primaryFailures.keys(),
      ...validationFailures.map((failure) => String(failure.data.id))
    ])
  );
  for (let offset = 0; offset < retryIds.length; offset += systemMigrationBatchSize) {
    const batchIds = retryIds.slice(offset, offset + systemMigrationBatchSize);
    const result = await executeBatch(batchIds);
    const batchIdSet = new Set(batchIds);
    // 已转由本阶段重试的记录移出旧 validation 快照：成功项由后续校验复核，失败项归属主阶段防重复。
    validationFailures = validationFailures.filter(
      (failure) => !batchIdSet.has(String(failure.data.id))
    );
    stage = {
      ...stage,
      counters: mergeCounters(stage.counters, result)
    };
    checkpoint = { ...checkpoint, primary: stage };
    await context.reportFailedRecords(allFailures());
    await context.saveCheckpoint(checkpoint);
  }

  // 3. 按 _id 升序分批推进至固定上界；错误快照始终先于 checkpoint 持久化。
  while (!stage.completed && stage.endId) {
    context.signal.throwIfAborted();
    await context.assertActive();
    const batchIds = await readOutLinkOwnershipBatchIds({
      endId: stage.endId,
      lastId: stage.lastId,
      limit: systemMigrationBatchSize
    });
    if (batchIds.length === 0) break;

    const result = await executeBatch(batchIds);
    if (primaryFailures.size >= systemMigrationBatchSize * 10) {
      await context.fail({
        message: messages.tooManyFailures,
        failedRecords: allFailures()
      });
    }

    await context.reportFailedRecords(allFailures());
    const nextScanned = stage.scanned + batchIds.length;
    stage = {
      ...stage,
      lastId: batchIds.at(-1)!,
      scanned: nextScanned,
      total: Math.max(stage.total, nextScanned),
      counters: mergeCounters(stage.counters, result)
    };
    checkpoint = { ...checkpoint, primary: stage };
    await context.saveCheckpoint(checkpoint);
    await context.reportProgress({
      key: primaryStageKey,
      status: SystemMigrationStatusEnum.running,
      current: stage.scanned,
      total: stage.total
    });
  }

  if (primaryFailures.size > 0) {
    await context.fail({
      message: messages.stageFailed,
      failedRecords: allFailures()
    });
  }

  if (!stage.completed || stage.total !== stage.scanned) {
    stage = { ...stage, total: stage.scanned, completed: true };
    checkpoint = { ...checkpoint, primary: stage };
    await context.saveCheckpoint(checkpoint);
  }

  await context.reportProgress({
    key: primaryStageKey,
    status: SystemMigrationStatusEnum.succeeded,
    current: stage.scanned,
    total: stage.total
  });

  // 4. 完成校验：按 _id 升序独立分批核验固定上界内全部记录均满足目标归属不变量。
  const validation = (checkpoint.validation ??= {
    lastId: null,
    scanned: 0,
    completed: false
  });
  await context.reportProgress({
    key: 'validation',
    status: SystemMigrationStatusEnum.running,
    current: validation.scanned,
    total: Math.max(stage.total, validation.scanned)
  });

  while (!validation.completed && stage.endId) {
    context.signal.throwIfAborted();
    await context.assertActive();
    const batch = await validateBatch({
      endId: stage.endId,
      lastId: validation.lastId,
      limit: systemMigrationBatchSize,
      signal: context.signal
    });
    if (batch.scanned === 0) break;

    if (batch.invalidRecords.length > 0) {
      const invalidFailedRecords: SystemMigrationFailedRecord[] = batch.invalidRecords.map(
        ({ id, message }) => ({
          stageKey: 'validation',
          data: { id },
          reason: { message: message.slice(0, 500) }
        })
      );
      // 整批通过后才推进校验游标，失败重试会先在主阶段重新处理这些记录再复检该批。
      await context.fail({
        message: messages.validationFailed,
        failedRecords: invalidFailedRecords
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
      total: Math.max(stage.total, validation.scanned)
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
    total: Math.max(stage.total, validation.scanned)
  });

  return buildResult({ scanned: stage.scanned, counters: stage.counters });
};
