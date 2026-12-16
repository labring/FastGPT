import z from 'zod';
import type { mongo } from 'mongoose';
import { defineMongoCollection } from '@fastgpt/dal/db/mongo/collection';
import {
  dropManagedMongoIndexIfExists,
  hasMatchingMongoIndex,
  syncMongoCollectionIndexes,
  type ExpectedMongoIndexOptions
} from '@fastgpt/dal/db/mongo/indexSync';
import { withMongoDdlConnection } from '@fastgpt/dal/db/mongo/runtime';
import { ObjectIdSchema } from '@fastgpt/global/common/type/mongo';
import { SystemMigrationResultDataSchema } from '@fastgpt/global/migration/schema';
import { DatasetDataIndexStatusEnum as Status } from '@fastgpt/global/core/dataset/data/constants';
import type { DatasetCollectionSchemaType } from '@fastgpt/global/core/dataset/type';
import {
  Schema,
  Types,
  connectionMongo,
  type ClientSession,
  type Mongoose
} from '@fastgpt/service/common/mongo';
import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';
import { DatasetColCollectionName } from '@fastgpt/service/core/dataset/collection/schema';
import { DatasetDataCollectionName } from '@fastgpt/service/core/dataset/data/schema';
import { serviceEnv } from '@fastgpt/service/env';
import { systemMigrationBatchSize } from '@/migration/constants';
import {
  DEFAULT_PREREQUISITE_POLL_INTERVAL_MS,
  DEFAULT_PREREQUISITE_WAIT_TIMEOUT_MS
} from '@/migration/mongoIndexCleanup';
import type { SystemMigrationLogger } from '@/migration/registry';
import { trainingMigrationError as errorMessage } from './errors';
import { MongoIdSchema, type Scope } from './records';

const taskSnapshotName = 'migration_20261125_dataset_training_tasks';
const dataSnapshotName = 'migration_20261125_dataset_training_data';
const unmigratedLegacyTask = { documentTrainingMigrationId: { $exists: false } };
export const TEMP_REBUILDING_INDEX_NAME = 'fg_dataset_data_mig_rebuilding_v1';
const tempRebuildingIndexKey = { rebuilding: 1, _id: 1 } as const;
const tempRebuildingIndexOptions = {
  partialFilterExpression: { rebuilding: true }
} as const;
const rebuildingSortIndexThreshold = 1_000;

export const sourceStages = ['legacyTasks', 'remainingData'] as const;
export type SourceStage = (typeof sourceStages)[number];
const roundFilter = { _id: { $gte: 'round:', $lt: 'round;' } };

const CursorSchema = ObjectIdSchema.nullable();
const DigestSchema = z.string().regex(/^[0-9a-f]{64}$/);
const BoundsSchema = z.object({
  endId: CursorSchema,
  total: z.int().nonnegative()
});
const CopyCheckpointSchema = BoundsSchema.extend({ copiedThrough: CursorSchema });
const ProcessingCheckpointSchema = BoundsSchema.extend({
  processedThrough: CursorSchema,
  processed: z.int().nonnegative()
});
export const CheckpointSchema = z
  .object({
    cutoverAt: z.iso.datetime(),
    sealed: z.boolean(),
    preflightDone: z.boolean(),
    legacyTasks: ProcessingCheckpointSchema.extend({ copiedThrough: CursorSchema }),
    remainingData: ProcessingCheckpointSchema.extend({
      indexStatus: CopyCheckpointSchema,
      rebuilding: CopyCheckpointSchema
    }),
    prepared: z.literal(true).optional(),
    verification: z
      .object({
        result: SystemMigrationResultDataSchema,
        roundsDigest: DigestSchema
      })
      .optional()
  })
  .refine(({ prepared, verification }) => !verification || prepared === true);
export type Checkpoint = z.infer<typeof CheckpointSchema>;
type CopyCheckpoint = z.infer<typeof CopyCheckpointSchema>;
type DataSource = 'indexStatus' | 'rebuilding';

