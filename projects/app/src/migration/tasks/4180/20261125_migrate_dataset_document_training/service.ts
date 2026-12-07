import { createHash } from 'node:crypto';
import { mongo } from 'mongoose';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  DatasetDataIndexStageEnum as Stage,
  DatasetDataIndexStatusEnum as Status,
  DatasetDataIndexTypeEnum as IndexType
} from '@fastgpt/global/core/dataset/data/constants';
import { Types, type ClientSession } from '@fastgpt/service/common/mongo';
import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';
import { isS3ObjectKey, removeS3TTL } from '@fastgpt/service/common/s3/utils';
import { S3Buckets } from '@fastgpt/service/common/s3/config/constants';
import { isAuthorizedDatasetFileS3Key } from '@fastgpt/service/common/s3/sources/dataset/key';
import { DatasetColCollectionName } from '@fastgpt/service/core/dataset/collection/schema';
import { DatasetDataCollectionName } from '@fastgpt/service/core/dataset/data/schema';
import { DatasetCollectionName } from '@fastgpt/service/core/dataset/schema';
import { trainingMigrationError as errorMessage } from './errors';
import { createMigrationBill, getCurrentBalance, getMigrationUsageId } from './billing';
import {
  getTaskError,
  insufficientPoints,
  LegacyDataRepairSchema,
  LegacyDataSchema,
  LegacyIndexContentSchema,
  LegacyTaskRepairSchema,
  LegacyTaskSchema,
  MigrationRecordError,
  MongoIdSchema,
  parseRecord,
  ScopeSchema,
  type LegacyData,
  type LegacyTask,
  type Scope
} from './records';
import {
  getMigrationDb,
  getSnapshot,
  getSnapshotMetadata,
  markLegacyTaskMigrated,
  ReceiptSchema,
  streamPreparedRounds,
  type Checkpoint,
  type PreparedRound,
  type Receipt,
  type Round,
  type SnapshotRow,
  type SourceStage
} from './snapshot';

// 固定 4.18.0 迁移写入的 QA 目标集合。
const DatasetQaTrainingCollectionName = 'dataset_qa_trainings';
const scopeProjection = { teamId: 1, datasetId: 1, collectionId: 1 };
const qaContentFields = ['tmbId', 'q', 'chunkIndex', 'dataMetadata'];

type Parent = { collection: mongo.Document; dataset: mongo.Document };
export type Execution = { migrationId: string; cutoverAt: Date; assertActive: () => Promise<void> };
type Source = { stage: SourceStage; row: SnapshotRow };
type SkippedReceipt = Exclude<Receipt, { targetId: Types.ObjectId }>;
type Work = {
  kind: 'qa' | 'data';
  targetId: Types.ObjectId;
  runnable: boolean;
  value: mongo.Document;
  unset?: string[];
  insert?: boolean;
  existingIndexes?: unknown;
};

type ParseWork = {
  kind: 'parse';
  targetId: Types.ObjectId;
  runnable: boolean;
  value: NonNullable<Round['parse']>;
};

/** 在准备训练数据前校验来源和文档归属。 */
export const preflightSource = async ({ stage, row }: Source) => {
  const scope = parseRecord(ScopeSchema, row.source);
  const parent = await readParent(scope);
  if (!parent) return;
  if (await findNewerParse({ source: { stage, row }, scope })) return;
  parseSource({ stage, row });
  assertDocumentWithoutRound(parent.collection);
};

/** 原子保存一条来源的训练数据、迁移回执与旧任务标记。 */
export const applySource = ({ stage, row }: Source, execution: Execution) =>
  mongoSessionRun(async (session) => {
    await execution.assertActive();
    const snapshot = getSnapshot(stage);
    const current = await snapshot.findOne({ _id: row._id }, { session });
    if (!current) throw new Error(errorMessage('frozenSourceDisappeared'));
    if (current.receipt) return;

    const source = { stage, row: current };
    const scope = parseRecord(ScopeSchema, current.source);
    const parent = await readParent(scope, session);
    let repaired: mongo.Document | undefined;
    const result = await (async (): Promise<Receipt> => {
      if (!parent) return { kind: 'deletedParent' };
      if (await findNewerParse({ source, scope }, session)) return { kind: 'duplicateParse' };
      repaired = getRepairedSource(source);
      const input = repaired ?? current.source;
      const planned =
        stage === 'legacyTasks'
          ? await planTask(
              { task: parseRecord(LegacyTaskSchema, input), cutoverAt: execution.cutoverAt },
              session
            )
          : await planRemainingData(
              { row: current, frozen: parseRecord(LegacyDataSchema, input) },
              session
            );
      if (!('runnable' in planned)) return planned;

      assertDocumentWithoutRound(parent.collection);
      const receipt = createWorkReceipt(planned);
      await execution.assertActive();
      if (planned.kind !== 'parse') await writeWork({ scope, work: planned }, session);
      await recordRound({ scope, work: planned }, session);
      return receipt;
    })();
    await execution.assertActive();
    const recorded = await snapshot.updateOne(
      { _id: row._id, receipt: { $exists: false } },
      {
        $set: { receipt: result, ...(repaired && { source: repaired }) },
        ...(repaired && { $unset: { repair: '' } })
      },
      { session }
    );
    if (recorded.matchedCount !== 1) throw new Error(errorMessage('receiptChanged'));
    if (stage === 'legacyTasks') {
      await markLegacyTaskMigrated({ id: row._id, migrationId: execution.migrationId }, session);
    }
  });

