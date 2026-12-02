import { SystemMigrationStatusEnum as Status } from '@fastgpt/global/migration/constants';
import type { SystemMigrationFailedRecord } from '@fastgpt/global/migration/schema';
import { ObjectIdSchema } from '@fastgpt/global/common/type/mongo';
import { Types } from '@fastgpt/service/common/mongo';
import { reconcileDatasetTrainingDocuments } from '@/service/core/dataset/training/documentReconcile';
import { systemMigrationBatchSize } from '@/migration/constants';
import type { SystemMigrationContext } from '@/migration/registry';
import {
  loadTrainingMigrationErrorTranslations,
  trainingMigrationError as errorMessage
} from './errors';
import { MigrationRecordError } from './records';
import {
  applySource,
  preflightSource,
  publishRounds,
  verifyPreparedRounds,
  verifyPreparedSourceBatch,
  type Execution
} from './service';
import {
  CheckpointSchema,
  copySnapshotBatch,
  countSnapshot,
  getInitialCheckpoint,
  getSnapshot,
  hasLegacySources,
  prepareSnapshotIndexes,
  readSnapshotBatch,
  sourceStages,
  streamSnapshot,
  type Checkpoint,
  type SnapshotRow,
  type SourceStage
} from './snapshot';

const stages = ['preflight', ...sourceStages, 'verifyPrepared', 'validation'] as const;
const maxFailureRecords = 500;

const emptyResult = () => ({
  legacyTasks: 0,
  candidateData: 0,
  documents: 0,
  parse: 0,
  qa: 0,
  data: 0,
  duplicateParse: 0,
  indexed: 0,
  deletedParent: 0,
  rebuildSource: 0,
  coveredData: 0
});

/** 在固定源快照上准备训练数据，全量核对通过后按文档发布可领取的训练轮次。 */
export const migrateDatasetDocumentTraining = async (context: SystemMigrationContext) => {
  await loadTrainingMigrationErrorTranslations();
  const checkpoint = await context.getCheckpoint(CheckpointSchema);
  const failedRecords = await context.getFailedRecords();
  const hasSnapshot =
    !checkpoint &&
    ((await getSnapshot('legacyTasks').findOne({}, { projection: { _id: 1 } })) ||
      (await getSnapshot('remainingData').findOne({}, { projection: { _id: 1 } })));
  if (!checkpoint && !hasSnapshot && failedRecords.length === 0 && !(await hasLegacySources())) {
    for (const key of stages) {
      await context.reportProgress({ key, status: Status.running, current: 0, total: 0 });
      await context.reportProgress({ key, status: Status.succeeded, current: 0, total: 0 });
    }
    return emptyResult();
  }

  if (!checkpoint?.prepared) {
    await context.reportProgress({ key: 'preflight', status: Status.running });
  }
  if (hasSnapshot) await context.fail({ message: errorMessage('snapshotWithoutCheckpoint') });

  const progress = checkpoint ?? (await getInitialCheckpoint());
  const assertActive = async () => {
    context.signal.throwIfAborted();
    await context.assertActive();
  };
  if (!checkpoint) {
    await assertActive();
    await context.saveCheckpoint(progress);
  }
  const failures = new Map(failedRecords.map((record) => [failureKey(record), record]));
  const run = { context, progress, failures, assertActive };
  const execution = {
    migrationId: context.migrationId,
    cutoverAt: new Date(progress.cutoverAt),
    assertActive
  };
  if (!progress.prepared) {
    await prepareMigration(run, execution);
    await assertActive();
    progress.prepared = true;
    await context.saveCheckpoint(progress);
  }

  const verifiedResult = await verifyPreparedMigration(run);

  await context.reportProgress({ key: 'validation', status: Status.running });
  let reportedRoundFailures = failures.size;
  const documents = await publishRounds(execution, async (_id, action) => {
    await tryRecord({ run, key: 'validation', stage: 'round', row: { _id } }, action);
    if (failures.size > reportedRoundFailures) {
      await context.reportFailedRecords([...failures.values()]);
      reportedRoundFailures = failures.size;
    }
  });
  await failIfUnresolved(run, 'validation');
  if (documents !== verifiedResult.documents) {
    await context.fail({ message: errorMessage('preparedRoundMismatch') });
  }
  await context.reportFailedRecords([]);
  await context.reportProgress({ key: 'validation', status: Status.succeeded });

  void reconcileDatasetTrainingDocuments().catch((error) => {
    context.logger.warn('Failed to reconcile dataset training after migration', { error });
  });
  return verifiedResult;
};