const workKinds = ['parse', 'qa', 'data'] as const;
const WorkReceiptSchema = z.object({
  kind: z.enum(workKinds),
  targetId: MongoIdSchema,
  runnable: z.boolean(),
  fields: z.array(z.string().regex(/^[a-zA-Z][a-zA-Z0-9]*$/)).min(1),
  digest: DigestSchema
});
export const ReceiptSchema = z.discriminatedUnion('kind', [
  WorkReceiptSchema,
  z.object({
    kind: z.enum(['deletedParent', 'indexed', 'duplicateParse', 'rebuildSource', 'coveredData'])
  })
]);
export type Receipt = z.infer<typeof ReceiptSchema>;

export type SnapshotRow = {
  _id: Types.ObjectId;
  source: mongo.Document;
  repair?: unknown;
  receipt?: Receipt;
};

const sharedRebuildStates = [
  Status.rebuildIndexPending,
  Status.rebuildIndexRunning,
  Status.rebuildSynonymPending,
  Status.rebuildSynonymRunning
];

// 无旧任务的存量 error 分块属于已取消/终态分块，不纳入快照扫描；有旧任务引用的 error 分块由 legacyTasks 阶段直接处理。
const legacyIndexStatuses = [
  Status.indexing,
  Status.rebuildIndexFailed,
  Status.rebuildSynonymFailed,
  'waitingRebuild',
  'rebuilding',
  'rebuildError',
  ...sharedRebuildStates
];

const dataProjection = {
  _id: 1,
  teamId: 1,
  datasetId: 1,
  collectionId: 1,
  tmbId: 1,
  indexStatus: 1,
  indexError: 1,
  indexErrorMsg: 1,
  rebuilding: 1,
  synonymVersion: 1,
  synonymRebuildingVersion: 1
};

/** 原生集合保留已从现行业务 Schema 删除的旧字段，并且不会为旧队列注册索引。 */
export const getMigrationDb = () => {
  const connection = connectionMongo.connection;
  const db = connection.db;
  if (!db) throw new Error(errorMessage('mongoUnavailable'));
  return connection.getClient().db(db.databaseName, { readPreference: 'primary' });
};

const runWithDdlClient = async <T>(execute: (client: Mongoose) => Promise<T>): Promise<T> => {
  const url = process.env.MONGODB_URI?.trim() || serviceEnv.MONGODB_URI?.trim();
  if (!url) {
    return execute(connectionMongo);
  }
  return withMongoDdlConnection({
    url,
    dbName: getMigrationDb().databaseName,
    execute
  });
};

const createTempRebuildingIndexCollection = () =>
  defineMongoCollection({
    name: DatasetDataCollectionName,
    datasource: 'main',
    schema: new Schema({}, { autoIndex: false }),
    indexes: [
      {
        key: tempRebuildingIndexKey,
        options: {
          name: TEMP_REBUILDING_INDEX_NAME,
          ...tempRebuildingIndexOptions
        }
      }
    ]
  });

type RebuildingIndexCandidate = {
  key: Record<string, 1>;
  options: ExpectedMongoIndexOptions;
};

const coveredRebuildingIndexCandidates: ReadonlyArray<RebuildingIndexCandidate> = [
  { key: tempRebuildingIndexKey, options: tempRebuildingIndexOptions },
  { key: tempRebuildingIndexKey, options: {} }
];

const legacyRebuildingIndexCandidates: ReadonlyArray<RebuildingIndexCandidate> = [
  { key: { rebuilding: 1, teamId: 1, datasetId: 1 }, options: tempRebuildingIndexOptions },
  { key: { rebuilding: 1, teamId: 1, datasetId: 1 }, options: {} },
  { key: { rebuilding: 1 }, options: tempRebuildingIndexOptions },
  { key: { rebuilding: 1 }, options: {} }
];

const hasAnyMatchingDatasetDataIndex = async (
  candidates: ReadonlyArray<RebuildingIndexCandidate>
): Promise<boolean> => {
  for (const candidate of candidates) {
    if (
      await hasMatchingMongoIndex({
        client: connectionMongo,
        collectionName: DatasetDataCollectionName,
        key: candidate.key,
        options: candidate.options
      })
    ) {
      return true;
    }
  }
  return false;
};