/** 批量回读准备完成的 QA 和分块，并逐条核对来源回执。 */
export const verifyPreparedSourceBatch = async (
  { stage, rows, checkpoint }: { stage: SourceStage; rows: SnapshotRow[]; checkpoint: Checkpoint },
  report: (row: SnapshotRow, verify: () => Promise<Receipt['kind']>) => Promise<void>
) => {
  const sources = rows.map((row) => ({
    row,
    scope: ScopeSchema.safeParse(row.source),
    receipt: ReceiptSchema.safeParse(row.receipt)
  }));
  const published = new Map<string, Round>();
  if (checkpoint.verification) {
    const ids = sources.flatMap(({ scope }) =>
      scope.success ? [`round:${scope.data.collectionId}`] : []
    );
    const rounds = await getSnapshotMetadata<Round>()
      .find({ _id: { $in: ids }, published: true }, { projection: scopeProjection })
      .toArray();
    for (const round of rounds) published.set(round._id, round);
  }
  const wasPublished = (scope: Scope) => {
    const round = published.get(`round:${scope.collectionId}`);
    return round && matchesScope(scope, round);
  };

  const qaTargets = {
    ids: Array<Types.ObjectId>(),
    fields: new Set(['status', ...qaContentFields])
  };
  const dataTargets = { ids: Array<Types.ObjectId>(), fields: new Set(['indexError']) };
  const indexedIds: Types.ObjectId[] = [];
  for (const { row, scope, receipt } of sources) {
    if (!scope.success || !receipt.success || wasPublished(scope.data)) continue;
    const work = receipt.data;
    if (work.kind === 'qa' || work.kind === 'data') {
      const targets = work.kind === 'qa' ? qaTargets : dataTargets;
      targets.ids.push(work.targetId);
      for (const field of work.fields) targets.fields.add(field);
    } else if (work.kind === 'indexed') {
      const id = MongoIdSchema.safeParse(stage === 'legacyTasks' ? row.source.dataId : row._id);
      if (id.success) indexedIds.push(id.data);
    }
  }

  const readTargets = async (
    collection: string,
    { ids, fields }: { ids: Types.ObjectId[]; fields: Iterable<string> }
  ) => {
    if (ids.length === 0) return new Map<string, mongo.Document>();
    const projection = {
      ...scopeProjection,
      ...Object.fromEntries(Array.from(fields, (field) => [field, 1]))
    };
    const targets = await getMigrationDb()
      .collection(collection)
      .find({ _id: { $in: ids } }, { projection })
      .toArray();
    return new Map(targets.map((target) => [String(target._id), target]));
  };
  const [qa, data, indexed] = await Promise.all([
    readTargets(DatasetQaTrainingCollectionName, qaTargets),
    readTargets(DatasetDataCollectionName, dataTargets),
    readTargets(DatasetDataCollectionName, {
      ids: indexedIds,
      fields: ['indexStatus', 'rebuilding', 'indexes']
    })
  ]);

  for (const { row, scope, receipt } of sources) {
    await report(row, async () => {
      if (!receipt.success) throw new MigrationRecordError(errorMessage('preparedReceiptInvalid'));
      const owner = scope.success ? scope.data : parseRecord(ScopeSchema, row.source);
      if (!sameMongoId(row._id, row.source._id)) {
        throw new MigrationRecordError(errorMessage('invalidSourceId'));
      }
      // 已经发布的工作可由 Worker 消费，仍参加来源覆盖和轮次归属核对。
      if (!wasPublished(owner)) {
        await verifyPreparedSource({
          source: { stage, row },
          scope: owner,
          receipt: receipt.data,
          qa,
          data,
          indexed,
          checkpoint
        });
      }
      return receipt.data.kind;
    });
  }
};

/** 核对准备好的轮次集合与逐条验证过的工作回执，并确认文档仍可发布。 */
export const verifyPreparedRounds = async (
  checkpoint: Checkpoint,
  report: (id: Types.ObjectId, action: () => Promise<void>) => Promise<void>
) => {
  const hash = createHash('sha256');
  for await (const prepared of streamPreparedRounds(checkpoint)) {
    await report(prepared._id, async () => {
      const round = getPreparedRound(prepared, checkpoint);
      if (!round.published) {
        const parent = await readParent(round);
        if (!parent) throw new MigrationRecordError(errorMessage('roundMissing'));
        assertDocumentWithoutRound(parent.collection);
      }
      hash.update(digestRound(round));
    });
  }
  return hash.digest('hex');
};

