import { z } from 'zod';
import type { SystemMigrationContext } from '@/migration/registry';
import { systemMigrationBatchSize } from '@/migration/constants';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import type {
  SystemMigrationFailedRecord,
  SystemMigrationResultData
} from '@fastgpt/global/migration/schema';
import { ObjectIdSchema } from '@fastgpt/global/common/type/mongo';
import {
  NativeFullTextProviderSchema,
  SqlFullTextMetadataSchema
} from '@fastgpt/global/core/dataset/fullText/schema';
import { getVectorType } from '@fastgpt/service/common/vectorDB/constants';
import { getFullTextAdapter } from '@fastgpt/service/common/vectorDB/fullText/controller';
import {
  SqlFullTextMigrationRecordError,
  getLatestDatasetDataId,
  listDatasetDataBatchIds,
  migrateSqlFullTextBatch,
  migrateSqlFullTextRecord
} from './service';
import { verifySqlFullTextSearch } from './probe';

const STAGE_KEYS = ['prepare', 'scan', 'validation'] as const;
const CheckpointSchema = z.object({
  provider: NativeFullTextProviderSchema,
  schemaVersion: SqlFullTextMetadataSchema.shape.schemaVersion,
  analyzerVersion: SqlFullTextMetadataSchema.shape.analyzerVersion,
  targetId: z.uuid(),
  endId: ObjectIdSchema.nullable(),
  lastId: ObjectIdSchema.nullable(),
  scanned: z.number().int().nonnegative(),
  stage: z.enum(['scan', 'validation']),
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
   */
  const processBatch = async (ids: string[], stage: 'scan' | 'validation') => {
    if (!ids.length) return;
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
        validateOnly: stage === 'validation',
        assertActive,
        existingFailureIds,
        maxNewFailures: stage === 'scan' ? remainingBudget : Infinity
      }));
    } catch (error) {
      context.signal.throwIfAborted();
      throw error;
    }

    for (const id of ids) {
      const key = `${stage}:${id}`;
      const error = batchErrors.get(id);
      if (!error) {
        if (completedIds.has(id)) failures.delete(key);
        continue;
      }
      if (stage === 'validation') {
        // 中断或并发变更可能留下 NULL 或缺失的向量行，补齐后重验。
        try {
          await assertActive();
          await migrateSqlFullTextRecord(id, { assertActive });
          await migrateSqlFullTextRecord(id, { validateOnly: true, assertActive });
          failures.delete(key);
          continue;
        } catch (retryError) {
          context.signal.throwIfAborted();
          if (!(retryError instanceof SqlFullTextMigrationRecordError)) throw retryError;
          await recordFailure({ id, stage, error: retryError });
          continue;
        }
      }
      await recordFailure({ id, stage, error });
    }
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
      await processBatch(retryIds.slice(start, start + systemMigrationBatchSize), stage);
    }
    await context.reportFailedRecords([...failures.values()]);

    const endId =
      stage === 'scan'
        ? checkpoint.stage === 'scan'
          ? checkpoint.endId
          : null
        : checkpoint.validationEndId;
    while (endId !== null) {
      await assertActive();
      const ids = await listDatasetDataBatchIds({
        endId,
        cursor: stage === 'scan' ? checkpoint.lastId : checkpoint.validationLastId,
        limit: systemMigrationBatchSize
      });
      if (ids.length === 0) break;
      await processBatch(ids, stage);

      // 先持久化完整错误快照再推进游标；任一位置中断均可安全重放当前批次。
      await assertActive();
      await context.reportFailedRecords([...failures.values()]);
      if (stage === 'scan') {
        checkpoint = {
          ...checkpoint,
          lastId: ids.at(-1)!,
          scanned: checkpoint.scanned + ids.length
        };
      } else {
        checkpoint = {
          ...checkpoint,
          validationLastId: ids.at(-1)!,
          validated: checkpoint.validated + ids.length
        };
      }
      await context.saveCheckpoint(checkpoint);
      await context.reportProgress({
        key: stage,
        status: SystemMigrationStatusEnum.running,
        current: current()
      });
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
