import { z } from 'zod';
import { ObjectIdSchema } from '@fastgpt/global/common/type/mongo';
import { IntSchema } from '@fastgpt/global/common/zod';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import type { SystemMigrationFailedRecord } from '@fastgpt/global/migration/schema';
import { Types } from '@fastgpt/service/common/mongo';
import { systemMigrationBatchSize } from '@/migration/constants';
import type { SystemMigrationContext } from '@/migration/registry';
import {
  backfillPublishSourceBatch,
  backfillPublishSourceRecords,
  createPublishSourceOutLinkCache,
  getPublishSourceMigrationModel,
  readPublishSourceBackfillBatch,
  readPublishSourceValidationBatch,
  type PublishSourceMigrationStage,
  type PublishSourceRawRecord
} from './service';

const CursorSchema = z.object({
  endId: ObjectIdSchema.nullable(),
  lastId: ObjectIdSchema.nullable(),
  scanned: IntSchema
});
const ValidationCursorSchema = z.object({
  lastId: ObjectIdSchema.nullable(),
  scanned: IntSchema,
  missingChannelIds: IntSchema
});
const CheckpointSchema = z.object({
  chats: CursorSchema.extend({ total: IntSchema.optional() }),
  chatLogs: CursorSchema,
  // 旧断点只需从头开始校验，不重置已完成的回填游标。
  validation: z
    .object({ chats: ValidationCursorSchema, chatLogs: ValidationCursorSchema })
    .optional()
});

const DEFAULT_MAX_BACKFILL_BATCH_SIZE = 2_000;
const DEFAULT_MAX_VALIDATION_BATCH_SIZE = 10_000;
const DEFAULT_WRITE_CHUNK_SIZE = 500;
const DEFAULT_PROGRESS_REPORT_INTERVAL_MS = 2_000;

export type BackfillChatPublishSourceOptions = {
  backfillBatchSize?: number;
  validationBatchSize?: number;
  writeChunkSize?: number;
  writeConcurrency?: Partial<Record<PublishSourceMigrationStage, number>>;
  progressReportIntervalMs?: number;
  prefetch?: boolean;
};

const formatFailureMessage = (error: unknown) =>
  error instanceof Error ? error.message.slice(0, 500) : 'Invalid legacy source';

/**
 * 独立后台分批断点回填，先重试历史失败项，再按两库各自的固定 _id 上界扫描。
 * 每条条件写入可重放；完整错误快照先于 checkpoint 保存，避免跳过坏数据后永久遗漏。
 * 仅追加来源，不修改旧字段、身份、消息或统计计数；无依赖，不阻塞业务启动。
 * 对话总量保存在断点中，旧断点按已处理数加剩余数补齐；统计桶仍仅上报已处理数量。
 * 完成校验按 _id 分批读取最小来源字段，同一遍扫描完成两项统计；校验游标与累计值一起保存。
 * 校验失败批次不推进断点，修复后重读该批；数据库异常同样保留此前已完成的校验进度。
 */