type Run = {
  context: SystemMigrationContext;
  progress: Checkpoint;
  failures: Map<string, SystemMigrationFailedRecord>;
  assertActive: () => Promise<void>;
};

const prepareMigration = async (run: Run, execution: Execution) => {
  const { context, progress, failures, assertActive } = run;

  // 完整快照才允许进入业务写入；复制断点只记录已确认写入的一批。
  await sealSnapshots(run);
  if (!progress.preflightDone) {
    for (const stage of sourceStages) {
      const { endId } = progress[stage];
      if (!endId) continue;
      let checked = 0;
      for await (const row of streamSnapshot(stage, endId)) {
        await assertActive();
        await tryRecord({ run, key: 'preflight', stage, row }, () =>
          preflightSource({ stage, row })
        );
        checked++;
        if (checked % systemMigrationBatchSize === 0 && failures.size > 0) {
          await context.reportFailedRecords([...failures.values()]);
        }
      }
    }
    await failIfUnresolved(run, 'preflight');
    await assertActive();
    await context.reportFailedRecords([...failures.values()]);
    progress.preflightDone = true;
    await context.saveCheckpoint(progress);
  }
  await context.reportProgress({ key: 'preflight', status: Status.succeeded });

  // 旧任务先写出可还原工作，随后处理只存在于分块上的状态。
  for (const stage of sourceStages) {
    const cursor = progress[stage];
    await context.reportProgress({
      key: stage,
      status: Status.running,
      current: cursor.processed,
      total: cursor.total
    });
    const apply = (row: SnapshotRow) => applySource({ stage, row }, execution);
    for (const record of [...failures.values()]) {
      if (record.stageKey !== stage) continue;
      const id = ObjectIdSchema.parse(record.data.id);
      const row = await getSnapshot(stage).findOne({ _id: new Types.ObjectId(id) });
      if (!row) throw new Error(errorMessage('frozenSourceMissing', id));
      await tryRecord({ run, key: stage, stage, row }, () => apply(row));
    }

    while (true) {
      await assertActive();
      const rows = await readSnapshotBatch(stage, cursor);
      const last = rows.at(-1);
      if (!last) break;
      for (const row of rows) await tryRecord({ run, key: stage, stage, row }, () => apply(row));

      await assertActive();
      await context.reportFailedRecords([...failures.values()]);
      cursor.processedThrough = String(last._id);
      cursor.processed += rows.length;
      await context.saveCheckpoint(progress);
      await context.reportProgress({
        key: stage,
        status: Status.running,
        current: cursor.processed,
        total: cursor.total
      });
    }
    await failIfUnresolved(run, stage);
    await context.reportFailedRecords([...failures.values()]);
    await context.reportProgress({
      key: stage,
      status: Status.succeeded,
      current: cursor.processed,
      total: cursor.total
    });
  }
};