const waitAbortable = (milliseconds: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    const abortError = () =>
      signal?.reason ?? new Error('Migration aborted while waiting for temporary rebuilding index');
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    if (milliseconds <= 0) {
      resolve();
      return;
    }

    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, milliseconds);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/**
 * 在空库检测、快照定界和封存复制前，确保 `dataset_datas` 具备可用于 `{ rebuilding: true }`
 * 扫描的索引，避免因 4.18.0 前置清理已删旧索引或全新大库无索引导致 60 秒快照事务全表扫描超时。
 *
 * - 空集合或已有可用局部/覆盖索引时零开销跳过；
 * - 仍保留旧 `rebuilding_1_teamId_1_datasetId_1` 且待迁行不超过阈值时直接复用；
 * - 仅在缺失索引或待迁行规模较大时，通过独立无超时 DDL 连接补建临时部分索引，
 *   并在同步后复核 queryPlanner 可用性，未就绪时有界等待并响应取消。
 */
export const ensureRebuildingQueryIndex = async ({
  logger,
  signal,
  assertActive,
  max285Retries = 120,
  retryDelayMs = DEFAULT_PREREQUISITE_POLL_INTERVAL_MS,
  readyPollIntervalMs = DEFAULT_PREREQUISITE_POLL_INTERVAL_MS,
  readyWaitTimeoutMs = DEFAULT_PREREQUISITE_WAIT_TIMEOUT_MS
}: {
  logger?: Pick<SystemMigrationLogger, 'info' | 'warn' | 'error'>;
  signal?: AbortSignal;
  assertActive?: () => Promise<void>;
  max285Retries?: number;
  retryDelayMs?: number;
  readyPollIntervalMs?: number;
  readyWaitTimeoutMs?: number;
} = {}) => {
  const collection = getMigrationDb().collection(DatasetDataCollectionName);
  const hasAnyDoc = await collection.findOne({}, { projection: { _id: 1 } });
  if (!hasAnyDoc) return;

  if (await hasAnyMatchingDatasetDataIndex(coveredRebuildingIndexCandidates)) return;

  if (await hasAnyMatchingDatasetDataIndex(legacyRebuildingIndexCandidates)) {
    // 只需判断是否超过阈值，避免在普通连接上统计全部待迁行。
    const rebuildingCount = await collection.countDocuments(
      { rebuilding: true },
      { limit: rebuildingSortIndexThreshold + 1 }
    );
    if (rebuildingCount <= rebuildingSortIndexThreshold) return;
  }

  signal?.throwIfAborted();
  await assertActive?.();

  const report = await runWithDdlClient((client) =>
    syncMongoCollectionIndexes({
      client,
      collections: [createTempRebuildingIndexCollection()],
      max285Retries,
      retryDelayMs,
      logger
    })
  );
  if (report.errors.length > 0 || report.optionDriftWarnings.length > 0) {
    const failures = [
      ...report.errors.map((item) => `${item.indexName}: ${item.error}`),
      ...report.optionDriftWarnings.map((item) => `${item.indexName}: ${item.reason}`)
    ];
    throw new Error(`Failed to ensure temporary rebuilding index: ${failures.join('; ')}`);
  }

  // 构建中的索引会出现在 listIndexes 目录中导致 sync 返回 skippedExisting；
  // 必须通过 queryPlanner 复核可用后再放行快照扫描，未就绪时有界等待并响应取消。
  const deadline = Date.now() + readyWaitTimeoutMs;
  while (!(await hasAnyMatchingDatasetDataIndex(coveredRebuildingIndexCandidates))) {
    signal?.throwIfAborted();
    await assertActive?.();
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new Error(
        `Timed out waiting for temporary rebuilding index ${TEMP_REBUILDING_INDEX_NAME} to become usable; retry after index build completes`
      );
    }
    await waitAbortable(Math.min(readyPollIntervalMs, remainingMs), signal);
  }
};

