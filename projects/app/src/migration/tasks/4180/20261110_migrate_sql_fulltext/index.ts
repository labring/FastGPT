import { z } from 'zod';
import type { SystemMigrationContext } from '@/migration/registry';
import { systemMigrationBatchSize } from '@/migration/constants';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import type {
  SystemMigrationFailedRecord,
  SystemMigrationResultData
} from '@fastgpt/global/migration/schema';
import { ObjectIdSchema } from '@fastgpt/global/common/type/mongo';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import {
  NativeFullTextProviderSchema,
  SqlFullTextMetadataSchema
} from '@fastgpt/global/core/dataset/fullText/schema';
import { getVectorType } from '@fastgpt/service/common/vectorDB/constants';
import { getFullTextAdapter } from '@fastgpt/service/common/vectorDB/fullText/controller';
import {
  SqlFullTextMigrationRecordError,
  getLatestDatasetDataId,
  listDatasetDataBatchSnapshots,
  migrateSqlFullTextBatch,
  migrateSqlFullTextRecord
} from './service';
import type { SqlFullTextSnapshot } from './mongo/datasetData';
import { verifySqlFullTextSearch } from './probe';

const STAGE_KEYS = ['prepare', 'scan', 'validation'] as const;
const PROGRESS_REPORT_INTERVAL_MS = 3_000;
const CheckpointSchema = z.object({
  provider: NativeFullTextProviderSchema,
  schemaVersion: SqlFullTextMetadataSchema.shape.schemaVersion,
  analyzerVersion: SqlFullTextMetadataSchema.shape.analyzerVersion,
  targetId: z.uuid(),
  endId: ObjectIdSchema.nullable(),
  lastId: ObjectIdSchema.nullable(),
  scanned: z.number().int().nonnegative(),
  stage: strictEnum(['scan', 'validation'], {
    reason: '系统迁移断点 stage 强校验，损坏断点不得静默回退到错误阶段'
  }),
  validationEndId: ObjectIdSchema.nullable(),
  validationLastId: ObjectIdSchema.nullable(),
  validated: z.number().int().nonnegative()
});

/**
 * 手动迁移 SQL 全文，采用分批断点续跑；执行前必须排空旧 App/Pro/训练写入方。
 * 每条记录先校验源文本与历史同义词，再补 NULL。物理缺失的向量行通过 embedding 补建并 CAS 更新引用。
 * 坏记录按批保存并在重试时优先处理。回填后完整验收，由 Runner 保存任务结果。
 * 管理员确认任务成功后，通过 TMP_MIGRATE_FULL_TEXT 切换读写模式。
 */
