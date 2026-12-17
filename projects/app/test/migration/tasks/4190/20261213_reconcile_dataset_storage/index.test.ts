import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import {
  SystemMigrationProgressInputSchema,
  SystemMigrationResultDataSchema,
  type SystemMigrationFailedRecord
} from '@fastgpt/global/migration/schema';
import * as transaction from '@fastgpt/dal/db/transaction';
import { DbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { S3Buckets } from '@fastgpt/service/common/s3/config/constants';
import * as vectors from '@fastgpt/service/common/vectorDB/controller';
import type { VectorRow } from '@fastgpt/service/common/vectorDB/type';
import {
  getStoreKey as getVectorStoreKey,
  registerVectorWrite,
  processVectorTasks
} from '@fastgpt/service/core/dataset/vectorTask/service';
import { mockGetVectors } from '@test/mocks/core/ai/embedding';
import { enqueueDatasetTrainingBatch } from '@fastgpt/service/core/dataset/training/runtime';
import { mockVectorDelete, mockVectorInsert } from '@test/mocks/common/vector';
import { findSystemMigrationState } from '@test/utils/systemMigrationFixture';
import { systemMigrations, type SystemMigrationContext } from '@/migration/registry';
import { createSystemMigrationRunner } from '@/migration/runner';
import { retrySystemMigration, startManualSystemMigration } from '@/migration/service';
import { DATASET_STORAGE_MIGRATION_ID } from '@/migration/tasks/4190/20261213_reconcile_dataset_storage/constants';
import { reconcileDatasetStorage } from '@/migration/tasks/4190/20261213_reconcile_dataset_storage';
import { scanVectors } from '@/migration/tasks/4190/20261213_reconcile_dataset_storage/service';

vi.unmock('@fastgpt/service/common/mongo/sessionRun');
vi.mock('@/migration/constants', async (original) => ({
  ...(await original<object>()),
  systemMigrationBatchSize: 2
}));
vi.mock('@fastgpt/service/core/dataset/training/runtime', async (original) => ({
  ...(await original<object>()),
  enqueueDatasetTrainingBatch: vi.fn()
}));

const oid = () => new Types.ObjectId();
const teamId = oid();
const datasetId = oid();
const collectionId = oid();
const tmbId = oid();
const scope = { teamId, datasetId, collectionId };
const vectorScope = {
  teamId: String(teamId),
  datasetId: String(datasetId),
  collectionId: String(collectionId)
};
const db = (name: string) => connectionMongo.connection.collection(name);
const chunks = () => db('dataset_datas');
const tasks = () => db('vector_tasks');
const index = (dataId: string) => ({ dataId, type: 'custom', text: 'private index text' });
const physical = (id: string): VectorRow => ({ id, ...vectorScope });
let rows: VectorRow[] = [];
let files: string[] = [];
function createContext() {
  let checkpoint: Record<string, unknown> | undefined;
  let failed: SystemMigrationFailedRecord[] = [];
  const controller = new AbortController();
  const context: SystemMigrationContext = {
    migrationId: DATASET_STORAGE_MIGRATION_ID,
    runId: 'run',
    signal: controller.signal,
    getCheckpoint: async (schema) => (checkpoint ? schema.parse(checkpoint) : undefined),
    getFailedRecords: async () => structuredClone(failed),
    reportFailedRecords: async (records) => {
      failed = structuredClone(records);
    },
    saveCheckpoint: async (value, tx) => {
      const snapshot = structuredClone(value);
      const commit = () => {
        checkpoint = snapshot;
      };
      if (tx) tx.afterCommit(commit);
      else commit();
    },
    reportProgress: vi.fn(async (value) => {
      SystemMigrationProgressInputSchema.parse(value);
    }),
    assertActive: vi.fn(async () => controller.signal.throwIfAborted()),
    fail: async (error) => {
      if (error.failedRecords) failed = error.failedRecords;
      throw new Error(error.message);
    },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  };
  return { context, controller, state: () => checkpoint };
}

beforeEach(async () => {
  rows = [physical('1')];
  mockGetVectors.mockClear();
  mockVectorInsert.mockClear();
  const inserted = new Set<string>();
  mockVectorInsert.mockImplementation(async ({ vectors }) => {
    const insertIds = vectors.map((_, i) => String(100 + inserted.size + i));
    for (const id of insertIds) inserted.add(id);
    rows.push(...insertIds.map(physical));
    return { insertIds };
  });
  files = [];
  mockVectorDelete.mockClear();
  vi.mocked(enqueueDatasetTrainingBatch).mockClear();
  vi.spyOn(vectors, 'listVectorRows').mockImplementation(async (query) =>
    'ids' in query
      ? rows.filter(({ id }) => query.ids.includes(id))
      : rows
          .filter(({ id }) => !inserted.has(id) && BigInt(id) > BigInt(query.after ?? '0'))
          .slice(0, query.limit)
  );
  vi.spyOn(global.s3BucketMap[S3Buckets.private].client, 'listObjects').mockImplementation(
    async ({ prefix, onPage }) => {
      if (prefix === 'chat/') return { bucket: S3Buckets.private, keys: [] };
      expect(prefix).toBe('dataset/');
      await onPage?.(files.slice(0, 2));
      await onPage?.(files.slice(2));
      return { bucket: S3Buckets.private, keys: [] };
    }
  );
  await db('datasets').insertOne({
    _id: datasetId,
    teamId,
    tmbId,
    vectorModel: 'text-embedding-ada-002'
  });
  await db('dataset_collections').insertOne({
    _id: collectionId,
    datasetId,
    teamId,
    tmbId,
    fileId: `dataset/${datasetId}/ok`,
    name: 'document'
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const name of [
    'dataset_datas',
    'datasets',
    'dataset_collections',
    'vector_tasks',
    'usages',
    'usage_items'
  ]) {
    await db(name).deleteMany({ teamId: name === 'vector_tasks' ? String(teamId) : teamId });
  }
});

describe('dataset storage migration', () => {
  it('repairs only missing text vectors without training usage and rechecks references before deletion', async () => {
    const { context, state } = createContext();
    const missing = {
      _id: oid(),
      ...scope,
      q: 'original',
      updateTime: new Date(),
      indexes: [index('1'), { ...index('2'), text: 'missing input', customField: 'preserve' }]
    };
    await chunks().insertMany([
      missing,
      { ...scope, indexes: [index('3')], indexStatus: 'index' },
      { ...scope, indexes: [{ ...index('4'), type: 'imageEmbedding' }] }
    ]);
    const orphan = {
      ...physical('9007199254740993'),
      datasetId: String(oid()),
      collectionId: String(oid())
    };
    rows.push(physical('5'), orphan);
    files = [
      `dataset/${datasetId}/ok`,
      `dataset/${orphan.datasetId}/private-file-name`,
      'dataset/bad/ignored',
      `dataset/${orphan.datasetId}/duplicate`
    ];
    const result = await reconcileDatasetStorage(context);
    expect(SystemMigrationResultDataSchema.parse(result)).toEqual({
      chunks: 3,
      repaired: 1,
      skipped: 2,
      skippedIds: expect.stringMatching(/^[a-f0-9]{24}, [a-f0-9]{24}$/),
      vectors: 3,
      retired: 2,
      protectedCount: 0,
      files: 3,
      candidates: 2,
      deletedFiles: 0,
      keptFiles: 2,
      missingDataset: 2,
      missingSource: 0,
      missingImage: 0,
      missingChat: 0,
      chatExamples: '-',
      examples: orphan.datasetId
    });
    expect(await chunks().findOne({ _id: missing._id })).toEqual({
      ...missing,
      indexes: [missing.indexes[0], { ...missing.indexes[1], dataId: '100' }]
    });
    expect(mockGetVectors).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        inputs: [{ type: 'text', input: 'missing input' }]
      })
    );
    expect(await tasks().countDocuments({ type: 'writing' })).toBe(0);
    expect(await db('dataset_collections').findOne({ _id: collectionId })).not.toHaveProperty(
      'training'
    );
    expect(await db('usages').countDocuments({ teamId })).toBe(0);
    expect(await db('usage_items').countDocuments({ teamId })).toBe(0);
    expect(enqueueDatasetTrainingBatch).not.toHaveBeenCalled();
    expect(await tasks().countDocuments({ type: 'deleting' })).toBe(2);
    expect(mockVectorDelete).not.toHaveBeenCalled();
    expect(JSON.stringify({ state: state(), result })).not.toContain('private');
    for (const key of ['chunks', 'vectors', 'files']) {
      const steps = vi
        .mocked(context.reportProgress)
        .mock.calls.map(([step]) => step)
        .filter((step) => step.key === key);
      expect(steps[0].status).toBe(SystemMigrationStatusEnum.running);
      expect(steps.at(-1)?.status).toBe(SystemMigrationStatusEnum.succeeded);
    }
    await reconcileDatasetStorage(createContext().context);
    expect(mockVectorInsert).toHaveBeenCalledTimes(1);
    expect(await tasks().countDocuments({ type: 'deleting' })).toBe(2);
    await chunks().insertOne({ ...scope, indexes: [index('5')] });
    await processVectorTasks();
    expect(mockVectorDelete).toHaveBeenCalledExactlyOnceWith({
      ...vectorScope,
      datasetId: orphan.datasetId,
      collectionId: orphan.collectionId,
      idList: [orphan.id]
    });
  });

  it('protects the entire store without a common reference, and unpublished writes even with a match', async () => {
    rows.push(physical('8'));
    expect(await reconcileDatasetStorage(createContext().context)).toMatchObject({
      protectedCount: 2,
      retired: 0
    });
    await chunks().insertOne({ ...scope, indexes: [index('1')] });
    await registerVectorWrite(vectorScope);
    expect(await reconcileDatasetStorage(createContext().context)).toMatchObject({
      protectedCount: 1,
      retired: 0
    });
    expect(await tasks().countDocuments({ type: 'deleting' })).toBe(0);
  });

  it('repairs missing text indexes by position without embedding an existing image', async () => {
    const image = { ...index('1'), type: 'imageEmbedding', text: 'dataset/photo.jpg' };
    const first = { ...index('2'), text: 'first' };
    const last = { ...index('3'), type: 'image', text: 'description' };
    const doc = { _id: oid(), ...scope, indexes: [first, image, last] };
    await chunks().insertOne(doc);
    expect(await reconcileDatasetStorage(createContext().context)).toMatchObject({
      repaired: 1,
      skipped: 0,
      retired: 0
    });
    expect(mockGetVectors).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        inputs: [
          { type: 'text', input: 'first' },
          { type: 'text', input: 'description' }
        ]
      })
    );
    expect(await chunks().findOne({ _id: doc._id })).toEqual({
      ...doc,
      indexes: [{ ...first, dataId: '100' }, image, { ...last, dataId: '101' }]
    });
    expect(await reconcileDatasetStorage(createContext().context)).toMatchObject({
      repaired: 0,
      skipped: 0
    });
    expect(mockVectorInsert).toHaveBeenCalledOnce();
  });

  it('keeps incomplete legacy indexes and repairs other positions and later chunks', async () => {
    const legacy = {
      _id: oid(),
      ...scope,
      indexes: [{ text: 'legacy' }, { dataId: '1' }, { ...index('5'), text: ' ' }, index('2')]
    };
    rows.push(physical('4'));
    await chunks().insertMany([legacy, { ...scope, indexes: [index('3')] }]);
    const { context, state } = createContext();
    expect(await reconcileDatasetStorage(context)).toMatchObject({
      chunks: 2,
      repaired: 2,
      skipped: 1,
      skippedIds: String(legacy._id),
      retired: 1
    });
    expect(state()?.matched).toBe(1);
    expect(await chunks().findOne({ _id: legacy._id })).toEqual({
      ...legacy,
      indexes: [...legacy.indexes.slice(0, 3), index('100')]
    });
    expect(await tasks().findOne({ type: 'deleting' })).toMatchObject({ vectorIds: ['4'] });
    expect(mockVectorInsert).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])(
    'preserves null index positions and counts skipped chunks with missing text = %s',
    async (missing) => {
      const live = index('1');
      const doc = {
        _id: oid(),
        ...scope,
        indexes: missing ? [null, index('2'), live] : [null, live]
      };
      await chunks().insertOne(doc);
      expect(await reconcileDatasetStorage(createContext().context)).toMatchObject({
        repaired: missing ? 1 : 0,
        skipped: 1,
        skippedIds: String(doc._id)
      });
      expect(await chunks().findOne({ _id: doc._id })).toEqual({
        ...doc,
        indexes: missing ? [null, index('100'), live] : doc.indexes
      });
      expect(mockVectorInsert).toHaveBeenCalledTimes(missing ? 1 : 0);
    }
  );

  it('rejects malformed nonempty IDs even alongside absent legacy IDs', async () => {
    await chunks().insertOne({ ...scope, indexes: [{ text: 'legacy' }, index('1.2')] });
    await expect(reconcileDatasetStorage(createContext().context)).rejects.toThrow(
      'Invalid chunk reference'
    );
    expect(await tasks().countDocuments()).toBe(0);
  });

  it('stops the bad batch before changing its chunks, then resumes at its starting cursor', async () => {
    const { context, state } = createContext();
    const good = { _id: oid(), ...scope, indexes: [index('1')] };
    const empty = { _id: oid(), ...scope, indexes: [] };
    const missing = { _id: oid(), ...scope, indexes: [index('2')] };
    const bad = { _id: oid(), ...scope, indexes: [index('3')] };
    await chunks().insertMany([good, empty, missing, bad]);
    rows.push({ ...physical('3'), teamId: String(oid()) });
    await expect(reconcileDatasetStorage(context)).rejects.toThrow('Vector ownership mismatch');
    expect(state()?.chunks).toBe(2);
    expect(await context.getFailedRecords()).toMatchObject([
      { stageKey: 'chunks', data: { chunkId: String(bad._id) } }
    ]);
    expect(mockVectorInsert).not.toHaveBeenCalled();
    rows[1] = physical('3');
    vi.mocked(vectors.listVectorRows).mockClear();
    expect(await reconcileDatasetStorage(context)).toMatchObject({ chunks: 4, repaired: 1 });
    expect(vectors.listVectorRows).not.toHaveBeenCalledWith({ ids: ['1'] });
    expect(await context.getFailedRecords()).toEqual([]);
  });

  it('skips embedding when an edit has replaced the reference during lookup', async () => {
    await chunks().insertOne({ ...scope, indexes: [index('2')] });
    vi.mocked(vectors.listVectorRows).mockImplementationOnce(async () => {
      await chunks().updateOne(scope, { $set: { indexes: [index('1')] } });
      return [];
    });
    expect(await reconcileDatasetStorage(createContext().context)).toMatchObject({ repaired: 0 });
    expect(mockVectorInsert).not.toHaveBeenCalled();
  });

  it('does not fall back to a different embedding model for an unknown stable ID', async () => {
    const id = oid();
    await db('datasets').updateOne({ _id: datasetId }, { $set: { vectorModelId: String(oid()) } });
    await chunks().insertOne({ _id: id, ...scope, indexes: [index('2')] });
    expect(await reconcileDatasetStorage(createContext().context)).toMatchObject({
      repaired: 0,
      skipped: 1,
      skippedIds: String(id)
    });
    expect(await chunks().findOne({ _id: id })).not.toHaveProperty('indexStatus');
    expect(mockVectorInsert).not.toHaveBeenCalled();
  });

  it('resumes the file stage without exposing keys or redoing vector work', async () => {
    const { context, state } = createContext();
    await chunks().insertOne({ ...scope, indexes: [index('1')] });
    const storage = global.s3BucketMap[S3Buckets.private].client;
    vi.mocked(storage.listObjects).mockRejectedValueOnce(new Error('token and private filename'));
    await expect(reconcileDatasetStorage(context)).rejects.toThrow(
      /^Unable to reconcile dataset and chat files. Check database and storage access, then retry.$/
    );
    expect(state()?.vectorsDone).toBe(true);
    vi.mocked(vectors.listVectorRows).mockClear();
    files = Array.from({ length: 12 }, () => `dataset/${oid()}/secret`);
    const result = await reconcileDatasetStorage(context);
    expect(result.candidates).toBe(12);
    expect(result.examples.split(', ')).toHaveLength(10);
    expect(vectors.listVectorRows).not.toHaveBeenCalled();
  });

  it('preserves an existing training bill and does not overwrite a concurrent edit', async () => {
    const id = oid();
    const training = { usageId: oid(), status: 'running' };
    await db('dataset_collections').updateOne({ _id: collectionId }, { $set: { training } });
    await db('usages').insertOne({ _id: training.usageId, teamId, totalPoints: 73 });
    await chunks().insertOne({ _id: id, ...scope, indexes: [index('2')] });
    mockVectorInsert.mockImplementationOnce(async () => {
      await chunks().updateOne({ _id: id }, { $set: { 'indexes.0.text': 'edited' } });
      return { insertIds: ['99'] };
    });
    expect(await reconcileDatasetStorage(createContext().context)).toMatchObject({
      repaired: 0,
      skipped: 1
    });
    expect(await chunks().findOne({ _id: id })).toMatchObject({
      indexes: [{ ...index('2'), text: 'edited' }]
    });
    expect(await tasks().countDocuments({ type: 'writing', writeCompleted: true })).toBe(1);
    expect(await reconcileDatasetStorage(createContext().context)).toMatchObject({ repaired: 1 });
    expect(await db('dataset_collections').findOne({ _id: collectionId })).toMatchObject({
      training
    });
    expect(await db('usages').find({ teamId }).toArray()).toEqual([
      { _id: training.usageId, teamId, totalPoints: 73 }
    ]);
    expect(await db('usage_items').countDocuments({ teamId })).toBe(0);
    expect(enqueueDatasetTrainingBatch).not.toHaveBeenCalled();
  });

  it('rolls back reference updates on publish failure, retains the write receipt and retries without charging', async () => {
    const id = oid();
    await chunks().insertOne({ _id: id, ...scope, indexes: [index('2')] });
    // 写入期间登记过期，事务内关闭发布权必须失败，已写的 Mongo 引用也应回滚。
    mockVectorInsert.mockImplementationOnce(async () => {
      const expired = await tasks().updateOne(
        { type: 'writing', teamId: String(teamId) },
        { $set: { expiredTime: new Date(0) } }
      );
      expect(expired.modifiedCount).toBe(1);
      return { insertIds: ['99'] };
    });
    const { context, state } = createContext();
    await expect(reconcileDatasetStorage(context)).rejects.toThrow(
      'Failed to restore missing vectors'
    );
    expect(state()?.lastId).toBeNull();
    expect(await chunks().findOne({ _id: id })).toMatchObject({ indexes: [index('2')] });
    expect(await tasks().countDocuments({ type: 'writing', writeCompleted: true })).toBe(1);
    expect(await context.getFailedRecords()).toMatchObject([
      { stageKey: 'chunks', data: { chunkId: String(id) } }
    ]);
    expect(JSON.stringify(await context.getFailedRecords())).not.toContain('private');
    expect(await reconcileDatasetStorage(context)).toMatchObject({ repaired: 1 });
    expect(await context.getFailedRecords()).toEqual([]);
    expect(await db('usages').countDocuments({ teamId })).toBe(0);
    expect(await db('usage_items').countDocuments({ teamId })).toBe(0);
  });

  it('commits each repaired reference and its count together across a mid-batch interruption', async () => {
    const image = { ...index('4'), type: 'imageEmbedding', text: 'dataset/missing.jpg' };
    const first = { _id: oid(), ...scope, indexes: [image, index('2')] };
    const second = { _id: oid(), ...scope, indexes: [index('3')] };
    await chunks().insertMany([first, second]);
    const id = DATASET_STORAGE_MIGRATION_ID;
    let interrupt = true;
    const migrations = systemMigrations
      .filter((item) => item.id === id)
      .map((item) => ({
        ...item,
        run: (context: SystemMigrationContext) =>
          reconcileDatasetStorage({
            ...context,
            saveCheckpoint: async (...args) => {
              await context.saveCheckpoint(...args);
              if (interrupt && args[0].repaired === 2) {
                interrupt = false;
                throw new Error('Interrupted before commit');
              }
            }
          })
      }));
    const runner = createSystemMigrationRunner({
      migrations,
      logger: createContext().context.logger
    });
    try {
      await runner.start();
      await runner.tick();
      await startManualSystemMigration(id, migrations);
      await runner.wake();
      expect(await findSystemMigrationState(id)).toMatchObject({
        status: SystemMigrationStatusEnum.failed,
        checkpoint: {
          lastId: String(first._id),
          chunks: 1,
          repaired: 1,
          matched: 0,
          skipped: 1,
          skippedIds: [String(first._id)]
        }
      });
      expect(await chunks().findOne({ _id: first._id })).toMatchObject({
        indexes: [image, index('100')]
      });
      expect(await chunks().findOne({ _id: second._id })).toMatchObject(second);

      await retrySystemMigration(id, migrations);
      await runner.wake();
      expect(await findSystemMigrationState(id)).toMatchObject({
        status: SystemMigrationStatusEnum.succeeded,
        result: {
          chunks: 2,
          repaired: 2,
          skipped: 1,
          skippedIds: String(first._id),
          protectedCount: 1
        }
      });
      expect(await chunks().findOne({ _id: second._id })).toMatchObject({
        indexes: [index('102')]
      });
      expect(mockVectorInsert).toHaveBeenCalledTimes(3);
    } finally {
      runner.stop();
      await runner.tick();
    }
  });

  it('reports lost vector receipts as uncertain without exposing inputs or replaying the insert', async () => {
    const { context } = createContext();
    const doc = { _id: oid(), ...scope, indexes: [index('2')] };
    await chunks().insertOne(doc);
    mockVectorInsert.mockRejectedValueOnce(new Error('private index text'));
    await expect(reconcileDatasetStorage(context)).rejects.toThrow('outcome unknown');
    expect(await chunks().findOne({ _id: doc._id })).toMatchObject(doc);
    expect(mockVectorInsert).toHaveBeenCalledOnce();
    expect(await tasks().countDocuments({ type: 'writing' })).toBe(1);
    const failed = await context.getFailedRecords();
    expect(failed[0]?.reason.message).toContain('unknown');
    expect(JSON.stringify(failed)).not.toContain('private');
  });

  it.each([true, false])(
    'verifies the persisted checkpoint and new references on an ambiguous Mongo commit (committed=%s)',
    async (committed) => {
      const { context } = createContext();
      const doc = { _id: oid(), ...scope, indexes: [index('2')] };
      await chunks().insertOne(doc);
      const original = transaction.runInTransaction;
      vi.spyOn(transaction, 'runInTransaction').mockImplementationOnce(async (action, options) => {
        if (committed) await original(action, options);
        throw new DbTransactionOutcomeUnknownError(new Error('private index text'));
      });
      if (committed) {
        expect(await reconcileDatasetStorage(context)).toMatchObject({ repaired: 1 });
        expect(await context.getFailedRecords()).toEqual([]);
      } else {
        await expect(reconcileDatasetStorage(context)).rejects.toThrow('outcome unknown');
        expect(await tasks().countDocuments({ type: 'writing' })).toBe(1);
      }
      expect((await chunks().findOne({ _id: doc._id }))?.indexes).toEqual([
        index(committed ? '100' : '2')
      ]);
      expect(mockVectorInsert).toHaveBeenCalledOnce();
    }
  );

  it('recovers an acknowledged deletion page after losing the commit response', async () => {
    const { context } = createContext();
    await chunks().insertOne({ ...scope, indexes: [index('1')] });
    rows.push(physical('9'));
    const original = transaction.runInTransaction;
    vi.spyOn(transaction, 'runInTransaction').mockImplementationOnce(async (action, options) => {
      await original(action, options);
      throw new DbTransactionOutcomeUnknownError();
    });
    expect(await reconcileDatasetStorage(context)).toMatchObject({ retired: 1, vectors: 2 });
    expect(await tasks().countDocuments({ type: 'deleting' })).toBe(1);
  });

  it('does not advance or register deletes after lease loss and does not duplicate committed work on resume', async () => {
    const { context, controller, state } = createContext();
    await chunks().insertOne({ ...scope, indexes: [index('1')] });
    vi.mocked(vectors.listVectorRows)
      .mockResolvedValueOnce([physical('1')])
      .mockImplementationOnce(async () => {
        controller.abort(new Error('lost lease'));
        return [physical('1'), physical('9')];
      });
    await expect(reconcileDatasetStorage(context)).rejects.toThrow('lost lease');
    expect(state()?.after).toBeNull();
    expect(await tasks().countDocuments({ type: 'deleting' })).toBe(0);
    const resume = {
      ...context,
      signal: new AbortController().signal,
      assertActive: async () => {}
    };
    rows.push(physical('9'));
    await expect(
      reconcileDatasetStorage({
        ...resume,
        saveCheckpoint: async () => {
          throw new Error('crash');
        }
      })
    ).rejects.toThrow('crash');
    expect(await tasks().countDocuments({ type: 'deleting' })).toBe(0);
    expect(state()?.after).toBeNull();
    await expect(
      reconcileDatasetStorage({
        ...resume,
        reportProgress: async (step) => {
          if (step.key === 'vectors' && step.current === 2) {
            await processVectorTasks();
            rows = rows.filter((row) => row.id !== '9');
            throw new Error('stopped after consumption');
          }
        }
      })
    ).rejects.toThrow('stopped after consumption');
    expect(mockVectorDelete).toHaveBeenCalledOnce();
    expect(await tasks().countDocuments({ type: 'deleting' })).toBe(0);
    expect(await reconcileDatasetStorage(resume)).toMatchObject({ vectors: 2, retired: 1 });
    expect(await tasks().countDocuments({ type: 'deleting' })).toBe(0);
  });

  it('safely skips non-array and non-object chunk indexes without throwing Mongo $map errors', async () => {
    const { context, state } = createContext();
    const scalarIndexesChunk = { _id: oid(), ...scope, indexes: 'legacy-corrupted' };
    const nullIndexesChunk = { _id: oid(), ...scope, indexes: null };
    const mixedItemsChunk = {
      _id: oid(),
      ...scope,
      indexes: [null, 'scalar-item', 42, index('1')]
    };
    await chunks().insertMany([scalarIndexesChunk, nullIndexesChunk, mixedItemsChunk]);

    const result = await reconcileDatasetStorage(context);

    expect(result).toMatchObject({ chunks: 3, repaired: 0, skipped: 1, retired: 0 });
    expect(state()).toMatchObject({ matched: 1 });
    expect(await chunks().findOne({ _id: scalarIndexesChunk._id })).toMatchObject({
      indexes: 'legacy-corrupted'
    });
    expect(await chunks().findOne({ _id: mixedItemsChunk._id })).toMatchObject({
      indexes: mixedItemsChunk.indexes
    });
    expect(await tasks().countDocuments({ type: 'deleting' })).toBe(0);
  });

  it('fails chunk scan on non-array object indexes with failedRecords and handles single-object liveRows safely in scanVectors', async () => {
    const { context } = createContext();
    const objectIndexes = index('1');
    const objectChunk = {
      _id: oid(),
      ...scope,
      indexes: objectIndexes
    };
    await chunks().insertOne(objectChunk);

    await expect(reconcileDatasetStorage(context)).rejects.toThrow('Invalid chunk reference');
    expect(await context.getFailedRecords()).toMatchObject([
      {
        stageKey: 'chunks',
        data: { chunkId: String(objectChunk._id) },
        reason: { message: 'Invalid non-array object indexes' }
      }
    ]);
    expect(await chunks().findOne({ _id: objectChunk._id })).toMatchObject({
      indexes: objectIndexes
    });
    expect(await tasks().countDocuments({ type: 'deleting' })).toBe(0);

    // 即使跳过第一阶段直接从 scanVectors 反查，单对象 indexes 命中 'indexes.dataId' 也不抛错且不会误登记为孤儿向量
    const directState = await scanVectors(createContext().context, {
      storeKey: getVectorStoreKey(),
      endId: String(objectChunk._id),
      before: Date.now(),
      lastId: String(objectChunk._id),
      after: null,
      chunksDone: true,
      vectorsDone: false,
      matched: 1,
      chunks: 1,
      repaired: 0,
      skipped: 0,
      skippedIds: [],
      vectors: 0,
      protectedCount: 0,
      retired: 0
    });
    expect(directState).toMatchObject({ vectors: 1, retired: 0 });
    expect(await tasks().countDocuments({ type: 'deleting' })).toBe(0);
  });
});