/** 发布和全量核对都以封存回执推导的文档、状态和完整解析对象为准。 */
const getPreparedRound = (
  { _id, minScope, maxScope, runnable, parse, round, roundCount }: PreparedRound,
  checkpoint: Checkpoint
) => {
  const mismatch = () => new MigrationRecordError(errorMessage('preparedRoundMismatch'));
  if (!minScope || !maxScope || !round || roundCount !== 1) throw mismatch();
  const scope = parseRecord(ScopeSchema, { ...minScope, collectionId: _id });
  if (
    !sameMongoId(scope.teamId, maxScope.teamId) ||
    !sameMongoId(scope.datasetId, maxScope.datasetId) ||
    round._id !== `round:${_id}` ||
    !matchesScope(scope, round) ||
    (round.published !== undefined && typeof round.published !== 'boolean') ||
    (round.published && !checkpoint.verification) ||
    round.runnable !== runnable
  ) {
    throw mismatch();
  }

  const actualParse: unknown = round.parse;
  if (parse ? !matchesParseReceipt(actualParse, parse) : actualParse !== undefined)
    throw mismatch();
  return round;
};

const verifyPreparedSource = async ({
  source,
  scope,
  receipt,
  qa,
  data,
  indexed,
  checkpoint
}: {
  source: Source;
  scope: Scope;
  receipt: Receipt;
  qa: Map<string, mongo.Document>;
  data: Map<string, mongo.Document>;
  indexed: Map<string, mongo.Document>;
  checkpoint: Checkpoint;
}) => {
  const { stage, row } = source;
  if (!('targetId' in receipt)) {
    if (!(await verifySkippedSource({ source, scope, kind: receipt.kind, indexed, checkpoint }))) {
      throw new MigrationRecordError(errorMessage('preparedSkipUnverified', receipt.kind));
    }
    return;
  }

  const task = stage === 'legacyTasks' ? parseRecord(LegacyTaskSchema, row.source) : undefined;
  const { targetId, fields, digest } = receipt;
  const mismatch = () =>
    new MigrationRecordError(errorMessage('preparedTargetMismatch', String(targetId)));
  if (receipt.kind === 'parse') {
    if (
      task?.mode !== 'parse' ||
      !targetId.equals(scope.collectionId) ||
      (await findNewerParse({ source, scope, endId: checkpoint.legacyTasks.endId }))
    ) {
      throw mismatch();
    }
    const expected = getParseWork(task);
    if (receipt.runnable !== expected.runnable || !matchesParseReceipt(expected.value, receipt)) {
      throw mismatch();
    }
    return;
  }

  const target = (receipt.kind === 'qa' ? qa : data).get(String(targetId));
  if (!target || !matchesScope(scope, target) || digestFields(target, fields) !== digest)
    throw mismatch();
  if (receipt.kind === 'qa') {
    if (
      task?.mode !== 'qa' ||
      !targetId.equals(row._id) ||
      receipt.runnable !== (target.status === 'active')
    ) {
      throw mismatch();
    }
    if (digestFields(target, qaContentFields) !== digestFields(getQaContent(task), qaContentFields))
      throw mismatch();
    return;
  }

  if (
    task?.mode === 'qa' ||
    task?.mode === 'parse' ||
    !targetId.equals(task?.dataId ?? row._id) ||
    receipt.runnable !== (target.indexError !== true)
  ) {
    throw mismatch();
  }
};