export const migrateSqlFullTextMigration = async (
  context: SystemMigrationContext
): Promise<SystemMigrationResultData> => {
  if (getVectorType() === 'milvus') {
    for (const key of STAGE_KEYS) {
      await context.assertActive();
      await context.reportProgress({ key, status: SystemMigrationStatusEnum.running });
      await context.reportProgress({ key, status: SystemMigrationStatusEnum.succeeded });
    }
    return { applicable: false, scanned: 0, validated: 0 };
  }

  const assertActive = async () => {
    context.signal.throwIfAborted();
    await context.assertActive();
  };

  // 1. 准备索引并读取目标身份和版本。
  await assertActive();
  await context.reportProgress({ key: 'prepare', status: SystemMigrationStatusEnum.running });
  const adapter = getFullTextAdapter();
  const metadata = await adapter.prepare({ signal: context.signal });
  await context.reportProgress({ key: 'prepare', status: SystemMigrationStatusEnum.succeeded });

  // 2. 断点只能在相同物理目标、结构版本及分词规则下恢复。
  let checkpoint = await context.getCheckpoint(CheckpointSchema);
  if (
    checkpoint &&
    (checkpoint.targetId !== metadata.targetId ||
      checkpoint.provider !== adapter.provider ||
      checkpoint.schemaVersion !== metadata.schemaVersion ||
      checkpoint.analyzerVersion !== metadata.analyzerVersion)
  ) {
    throw new Error('Checkpoint belongs to another SQL target or analyzer version');
  }
  if (!checkpoint) {
    checkpoint = {
      provider: adapter.provider,
      schemaVersion: metadata.schemaVersion,
      analyzerVersion: metadata.analyzerVersion,
      targetId: metadata.targetId,
      endId: await getLatestDatasetDataId(),
      lastId: null,
      scanned: 0,
      stage: 'scan',
      validationEndId: null,
      validationLastId: null,
      validated: 0
    };
  } else if (checkpoint.stage === 'scan') {
    checkpoint.endId = await getLatestDatasetDataId();
  }
  await context.saveCheckpoint(checkpoint);

  const failures = new Map<string, SystemMigrationFailedRecord>();
  for (const record of await context.getFailedRecords()) {
    failures.set(`${record.stageKey}:${record.data.id}`, record);
  }

  const MAX_UNRESOLVED_FAILURES = 1000;

  /** 记录单条可定位数据错误，达到上限即终止任务；连接/驱动异常由调用方原样上抛给 Runner。 */
  const recordFailure = async ({
    id,
    stage,
    error
  }: {
    id: string;
    stage: 'scan' | 'validation';
    error: Error;
  }) => {
    const key = `${stage}:${id}`;
    const message = error.message.slice(0, 200);
    context.logger.warn('SQL full-text migration record validation failed', {
      stageKey: stage,
      id,
      message
    });
    failures.set(key, { stageKey: stage, data: { id }, reason: { message } });
    if (failures.size >= MAX_UNRESOLVED_FAILURES) {
      await context.fail({
        message: 'Too many unresolved full-text records',
        failedRecords: [...failures.values()]
      });
    }
  };

  /**
   * 整批并发处理（按 systemMigrationBatchSize，默认 100 条/批）：
   * scan 阶段批量回填与核对；validation 阶段先整批只读校验，仅对缺失/可修复行回退单条补齐后重验。
   * 返回本批是否改动了 failures 快照，调用方据此跳过无变更健康批次的空失败快照事务。
   */
  const processBatch = async ({
    ids,
    stage,
    snapshots
  }: {
    ids: string[];
    stage: 'scan' | 'validation';
    snapshots?: SqlFullTextSnapshot[];
  }): Promise<boolean> => {
    if (!ids.length) return false;
    const existingFailureIds = new Set(
      [...failures.values()]
        .filter((failure) => failure.stageKey === stage)
        .map((failure) => String(failure.data.id))
    );
    let batchErrors: Map<string, SqlFullTextMigrationRecordError>;
    let completedIds: Set<string>;
    try {
      const remainingBudget = MAX_UNRESOLVED_FAILURES - failures.size;
      ({ errors: batchErrors, completedIds } = await migrateSqlFullTextBatch({
        ids,
        snapshots,
        validateOnly: stage === 'validation',
        assertActive,
        existingFailureIds,
        maxNewFailures: stage === 'scan' ? remainingBudget : Infinity
      }));
    } catch (error) {
      context.signal.throwIfAborted();
      throw error;
    }

    let failuresChanged = false;
    for (const id of ids) {
      const key = `${stage}:${id}`;
      const error = batchErrors.get(id);
      if (!error) {
        if (completedIds.has(id) && failures.delete(key)) {
          failuresChanged = true;
        }
        continue;
      }
      if (stage === 'validation') {
        // 中断或并发变更可能留下 NULL 或缺失的向量行，补齐后重验。
        try {
          await assertActive();
          await migrateSqlFullTextRecord(id, { assertActive });
          await migrateSqlFullTextRecord(id, { validateOnly: true, assertActive });
          if (failures.delete(key)) failuresChanged = true;
          continue;
        } catch (retryError) {
          context.signal.throwIfAborted();
          if (!(retryError instanceof SqlFullTextMigrationRecordError)) throw retryError;
          await recordFailure({ id, stage, error: retryError });
          failuresChanged = true;
          continue;
        }
      }
      await recordFailure({ id, stage, error });
      failuresChanged = true;
    }
    return failuresChanged;
  };

  // 3. 按游标分批回填；恢复验收时总是从头重验，不能用旧验收游标代表当前完整性。
  for (const stage of ['scan', 'validation'] as const) {
    await assertActive();
    await context.reportProgress({
      key: stage,
      status: SystemMigrationStatusEnum.running,
      current: stage === 'scan' ? checkpoint.scanned : 0
    });
    if (stage === 'validation') {
      checkpoint = {
        ...checkpoint,
        stage: 'validation',
        validationEndId: await getLatestDatasetDataId(),
        validationLastId: null,
        validated: 0
      };
      await context.saveCheckpoint(checkpoint);
    }
    const current = () => (stage === 'scan' ? checkpoint!.scanned : checkpoint!.validated);

    const retryIds = [...failures.values()]
      .filter((failure) => failure.stageKey === stage)
      .map((failure) => String(failure.data.id));
    for (let start = 0; start < retryIds.length; start += systemMigrationBatchSize) {
      await assertActive();
      await processBatch({
        ids: retryIds.slice(start, start + systemMigrationBatchSize),
        stage
      });
    }
    await context.reportFailedRecords([...failures.values()]);

    const endId: string | null =
      stage === 'scan'
        ? checkpoint.stage === 'scan'
          ? checkpoint.endId
          : null
        : checkpoint.validationEndId;
    let lastProgressReportAt = Date.now();
    let nextSnapshotsPromise: Promise<SqlFullTextSnapshot[]> | null =
      endId !== null
        ? listDatasetDataBatchSnapshots({
            endId,
            cursor: stage === 'scan' ? checkpoint.lastId : checkpoint.validationLastId,
            limit: systemMigrationBatchSize
          })
        : null;
    nextSnapshotsPromise?.catch(() => {});

    try {
      while (nextSnapshotsPromise !== null) {
        await assertActive();
        const snapshots: SqlFullTextSnapshot[] = await nextSnapshotsPromise;
        nextSnapshotsPromise = null;
        if (snapshots.length === 0) break;

        const ids: string[] = snapshots.map((doc) => String(doc._id));
        const lastBatchId: string = ids.at(-1)!;
        // 满批时并行预取下一批只读快照，让 Mongo 读取与当前批 SQL 回填重叠执行。
        if (snapshots.length === systemMigrationBatchSize) {
          nextSnapshotsPromise = listDatasetDataBatchSnapshots({
            endId: endId!,
            cursor: lastBatchId,
            limit: systemMigrationBatchSize
          });
          nextSnapshotsPromise.catch(() => {});
        }

        const failuresChanged = await processBatch({ ids, stage, snapshots });

        // 仅当错误快照有增删时先持久化失败明细再推进游标，避免健康批次空开 Mongo 事务。
        if (failuresChanged) {
          await assertActive();
          await context.reportFailedRecords([...failures.values()]);
        }
        if (stage === 'scan') {
          checkpoint = {
            ...checkpoint,
            lastId: lastBatchId,
            scanned: checkpoint.scanned + ids.length
          };
        } else {
          checkpoint = {
            ...checkpoint,
            validationLastId: lastBatchId,
            validated: checkpoint.validated + ids.length
          };
        }
        // saveCheckpoint 自身已做 runId fencing，无需再额外查一次 assertActive。
        await context.saveCheckpoint(checkpoint);
        const now = Date.now();
        if (now - lastProgressReportAt >= PROGRESS_REPORT_INTERVAL_MS) {
          await context.reportProgress({
            key: stage,
            status: SystemMigrationStatusEnum.running,
            current: current()
          });
          lastProgressReportAt = now;
        }
      }
    } finally {
      await nextSnapshotsPromise?.catch(() => {});
    }

    if (
      failures.size > 0 &&
      (stage === 'validation' ||
        [...failures.values()].some((failure) => failure.stageKey === stage))
    ) {
      await context.fail({
        message: 'Full-text migration has unresolved records',
        failedRecords: [...failures.values()]
      });
    }
    if (stage === 'validation') {
      await assertActive();
      await adapter.assertCapability();
      const current = await adapter.getMetadata();
      if (
        current.targetId !== metadata.targetId ||
        current.schemaVersion !== metadata.schemaVersion ||
        current.analyzerVersion !== metadata.analyzerVersion
      )
        throw new Error('SQL full-text target metadata changed during migration');
      await verifySqlFullTextSearch({
        adapter,
        targetId: metadata.targetId,
        runId: context.runId,
        assertActive
      });
      await assertActive();
    }
    await context.reportProgress({
      key: stage,
      status: SystemMigrationStatusEnum.succeeded,
      current: current()
    });
  }

  return {
    applicable: true,
    provider: adapter.provider,
    schemaVersion: metadata.schemaVersion,
    analyzerVersion: metadata.analyzerVersion,
    targetId: metadata.targetId,
    scanned: checkpoint.scanned,
    validated: checkpoint.validated
  };
};