/** 首次发布前重新扫描全部封存来源和待发布轮次，全部通过后才保存校验结果。 */
const verifyPreparedMigration = async (run: Run) => {
  const { context, progress, failures, assertActive } = run;
  const key = 'verifyPrepared';
  const total = progress.legacyTasks.total + progress.remainingData.total;
  if (!progress.verifiedResult) {
    await context.reportProgress({ key, status: Status.running, current: 0, total });
    // 校验失败后整阶段重扫，按当前记录重建错误明细，包含被移除的多余轮次。
    for (const [id, record] of failures) {
      if (record.stageKey === key) failures.delete(id);
    }

    const result = {
      ...emptyResult(),
      legacyTasks: progress.legacyTasks.total,
      candidateData: progress.remainingData.total
    };
    let checked = 0;
    let reportedFailures = failures.size;
    const reportFailures = async () => {
      if (failures.size === reportedFailures) return;
      await context.reportFailedRecords([...failures.values()]);
      reportedFailures = failures.size;
    };
    for (const stage of sourceStages) {
      const { endId, total: expected } = progress[stage];
      let processedThrough: string | null = null;
      let scanned = 0;
      while (true) {
        await assertActive();
        const rows = await readSnapshotBatch(stage, { endId, processedThrough });
        const last = rows.at(-1);
        if (!last) break;
        await verifyPreparedSourceBatch({ stage, rows }, (row, verify) =>
          tryRecord({ run, key, stage, row }, async () => {
            const kind = await verify();
            result[kind]++;
          })
        );

        await reportFailures();
        processedThrough = String(last._id);
        scanned += rows.length;
        checked += rows.length;
        if (scanned > expected) break;
        await context.reportProgress({ key, status: Status.running, current: checked, total });
      }
      if (scanned !== expected) {
        await context.fail({
          message: errorMessage('incompleteSnapshot', stage),
          failedRecords: [...failures.values()]
        });
      }
    }
    await failIfUnresolved(run, key);

    await verifyPreparedRounds(progress, async (_id, action) => {
      await assertActive();
      await tryRecord({ run, key, stage: 'round', row: { _id } }, async () => {
        await action();
        result.documents++;
      });
      await reportFailures();
    });
    await failIfUnresolved(run, key);
    await assertActive();
    await context.reportFailedRecords([...failures.values()]);
    // 发布后 Worker 可能立即推进目标状态，后续重试使用已核对的断点。
    progress.verifiedResult = result;
    await context.saveCheckpoint(progress);
  }
  await context.reportProgress({ key, status: Status.succeeded, current: total, total });
  return progress.verifiedResult;
};

const sealSnapshots = async ({ context, progress, assertActive }: Run) => {
  if (progress.sealed) return;
  await assertActive();
  await prepareSnapshotIndexes();
  const scans = [
    ['legacyTasks', progress.legacyTasks],
    ['indexStatus', progress.remainingData.indexStatus],
    ['rebuilding', progress.remainingData.rebuilding]
  ] as const;
  for (const [source, cursor] of scans) {
    while (true) {
      await assertActive();
      const last = await copySnapshotBatch({ source, checkpoint: cursor, assertActive });
      if (!last) break;
      await assertActive();
      cursor.copiedThrough = last;
      await context.saveCheckpoint(progress);
    }
  }
  for (const stage of sourceStages) {
    const { endId, total } = progress[stage];
    if ((await countSnapshot(stage, endId)) !== total) {
      await context.fail({
        message: errorMessage('incompleteSnapshot', stage)
      });
    }
  }
  await assertActive();
  progress.sealed = true;
  await context.saveCheckpoint(progress);
};

const failureKey = ({ stageKey, data }: SystemMigrationFailedRecord) =>
  `${stageKey}:${data.sourceStage}:${data.id}`;

const tryRecord = async (
  {
    run,
    key,
    stage,
    row
  }: {
    run: Run;
    key: (typeof stages)[number];
    stage: SourceStage | 'round';
    row: Pick<SnapshotRow, '_id'>;
  },
  action: () => Promise<void>
) => {
  const record = { stageKey: key, data: { sourceStage: stage, id: String(row._id) } };
  const id = failureKey({ ...record, reason: { message: '' } });
  try {
    await action();
    run.failures.delete(id);
  } catch (error) {
    if (!(error instanceof MigrationRecordError)) throw error;
    run.failures.set(id, { ...record, reason: { message: error.message } });
    if (run.failures.size >= maxFailureRecords) {
      await run.context.fail({
        message: errorMessage('tooManyFailedRecords'),
        failedRecords: [...run.failures.values()]
      });
    }
  }
};

const failIfUnresolved = async ({ context, failures }: Run, stageKey: (typeof stages)[number]) => {
  if ([...failures.values()].some((record) => record.stageKey === stageKey)) {
    await context.fail({
      message: errorMessage('unresolvedSourceRecords'),
      failedRecords: [...failures.values()]
    });
  }
};