/** 仅清理本次迁移创建的临时部分索引，保留既有历史索引与客户自建索引。 */
export const cleanupTemporaryRebuildingIndex = async ({
  logger
}: {
  logger?: Pick<SystemMigrationLogger, 'warn'>;
} = {}) => {
  try {
    const exists = await getMigrationDb()
      .collection(DatasetDataCollectionName)
      .listIndexes()
      .toArray()
      .then((indexes) => indexes.some((index) => index.name === TEMP_REBUILDING_INDEX_NAME))
      .catch((error) => {
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === 26) {
          return false;
        }
        throw error;
      });
    if (!exists) return;

    await dropManagedMongoIndexIfExists({
      client: connectionMongo,
      collectionName: DatasetDataCollectionName,
      indexName: TEMP_REBUILDING_INDEX_NAME,
      expectedKey: tempRebuildingIndexKey,
      expectedOptions: tempRebuildingIndexOptions,
      apply: true
    });
  } catch (error) {
    logger?.warn('Failed to clean up temporary rebuilding index after sealing snapshot', {
      indexName: TEMP_REBUILDING_INDEX_NAME,
      error
    });
  }
};

export const getSnapshot = (stage: SourceStage) =>
  getMigrationDb().collection<SnapshotRow>(
    stage === 'legacyTasks' ? taskSnapshotName : dataSnapshotName
  );

/** 字符串键存放团队判定和迁入轮次，游标只读取使用 ObjectId 的源记录。 */
export const getSnapshotMetadata = <T extends { _id: string }>() =>
  getMigrationDb().collection<T>(taskSnapshotName);

const getLegacyTasks = () => getMigrationDb().collection('dataset_trainings');

/** 已复制到快照的旧任务可能被 TTL 清理。仍存在的源记录和迁移回执一起标记。 */
export const markLegacyTaskMigrated = (
  { id, migrationId }: { id: Types.ObjectId; migrationId: string },
  session: ClientSession
) =>
  getLegacyTasks().updateOne(
    { _id: id, ...unmigratedLegacyTask },
    { $set: { documentTrainingMigrationId: migrationId } },
    { session }
  );

/** 空库判定只读，已有新版文档轮次的共享重建阶段由业务链路接管。 */
export const hasLegacySources = async () => {
  if (await getLegacyTasks().findOne(unmigratedLegacyTask, { projection: { _id: 1 } })) {
    return true;
  }
  return Boolean(
    (await readDataSource('indexStatus').limit(1).next()) ??
    (await readDataSource('rebuilding').limit(1).next())
  );
};

/** 在同一个主库快照中固定两份源的上界与总量，之后的 TTL 删除会在封存时表现为缺口。 */
export const getInitialCheckpoint = () =>
  mongoSessionRun(
    async (session): Promise<Checkpoint> => {
      const cutoverAt = new Date().toISOString();
      const legacyTasks = await getTaskBounds(session);
      const indexStatus = await getDataBounds('indexStatus', session);
      const rebuilding = await getDataBounds('rebuilding', session);
      return {
        cutoverAt,
        sealed: false,
        preflightDone: false,
        legacyTasks: { ...legacyTasks, processedThrough: null, processed: 0 },
        remainingData: {
          endId:
            (indexStatus.endId ?? '') > (rebuilding.endId ?? '')
              ? indexStatus.endId
              : rebuilding.endId,
          total: indexStatus.total + rebuilding.total,
          processedThrough: null,
          processed: 0,
          indexStatus,
          rebuilding
        }
      };
    },
    { readConcern: { level: 'snapshot' }, readPreference: 'primary' }
  );

/** 临时集合上的索引用于固定快照内按文档去重和按分块定位旧任务。 */
export const prepareSnapshotIndexes = async () => {
  await getSnapshot('legacyTasks').createIndexes([
    {
      key: { 'source.collectionId': 1, 'source.mode': 1, _id: -1 },
      name: 'fg_trainmig_parse'
    },
    { key: { 'source.dataId': 1, _id: -1 }, name: 'fg_trainmig_data' }
  ]);
};