const verifySkippedSource = async ({
  source,
  scope,
  kind,
  indexed,
  checkpoint
}: {
  source: Source;
  scope: Scope;
  kind: SkippedReceipt['kind'];
  indexed: Map<string, mongo.Document>;
  checkpoint: Checkpoint;
}) => {
  if (kind === 'deletedParent') return !(await readParent(scope));
  if (kind === 'duplicateParse') {
    const winner = await findNewerParse({ source, scope, endId: checkpoint.legacyTasks.endId });
    return (
      winner?.receipt?.kind === 'parse' && sameMongoId(scope.collectionId, winner.receipt.targetId)
    );
  }

  const { stage, row } = source;
  const task = stage === 'legacyTasks' ? parseRecord(LegacyTaskSchema, row.source) : undefined;
  const dataId = task ? task.dataId : row._id;
  if (!dataId || task?.mode === 'parse' || task?.mode === 'qa') return false;
  const legacyResult = () =>
    findLegacyDataReceipt({ dataId, scope, endId: checkpoint.legacyTasks.endId });
  const remainingResult = (filter: mongo.Filter<SnapshotRow>) => {
    const { endId } = checkpoint.remainingData;
    if (!endId || String(dataId) > endId) return;
    return getSnapshot('remainingData').findOne(
      { _id: dataId, ...sourceScopeFilter(scope), ...filter },
      { projection: { _id: 1 } }
    );
  };
  if (kind === 'coveredData') return !!(await legacyResult());
  if (kind === 'indexed') {
    const target = indexed.get(String(dataId));
    if (
      (task && task.mode !== 'index') ||
      !target ||
      !matchesScope(scope, target) ||
      !hasFormalIndexes(target)
    ) {
      return false;
    }
    if (hasCompletedIndexStatus(parseRecord(LegacyDataSchema, target), stage)) return true;
    // 已完成分块后来被同一迁移接管时，承接回执也必须属于此次封存范围。
    return !!(
      (await legacyResult()) ||
      (await remainingResult({ 'receipt.kind': 'data', 'receipt.targetId': dataId }))
    );
  }

  return (
    !!task &&
    !!(await remainingResult({
      $or: [
        { 'receipt.kind': 'data', 'receipt.targetId': dataId },
        { 'receipt.kind': { $in: ['coveredData', 'indexed'] } }
      ]
    }))
  );
};

const parseSource = (source: Source) => {
  const input = getRepairedSource(source) ?? source.row.source;
  return source.stage === 'legacyTasks'
    ? parseRecord(LegacyTaskSchema, input)
    : parseRecord(LegacyDataSchema, input);
};

/** 只读取未提交记录上的修复，业务写入和修复后的快照在同一个事务提交。 */
const getRepairedSource = ({ stage, row }: Source) => {
  if (row.receipt || row.repair === undefined) return;
  const repair =
    stage === 'legacyTasks'
      ? parseRecord(LegacyTaskRepairSchema, row.repair)
      : parseRecord(LegacyDataRepairSchema, row.repair);
  return { ...row.source, ...repair };
};

const readParent = async (scope: Scope, session?: ClientSession): Promise<Parent | undefined> => {
  const db = getMigrationDb();
  const collection = await db
    .collection(DatasetColCollectionName)
    .findOne({ _id: scope.collectionId }, { session });
  if (
    collection &&
    (!sameMongoId(scope.teamId, collection.teamId) ||
      !sameMongoId(scope.datasetId, collection.datasetId))
  ) {
    throw new MigrationRecordError(errorMessage('documentScopeMismatch'));
  }
  const dataset = await db
    .collection(DatasetCollectionName)
    .findOne({ _id: scope.datasetId }, { session });
  if (dataset && !sameMongoId(scope.teamId, dataset.teamId)) {
    throw new MigrationRecordError(errorMessage('datasetTeamMismatch'));
  }
  if (!dataset || (dataset.deleteTime !== null && dataset.deleteTime !== undefined) || !collection)
    return;
  if (dataset.type === DatasetTypeEnum.folder)
    throw new MigrationRecordError(errorMessage('folderCannotTrain'));
  return { collection, dataset };
};

const sameMongoId = (expected: Types.ObjectId, value: unknown) =>
  value instanceof Types.ObjectId && expected.equals(value);

const matchesScope = (scope: Scope, value: mongo.Document) =>
  sameMongoId(scope.teamId, value.teamId) &&
  sameMongoId(scope.datasetId, value.datasetId) &&
  sameMongoId(scope.collectionId, value.collectionId);

const sourceScopeFilter = ({ teamId, datasetId, collectionId }: Scope) => ({
  'source.teamId': teamId,
  'source.datasetId': datasetId,
  'source.collectionId': collectionId
});

/** 一条分块回执只有在同归属且目标一致时才能证明它承接了来源。 */
const findLegacyDataReceipt = (
  { dataId, scope, endId }: { dataId: Types.ObjectId; scope: Scope; endId?: string | null },
  session?: ClientSession
) => {
  if (endId === null) return;
  return getSnapshot('legacyTasks').findOne(
    {
      ...sourceScopeFilter(scope),
      ...(endId && { _id: { $lte: new Types.ObjectId(endId) } }),
      'source.dataId': dataId,
      'receipt.kind': 'data',
      'receipt.targetId': dataId
    },
    { projection: { _id: 1 }, session }
  );
};

const assertDocumentWithoutRound = (collection: mongo.Document) => {
  if (collection.training !== null && collection.training !== undefined) {
    throw new MigrationRecordError(errorMessage('documentRoundConflict'));
  }
};

const readScopedData = async (
  { id, scope }: { id: Types.ObjectId; scope: Scope },
  session?: ClientSession
) => {
  const data = await getMigrationDb()
    .collection(DatasetDataCollectionName)
    .findOne({ _id: id }, { session });
  if (data && !matchesScope(scope, data)) {
    throw new MigrationRecordError(errorMessage('dataScopeMismatch'));
  }
  return data;
};

