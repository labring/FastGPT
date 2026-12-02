import type { mongo } from 'mongoose';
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
  if (await isDuplicateParse({ source: { stage, row }, scope })) return;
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
      if (await isDuplicateParse({ source, scope }, session)) return { kind: 'duplicateParse' };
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
      await execution.assertActive();
      if (planned.kind !== 'parse') await writeWork({ scope, work: planned }, session);
      await recordRound({ scope, work: planned }, session);
      return { kind: planned.kind, targetId: planned.targetId };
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
  if (
    data &&
    (!sameMongoId(scope.teamId, data.teamId) ||
      !sameMongoId(scope.datasetId, data.datasetId) ||
      !sameMongoId(scope.collectionId, data.collectionId))
  ) {
    throw new MigrationRecordError(errorMessage('dataScopeMismatch'));
  }
  return data;
};

/** 先按冻结的归属选出唯一解析源，再校验获选任务的内容。 */
const isDuplicateParse = async (
  { source: { stage, row }, scope }: { source: Source; scope: Scope },
  session?: ClientSession
) => {
  if (stage !== 'legacyTasks' || row.source.mode !== 'parse') return false;
  return Boolean(
    await getSnapshot('legacyTasks').findOne(
      {
        'source.collectionId': scope.collectionId,
        'source.teamId': scope.teamId,
        'source.datasetId': scope.datasetId,
        'source.mode': 'parse',
        _id: { $gt: row._id }
      },
      { projection: { _id: 1 }, session }
    )
  );
};

const planTask = async (
  { task, cutoverAt }: { task: LegacyTask; cutoverAt: Date },
  session: ClientSession
): Promise<SkippedReceipt | Work | ParseWork> => {
  const scope = ScopeSchema.parse(task);
  if (task.mode === 'parse') {
    const errorMsg = getTaskError(task);
    return {
      kind: 'parse',
      targetId: scope.collectionId,
      runnable: !errorMsg,
      value: { status: errorMsg ? 'error' : 'active', ...(errorMsg && { errorMsg }) }
    };
  }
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
        tmbId: task.tmbId,
        q: task.q,
        chunkIndex: task.chunkIndex ?? 0,
        ...(task.dataMetadata && { dataMetadata: task.dataMetadata }),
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
    return rebuildWork({ data: legacy, stage: rebuildStage, evidence: task });
  }

  // 多条旧任务除 parse 外可能持有不同草稿，不能互相覆盖。
  if (
    await getSnapshot('legacyTasks').findOne(
      { 'source.dataId': task.dataId, 'receipt.kind': 'data' },
      { session, projection: { _id: 1 } }
    )
  ) {
    throw new MigrationRecordError(errorMessage('duplicateDataTask'));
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
  return rebuildWork({ data: legacy, stage: Stage.rebuildIndexPending, evidence: task });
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
    return rebuildWork({ data: legacy, stage, evidence });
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
  evidence
}: {
  data: LegacyData;
  stage: Stage;
  evidence?: LegacyTask;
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
    .find({ _id: { $gte: 'round:', $lt: 'round;' } })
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