export const backfillChatPublishSource = async (
  context: SystemMigrationContext,
  options?: BackfillChatPublishSourceOptions
) => {
  const backfillBatchSize = Math.max(
    1,
    options?.backfillBatchSize ??
      Math.min(DEFAULT_MAX_BACKFILL_BATCH_SIZE, systemMigrationBatchSize * 15)
  );
  const validationBatchSize = Math.max(
    1,
    options?.validationBatchSize ??
      Math.min(DEFAULT_MAX_VALIDATION_BATCH_SIZE, systemMigrationBatchSize * 35)
  );
  const writeChunkSize = Math.max(1, options?.writeChunkSize ?? DEFAULT_WRITE_CHUNK_SIZE);
  const writeConcurrency: Record<PublishSourceMigrationStage, number> = {
    chats: Math.max(1, options?.writeConcurrency?.chats ?? 2),
    chatLogs: Math.max(1, options?.writeConcurrency?.chatLogs ?? 4)
  };
  const progressReportIntervalMs = Math.max(
    0,
    options?.progressReportIntervalMs ?? DEFAULT_PROGRESS_REPORT_INTERVAL_MS
  );
  const prefetch = options?.prefetch ?? true;

  const stages = ['chats', 'chatLogs'] as const;
  await context.reportProgress({ key: 'chats', status: SystemMigrationStatusEnum.running });
  let checkpoint = await context.getCheckpoint(CheckpointSchema);
  if (!checkpoint) {
    const cursor = async (stage: PublishSourceMigrationStage) => {
      const last = await getPublishSourceMigrationModel(stage).findOne(
        {},
        { projection: { _id: 1 }, sort: { _id: -1 } }
      );
      return { endId: last ? String(last._id) : null, lastId: null, scanned: 0 };
    };
    checkpoint = { chats: await cursor('chats'), chatLogs: await cursor('chatLogs') };
  }
  if (checkpoint.chats.total === undefined) {
    await context.assertActive();
    const { endId, lastId, scanned } = checkpoint.chats;
    // current 累计的是扫描条数，补算旧断点时只统计尚未扫描的范围。
    const remaining = endId
      ? await getPublishSourceMigrationModel('chats').countDocuments({
          _id: {
            $lte: new Types.ObjectId(endId),
            ...(lastId ? { $gt: new Types.ObjectId(lastId) } : {})
          }
        })
      : 0;
    checkpoint.chats.total = scanned + remaining;
    await context.saveCheckpoint(checkpoint);
  }
  const failures = new Map<string, SystemMigrationFailedRecord>();
  let validationFailures: SystemMigrationFailedRecord[] = [];
  for (const failure of await context.getFailedRecords()) {
    // 校验坏数据没有越过断点，留待原批次重新检查；重读前保留明细，避免查询异常时丢失。
    if (failure.stageKey === 'validation') {
      validationFailures.push(failure);
    } else {
      failures.set(`${failure.stageKey}:${failure.data.id}`, failure);
    }
  }
  const outLinkCache = createPublishSourceOutLinkCache();

  const applyBatchFailures = (
    stage: PublishSourceMigrationStage,
    ids: string[],
    batchFailures: Map<string, unknown>
  ): boolean => {
    let changed = false;
    for (const id of ids) {
      const key = `${stage}:${id}`;
      const error = batchFailures.get(id);
      if (error === undefined) {
        if (failures.delete(key)) changed = true;
      } else {
        const message = formatFailureMessage(error);
        const existing = failures.get(key);
        if (!existing || existing.reason.message !== message) {
          failures.set(key, {
            stageKey: stage,
            data: { id },
            reason: { message }
          });
          changed = true;
        }
      }
    }
    return changed;
  };

  for (const stage of stages) {
    await context.reportProgress({
      key: stage,
      status: SystemMigrationStatusEnum.running,
      ...(stage === 'chats'
        ? { current: checkpoint.chats.scanned, total: checkpoint.chats.total }
        : {})
    });
    const retryIds = [...failures.values()]
      .filter((item) => item.stageKey === stage)
      .map((failure) => String(failure.data.id));
    for (let offset = 0; offset < retryIds.length; offset += backfillBatchSize) {
      context.signal.throwIfAborted();
      await context.assertActive();
      const batchIds = retryIds.slice(offset, offset + backfillBatchSize);
      const batchFailures = await backfillPublishSourceBatch({
        stage,
        ids: batchIds,
        writeChunkSize,
        writeConcurrency: writeConcurrency[stage],
        signal: context.signal
      });
      context.signal.throwIfAborted();
      if (applyBatchFailures(stage, batchIds, batchFailures)) {
        await context.reportFailedRecords([...failures.values(), ...validationFailures]);
      }
    }

    let lastProgressReportAt = Date.now();
    const initialCursor = checkpoint[stage];
    let hasMore = Boolean(initialCursor.endId && initialCursor.lastId !== initialCursor.endId);
    let nextBatchPromise: Promise<PublishSourceRawRecord[]> | null = null;

    try {
      while (hasMore) {
        context.signal.throwIfAborted();
        await context.assertActive();
        const cursor = checkpoint[stage];
        const rawRecords = await (nextBatchPromise ??
          readPublishSourceBackfillBatch({
            stage,
            endId: cursor.endId!,
            lastId: cursor.lastId,
            limit: backfillBatchSize,
            signal: context.signal
          }));
        nextBatchPromise = null;
        context.signal.throwIfAborted();
        if (!rawRecords.length) break;

        const batchIds = rawRecords.map((record) => String(record._id));
        const nextLastId = batchIds.at(-1)!;
        hasMore = rawRecords.length === backfillBatchSize && nextLastId !== cursor.endId;
        // 满批且未抵达上界时并行预取下一批只读数据，与当前批散写交叠执行。
        if (prefetch && hasMore) {
          nextBatchPromise = readPublishSourceBackfillBatch({
            stage,
            endId: cursor.endId!,
            lastId: nextLastId,
            limit: backfillBatchSize,
            signal: context.signal
          });
          nextBatchPromise.catch(() => {});
        }

        const batchFailures = await backfillPublishSourceRecords({
          stage,
          rawRecords,
          outLinkCache: stage === 'chats' ? outLinkCache : undefined,
          writeChunkSize,
          writeConcurrency: writeConcurrency[stage],
          signal: context.signal
        });
        context.signal.throwIfAborted();
        const failuresChanged = applyBatchFailures(stage, batchIds, batchFailures);

        if (failures.size >= systemMigrationBatchSize * 10) {
          await context.fail({
            message: 'Too many invalid legacy sources; repair reported records before retrying',
            failedRecords: [...failures.values(), ...validationFailures]
          });
        }
        // 仅当失败集合变化时再同步错误快照，且必须在推进 checkpoint 前落盘，避免空跑分布式事务。
        if (failuresChanged) {
          await context.reportFailedRecords([...failures.values(), ...validationFailures]);
        }
        checkpoint[stage] = {
          ...cursor,
          lastId: nextLastId,
          scanned: cursor.scanned + rawRecords.length
        };
        if (stage === 'chats') {
          // 兼容扫描期间插入上界内记录，避免进度超过总量而被框架拒绝。
          checkpoint.chats.total = Math.max(checkpoint.chats.total ?? 0, checkpoint.chats.scanned);
        }
        await context.saveCheckpoint(checkpoint);
        const now = Date.now();
        if (
          progressReportIntervalMs === 0 ||
          now - lastProgressReportAt >= progressReportIntervalMs
        ) {
          await context.reportProgress({
            key: stage,
            status: SystemMigrationStatusEnum.running,
            current: checkpoint[stage].scanned,
            ...(stage === 'chats' ? { total: checkpoint.chats.total } : {})
          });
          lastProgressReportAt = now;
        }
      }
    } finally {
      await nextBatchPromise?.catch(() => {});
    }
    if (stage === 'chats' && checkpoint.chats.total !== checkpoint.chats.scanned) {
      // 扫描范围已经耗尽，校准执行期间物理删除记录造成的总量偏差。
      checkpoint.chats.total = checkpoint.chats.scanned;
      await context.saveCheckpoint(checkpoint);
    }
    await context.reportProgress({
      key: stage,
      status: SystemMigrationStatusEnum.succeeded,
      current: checkpoint[stage].scanned,
      ...(stage === 'chats' ? { total: checkpoint.chats.total } : {})
    });
  }

  await context.reportProgress({
    key: 'validation',
    status: SystemMigrationStatusEnum.running,
    current:
      (checkpoint.validation?.chats.scanned ?? 0) + (checkpoint.validation?.chatLogs.scanned ?? 0)
  });
  if (failures.size)
    await context.fail({
      message: 'Some legacy publish sources require repair',
      failedRecords: [...failures.values(), ...validationFailures]
    });
  const validation = (checkpoint.validation ??= {
    chats: { lastId: null, scanned: 0, missingChannelIds: 0 },
    chatLogs: { lastId: null, scanned: 0, missingChannelIds: 0 }
  });
  for (const stage of stages) {
    const endId = checkpoint[stage].endId;
    let lastProgressReportAt = Date.now();
    let hasMore = Boolean(endId && validation[stage].lastId !== endId);
    let nextBatchPromise: ReturnType<typeof readPublishSourceValidationBatch> | null = null;

    try {
      while (hasMore) {
        context.signal.throwIfAborted();
        await context.assertActive();
        const cursor = validation[stage];
        const batch = await (nextBatchPromise ??
          readPublishSourceValidationBatch({
            stage,
            endId: endId!,
            lastId: cursor.lastId,
            limit: validationBatchSize,
            signal: context.signal
          }));
        nextBatchPromise = null;
        context.signal.throwIfAborted();
        if (!batch.scanned) break;

        hasMore = batch.scanned === validationBatchSize && batch.lastId !== endId;
        if (prefetch && hasMore) {
          nextBatchPromise = readPublishSourceValidationBatch({
            stage,
            endId: endId!,
            lastId: batch.lastId,
            limit: validationBatchSize,
            signal: context.signal
          });
          nextBatchPromise.catch(() => {});
        }

        const invalid: SystemMigrationFailedRecord[] = batch.invalidIds.map((id) => ({
          stageKey: 'validation',
          data: { collection: stage, id },
          reason: { message: 'Publish source type is missing or invalid; repair before retrying' }
        }));
        if (invalid.length) {
          // 整批校验通过才保存累计值，失败重试不会漏检或重复计数。
          await context.fail({
            message: `${stage} contains records without a valid publish source`,
            failedRecords: invalid
          });
        }
        validation[stage] = {
          lastId: batch.lastId,
          scanned: cursor.scanned + batch.scanned,
          missingChannelIds: cursor.missingChannelIds + batch.missingChannelIds
        };
        await context.saveCheckpoint(checkpoint);
        const now = Date.now();
        if (
          progressReportIntervalMs === 0 ||
          now - lastProgressReportAt >= progressReportIntervalMs
        ) {
          await context.reportProgress({
            key: 'validation',
            status: SystemMigrationStatusEnum.running,
            current: validation.chats.scanned + validation.chatLogs.scanned
          });
          lastProgressReportAt = now;
        }
      }
    } finally {
      await nextBatchPromise?.catch(() => {});
    }
    // 当前集合复核完成后再清除旧校验错误；失败批次已重读，物理删除也视为问题已消失。
    const remaining = validationFailures.filter((failure) => failure.data.collection !== stage);
    if (remaining.length !== validationFailures.length) {
      validationFailures = remaining;
      await context.reportFailedRecords([...failures.values(), ...validationFailures]);
    }
  }
  await context.reportProgress({
    key: 'validation',
    status: SystemMigrationStatusEnum.succeeded,
    current: validation.chats.scanned + validation.chatLogs.scanned
  });
  return {
    chats: checkpoint.chats.scanned,
    chatLogs: checkpoint.chatLogs.scanned,
    missingChannelIds: validation.chats.missingChannelIds + validation.chatLogs.missingChannelIds
  };
};