export const copySnapshotBatch = async ({
  source,
  checkpoint: { endId, copiedThrough },
  assertActive
}: {
  source: 'legacyTasks' | DataSource;
  checkpoint: CopyCheckpoint;
  assertActive: () => Promise<void>;
}) => {
  if (!endId || endId === copiedThrough) return;
  const range = idRange(endId, copiedThrough);
  const cursor =
    source === 'legacyTasks'
      ? getLegacyTasks()
          .find({ ...range, ...unmigratedLegacyTask })
          .sort({ _id: 1 })
      : readDataSource(source, { match: range, order: 1 });
  const rows = await cursor.limit(systemMigrationBatchSize).toArray();
  const last = rows.at(-1);
  if (!last) return;

  await assertActive();
  await getSnapshot(source === 'legacyTasks' ? 'legacyTasks' : 'remainingData').bulkWrite(
    rows.map((source) => {
      if (!(source._id instanceof Types.ObjectId)) throw new Error(errorMessage('invalidSourceId'));
      return {
        updateOne: {
          filter: { _id: source._id },
          update: { $setOnInsert: { source } },
          upsert: true
        }
      };
    })
  );
  return String(last._id);
};

export const countSnapshot = (stage: SourceStage, endId: string | null) =>
  endId ? getSnapshot(stage).countDocuments(idRange(endId, null)) : Promise.resolve(0);

export const readSnapshotBatch = (
  stage: SourceStage,
  { endId, processedThrough }: Pick<Checkpoint[SourceStage], 'endId' | 'processedThrough'>
) =>
  endId
    ? getSnapshot(stage)
        .find(idRange(endId, processedThrough))
        .sort({ _id: 1 })
        .limit(systemMigrationBatchSize)
        .toArray()
    : Promise.resolve([]);

export const streamSnapshot = (stage: SourceStage, endId: string) =>
  getSnapshot(stage)
    .find(idRange(endId, null))
    .sort({ _id: 1 })
    .batchSize(systemMigrationBatchSize);

export type Round = Scope & {
  _id: string;
  runnable: boolean;
  parse?: NonNullable<NonNullable<DatasetCollectionSchemaType['training']>['parse']>;
  published?: boolean;
};

export type PreparedRound = {
  _id: Types.ObjectId;
  minScope: Pick<Scope, 'teamId' | 'datasetId'> | null;
  maxScope: Pick<Scope, 'teamId' | 'datasetId'> | null;
  runnable: boolean | null;
  parse: z.infer<typeof WorkReceiptSchema> | null;
  round: Round | null;
  roundCount: number;
};

/** 在 Mongo 中按文档汇总期望轮次与实际轮次，流式返回，便于同时发现缺失和多余轮次。 */
export const streamPreparedRounds = (checkpoint: Checkpoint) => {
  const expectedRounds = (stage: SourceStage) => {
    const { endId } = checkpoint[stage];
    return [
      {
        $match: endId
          ? { ...idRange(endId, null), 'receipt.kind': { $in: workKinds } }
          : { _id: { $in: [] } }
      },
      {
        $project: {
          collectionId: '$source.collectionId',
          scope: { teamId: '$source.teamId', datasetId: '$source.datasetId' },
          runnable: '$receipt.runnable',
          parse: { $cond: [{ $eq: ['$receipt.kind', 'parse'] }, '$receipt', null] }
        }
      }
    ];
  };

  return getSnapshot('legacyTasks')
    .aggregate<PreparedRound>(
      [
        ...expectedRounds('legacyTasks'),
        { $unionWith: { coll: dataSnapshotName, pipeline: expectedRounds('remainingData') } },
        {
          $unionWith: {
            coll: taskSnapshotName,
            pipeline: [{ $match: roundFilter }, { $project: { collectionId: 1, round: '$$ROOT' } }]
          }
        },
        {
          $group: {
            _id: '$collectionId',
            minScope: { $min: '$scope' },
            maxScope: { $max: '$scope' },
            runnable: { $max: '$runnable' },
            parse: { $max: '$parse' },
            round: { $max: '$round' },
            roundCount: { $sum: { $cond: ['$round', 1, 0] } }
          }
        },
        { $sort: { 'minScope.teamId': 1, _id: 1 } }
      ],
      { allowDiskUse: true }
    )
    .batchSize(systemMigrationBatchSize);
};