/** 先按冻结的归属选出唯一解析源，再校验获选任务的内容。 */
const findNewerParse = async (
  { source: { stage, row }, scope, endId }: { source: Source; scope: Scope; endId?: string | null },
  session?: ClientSession
) => {
  if (stage !== 'legacyTasks' || row.source.mode !== 'parse') return;
  return getSnapshot('legacyTasks').findOne(
    {
      ...sourceScopeFilter(scope),
      'source.mode': 'parse',
      _id: { $gt: row._id, ...(endId && { $lte: new Types.ObjectId(endId) }) }
    },
    { sort: { _id: -1 }, projection: { _id: 1, receipt: 1 }, session }
  );
};

const getQaContent = (task: LegacyTask) => ({
  tmbId: task.tmbId,
  q: task.q,
  chunkIndex: task.chunkIndex ?? 0,
  ...(task.dataMetadata && { dataMetadata: task.dataMetadata })
});

const getParseWork = (task: LegacyTask): ParseWork => {
  const errorMsg = getTaskError(task);
  return {
    kind: 'parse',
    targetId: task.collectionId,
    runnable: !errorMsg,
    value: { status: errorMsg ? 'error' : 'active', ...(errorMsg && { errorMsg }) }
  };
};

const planTask = async (
  { task, cutoverAt }: { task: LegacyTask; cutoverAt: Date },
  session: ClientSession
): Promise<SkippedReceipt | Work | ParseWork> => {
  const scope = ScopeSchema.parse(task);
  if (task.mode === 'parse') return getParseWork(task);
  if (task.mode === 'qa') {
    if (!task.q?.trim()) throw new MigrationRecordError(errorMessage('qaTextEmpty'));
    const errorMsg = getTaskError(task);
    return {
      kind: 'qa',
      targetId: task._id,
      runnable: !errorMsg,
      insert: true,
      value: {
        ...scope,
        ...getQaContent(task),
        status: errorMsg ? 'error' : 'active',
        ...(errorMsg && { errorMsg }),
        createTime: cutoverAt,
        updateTime: cutoverAt
      }
    };
  }

  if (!task.dataId) {
    if (task.mode === 'chunk' || isEnhancement(task.mode))
      return firstIndexWork({ task, cutoverAt });
    throw new MigrationRecordError(errorMessage('indexDataIdMissing'));
  }

  const data = await readScopedData({ id: task.dataId, scope }, session);
  if (!data) throw new MigrationRecordError(errorMessage('indexDataMissing'));
  // 分块状态可能由前一条迁移写入，先查回执，避免后续旧任务覆盖。
  if (await findLegacyDataReceipt({ dataId: task.dataId, scope }, session)) {
    return { kind: 'coveredData' };
  }

  const legacy = parseRecord(LegacyDataSchema, data);
  const rebuildStage = getRebuildStage(legacy);
  if (rebuildStage) {
    if (
      await getSnapshot('remainingData').findOne(
        { _id: task.dataId },
        { session, projection: { _id: 1 } }
      )
    )
      return { kind: 'rebuildSource' };
    if (!hasFormalIndexes(data))
      throw new MigrationRecordError(errorMessage('rebuildIndexesMissing'));
    return rebuildWork({
      data: legacy,
      stage: rebuildStage,
      evidence: task,
      indexes: data.indexes
    });
  }

  if (legacy.indexStatus === Status.indexing || legacy.indexStatus === Status.error) {
    if (isRebuildTask(task))
      throw new MigrationRecordError(errorMessage('rebuildTargetNeverIndexed'));
    return firstIndexWork({ task, data, cutoverAt });
  }
  if (!hasCompletedIndexStatus(legacy, 'legacyTasks') || !hasFormalIndexes(data))
    throw new MigrationRecordError(errorMessage('indexStateUnknown'));
  if (task.mode === 'index') return { kind: 'indexed' };

  // 旧增强任务可直接转入 rebuildIndex，已存在的正式索引不会取消这项重建任务。
  return rebuildWork({
    data: legacy,
    stage: Stage.rebuildIndexPending,
    evidence: task,
    indexes: data.indexes
  });
};

