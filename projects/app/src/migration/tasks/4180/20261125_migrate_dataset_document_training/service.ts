import { createHash } from 'node:crypto';
import { mongo } from 'mongoose';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  DatasetDataIndexStageEnum as Stage,
  DatasetDataIndexStatusEnum as Status,
  DatasetDataIndexTypeEnum as IndexType
} from '@fastgpt/global/core/dataset/data/constants';
import type { DatasetCollectionSchemaType } from '@fastgpt/global/core/dataset/type';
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
  roundFilter,
  streamPreparedRounds,
  type Checkpoint,
  type Receipt,
  type SnapshotRow,
  type SourceStage
} from './snapshot';

// 固定 4.18.0 迁移写入的 QA 目标集合。
const DatasetQaTrainingCollectionName = 'dataset_qa_trainings';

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
  value: NonNullable<NonNullable<DatasetCollectionSchemaType['training']>['parse']>;
};
type Round = Scope & {
  _id: string;
  runnable: boolean;
  parse?: ParseWork['value'];
  published?: boolean;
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
  { stage, rows }: { stage: SourceStage; rows: SnapshotRow[] },
  report: (row: SnapshotRow, verify: () => Promise<Receipt['kind']>) => Promise<void>
) => {
  const sources = rows.map((row) => ({ row, receipt: ReceiptSchema.safeParse(row.receipt) }));
  const qaIds: Types.ObjectId[] = [];
  const dataIds: Types.ObjectId[] = [];
  for (const { row, receipt } of sources) {
    if (!receipt.success) continue;
    if (receipt.data.kind === 'qa') qaIds.push(receipt.data.targetId);
    if (receipt.data.kind === 'data') dataIds.push(receipt.data.targetId);
    if (receipt.data.kind === 'indexed') {
      const id = MongoIdSchema.safeParse(stage === 'legacyTasks' ? row.source?.dataId : row._id);
      if (id.success) dataIds.push(id.data);
    }
  }

  const readTargets = async (collection: string, ids: Types.ObjectId[]) => {
    if (ids.length === 0) return new Map<string, mongo.Document>();
    const targets = await getMigrationDb()
      .collection(collection)
      .find({ _id: { $in: ids } })
      .toArray();
    return new Map(targets.map((target) => [String(target._id), target]));
  };
  const [qa, data] = await Promise.all([
    readTargets(DatasetQaTrainingCollectionName, qaIds),
    readTargets(DatasetDataCollectionName, dataIds)
  ]);

  for (const { row, receipt } of sources) {
    await report(row, async () => {
      if (!receipt.success) throw new MigrationRecordError(errorMessage('preparedReceiptInvalid'));
      await verifyPreparedSource({ source: { stage, row }, receipt: receipt.data, qa, data });
      return receipt.data.kind;
    });
  }
};

/** 核对准备好的轮次集合与逐条验证过的工作回执，并确认文档仍可发布。 */
export const verifyPreparedRounds = async (
  checkpoint: Checkpoint,
  report: (id: Types.ObjectId, action: () => Promise<void>) => Promise<void>
) => {
  for await (const {
    _id,
    minScope,
    maxScope,
    runnable,
    parse,
    round,
    roundCount
  } of streamPreparedRounds(checkpoint)) {
    await report(_id, async () => {
      if (!minScope || !maxScope || !round || roundCount !== 1) {
        throw new MigrationRecordError(errorMessage('preparedRoundMismatch'));
      }
      const scope = parseRecord(ScopeSchema, { ...minScope, collectionId: _id });
      if (
        !sameMongoId(scope.teamId, maxScope.teamId) ||
        !sameMongoId(scope.datasetId, maxScope.datasetId) ||
        round._id !== `round:${_id}` ||
        !matchesScope(scope, round) ||
        (round.published !== undefined && round.published !== false) ||
        round.runnable !== runnable
      ) {
        throw new MigrationRecordError(errorMessage('preparedRoundMismatch'));
      }

      const actualParse: unknown = round.parse;
      if (parse) {
        if (
          typeof actualParse !== 'object' ||
          actualParse === null ||
          Array.isArray(actualParse) ||
          digestFields(actualParse, parse.fields) !== parse.digest
        ) {
          throw new MigrationRecordError(errorMessage('preparedRoundMismatch'));
        }
      } else if (actualParse !== undefined) {
        throw new MigrationRecordError(errorMessage('preparedRoundMismatch'));
      }

      const parent = await readParent(scope);
      if (!parent) throw new MigrationRecordError(errorMessage('roundMissing'));
      assertDocumentWithoutRound(parent.collection);
    });
  }
};