const idRange = (endId: string, lastId: string | null) => ({
  _id: {
    $lte: new Types.ObjectId(endId),
    ...(lastId && { $gt: new Types.ObjectId(lastId) })
  }
});

type DataReadOptions = {
  match?: mongo.Filter<mongo.Document>;
  session?: ClientSession;
  order?: 1;
};

/** 4.17.0 写过 rebuilding 裸字段，它的旧索引可能已清理。独立扫描让状态查询使用现有索引。 */
const readDataSource = (source: DataSource, { match, session, order }: DataReadOptions = {}) => {
  const collection = getMigrationDb().collection(DatasetDataCollectionName);
  const sort = order ? [{ $sort: { _id: order } }] : [];
  const options = { session, allowDiskUse: true };
  if (source === 'rebuilding') {
    return collection.aggregate<mongo.Document>(
      [{ $match: { ...match, rebuilding: true } }, ...sort, { $project: dataProjection }],
      options
    );
  }
  return collection.aggregate<mongo.Document>(
    [
      {
        $match: { ...match, indexStatus: { $in: legacyIndexStatuses }, rebuilding: { $ne: true } }
      },
      ...sort,
      {
        $lookup: {
          from: DatasetColCollectionName,
          let: { collectionId: { $ifNull: ['$collectionId', null] } },
          pipeline: [
            { $match: { $expr: { $eq: ['$_id', '$$collectionId'] } } },
            { $project: { training: 1 } }
          ],
          as: 'collection'
        }
      },
      {
        $match: {
          $or: [
            { indexStatus: { $nin: sharedRebuildStates } },
            { 'collection.training.usageId': { $not: /^[a-f0-9]{24}$/i } }
          ]
        }
      },
      { $project: dataProjection }
    ],
    options
  );
};

const getTaskBounds = async (session: ClientSession): Promise<CopyCheckpoint> => {
  const tasks = getLegacyTasks();
  // Mongo 范围比较按 BSON 类型匹配，先显式校验旧 ID，避免异常记录消失在 ObjectId 游标之外。
  if (
    await tasks.findOne(
      { _id: { $not: { $type: 'objectId' } }, ...unmigratedLegacyTask },
      { session, projection: { _id: 1 } }
    )
  ) {
    throw new Error(errorMessage('invalidLegacyTaskId'));
  }
  const last = await tasks.findOne(unmigratedLegacyTask, {
    session,
    sort: { _id: -1 },
    projection: { _id: 1 }
  });
  if (!last) return { endId: null, total: 0, copiedThrough: null };
  const endId = String(last._id);
  const total = await tasks.countDocuments(
    { ...idRange(endId, null), ...unmigratedLegacyTask },
    { session }
  );
  return { endId, total, copiedThrough: null };
};

/** 每种候选只遍历一次即可统计总量、上界和异常 ID。 */
const getDataBounds = async (
  source: DataSource,
  session: ClientSession
): Promise<CopyCheckpoint> => {
  const bounds = await readDataSource(source, { session })
    .group<{ endId: unknown; total: number; invalidIds: number }>({
      _id: null,
      endId: { $max: '$_id' },
      total: { $sum: 1 },
      invalidIds: { $sum: { $cond: [{ $eq: [{ $type: '$_id' }, 'objectId'] }, 0, 1] } }
    })
    .next();
  if (!bounds) return { endId: null, total: 0, copiedThrough: null };
  if (bounds.invalidIds || !(bounds.endId instanceof Types.ObjectId)) {
    throw new Error(errorMessage('invalidLegacyDataId'));
  }
  return { endId: String(bounds.endId), total: bounds.total, copiedThrough: null };
};