const planRemainingData = async (
  { row, frozen }: { row: SnapshotRow; frozen: LegacyData },
  session: ClientSession
): Promise<SkippedReceipt | Work> => {
  const scope = ScopeSchema.parse(frozen);
  const data = await readScopedData({ id: frozen._id, scope }, session);
  if (!data) throw new MigrationRecordError(errorMessage('frozenDataMissing'));
  if (await findLegacyDataReceipt({ dataId: frozen._id, scope }, session)) {
    return { kind: 'coveredData' };
  }
  const legacy = parseRecord(LegacyDataSchema, {
    ...data,
    ...(row.repair !== undefined && { indexErrorMsg: frozen.indexErrorMsg })
  });
  const stage = getRebuildStage(legacy);
  if (stage) {
    if (!hasFormalIndexes(data))
      throw new MigrationRecordError(errorMessage('rebuildIndexesMissing'));
    const related = await getSnapshot('legacyTasks').findOne(
      {
        'source.dataId': frozen._id,
        ...sourceScopeFilter(scope),
        'receipt.kind': 'rebuildSource'
      },
      { sort: { _id: -1 }, session }
    );
    const evidence = related ? parseRecord(LegacyTaskSchema, related.source) : undefined;
    return rebuildWork({ data: legacy, stage, evidence, indexes: data.indexes });
  }
  if (hasCompletedIndexStatus(legacy, 'remainingData') && hasFormalIndexes(data)) {
    return { kind: 'indexed' };
  }
  if (legacy.indexStatus !== Status.indexing) {
    throw new MigrationRecordError(errorMessage('unrecognizedDataStatus'));
  }
  if (!hasIndexInput(data)) throw new MigrationRecordError(errorMessage('legacyDataInputMissing'));
  return {
    kind: 'data',
    targetId: frozen._id,
    runnable: false,
    existingIndexes: data.indexes,
    value: {
      indexStatus: Stage.index,
      indexError: true,
      indexErrorMsg: legacy.indexErrorMsg?.trim()
        ? legacy.indexErrorMsg
        : errorMessage('legacyIndexTaskMissing')
    }
  };
};

const firstIndexWork = ({
  task,
  data,
  cutoverAt
}: {
  task: LegacyTask;
  data?: mongo.Document;
  cutoverAt: Date;
}): Work => {
  const content = parseRecord(LegacyIndexContentSchema, data ?? {});
  const q = task.q ?? content.q ?? '';
  const a = task.a ?? content.a ?? undefined;
  const imageId = task.imageId ?? content.imageId;
  if (!hasIndexInput({ q, a, imageId }))
    throw new MigrationRecordError(errorMessage('legacyTaskInputMissing'));
  if (isS3ObjectKey(imageId, 'dataset')) {
    if (!isAuthorizedDatasetFileS3Key({ key: imageId, datasetId: String(task.datasetId) })) {
      throw new MigrationRecordError(errorMessage('legacyImageScopeMismatch'));
    }
    if (!data && !S3Buckets.private)
      throw new MigrationRecordError(errorMessage('privateStorageRequired'));
  }
  const errorMsg = getTaskError(task);
  const targetId = task.dataId ?? task._id;
  const indexes = task.indexes?.length ? task.indexes : (content.indexes ?? []);
  const draftIndexes = indexes
    .filter(
      (index) =>
        index.text !== '' &&
        index.type !== IndexType.default &&
        index.type !== IndexType.imageEmbedding
    )
    .map(({ text, type }) => ({ text, type: type ?? IndexType.custom }));
  return {
    kind: 'data',
    targetId,
    runnable: !errorMsg,
    insert: !data,
    existingIndexes: data?.indexes,
    value: {
      ...(!data && {
        ...ScopeSchema.parse(task),
        tmbId: task.tmbId,
        chunkIndex: task.chunkIndex ?? 0,
        ...(task.dataMetadata && { metadata: task.dataMetadata }),
        indexes: [],
        updateTime: cutoverAt
      }),
      q,
      ...(a !== undefined && { a }),
      ...(imageId && { imageId }),
      ...(task.imageDescMap && { imageDescMap: task.imageDescMap }),
      draftIndexes,
      ...(task.indexSize !== undefined && { trainingIndexSize: task.indexSize }),
      indexStatus: isEnhancement(task.mode) ? task.mode : Stage.index,
      ...(errorMsg && { indexError: true, indexErrorMsg: errorMsg })
    },
    ...(!errorMsg && { unset: ['indexError', 'indexErrorMsg'] })
  };
};

const getRebuildStage = ({ indexStatus, rebuilding }: LegacyData) => {
  switch (indexStatus) {
    case Status.rebuildSynonymPending:
    case Status.rebuildSynonymRunning:
    case Status.rebuildSynonymFailed:
      return Stage.rebuildSynonymPending;
    case Status.rebuildIndexPending:
    case Status.rebuildIndexRunning:
    case Status.rebuildIndexFailed:
    case 'waitingRebuild':
    case 'rebuilding':
    case 'rebuildError':
      return Stage.rebuildIndexPending;
    default:
      return rebuilding &&
        (indexStatus === null || indexStatus === undefined || indexStatus === Status.indexed)
        ? Stage.rebuildIndexPending
        : undefined;
  }
};