const verifyPreparedSource = async ({
  source,
  receipt,
  qa,
  data
}: {
  source: Source;
  receipt: Receipt;
  qa: Map<string, mongo.Document>;
  data: Map<string, mongo.Document>;
}) => {
  const { stage, row } = source;
  const scope = parseRecord(ScopeSchema, row.source);
  if (!sameMongoId(row._id, row.source._id))
    throw new MigrationRecordError(errorMessage('invalidSourceId'));

  if (!('targetId' in receipt)) {
    if (!(await verifySkippedSource({ source, scope, kind: receipt.kind, data }))) {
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
      (await findNewerParse({ source, scope }))
    ) {
      throw mismatch();
    }
    const expected = getParseWork(task);
    if (receipt.runnable !== expected.runnable || digestFields(expected.value, fields) !== digest) {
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
    const qaFields = ['tmbId', 'q', 'chunkIndex', 'dataMetadata'];
    if (digestFields(target, qaFields) !== digestFields(getQaContent(task), qaFields))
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
  data
}: {
  source: Source;
  scope: Scope;
  kind: SkippedReceipt['kind'];
  data: Map<string, mongo.Document>;
}) => {
  if (kind === 'deletedParent') return !(await readParent(scope));
  if (kind === 'duplicateParse') {
    const winner = await findNewerParse({ source, scope });
    return (
      winner?.receipt?.kind === 'parse' && sameMongoId(scope.collectionId, winner.receipt.targetId)
    );
  }

  const { stage, row } = source;
  const task = stage === 'legacyTasks' ? parseRecord(LegacyTaskSchema, row.source) : undefined;
  const dataId = task ? task.dataId : row._id;
  if (!dataId || task?.mode === 'parse' || task?.mode === 'qa') return false;
  if (kind === 'indexed') {
    const target = data.get(String(dataId));
    return (
      (!task || task.mode === 'index') &&
      !!target &&
      matchesScope(scope, target) &&
      hasFormalIndexes(target)
    );
  }

  const frozenScope = {
    'source.teamId': scope.teamId,
    'source.datasetId': scope.datasetId,
    'source.collectionId': scope.collectionId
  };
  if (kind === 'coveredData') {
    return !!(await getSnapshot('legacyTasks').findOne(
      {
        ...frozenScope,
        'source.dataId': dataId,
        'receipt.kind': 'data',
        'receipt.targetId': dataId
      },
      { projection: { _id: 1 } }
    ));
  }

  return (
    !!task &&
    !!(await getSnapshot('remainingData').findOne(
      {
        _id: dataId,
        ...frozenScope,
        $or: [
          { 'receipt.kind': 'data', 'receipt.targetId': dataId },
          { 'receipt.kind': { $in: ['coveredData', 'indexed'] } }
        ]
      },
      { projection: { _id: 1 } }
    ))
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
  { source: { stage, row }, scope }: { source: Source; scope: Scope },
  session?: ClientSession
) => {
  if (stage !== 'legacyTasks' || row.source.mode !== 'parse') return;
  return getSnapshot('legacyTasks').findOne(
    {
      'source.collectionId': scope.collectionId,
      'source.teamId': scope.teamId,
      'source.datasetId': scope.datasetId,
      'source.mode': 'parse',
      _id: { $gt: row._id }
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
  if (
    await getSnapshot('legacyTasks').findOne(
      { 'source.dataId': task.dataId, 'receipt.kind': 'data' },
      { session, projection: { _id: 1 } }
    )
  ) {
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
  if (
    (legacy.indexStatus !== undefined && legacy.indexStatus !== Status.indexed) ||
    !hasFormalIndexes(data)
  )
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
  if (
    await getSnapshot('legacyTasks').findOne(
      {
        'source.dataId': frozen._id,
        'receipt.kind': 'data',
        'receipt.targetId': frozen._id
      },
      { projection: { _id: 1 }, session }
    )
  ) {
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
        'source.teamId': scope.teamId,
        'source.datasetId': scope.datasetId,
        'source.collectionId': scope.collectionId,
        'receipt.kind': 'rebuildSource'
      },
      { sort: { _id: -1 }, session }
    );
    const evidence = related ? parseRecord(LegacyTaskSchema, related.source) : undefined;
    return rebuildWork({ data: legacy, stage, evidence, indexes: data.indexes });
  }
  if (
    (legacy.indexStatus == null || legacy.indexStatus === Status.indexed) &&
    hasFormalIndexes(data)
  ) {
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
const publishRound = ({ id, paid }: { id: string; paid: boolean }, execution: Execution) =>
  mongoSessionRun(async (session) => {
    await execution.assertActive();
    const rounds = getSnapshotMetadata<Round>();
    const round = await rounds.findOne({ _id: id }, { session });
    if (!round) throw new MigrationRecordError(errorMessage('roundMissing'));
    if (round.published) return;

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
    await rounds.updateOne({ _id: id }, { $set: { published: true } }, { session });
  });

/** 每个团队查询一次当前余额。恢复时从快照跳过已发布轮次。 */
export const publishRounds = async (
  execution: Execution,
  report: (id: Types.ObjectId, action: () => Promise<void>) => Promise<void>
) => {
  const rounds = getSnapshotMetadata<Round>()
    .find(roundFilter)
    .sort({ teamId: 1, _id: 1 })
    .allowDiskUse();
  let checkedTeam: string | undefined;
  let paid = true;
  let count = 0;
  for await (const round of rounds) {
    await execution.assertActive();
    await report(round.collectionId, async () => {
      if (!round.published) {
        const teamId = String(round.teamId);
        if (round.runnable && checkedTeam !== teamId) {
          paid = await getCurrentBalance(round.teamId);
          checkedTeam = teamId;
        }
        await publishRound({ id: round._id, paid }, execution);
      }
      count++;
    });
  }
  return count;
};