const rebuildWork = ({
  data,
  stage,
  evidence,
  indexes
}: {
  data: LegacyData;
  stage: Stage;
  evidence?: LegacyTask;
  indexes: unknown;
}): Work => {
  const failed =
    data.indexStatus === Status.rebuildIndexFailed ||
    data.indexStatus === Status.rebuildSynonymFailed ||
    data.indexStatus === 'rebuildError';
  const doHistoricalRebuild = ![
    Status.rebuildIndexPending,
    Status.rebuildIndexRunning,
    Status.rebuildSynonymPending,
    Status.rebuildSynonymRunning
  ].some((status) => status === data.indexStatus);
  const errorMsg = (() => {
    if (failed) {
      const message = data.indexErrorMsg?.trim() ? data.indexErrorMsg : evidence?.errorMsg;
      if (!message?.trim()) throw new MigrationRecordError(errorMessage('rebuildErrorMissing'));
      return message === insufficientPoints ? undefined : message;
    }
    return evidence && doHistoricalRebuild ? getTaskError(evidence) : undefined;
  })();
  const isGenericState =
    !data.indexStatus ||
    ['indexed', 'waitingRebuild', 'rebuilding', 'rebuildError'].includes(data.indexStatus);
  const useHistoricalSynonym =
    isGenericState &&
    evidence &&
    (evidence.mode === 'rebuildSynonym' ||
      (isRebuildTask(evidence) && Boolean(evidence.synonymVersion)));
  const synonymVersion =
    data.synonymRebuildingVersion ?? (useHistoricalSynonym ? evidence?.synonymVersion : undefined);
  return {
    kind: 'data',
    targetId: data._id,
    runnable: !errorMsg,
    existingIndexes: indexes,
    value: {
      indexStatus: useHistoricalSynonym ? Stage.rebuildSynonymPending : stage,
      ...(synonymVersion && { synonymRebuildingVersion: synonymVersion }),
      ...(errorMsg && { indexError: true, indexErrorMsg: errorMsg })
    },
    unset: ['rebuilding', ...(!errorMsg ? ['indexError', 'indexErrorMsg'] : [])]
  };
};

const isEnhancement = (mode: LegacyTask['mode']) =>
  mode === 'imageParse' || mode === 'image' || mode === 'auto';
const isRebuildTask = (task: LegacyTask) =>
  task.mode === 'rebuild' || task.mode === 'rebuildIndex' || task.mode === 'rebuildSynonym';
const hasIndexInput = (data: mongo.Document) =>
  (typeof data.q === 'string' && Boolean(data.q.trim())) ||
  (typeof data.a === 'string' && Boolean(data.a.trim())) ||
  (typeof data.imageId === 'string' && Boolean(data.imageId));
const hasFormalIndexes = (data: mongo.Document | null) =>
  data !== null &&
  Array.isArray(data.indexes) &&
  data.indexes.length > 0 &&
  data.indexes.every((index) => typeof index?.dataId === 'string' && Boolean(index.dataId.trim()));

const hasCompletedIndexStatus = ({ indexStatus, rebuilding }: LegacyData, stage: SourceStage) =>
  !rebuilding &&
  (indexStatus === undefined ||
    indexStatus === Status.indexed ||
    (stage === 'remainingData' && indexStatus === null));

/** 记录写前预期值，BSON 摘要区分字段缺失、null 和有效空值。 */
const createWorkReceipt = (
  work: Work | ParseWork
): Extract<Receipt, { targetId: Types.ObjectId }> => {
  const { kind, targetId, runnable } = work;
  const fields = new Set(Object.keys(work.value));
  const value: mongo.Document = { ...work.value };
  if ('unset' in work) work.unset?.forEach((field) => fields.add(field));
  if (kind === 'qa' || kind === 'parse') fields.add('errorMsg');
  if (kind === 'data' && !work.insert) {
    fields.add('indexes');
    if (work.existingIndexes !== undefined) value.indexes = work.existingIndexes;
  }
  const sortedFields = [...fields].sort();
  return {
    kind,
    targetId,
    runnable,
    fields: sortedFields,
    digest: digestFields(value, sortedFields)
  };
};

const digestFields = (value: object, fields: string[]) =>
  createHash('sha256')
    .update(
      mongo.BSON.serialize({
        fields: fields.map((field) => {
          const entry = Object.getOwnPropertyDescriptor(value, field);
          return [field, entry !== undefined, entry?.value];
        })
      })
    )
    .digest('hex');

const matchesParseReceipt = (
  value: unknown,
  { fields, digest }: { fields: string[]; digest: string }
) =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  digestFields(value, [...new Set([...fields, ...Object.keys(value)])].sort()) === digest;

const digestRound = (round: Round) =>
  digestFields(round, ['_id', 'teamId', 'datasetId', 'collectionId', 'runnable', 'parse']);

const verifyNewTarget = async (work: Work, session: ClientSession) => {
  const name = work.kind === 'qa' ? DatasetQaTrainingCollectionName : DatasetDataCollectionName;
  if (
    await getMigrationDb()
      .collection(name)
      .findOne({ _id: work.targetId }, { session, projection: { _id: 1 } })
  ) {
    throw new MigrationRecordError(errorMessage('targetIdConflict'));
  }
};

/** 暂存解析工作和各文档的可执行状态，所有来源处理完成以后才发布。 */
const recordRound = async (
  { scope, work }: { scope: Scope; work: Work | ParseWork },
  session: ClientSession
) => {
  const { runnable } = work;
  await getSnapshotMetadata<Round>().updateOne(
    { _id: 'round:' + scope.collectionId },
    {
      $setOnInsert: { ...scope, ...(!runnable && { runnable: false }) },
      $set: {
        ...(runnable && { runnable: true }),
        ...(work.kind === 'parse' && { parse: work.value })
      }
    },
    { session, upsert: true }
  );
};

const writeWork = async ({ work, scope }: { work: Work; scope: Scope }, session: ClientSession) => {
  const target = getMigrationDb().collection(
    work.kind === 'qa' ? DatasetQaTrainingCollectionName : DatasetDataCollectionName
  );
  if (work.insert) {
    await verifyNewTarget(work, session);
    await target.insertOne({ _id: work.targetId, ...work.value }, { session });
    if (work.kind === 'data' && isS3ObjectKey(work.value.imageId, 'dataset')) {
      await removeS3TTL({ key: work.value.imageId, bucketName: 'private', session });
    }
    return;
  }
  const updated = await target.updateOne(
    { _id: work.targetId, ...scope },
    {
      $set: work.value,
      ...(work.unset?.length && { $unset: Object.fromEntries(work.unset.map((key) => [key, ''])) })
    },
    { session }
  );
  if (updated.matchedCount !== 1) {
    throw new MigrationRecordError(errorMessage('dataChangedBeforeCommit'));
  }
};

/** 发布标记与账单、训练状态同事务保存，Worker 可以在事务提交后立即领取。 */
const publishRound = ({ round, paid }: { round: Round; paid: boolean }, execution: Execution) =>
  mongoSessionRun(async (session) => {
    await execution.assertActive();
    const rounds = getSnapshotMetadata<Round>();
    const current = await rounds.findOne({ _id: round._id }, { session });
    if (!current) throw new MigrationRecordError(errorMessage('roundMissing'));
    // 发布事务复核同一个轮次及其完整解析对象，避免使用游标读取后的变更。
    if (
      digestRound(current) !== digestRound(round) ||
      (current.published !== undefined && typeof current.published !== 'boolean')
    ) {
      throw new MigrationRecordError(errorMessage('preparedRoundMismatch'));
    }
    if (current.published) return;

    const scope = parseRecord(ScopeSchema, round);
    const parent = await readParent(scope, session);
    if (!parent) throw new MigrationRecordError(errorMessage('roundMissing'));
    assertDocumentWithoutRound(parent.collection);
    const usageId = getMigrationUsageId(execution.migrationId, scope.collectionId);
    const pause = round.runnable && !paid;
    await createMigrationBill({ ...parent, scope, usageId, time: execution.cutoverAt }, session);
    const updated = await getMigrationDb()
      .collection(DatasetColCollectionName)
      .updateOne(
        {
          _id: scope.collectionId,
          teamId: scope.teamId,
          datasetId: scope.datasetId,
          training: null
        },
        {
          $set: {
            training: {
              status: pause ? 'paused_unpaid' : 'active',
              ...(pause && { pausedAt: execution.cutoverAt }),
              ...(round.parse && { parse: round.parse }),
              usageId: String(usageId),
              revision: 1
            }
          }
        },
        { session }
      );
    if (updated.matchedCount !== 1) {
      throw new MigrationRecordError(errorMessage('documentRoundConflict'));
    }
    await execution.assertActive();
    const marked = await rounds.updateOne(
      { _id: round._id },
      { $set: { published: true } },
      { session }
    );
    if (marked.matchedCount !== 1) throw new MigrationRecordError(errorMessage('roundMissing'));
  });

/** 只从封存回执推导待发布轮次，每个团队查询一次当前余额。 */
export const publishRounds = async (
  { checkpoint, execution }: { checkpoint: Checkpoint; execution: Execution },
  report: (id: Types.ObjectId, action: () => Promise<void>) => Promise<void>
) => {
  let checkedTeam: string | undefined;
  let paid = true;
  let count = 0;
  for await (const prepared of streamPreparedRounds(checkpoint)) {
    await execution.assertActive();
    await report(prepared._id, async () => {
      const round = getPreparedRound(prepared, checkpoint);
      if (!round.published) {
        const teamId = String(round.teamId);
        if (round.runnable && checkedTeam !== teamId) {
          paid = await getCurrentBalance(round.teamId);
          checkedTeam = teamId;
        }
        await publishRound({ round, paid }, execution);
      }
      count++;
    });
  }
  return count;
};
