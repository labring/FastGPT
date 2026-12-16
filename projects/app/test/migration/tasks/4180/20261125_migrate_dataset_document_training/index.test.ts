import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mongo } from 'mongoose';
import type z from 'zod';
import type { SystemMigrationFailedRecord } from '@fastgpt/global/migration/schema';
import { SystemMigrationProgressInputSchema } from '@fastgpt/global/migration/schema';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import type { SystemMigrationContext } from '@/migration/registry';
import { migrateDatasetDocumentTraining } from '@/migration/tasks/4180/20261125_migrate_dataset_document_training';
import {
  loadTrainingMigrationErrorTranslations,
  trainingMigrationError
} from '@/migration/tasks/4180/20261125_migrate_dataset_document_training/errors';
import { getMigrationUsageId } from '@/migration/tasks/4180/20261125_migrate_dataset_document_training/billing';
import {
  CheckpointSchema,
  TEMP_REBUILDING_INDEX_NAME,
  cleanupTemporaryRebuildingIndex,
  ensureRebuildingQueryIndex
} from '@/migration/tasks/4180/20261125_migrate_dataset_document_training/snapshot';
import { Types, connectionMongo } from '@fastgpt/service/common/mongo';
import { S3Buckets } from '@fastgpt/service/common/s3/config/constants';

vi.unmock(import('@fastgpt/service/common/mongo/sessionRun'));

const balance = vi.hoisted(() => ({ check: vi.fn() }));
vi.mock('@/service/core/dataset/training/documentReconcile', () => ({
  reconcileDatasetTrainingDocuments: vi.fn().mockResolvedValue(undefined)
}));
vi.mock('@fastgpt/service/support/permission/teamLimit', () => ({
  checkTeamAIPoints: balance.check
}));
vi.mock('@fastgpt/service/support/wallet/sub/utils', () => ({
  teamPoint: { clearTeamPointsCache: vi.fn().mockResolvedValue(undefined) }
}));
vi.mock('@/migration/constants', () => ({ systemMigrationBatchSize: 1 }));

const migrationId = '20261125_migrate_dataset_document_training';
const migrated = { documentTrainingMigrationId: migrationId };

const createContext = () => {
  let checkpoint: Record<string, unknown> | undefined;
  let failedRecords: SystemMigrationFailedRecord[] = [];
  return {
    migrationId,
    runId: 'test',
    signal: new AbortController().signal,
    getCheckpoint: async <T>(schema: z.ZodType<T>) =>
      checkpoint === undefined ? undefined : schema.parse(checkpoint),
    saveCheckpoint: vi.fn(async (value: Record<string, unknown>) => {
      checkpoint = structuredClone(value);
    }),
    getFailedRecords: async () => failedRecords,
    reportFailedRecords: vi.fn(async (records: SystemMigrationFailedRecord[]) => {
      failedRecords = structuredClone(records);
    }),
    reportProgress: vi.fn<SystemMigrationContext['reportProgress']>(async (progress) => {
      SystemMigrationProgressInputSchema.parse(progress);
    }),
    assertActive: vi.fn(async () => {}),
    fail: async (error) => {
      if (error.failedRecords) failedRecords = structuredClone(error.failedRecords);
      throw new Error(error.message);
    },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  } satisfies SystemMigrationContext;
};

beforeAll(loadTrainingMigrationErrorTranslations);

beforeEach(() => {
  balance.check.mockReset().mockResolvedValue(undefined);
});

const getDb = () => {
  const db = connectionMongo.connection.db;
  if (!db) throw new Error('Test MongoDB unavailable');
  return db;
};
const id = (n: number) => new Types.ObjectId(n.toString(16).padStart(24, '0'));
const scope = { teamId: id(61), tmbId: id(62), datasetId: id(63), collectionId: id(64) };

const seedDocument = async () => {
  await getDb().collection('datasets').insertOne({
    _id: scope.datasetId,
    teamId: scope.teamId,
    type: 'dataset',
    vectorModelId: 'vector'
  });
  await getDb().collection('dataset_collections').insertOne({
    _id: scope.collectionId,
    teamId: scope.teamId,
    tmbId: scope.tmbId,
    datasetId: scope.datasetId,
    type: 'file',
    name: 'legacy document'
  });
};

describe('文档级训练存量迁移', () => {
  it('空库完成所有公开阶段', async () => {
    const context = createContext();
    expect(await migrateDatasetDocumentTraining(context)).toMatchObject({
      legacyTasks: 0,
      candidateData: 0,
      documents: 0
    });
    expect(
      context.reportProgress.mock.calls
        .map(([progress]) => progress)
        .filter(({ status }) => status === 'succeeded')
        .map(({ key }) => key)
    ).toEqual(['preflight', 'legacyTasks', 'remainingData', 'verifyPrepared', 'validation']);
  });

  it('QA 正文不一致时阻止整批发布，修正后重新核对并发布', async () => {
    await seedDocument();
    const otherCollectionId = id(65);
    const db = getDb();
    const collections = db.collection('dataset_collections');
    const qa = db.collection('dataset_qa_trainings');
    await collections.insertOne({
      _id: otherCollectionId,
      teamId: scope.teamId,
      tmbId: scope.tmbId,
      datasetId: scope.datasetId,
      type: 'file',
      name: 'second legacy document'
    });
    await db.collection('dataset_trainings').insertMany([
      { _id: id(1), ...scope, mode: 'qa', q: 'first text', retryCount: 3 },
      {
        _id: id(2),
        ...scope,
        collectionId: otherCollectionId,
        mode: 'qa',
        q: 'second text',
        retryCount: 3
      }
    ]);

    const context = createContext();
    const report = context.reportProgress.getMockImplementation();
    context.reportProgress.mockImplementation(async (progress) => {
      await report?.(progress);
      if (progress.key === 'remainingData' && progress.status === 'succeeded') {
        await qa.updateOne({ _id: id(2) }, { $set: { q: 'changed text' } });
      }
    });

    await expect(migrateDatasetDocumentTraining(context)).rejects.toThrow(
      trainingMigrationError('unresolvedSourceRecords')
    );
    expect(await qa.countDocuments()).toBe(2);
    expect(await context.getFailedRecords()).toEqual([
      {
        stageKey: 'verifyPrepared',
        data: { sourceStage: 'legacyTasks', id: String(id(2)) },
        reason: { message: trainingMigrationError('preparedTargetMismatch', String(id(2))) }
      }
    ]);
    expect(await context.getCheckpoint(CheckpointSchema)).not.toHaveProperty('verification');
    expect(await collections.countDocuments({ training: { $exists: true } })).toBe(0);
    expect(await db.collection('usages').countDocuments()).toBe(0);
    expect(balance.check).not.toHaveBeenCalled();

    await qa.updateOne({ _id: id(2) }, { $set: { q: 'second text' } });
    await expect(migrateDatasetDocumentTraining(context)).resolves.toMatchObject({
      qa: 2,
      documents: 2
    });
    expect(await context.getFailedRecords()).toEqual([]);
    expect(await context.getCheckpoint(CheckpointSchema)).toMatchObject({
      verification: { result: { qa: 2, legacyTasks: 2, documents: 2 } }
    });
    expect(await collections.countDocuments({ 'training.status': 'active' })).toBe(2);
  });

  it('首次发布中断后重试会再次核对待发布数据', async () => {
    await seedDocument();
    const db = getDb();
    const qa = db.collection('dataset_qa_trainings');
    await db.collection('dataset_trainings').insertOne({
      _id: id(1),
      ...scope,
      mode: 'qa',
      q: 'prepared text',
      retryCount: 3
    });
    const context = createContext();
    balance.check.mockRejectedValueOnce(new Error('balance lookup interrupted'));
    await expect(migrateDatasetDocumentTraining(context)).rejects.toThrow(
      'balance lookup interrupted'
    );
    expect(await db.collection('usages').countDocuments()).toBe(0);

    await qa.updateOne({ _id: id(1) }, { $set: { q: 'changed before the first publication' } });
    await expect(migrateDatasetDocumentTraining(context)).rejects.toThrow(
      trainingMigrationError('unresolvedSourceRecords')
    );
    expect(await context.getFailedRecords()).toEqual([
      {
        stageKey: 'verifyPrepared',
        data: { sourceStage: 'legacyTasks', id: String(id(1)) },
        reason: { message: trainingMigrationError('preparedTargetMismatch', String(id(1))) }
      }
    ]);
    expect(
      await db.collection('dataset_collections').findOne({ _id: scope.collectionId })
    ).not.toHaveProperty('training');
    expect(await db.collection('usages').countDocuments()).toBe(0);

    await qa.updateOne({ _id: id(1) }, { $set: { q: 'prepared text' } });
    await expect(migrateDatasetDocumentTraining(context)).resolves.toMatchObject({
      qa: 1,
      documents: 1
    });
  });

  it.each(['receipt', 'source', 'digest'] as const)(
    '封存快照缺少 %s 时阻止发布',
    async (missing) => {
      await seedDocument();
      const db = getDb();
      await db.collection('dataset_trainings').insertOne({
        _id: id(1),
        ...scope,
        mode: 'parse',
        retryCount: 3
      });
      const snapshot = db.collection('migration_20261125_dataset_training_tasks');
      const context = createContext();
      context.reportProgress.mockImplementation(async (progress) => {
        SystemMigrationProgressInputSchema.parse(progress);
        if (progress.key !== 'verifyPrepared' || progress.current !== 0) return;
        if (missing === 'receipt') {
          await snapshot.updateOne({ _id: id(1) }, { $unset: { receipt: '' } });
        } else if (missing === 'source') {
          await snapshot.deleteOne({ _id: id(1) });
        } else {
          await snapshot.updateOne(
            { _id: id(1) },
            { $set: { receipt: { kind: 'parse', targetId: scope.collectionId } } }
          );
        }
      });

      await expect(migrateDatasetDocumentTraining(context)).rejects.toThrow(
        missing === 'source'
          ? trainingMigrationError('incompleteSnapshot', 'legacyTasks')
          : trainingMigrationError('unresolvedSourceRecords')
      );
      if (missing !== 'source') {
        expect(await context.getFailedRecords()).toEqual([
          {
            stageKey: 'verifyPrepared',
            data: { sourceStage: 'legacyTasks', id: String(id(1)) },
            reason: { message: trainingMigrationError('preparedReceiptInvalid') }
          }
        ]);
      }
      expect(await db.collection('usages').countDocuments()).toBe(0);
      expect(
        await db.collection('dataset_collections').findOne({ _id: scope.collectionId })
      ).not.toHaveProperty('training');
    }
  );

  it('待重建分块的正式索引引用不同于写前值时阻止发布', async () => {
    await seedDocument();
    const db = getDb();
    const data = db.collection('dataset_datas');
    await data.insertOne({
      _id: id(1),
      ...scope,
      q: 'original text',
      indexes: [{ dataId: 'original-vector', text: 'original text' }],
      indexStatus: 'rebuildIndexRunning'
    });
    const context = createContext();
    context.reportProgress.mockImplementation(async (progress) => {
      SystemMigrationProgressInputSchema.parse(progress);
      if (progress.key === 'verifyPrepared' && progress.current === 0) {
        await data.updateOne({ _id: id(1) }, { $set: { 'indexes.0.dataId': 'another-vector' } });
      }
    });

    await expect(migrateDatasetDocumentTraining(context)).rejects.toThrow(
      trainingMigrationError('unresolvedSourceRecords')
    );
    expect(await context.getFailedRecords()).toEqual([
      {
        stageKey: 'verifyPrepared',
        data: { sourceStage: 'remainingData', id: String(id(1)) },
        reason: { message: trainingMigrationError('preparedTargetMismatch', String(id(1))) }
      }
    ]);
    expect(await db.collection('usages').countDocuments()).toBe(0);
  });

  it.each(['extra', 'parse', 'parseExtra', 'runnable'] as const)(
    '待发布轮次异常 %s 时阻止发布，修正后可以重试',
    async (mismatch) => {
      await seedDocument();
      const db = getDb();
      await db.collection('dataset_trainings').insertOne({
        _id: id(1),
        ...scope,
        mode: 'parse',
        retryCount: 3
      });
      const snapshot = db.collection<{ _id: string }>('migration_20261125_dataset_training_tasks');
      const collectionId = mismatch === 'extra' ? id(65) : scope.collectionId;
      const roundId = `round:${collectionId}`;
      const changes = {
        parse: { 'parse.status': 'error' },
        parseExtra: { 'parse.unexpectedPayload': 'unexpected' },
        runnable: { runnable: false }
      };
      let changed = false;
      const context = createContext();
      context.reportProgress.mockImplementation(async (progress) => {
        SystemMigrationProgressInputSchema.parse(progress);
        if (progress.key !== 'verifyPrepared' || progress.current !== 0 || changed) return;
        if (mismatch === 'extra') {
          await snapshot.insertOne({ _id: roundId, ...scope, collectionId, runnable: true });
        } else {
          await snapshot.updateOne({ _id: roundId }, { $set: changes[mismatch] });
        }
        changed = true;
      });

      await expect(migrateDatasetDocumentTraining(context)).rejects.toThrow(
        trainingMigrationError('unresolvedSourceRecords')
      );
      expect(await context.getFailedRecords()).toEqual([
        {
          stageKey: 'verifyPrepared',
          data: { sourceStage: 'round', id: String(collectionId) },
          reason: { message: trainingMigrationError('preparedRoundMismatch') }
        }
      ]);
      expect(await db.collection('usages').countDocuments()).toBe(0);

      if (mismatch === 'extra') {
        await snapshot.deleteOne({ _id: roundId });
      } else {
        await snapshot.updateOne(
          { _id: roundId },
          { $set: { runnable: true, parse: { status: 'active' } } }
        );
      }
      await expect(migrateDatasetDocumentTraining(context)).resolves.toMatchObject({
        documents: 1
      });
      expect(await context.getFailedRecords()).toEqual([]);
    }
  );

  it('只迁入最新的解析任务，旧表标记和断点防止重复发布', async () => {
    await seedDocument();
    const tasks = getDb().collection('dataset_trainings');
    const oldest = { _id: id(1), ...scope, mode: 'parse', retryCount: 3, indexSize: 'obsolete' };
    const latest = {
      _id: id(2),
      ...scope,
      mode: 'parse',
      retryCount: 0,
      errorMsg: 'source file is missing'
    };
    await tasks.insertMany([oldest, latest]);

    const context = createContext();
    const save = context.saveCheckpoint.getMockImplementation();
    if (!save) throw new Error('Test checkpoint writer unavailable');
    let interrupted = false;
    context.saveCheckpoint.mockImplementation(async (checkpoint) => {
      if (!interrupted && (await tasks.countDocuments(migrated)) > 0) {
        interrupted = true;
        throw new Error('interrupted after staging a legacy task');
      }
      await save(checkpoint);
    });

    await expect(migrateDatasetDocumentTraining(context)).rejects.toThrow(
      'interrupted after staging a legacy task'
    );
    const collections = getDb().collection('dataset_collections');
    const usages = getDb().collection('usages');
    expect(await tasks.countDocuments(migrated)).toBe(1);
    expect(await collections.findOne({ _id: scope.collectionId })).not.toHaveProperty('training');
    expect(await usages.countDocuments()).toBe(0);

    expect(await migrateDatasetDocumentTraining(context)).toMatchObject({
      legacyTasks: 2,
      documents: 1,
      parse: 1,
      duplicateParse: 1
    });
    const published = await collections.findOne({ _id: scope.collectionId });
    expect(published?.training.parse).toEqual({
      status: 'error',
      errorMsg: 'source file is missing'
    });
    expect(await usages.countDocuments({ trainingCollectionId: scope.collectionId })).toBe(1);
    expect(await getDb().collection('usage_items').countDocuments()).toBe(1);
    expect(await tasks.find().sort({ _id: 1 }).toArray()).toEqual([
      { ...oldest, ...migrated },
      { ...latest, ...migrated }
    ]);

    // 模拟任务结束后运维清理快照，同样可以通过旧表标记跳过已迁任务。
    await getDb().collection('migration_20261125_dataset_training_tasks').drop();
    expect(await migrateDatasetDocumentTraining(createContext())).toMatchObject({
      legacyTasks: 0,
      documents: 0
    });
    expect(await collections.findOne({ _id: scope.collectionId })).toEqual(published);
    expect(await usages.countDocuments()).toBe(1);
  });

  it('续拷中断快照，TTL 缺失时先失败，补回备份后保持原上界继续', async () => {
    await seedDocument();
    const tasks = getDb().collection('dataset_trainings');
    const records = [
      { _id: id(1), ...scope, mode: 'qa', q: 'original QA', retryCount: 3 },
      { _id: id(2), ...scope, mode: 'parse', retryCount: 3 }
    ];
    await tasks.insertMany(records);
    const context = createContext();
    const save = context.saveCheckpoint.getMockImplementation();
    if (!save) throw new Error('Test checkpoint writer unavailable');

    context.saveCheckpoint
      .mockImplementationOnce(save)
      .mockRejectedValueOnce(new Error('snapshot copy interrupted'));
    await expect(migrateDatasetDocumentTraining(context)).rejects.toThrow(
      'snapshot copy interrupted'
    );
    await tasks.deleteOne({ _id: id(2) }); // 在临时测试库模拟 TTL 删除尚未拷贝的尾记录。
    await expect(migrateDatasetDocumentTraining(context)).rejects.toThrow(
      trainingMigrationError('incompleteSnapshot', 'legacyTasks')
    );
    expect(await getDb().collection('usages').countDocuments()).toBe(0);
    expect(await getDb().collection('dataset_qa_trainings').countDocuments()).toBe(0);

    const backup = records[1];
    if (!backup) throw new Error('Test backup unavailable');
    await getDb()
      .collection('migration_20261125_dataset_training_tasks')
      .insertOne({ _id: backup._id, source: backup });
    expect(await migrateDatasetDocumentTraining(context)).toMatchObject({
      legacyTasks: 2,
      parse: 1,
      qa: 1
    });
    expect(await tasks.find().toArray()).toEqual([{ ...records[0], ...migrated }]);
  });

  it('修复快照后从原断点继续，旧任务正文保留', async () => {
    await seedDocument();
    const tasks = getDb().collection('dataset_trainings');
    const data = getDb().collection('dataset_datas');
    const snapshots = getDb().collection('migration_20261125_dataset_training_tasks');
    const task = {
      _id: id(1),
      ...scope,
      dataId: id(2),
      mode: 'index',
      retryCount: 3,
      q: 'Saved text',
      imageDescMap: 'invalid map'
    };
    await tasks.insertOne(task);
    await data.insertOne({ _id: task.dataId, ...scope, q: task.q, indexStatus: 'indexing' });
    const context = createContext();

    await expect(migrateDatasetDocumentTraining(context)).rejects.toThrow(
      trainingMigrationError('unresolvedSourceRecords')
    );
    const editable = { _id: task._id, receipt: { $exists: false } };
    await snapshots.updateOne(editable, { $set: { repair: { collectionId: id(99) } } });
    await expect(migrateDatasetDocumentTraining(context)).rejects.toThrow(
      trainingMigrationError('unresolvedSourceRecords')
    );
    expect(await getDb().collection('usages').countDocuments()).toBe(0);

    const imageDescMap = { 'saved-image': 'description from the backup' };
    await snapshots.updateOne(editable, { $set: { repair: { imageDescMap } } });
    expect(await migrateDatasetDocumentTraining(context)).toMatchObject({
      legacyTasks: 1,
      data: 1
    });
    expect(await data.findOne({ _id: task.dataId })).toMatchObject({
      indexStatus: 'index',
      imageDescMap
    });
    const snapshot = await snapshots.findOne({ _id: task._id });
    expect(snapshot).toMatchObject({ source: { imageDescMap }, receipt: { kind: 'data' } });
    expect(snapshot).not.toHaveProperty('repair');
    expect(await tasks.findOne({ _id: task._id })).toEqual({ ...task, ...migrated });
    expect(await context.getFailedRecords()).toEqual([]);
  });

  it('分别续拷状态和旧布尔标记，交叉候选只计一次', async () => {
    await seedDocument();
    const data = getDb().collection('dataset_datas');
    const snapshots = getDb().collection('migration_20261125_dataset_training_data');
    const chunk = {
      ...scope,
      q: 'Saved text',
      indexes: [{ dataId: 'saved-vector', text: 'Saved text', type: 'default' }]
    };
    await data.insertMany([
      { _id: id(1), ...chunk, rebuilding: true },
      { _id: id(2), ...chunk, rebuilding: true, indexStatus: 'waitingRebuild' },
      { _id: id(3), ...chunk, indexStatus: 'rebuildIndexPending' }
    ]);
    const context = createContext();
    const save = context.saveCheckpoint.getMockImplementation();
    if (!save) throw new Error('Test checkpoint writer unavailable');
    context.saveCheckpoint
      .mockImplementationOnce(save)
      .mockRejectedValueOnce(new Error('data snapshot copy interrupted'));

    await expect(migrateDatasetDocumentTraining(context)).rejects.toThrow(
      'data snapshot copy interrupted'
    );
    expect(await snapshots.find({}, { projection: { _id: 1 } }).toArray()).toEqual([
      { _id: id(3) }
    ]);

    expect(await migrateDatasetDocumentTraining(context)).toMatchObject({
      candidateData: 3,
      data: 3
    });
    expect(await snapshots.countDocuments()).toBe(3);
    expect(await data.countDocuments({ indexStatus: 'rebuildIndexPending' })).toBe(3);
    expect(await data.countDocuments({ rebuilding: { $exists: true } })).toBe(0);
    expect(await getDb().collection('usages').countDocuments()).toBe(1);
  });

  it('沿用有向量的分块，恢复索引草稿、QA 和两类重建，在发布时查询余额', async () => {
    await seedDocument();
    const data = getDb().collection('dataset_datas');
    const indexes = [{ dataId: 'old-vector', type: 'default', text: 'existing index' }];
    const indexed = {
      _id: id(11),
      ...scope,
      indexStatus: 'indexed',
      q: 'keep searchable',
      indexes
    };
    const fullText = {
      _id: id(92),
      ...scope,
      dataId: indexed._id,
      fullTextToken: 'keep searchable'
    };
    await getDb().collection('dataset_data_texts').insertOne(fullText);
    const imageId = `dataset/${scope.datasetId}/old.png`;
    await data.insertMany([
      indexed,
      {
        _id: id(12),
        ...scope,
        indexStatus: 'indexing',
        q: 'pre-created',
        a: 'replace me',
        imageId,
        indexes: []
      },
      { _id: id(13), ...scope, indexStatus: 'rebuildIndexRunning', q: 'rebuild', indexes },
      {
        _id: id(14),
        ...scope,
        indexStatus: 'rebuildSynonymFailed',
        q: 'unpaid rebuild',
        indexes,
        synonymVersion: 2,
        synonymRebuildingVersion: 3,
        indexErrorMsg: 'common:code_error.team_error.ai_points_not_enough'
      },
      {
        _id: id(15),
        ...scope,
        indexStatus: 'rebuildIndexFailed',
        q: 'failed rebuild',
        indexes,
        indexErrorMsg: 'original rebuild error'
      },
      { _id: id(16), ...scope, indexStatus: 'indexing', q: 'orphaned saved text', indexes: [] },
      {
        _id: id(17),
        ...scope,
        indexStatus: 'waitingRebuild',
        q: 'historical synonym',
        indexes,
        synonymVersion: 1
      },
      {
        _id: id(18),
        ...scope,
        indexStatus: 'error',
        indexErrorMsg: 'Training task deleted',
        q: 'cancelled chunk',
        indexes: []
      }
    ]);
    const tasks = getDb().collection('dataset_trainings');
    const legacy = [
      { _id: id(1), ...scope, mode: 'index', dataId: id(11), retryCount: 3 },
      {
        _id: id(2),
        ...scope,
        mode: 'imageParse',
        dataId: id(12),
        q: '',
        a: '',
        indexSize: 128,
        imageDescMap: { [imageId]: 'description' },
        indexes: [{ type: 'custom', text: 'kept draft' }],
        retryCount: 3
      },
      {
        _id: id(3),
        ...scope,
        mode: 'qa',
        q: 'QA input',
        chunkIndex: 4,
        dataMetadata: { keep: true },
        retryCount: 3
      },
      { _id: id(4), ...scope, mode: 'chunk', q: 'historical text', retryCount: 3 },
      { _id: id(5), ...scope, mode: 'rebuild', dataId: id(17), synonymVersion: 5, retryCount: 3 }
    ];
    await tasks.insertMany(legacy);
    balance.check.mockRejectedValue(TeamErrEnum.aiPointsNotEnough);
    const context = createContext();
    context.reportProgress.mockImplementation(async (progress) => {
      SystemMigrationProgressInputSchema.parse(progress);
      if (progress.key === 'validation' && progress.status === 'running') {
        expect(balance.check).not.toHaveBeenCalled();
        expect(
          await getDb().collection('dataset_collections').findOne({ _id: scope.collectionId })
        ).not.toHaveProperty('training');
        balance.check.mockResolvedValue(undefined);
      }
    });
    const result = await migrateDatasetDocumentTraining(context);
    expect(result).toMatchObject({
      legacyTasks: 5,
      candidateData: 6,
      documents: 1,
      qa: 1,
      indexed: 1,
      data: 7,
      coveredData: 1,
      rebuildSource: 1
    });
    expect(balance.check).toHaveBeenCalledOnce();
    expect(await data.findOne({ _id: id(11) })).toEqual(indexed);
    expect(await getDb().collection('dataset_data_texts').findOne({ _id: fullText._id })).toEqual(
      fullText
    );
    expect(await data.findOne({ _id: id(12) })).toMatchObject({
      q: '',
      a: '',
      imageId,
      indexStatus: 'imageParse',
      trainingIndexSize: 128,
      draftIndexes: [{ type: 'custom', text: 'kept draft' }],
      indexes: []
    });
    expect(await data.findOne({ _id: id(13) })).toMatchObject({
      indexStatus: 'rebuildIndexPending',
      indexes
    });
    expect(await data.findOne({ _id: id(14) })).toMatchObject({
      indexStatus: 'rebuildSynonymPending',
      synonymVersion: 2,
      synonymRebuildingVersion: 3,
      indexes
    });
    expect(await data.findOne({ _id: id(14) })).not.toHaveProperty('indexErrorMsg');
    expect(await data.findOne({ _id: id(15) })).toMatchObject({
      indexStatus: 'rebuildIndexPending',
      indexError: true,
      indexErrorMsg: 'original rebuild error',
      indexes
    });
    expect(await data.findOne({ _id: id(16) })).toMatchObject({
      indexStatus: 'index',
      indexError: true,
      indexErrorMsg: trainingMigrationError('legacyIndexTaskMissing'),
      q: 'orphaned saved text'
    });
    expect(await data.findOne({ _id: id(17) })).toMatchObject({
      indexStatus: 'rebuildSynonymPending',
      synonymVersion: 1,
      synonymRebuildingVersion: 5,
      indexes
    });
    expect(await data.findOne({ _id: id(18) })).toMatchObject({
      indexStatus: 'error',
      indexErrorMsg: 'Training task deleted',
      q: 'cancelled chunk',
      indexes: []
    });
    expect(await data.findOne({ _id: id(18) })).not.toHaveProperty('indexError');
    expect(await data.findOne({ _id: id(4) })).toMatchObject({
      indexStatus: 'index',
      indexes: [],
      q: 'historical text'
    });
    expect(
      await getDb()
        .collection('dataset_qa_trainings')
        .findOne({ _id: id(3) })
    ).toMatchObject({
      q: 'QA input',
      chunkIndex: 4,
      dataMetadata: { keep: true },
      status: 'active'
    });
    const document = await getDb()
      .collection('dataset_collections')
      .findOne({ _id: scope.collectionId });
    expect(document?.training).toMatchObject({ status: 'active' });
    expect(document?.training).not.toHaveProperty('pausedAt');
    expect(await tasks.find().sort({ _id: 1 }).toArray()).toEqual(
      legacy.map((row) => ({ ...row, ...migrated }))
    );
  });

  it('发布后中断，重试沿用发布记录并保留 Worker 已推进的状态', async () => {
    await seedDocument();
    const source = { _id: id(1), ...scope, mode: 'parse', retryCount: 3 };
    const tasks = getDb().collection('dataset_trainings');
    await tasks.insertOne(source);
    const context = createContext();
    const collections = getDb().collection('dataset_collections');
    let interrupted = false;
    context.reportProgress.mockImplementation(async (progress) => {
      SystemMigrationProgressInputSchema.parse(progress);
      if (!interrupted && progress.key === 'validation' && progress.status === 'succeeded') {
        interrupted = true;
        expect(await collections.findOne({ _id: scope.collectionId })).toHaveProperty(
          'training.parse.status',
          'active'
        );
        await collections.updateOne({ _id: scope.collectionId }, { $unset: { training: '' } });
        await getDb()
          .collection('usages')
          .updateOne({ trainingCollectionId: scope.collectionId }, { $set: { totalPoints: 42 } });
        throw new Error('interrupted after publishing training');
      }
    });

    await expect(migrateDatasetDocumentTraining(context)).rejects.toThrow(
      'interrupted after publishing training'
    );
    expect(await migrateDatasetDocumentTraining(context)).toMatchObject({
      legacyTasks: 1,
      documents: 1,
      parse: 1
    });
    expect(await collections.findOne({ _id: scope.collectionId })).not.toHaveProperty('training');
    expect(await tasks.findOne()).toEqual({ ...source, ...migrated });
    expect(await getDb().collection('usages').countDocuments()).toBe(1);
    expect(await getDb().collection('usages').findOne()).toHaveProperty('totalPoints', 42);
  });

  it('按当前分块状态处理封存后已经完成的索引', async () => {
    await seedDocument();
    const data = getDb().collection('dataset_datas');
    const indexes = [{ dataId: 'saved-vector', text: 'Saved text' }];
    await data.insertOne({ _id: id(1), ...scope, q: 'Saved text', indexStatus: 'indexing' });
    const context = createContext();
    context.reportProgress.mockImplementation(async (progress) => {
      SystemMigrationProgressInputSchema.parse(progress);
      if (progress.key === 'remainingData' && progress.status === 'running') {
        await data.updateOne({ _id: id(1) }, { $set: { indexStatus: 'indexed', indexes } });
      }
    });

    const find = vi.spyOn(mongo.Collection.prototype, 'find');
    try {
      expect(await migrateDatasetDocumentTraining(context)).toMatchObject({
        candidateData: 1,
        indexed: 1,
        documents: 0
      });
      expect(find).toHaveBeenCalledWith(
        { _id: { $in: [id(1)] } },
        {
          projection: {
            teamId: 1,
            datasetId: 1,
            collectionId: 1,
            indexStatus: 1,
            rebuilding: 1,
            indexes: 1
          }
        }
      );
    } finally {
      find.mockRestore();
    }
    expect(await data.findOne({ _id: id(1) })).toMatchObject({ indexStatus: 'indexed', indexes });
  });

  it('索引残留任务的分块重新需要训练时必须有封存回执承接', async () => {
    await seedDocument();
    const db = getDb();
    const data = db.collection('dataset_datas');
    const dataId = id(10);
    await data.insertOne({
      _id: dataId,
      ...scope,
      indexStatus: 'indexed',
      indexes: [{ dataId: 'existing-vector', text: 'indexed text' }]
    });
    await db.collection('dataset_trainings').insertMany([
      { _id: id(1), ...scope, mode: 'index', dataId, retryCount: 3 },
      { _id: id(2), ...scope, mode: 'parse', retryCount: 3 }
    ]);
    const context = createContext();
    context.reportProgress.mockImplementation(async (progress) => {
      SystemMigrationProgressInputSchema.parse(progress);
      if (progress.key === 'verifyPrepared' && progress.current === 0) {
        await data.updateOne({ _id: dataId }, { $set: { indexStatus: 'rebuildIndexRunning' } });
      }
    });

    await expect(migrateDatasetDocumentTraining(context)).rejects.toThrow(
      trainingMigrationError('unresolvedSourceRecords')
    );
    expect(await context.getFailedRecords()).toEqual([
      {
        stageKey: 'verifyPrepared',
        data: { sourceStage: 'legacyTasks', id: String(id(1)) },
        reason: { message: trainingMigrationError('preparedSkipUnverified', 'indexed') }
      }
    ]);
    expect(await db.collection('usages').countDocuments()).toBe(0);
  });

  it('同一封存范围内的重建回执可承接已完成索引的残留任务', async () => {
    await seedDocument();
    const db = getDb();
    const data = db.collection('dataset_datas');
    const dataId = id(10);
    await data.insertOne({
      _id: dataId,
      ...scope,
      indexStatus: 'indexed',
      indexes: [{ dataId: 'existing-vector', text: 'indexed text' }]
    });
    await db.collection('dataset_trainings').insertMany([
      { _id: id(1), ...scope, mode: 'index', dataId, retryCount: 3 },
      { _id: id(2), ...scope, mode: 'rebuildIndex', dataId, retryCount: 3 }
    ]);

    await expect(migrateDatasetDocumentTraining(createContext())).resolves.toMatchObject({
      indexed: 1,
      data: 1,
      documents: 1
    });
    expect(await data.findOne({ _id: dataId })).toHaveProperty(
      'indexStatus',
      'rebuildIndexPending'
    );
  });

  it('只存在新版重建轮次时跳过', async () => {
    await seedDocument();
    await getDb()
      .collection('dataset_collections')
      .updateOne(
        { _id: scope.collectionId },
        {
          $set: { training: { status: 'active', usageId: String(id(80)), revision: 5 } }
        }
      );
    await getDb()
      .collection('dataset_datas')
      .insertOne({
        _id: id(20),
        ...scope,
        indexStatus: 'rebuildIndexRunning'
      });
    const context = createContext();
    expect(await migrateDatasetDocumentTraining(context)).toMatchObject({
      documents: 0,
      candidateData: 0
    });
    expect(
      await getDb()
        .collection('dataset_datas')
        .findOne({ _id: id(20) })
    ).toHaveProperty('indexStatus', 'rebuildIndexRunning');
  });

  it('旧任务与现有新版轮次冲突时报错，保留现有轮次和旧任务', async () => {
    await seedDocument();
    const collections = getDb().collection('dataset_collections');
    const training = { status: 'active', usageId: String(id(90)), revision: 7 };
    await collections.updateOne({ _id: scope.collectionId }, { $set: { training } });
    const source = { _id: id(1), ...scope, mode: 'parse', retryCount: 3 };
    await getDb().collection('dataset_trainings').insertOne(source);
    const context = createContext();

    await expect(migrateDatasetDocumentTraining(context)).rejects.toThrow(
      trainingMigrationError('unresolvedSourceRecords')
    );
    expect(await context.getFailedRecords()).toMatchObject([
      {
        data: { id: String(source._id) },
        reason: { message: trainingMigrationError('documentRoundConflict') }
      }
    ]);
    expect(await collections.findOne({ _id: scope.collectionId })).toHaveProperty(
      'training',
      training
    );
    expect(await getDb().collection('dataset_trainings').findOne({ _id: source._id })).toEqual(
      source
    );
    expect(await getDb().collection('usages').countDocuments()).toBe(0);
  });

  it('恢复正式分块重建、答案和图片，并把迁入图片转为持久引用', async () => {
    await seedDocument();
    const data = getDb().collection('dataset_datas');
    const indexes = [{ type: 'default', dataId: 'stable-vector', text: 'old index' }];
    const imageId = `dataset/${scope.datasetId}/newly-migrated.png`;
    await getDb()
      .collection('s3_ttls')
      .insertOne({
        minioKey: imageId,
        bucketName: S3Buckets.private,
        expiredTime: new Date('2030-01-01')
      });
    await data.insertMany([
      { _id: id(20), ...scope, indexStatus: 'indexed', q: 'existing chunk', indexes },
      { _id: id(21), ...scope, indexStatus: 'indexed', q: 'existing synonym chunk', indexes },
      { _id: id(22), ...scope, indexStatus: 'indexing', q: 'old question' }
    ]);
    await getDb()
      .collection('dataset_trainings')
      .insertMany([
        { _id: id(1), ...scope, mode: 'rebuildIndex', dataId: id(20), retryCount: 3 },
        { _id: id(2), ...scope, mode: 'rebuildSynonym', dataId: id(21), retryCount: 3 },
        {
          _id: id(3),
          ...scope,
          mode: 'index',
          dataId: id(22),
          q: '',
          a: 'indexed answer',
          retryCount: 3
        },
        { _id: id(4), ...scope, mode: 'imageParse', q: '', imageId, retryCount: 3 }
      ]);
    const result = await migrateDatasetDocumentTraining(createContext());
    expect(result).toMatchObject({ data: 4, indexed: 0, coveredData: 1 });
    expect(await data.findOne({ _id: id(20) })).toMatchObject({
      indexStatus: 'rebuildIndexPending',
      indexes
    });
    expect(await data.findOne({ _id: id(21) })).toMatchObject({
      indexStatus: 'rebuildSynonymPending',
      indexes
    });
    expect(await data.findOne({ _id: id(22) })).toMatchObject({
      indexStatus: 'index',
      q: '',
      a: 'indexed answer'
    });
    expect(await data.findOne({ _id: id(4) })).toMatchObject({
      indexStatus: 'imageParse',
      imageId,
      indexes: []
    });
    expect(await getDb().collection('s3_ttls').findOne({ minioKey: imageId })).toBeNull();
  });

  it.each([
    { scenario: '首次迁移', retry: false },
    { scenario: '重复任务报错后重试', retry: true }
  ])('$scenario 会跳过已被回执覆盖的旧任务', async ({ retry }) => {
    await seedDocument();
    const data = getDb().collection('dataset_datas');
    const tasks = getDb().collection('dataset_trainings');
    const dataId = id(11);
    const indexes = [{ type: 'default', dataId: 'stable-vector', text: 'existing index' }];
    await data.insertOne({
      _id: dataId,
      ...scope,
      indexStatus: 'indexed',
      q: 'existing chunk',
      indexes
    });
    const first = {
      _id: id(1),
      ...scope,
      mode: 'auto',
      dataId,
      retryCount: 0,
      errorMsg: 'first failed'
    };
    const duplicate = { ...first, _id: id(2), errorMsg: 'duplicate failed' };
    await tasks.insertMany([first, duplicate]);

    const context = createContext();
    const run = () => migrateDatasetDocumentTraining(context);
    if (retry) {
      context.reportProgress.mockImplementation(async (progress) => {
        SystemMigrationProgressInputSchema.parse(progress);
        if (progress.key !== 'legacyTasks' || progress.current !== 1) return;

        // 旧版已提交第一条，第二条报错后处理游标仍会推进。
        const saved = await context.getCheckpoint(CheckpointSchema);
        if (!saved) throw new Error('Expected saved migration checkpoint');
        await context.reportFailedRecords([
          {
            stageKey: 'legacyTasks',
            data: { sourceStage: 'legacyTasks', id: String(duplicate._id) },
            reason: { message: 'Multiple legacy tasks target the same data' }
          }
        ]);
        await context.saveCheckpoint({
          ...saved,
          legacyTasks: {
            ...saved.legacyTasks,
            processedThrough: String(duplicate._id),
            processed: 2
          }
        });
        throw new Error('Interrupted before document publication');
      });
      await expect(run()).rejects.toThrow('Interrupted before document publication');
    }

    const result = await run();
    expect(result).toMatchObject({ legacyTasks: 2, data: 1, coveredData: 1, documents: 1 });
    await expect(run()).resolves.toEqual(result);
    expect(await context.getFailedRecords()).toEqual([]);
    expect(await data.findOne({ _id: dataId })).toMatchObject({
      indexStatus: 'rebuildIndexPending',
      indexError: true,
      indexErrorMsg: first.errorMsg,
      indexes
    });
    expect(await tasks.findOne({ _id: first._id })).toMatchObject(migrated);
    expect(await tasks.findOne({ _id: duplicate._id })).toEqual({ ...duplicate, ...migrated });
    expect(
      await getDb().collection('dataset_collections').findOne({ _id: scope.collectionId })
    ).toHaveProperty(
      'training.usageId',
      String(getMigrationUsageId(migrationId, scope.collectionId))
    );
    expect(await getDb().collection('usages').countDocuments()).toBe(1);
  });

  it.each([
    { source: 'legacyTasks', stage: 'legacyTasks', collection: 'dataset_trainings', fields: {} },
    {
      source: 'indexStatus',
      stage: 'remainingData',
      collection: 'dataset_datas',
      fields: { indexStatus: 'indexing' }
    },
    {
      source: 'rebuilding',
      stage: 'remainingData',
      collection: 'dataset_datas',
      fields: { rebuilding: true }
    }
  ])('拒绝 $source 中越出 ObjectId 游标范围的旧数据', async ({ stage, collection, fields }) => {
    await seedDocument();
    await getDb()
      .collection('dataset_trainings')
      .insertOne({ _id: id(1), ...scope, mode: 'parse', retryCount: 3 });
    await getDb()
      .collection<{ _id: string; indexStatus?: string; rebuilding?: boolean }>(collection)
      .insertOne({ _id: 'historical string id', ...fields });
    const context = createContext();
    await expect(migrateDatasetDocumentTraining(context)).rejects.toThrow(
      trainingMigrationError(
        stage === 'legacyTasks' ? 'invalidLegacyTaskId' : 'invalidLegacyDataId'
      )
    );
    expect(context.saveCheckpoint).not.toHaveBeenCalled();
    expect(await getDb().collection('usages').countDocuments()).toBe(0);
  });

  it('所有权和源格式错误保留安全明细并阻止业务写入', async () => {
    await seedDocument();
    const wrongCollectionId = id(65);
    await getDb()
      .collection('dataset_collections')
      .insertOne({
        _id: wrongCollectionId,
        datasetId: scope.datasetId,
        tmbId: scope.tmbId,
        teamId: String(scope.teamId),
        name: 'Invalid owner'
      });
    await getDb()
      .collection('dataset_trainings')
      .insertMany([
        {
          _id: id(1),
          ...scope,
          mode: 'parse',
          imageDescMap: { 'https://images.invalid/?signature=private': 123 },
          retryCount: 3
        },
        {
          _id: id(2),
          ...scope,
          collectionId: wrongCollectionId,
          mode: 'qa',
          q: 'retained text',
          retryCount: 3
        }
      ]);
    const context = createContext();
    await expect(migrateDatasetDocumentTraining(context)).rejects.toThrow(
      trainingMigrationError('unresolvedSourceRecords')
    );
    expect(await context.getFailedRecords()).toEqual([
      {
        stageKey: 'preflight',
        data: { sourceStage: 'legacyTasks', id: String(id(1)) },
        reason: { message: trainingMigrationError('invalidRecordField', 'imageDescMap') }
      },
      {
        stageKey: 'preflight',
        data: { sourceStage: 'legacyTasks', id: String(id(2)) },
        reason: { message: trainingMigrationError('documentScopeMismatch') }
      }
    ]);
    expect(await getDb().collection('usages').countDocuments()).toBe(0);
    expect(await getDb().collection('dataset_qa_trainings').countDocuments()).toBe(0);
  });

  it('按迁移时刻暂停欠费任务，保留容量错误和共用旧账单的历史用量', async () => {
    await seedDocument();
    const capacityCollectionId = id(65);
    await getDb().collection('dataset_collections').insertOne({
      _id: capacityCollectionId,
      teamId: scope.teamId,
      datasetId: scope.datasetId,
      tmbId: scope.tmbId,
      name: 'Capacity error'
    });
    const usages = getDb().collection('usages');
    const oldBill = { _id: id(81), teamId: scope.teamId, totalPoints: 75 };
    await usages.insertOne(oldBill);
    await getDb()
      .collection('dataset_trainings')
      .insertMany([
        {
          _id: id(1),
          ...scope,
          mode: 'qa',
          q: 'paused input',
          retryCount: 0,
          lockTime: new Date('2050-01-01'),
          errorMsg: 'common:code_error.team_error.ai_points_not_enough',
          billId: String(oldBill._id)
        },
        {
          _id: id(2),
          ...scope,
          collectionId: capacityCollectionId,
          mode: 'parse',
          retryCount: 3,
          lockTime: new Date('2050-01-01'),
          errorMsg: 'common:code_error.team_error.dataset_size_not_enough',
          billId: String(oldBill._id)
        }
      ]);
    balance.check.mockRejectedValue(TeamErrEnum.aiPointsNotEnough);
    const start = new Date();
    expect(await migrateDatasetDocumentTraining(createContext())).toMatchObject({
      documents: 2,
      parse: 1,
      qa: 1
    });
    const collections = getDb().collection('dataset_collections');
    const unpaid = await collections.findOne({ _id: scope.collectionId });
    const capacity = await collections.findOne({ _id: capacityCollectionId });
    expect(unpaid?.training).toMatchObject({ status: 'paused_unpaid', pausedAt: expect.any(Date) });
    expect(unpaid?.training.pausedAt.getTime()).toBeGreaterThanOrEqual(start.getTime());
    expect(capacity?.training).toMatchObject({
      status: 'active',
      parse: { status: 'error', errorMsg: 'common:code_error.team_error.dataset_size_not_enough' }
    });
    expect(capacity?.training.usageId).not.toBe(unpaid?.training.usageId);
    expect(await usages.countDocuments({ trainingCollectionId: { $exists: true } })).toBe(2);
    expect(await usages.findOne({ _id: oldBill._id })).toEqual(oldBill);
  });

  it('重建失败缺少原因时先保留分块，核实原因后从同一快照续迁', async () => {
    await seedDocument();
    const data = getDb().collection('dataset_datas');
    const original = {
      _id: id(1),
      ...scope,
      q: 'Saved text',
      indexes: [{ dataId: 'saved-vector', text: 'Saved text', type: 'default' }],
      indexStatus: 'rebuildIndexFailed'
    };
    await data.insertOne(original);
    const context = createContext();

    await expect(migrateDatasetDocumentTraining(context)).rejects.toThrow(
      trainingMigrationError('unresolvedSourceRecords')
    );
    expect(await context.getFailedRecords()).toEqual([
      {
        stageKey: 'remainingData',
        data: { sourceStage: 'remainingData', id: String(original._id) },
        reason: { message: trainingMigrationError('rebuildErrorMissing') }
      }
    ]);
    expect(await data.findOne({ _id: original._id })).toEqual(original);
    expect(await getDb().collection('usages').countDocuments()).toBe(0);

    const snapshots = getDb().collection('migration_20261125_dataset_training_data');
    const indexErrorMsg = 'Recovered the original rebuild error from the backup';
    await snapshots.updateOne(
      { _id: original._id, receipt: { $exists: false } },
      { $set: { repair: { indexErrorMsg } } }
    );
    expect(await migrateDatasetDocumentTraining(context)).toMatchObject({
      candidateData: 1,
      data: 1
    });
    expect(await data.findOne({ _id: original._id })).toMatchObject({
      indexes: original.indexes,
      indexStatus: 'rebuildIndexPending',
      indexError: true,
      indexErrorMsg
    });
    expect(await context.getFailedRecords()).toEqual([]);
  });

  it('部分发布后重试仅放行原核验集合，保留 Worker 已消费的数据', async () => {
    await seedDocument();
    const otherCollectionId = id(65);
    const collections = getDb().collection('dataset_collections');
    await collections.insertOne({
      _id: otherCollectionId,
      teamId: scope.teamId,
      tmbId: scope.tmbId,
      datasetId: scope.datasetId,
      type: 'file',
      name: 'second legacy document'
    });
    await getDb()
      .collection('dataset_trainings')
      .insertMany([
        { _id: id(1), ...scope, mode: 'parse', retryCount: 3 },
        { _id: id(2), ...scope, collectionId: otherCollectionId, mode: 'parse', retryCount: 3 },
        { _id: id(3), ...scope, mode: 'qa', q: 'already consumed by worker', retryCount: 3 }
      ]);
    const usages = getDb().collection('usages');
    const usageId = getMigrationUsageId(migrationId, otherCollectionId);
    await usages.insertOne({ _id: usageId, totalPoints: 42 });
    const context = createContext();

    await expect(migrateDatasetDocumentTraining(context)).rejects.toThrow(
      trainingMigrationError('unresolvedSourceRecords')
    );
    expect(await collections.findOne({ _id: otherCollectionId })).not.toHaveProperty('training');
    expect(await collections.findOne({ _id: scope.collectionId })).toHaveProperty(
      'training.parse.status',
      'active'
    );
    expect(await context.getFailedRecords()).toEqual([
      {
        stageKey: 'validation',
        data: { sourceStage: 'round', id: String(otherCollectionId) },
        reason: { message: trainingMigrationError('usageIdConflict') }
      }
    ]);

    await collections.updateOne({ _id: scope.collectionId }, { $unset: { training: '' } });
    await getDb()
      .collection('dataset_qa_trainings')
      .deleteOne({ _id: id(3) });
    await usages.deleteOne({ _id: usageId });

    const extraCollectionId = id(66);
    await collections.insertOne({
      _id: extraCollectionId,
      teamId: scope.teamId,
      tmbId: scope.tmbId,
      datasetId: scope.datasetId,
      type: 'file',
      name: 'document outside verified set'
    });
    const rounds = getDb().collection<{ _id: string }>('migration_20261125_dataset_training_tasks');
    const extraRoundId = `round:${extraCollectionId}`;
    await rounds.insertOne({
      _id: extraRoundId,
      ...scope,
      collectionId: extraCollectionId,
      runnable: true,
      parse: { status: 'active' }
    });
    await expect(migrateDatasetDocumentTraining(context)).rejects.toThrow(
      trainingMigrationError('unresolvedSourceRecords')
    );
    expect(await collections.findOne({ _id: extraCollectionId })).not.toHaveProperty('training');
    expect(await collections.findOne({ _id: otherCollectionId })).not.toHaveProperty('training');
    expect(await usages.countDocuments()).toBe(1);

    // 两个轮次的总量相同，替换待发布文档仍然会与原核验结果不符。
    const originalRound = await rounds.findOneAndDelete({ _id: `round:${otherCollectionId}` });
    if (!originalRound) throw new Error('Original prepared round unavailable');
    const sources = getDb().collection('migration_20261125_dataset_training_tasks');
    await sources.updateOne(
      { _id: id(2) },
      { $set: { 'source.collectionId': extraCollectionId, 'receipt.targetId': extraCollectionId } }
    );
    await expect(migrateDatasetDocumentTraining(context)).rejects.toThrow(
      trainingMigrationError('preparedRoundMismatch')
    );
    expect(await collections.findOne({ _id: extraCollectionId })).not.toHaveProperty('training');
    expect(await usages.countDocuments()).toBe(1);

    await sources.updateOne(
      { _id: id(2) },
      { $set: { 'source.collectionId': otherCollectionId, 'receipt.targetId': otherCollectionId } }
    );
    await rounds.deleteOne({ _id: extraRoundId });
    await rounds.insertOne(originalRound);
    expect(await migrateDatasetDocumentTraining(context)).toMatchObject({
      documents: 2,
      parse: 2,
      qa: 1
    });
    expect(await context.getFailedRecords()).toEqual([]);
    expect(await collections.findOne({ _id: scope.collectionId })).not.toHaveProperty('training');
    expect(await collections.findOne({ _id: otherCollectionId })).toHaveProperty(
      'training.parse.status',
      'active'
    );
    expect(await usages.countDocuments()).toBe(2);
  });

  it('迁移账单按来源字段区分合法 ObjectId 与历史模型名（含形似 ObjectId 的名称）', async () => {
    const db = getDb();
    const vectorObjectId = id(201);
    const agentObjectId = id(202);
    const vlmObjectId = id(209);
    const modernDatasetId = id(203);
    const modernCollectionId = id(204);
    const legacyDatasetId = id(205);
    const legacyCollectionId = id(206);
    const hexLikeVectorModel = '0123456789ABCDEF01234567';
    const hexLikeVlmModel = 'fedcba9876543210fedcba98';

    await db.collection('datasets').insertMany([
      {
        _id: modernDatasetId,
        teamId: scope.teamId,
        type: 'dataset',
        vectorModelId: vectorObjectId,
        agentModelId: String(agentObjectId).toUpperCase(),
        vlmModelId: String(vlmObjectId)
      },
      {
        _id: legacyDatasetId,
        teamId: scope.teamId,
        type: 'dataset',
        vectorModel: hexLikeVectorModel,
        agentModel: 'qwen3.6-flash',
        vlmModel: hexLikeVlmModel
      }
    ]);
    await db.collection('dataset_collections').insertMany([
      {
        _id: modernCollectionId,
        teamId: scope.teamId,
        tmbId: scope.tmbId,
        datasetId: modernDatasetId,
        type: 'file',
        name: 'modern.txt'
      },
      {
        _id: legacyCollectionId,
        teamId: scope.teamId,
        tmbId: scope.tmbId,
        datasetId: legacyDatasetId,
        type: 'file',
        name: 'legacy.txt'
      }
    ]);
    await db.collection('dataset_trainings').insertMany([
      {
        _id: id(207),
        teamId: scope.teamId,
        tmbId: scope.tmbId,
        datasetId: modernDatasetId,
        collectionId: modernCollectionId,
        mode: 'parse',
        retryCount: 3
      },
      {
        _id: id(208),
        teamId: scope.teamId,
        tmbId: scope.tmbId,
        datasetId: legacyDatasetId,
        collectionId: legacyCollectionId,
        mode: 'parse',
        retryCount: 3
      }
    ]);

    expect(await migrateDatasetDocumentTraining(createContext())).toMatchObject({
      documents: 2,
      parse: 2
    });

    const modernUsage = await db
      .collection('usages')
      .findOne({ trainingCollectionId: modernCollectionId });
    const legacyUsage = await db
      .collection('usages')
      .findOne({ trainingCollectionId: legacyCollectionId });
    expect(modernUsage).toBeTruthy();
    expect(legacyUsage).toBeTruthy();

    const modernItems = await db
      .collection('usage_items')
      .find({ usageId: modernUsage!._id })
      .sort({ itemType: 1 })
      .toArray();
    expect(modernItems).toHaveLength(6);
    expect(modernItems.map((item) => [item.itemType, item.modelId])).toEqual([
      [1, String(vectorObjectId)],
      [2, String(agentObjectId)],
      [3, String(agentObjectId)],
      [4, String(vlmObjectId)],
      [5, String(agentObjectId)],
      [6, String(vlmObjectId)]
    ]);
    expect(modernItems.every((item) => item.model === undefined)).toBe(true);

    const legacyItems = await db
      .collection('usage_items')
      .find({ usageId: legacyUsage!._id })
      .sort({ itemType: 1 })
      .toArray();
    expect(legacyItems).toHaveLength(6);
    expect(legacyItems.map((item) => [item.itemType, item.model])).toEqual([
      [1, hexLikeVectorModel],
      [2, 'qwen3.6-flash'],
      [3, 'qwen3.6-flash'],
      [4, hexLikeVlmModel],
      [5, 'qwen3.6-flash'],
      [6, hexLikeVlmModel]
    ]);
    expect(legacyItems.every((item) => item.modelId === undefined)).toBe(true);
  });

  it('缺少 rebuilding 索引时通过 DDL 补建临时部分索引，并在封存后清理', async () => {
    await seedDocument();
    const data = getDb().collection('dataset_datas');
    await data.insertOne({
      _id: id(1),
      ...scope,
      q: 'Saved text',
      indexes: [{ dataId: 'saved-vector', text: 'Saved text', type: 'default' }],
      rebuilding: true
    });

    const context = createContext();
    const baseSave = context.saveCheckpoint.getMockImplementation();
    if (!baseSave) throw new Error('Test checkpoint writer unavailable');

    let indexDuringPreflight: string[] = [];
    context.saveCheckpoint.mockImplementation(async (checkpoint) => {
      await baseSave(checkpoint);
      if (checkpoint.sealed === false) {
        indexDuringPreflight = (await data.listIndexes().toArray()).map((item) => item.name);
      }
    });

    expect(await migrateDatasetDocumentTraining(context)).toMatchObject({
      candidateData: 1,
      data: 1
    });
    expect(indexDuringPreflight).toContain(TEMP_REBUILDING_INDEX_NAME);
    expect((await data.listIndexes().toArray()).map((item) => item.name)).not.toContain(
      TEMP_REBUILDING_INDEX_NAME
    );
  });

  it('非空集合缺少 rebuilding 索引且无待迁数据时仍先建临时部分索引供空源探测并在返回前清理', async () => {
    await seedDocument();
    const data = getDb().collection('dataset_datas');
    await data.insertOne({
      _id: id(2),
      ...scope,
      q: 'Already indexed text',
      indexes: [{ dataId: 'saved-vector-2', text: 'Already indexed text', type: 'default' }],
      indexStatus: 'indexed'
    });

    const createIndexSpy = vi.spyOn(mongo.Collection.prototype, 'createIndex');
    try {
      expect(await migrateDatasetDocumentTraining(createContext())).toMatchObject({
        legacyTasks: 0,
        candidateData: 0,
        documents: 0
      });
      expect(createIndexSpy).toHaveBeenCalledWith(
        { rebuilding: 1, _id: 1 },
        expect.objectContaining({
          name: TEMP_REBUILDING_INDEX_NAME,
          partialFilterExpression: { rebuilding: true }
        })
      );
    } finally {
      createIndexSpy.mockRestore();
    }
    expect((await data.listIndexes().toArray()).map((item) => item.name)).not.toContain(
      TEMP_REBUILDING_INDEX_NAME
    );
  });

  it('已有可用旧 rebuilding 索引时不重复建索引并原样保留', async () => {
    await seedDocument();
    const data = getDb().collection('dataset_datas');
    await data.insertOne({
      _id: id(1),
      ...scope,
      q: 'Rebuild with legacy index',
      indexes: [{ dataId: 'saved-vector', text: 'Rebuild with legacy index', type: 'default' }],
      rebuilding: true
    });

    await data.createIndex(
      { rebuilding: 1, teamId: 1, datasetId: 1 },
      { name: 'rebuilding_1_teamId_1_datasetId_1' }
    );
    const createIndexSpy = vi.spyOn(mongo.Collection.prototype, 'createIndex');
    try {
      const context = createContext();
      const baseSave = context.saveCheckpoint.getMockImplementation();
      if (!baseSave) throw new Error('Test checkpoint writer unavailable');

      let preflightIndexes: string[] = [];
      context.saveCheckpoint.mockImplementation(async (checkpoint) => {
        await baseSave(checkpoint);
        if (checkpoint.sealed === false) {
          preflightIndexes = (await data.listIndexes().toArray()).map((item) => item.name);
        }
      });

      expect(await migrateDatasetDocumentTraining(context)).toMatchObject({
        candidateData: 1,
        data: 1
      });
      expect(createIndexSpy).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ name: TEMP_REBUILDING_INDEX_NAME })
      );
      expect(preflightIndexes).not.toContain(TEMP_REBUILDING_INDEX_NAME);
      expect((await data.listIndexes().toArray()).map((item) => item.name)).toContain(
        'rebuilding_1_teamId_1_datasetId_1'
      );
    } finally {
      createIndexSpy.mockRestore();
      await data.dropIndex('rebuilding_1_teamId_1_datasetId_1').catch(() => undefined);
    }
  });

  it('已有等价部分 rebuilding 索引时不重复建索引并原样保留', async () => {
    await seedDocument();
    const data = getDb().collection('dataset_datas');
    await data.insertOne({
      _id: id(2),
      ...scope,
      q: 'Rebuild with partial index',
      indexes: [{ dataId: 'saved-vector-2', text: 'Rebuild with partial index', type: 'default' }],
      rebuilding: true
    });
    await data.createIndex(
      { rebuilding: 1, _id: 1 },
      { name: 'tmp_rebuilding_1__id_1', partialFilterExpression: { rebuilding: true } }
    );
    const createIndexSpy = vi.spyOn(mongo.Collection.prototype, 'createIndex');
    try {
      const context = createContext();
      const baseSave = context.saveCheckpoint.getMockImplementation();
      if (!baseSave) throw new Error('Test checkpoint writer unavailable');

      let preflightIndexes: string[] = [];
      context.saveCheckpoint.mockImplementation(async (checkpoint) => {
        await baseSave(checkpoint);
        if (checkpoint.sealed === false) {
          preflightIndexes = (await data.listIndexes().toArray()).map((item) => item.name);
        }
      });

      expect(await migrateDatasetDocumentTraining(context)).toMatchObject({
        candidateData: 1,
        data: 1
      });
      expect(createIndexSpy).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ name: TEMP_REBUILDING_INDEX_NAME })
      );
      expect(preflightIndexes).not.toContain(TEMP_REBUILDING_INDEX_NAME);
      expect((await data.listIndexes().toArray()).map((item) => item.name)).toContain(
        'tmp_rebuilding_1__id_1'
      );
    } finally {
      createIndexSpy.mockRestore();
      await data.dropIndex('tmp_rebuilding_1__id_1').catch(() => undefined);
    }
  });

  it('仅有旧索引且待迁 rebuilding 行超过阈值时补建并清理临时覆盖索引', async () => {
    const data = getDb().collection('dataset_datas');
    await data.insertMany(
      Array.from({ length: 1_001 }, (_, index) => ({
        _id: id(index + 1),
        ...scope,
        rebuilding: true
      }))
    );
    await data.createIndex(
      { rebuilding: 1, teamId: 1, datasetId: 1 },
      { name: 'rebuilding_1_teamId_1_datasetId_1' }
    );
    try {
      await ensureRebuildingQueryIndex();
      expect((await data.listIndexes().toArray()).map((item) => item.name)).toContain(
        TEMP_REBUILDING_INDEX_NAME
      );

      await cleanupTemporaryRebuildingIndex();
      const remainingIndexes = (await data.listIndexes().toArray()).map((item) => item.name);
      expect(remainingIndexes).not.toContain(TEMP_REBUILDING_INDEX_NAME);
      expect(remainingIndexes).toContain('rebuilding_1_teamId_1_datasetId_1');
    } finally {
      await data.dropIndex(TEMP_REBUILDING_INDEX_NAME).catch(() => undefined);
      await data.dropIndex('rebuilding_1_teamId_1_datasetId_1').catch(() => undefined);
    }
  });

  it('临时索引仍在后台构建中时等待 queryPlanner 就绪，支持超时报错与中止取消', async () => {
    const data = getDb().collection('dataset_datas');
    await data.insertOne({ _id: id(10), ...scope, rebuilding: true });
    await data.createIndex(
      { rebuilding: 1, _id: 1 },
      { name: TEMP_REBUILDING_INDEX_NAME, partialFilterExpression: { rebuilding: true } }
    );

    let buildingExplainCalls = 0;
    let unblockAfterCalls = Number.POSITIVE_INFINITY;
    const originalExplain = mongo.FindCursor.prototype.explain;
    const explainSpy = vi.spyOn(mongo.FindCursor.prototype, 'explain').mockImplementation(function (
      this: mongo.FindCursor,
      ...args
    ) {
      if (buildingExplainCalls < unblockAfterCalls) {
        buildingExplainCalls += 1;
        const err = new Error('hint provided does not correspond to an existing index') as Error & {
          code?: number;
        };
        err.code = 2;
        return Promise.reject(err);
      }
      return originalExplain.apply(this, args);
    });

    try {
      // 1. 持续构建中超时后抛可重试错误，不放行扫描。
      await expect(
        ensureRebuildingQueryIndex({ readyPollIntervalMs: 10, readyWaitTimeoutMs: 25 })
      ).rejects.toThrow('Timed out waiting for temporary rebuilding index');

      // 2. 用可控时钟确认进入轮询等待后触发取消，不推进时钟即拒绝且不再二次探测。
      const controller = new AbortController();
      let assertActiveCalls = 0;
      let markEnteredWait!: () => void;
      const enteredWait = new Promise<void>((resolve) => {
        markEnteredWait = resolve;
      });
      const abortPromise = ensureRebuildingQueryIndex({
        signal: controller.signal,
        assertActive: async () => {
          assertActiveCalls += 1;
          if (assertActiveCalls === 2) {
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
            markEnteredWait();
          }
        },
        readyPollIntervalMs: 5_000,
        readyWaitTimeoutMs: 10_000
      });
      try {
        await enteredWait;
        for (let i = 0; i < 10 && vi.getTimerCount() === 0; i++) {
          await Promise.resolve();
        }
        expect(vi.getTimerCount()).toBe(1);
        const probesBeforeAbort = buildingExplainCalls;

        controller.abort(new Error('runner stopped'));
        const outcome = await Promise.race([
          abortPromise.then(
            () => 'resolved',
            (error) => error
          ),
          new Promise((resolve) => setImmediate(() => resolve('still-pending')))
        ]);
        expect(outcome).toBeInstanceOf(Error);
        expect((outcome as Error).message).toBe('runner stopped');
        expect(vi.getTimerCount()).toBe(0);
        expect(buildingExplainCalls).toBe(probesBeforeAbort);
      } finally {
        vi.useRealTimers();
      }

      // 3. 轮询期间构建完成后立即通过。
      buildingExplainCalls = 0;
      unblockAfterCalls = 3;
      await expect(
        ensureRebuildingQueryIndex({ readyPollIntervalMs: 15, readyWaitTimeoutMs: 2_000 })
      ).resolves.toBeUndefined();
      expect(buildingExplainCalls).toBe(3);
    } finally {
      explainSpy.mockRestore();
      await data.dropIndex(TEMP_REBUILDING_INDEX_NAME).catch(() => undefined);
    }
  });

  it('封存 sealed=true 持久化后进程中断，续跑时不重复建索引并补清残留临时索引', async () => {
    await seedDocument();
    const data = getDb().collection('dataset_datas');
    await data.insertOne({
      _id: id(11),
      ...scope,
      q: 'Rebuild interrupted after seal',
      indexes: [
        { dataId: 'saved-vector-11', text: 'Rebuild interrupted after seal', type: 'default' }
      ],
      rebuilding: true
    });

    const context = createContext();
    const baseSave = context.saveCheckpoint.getMockImplementation();
    if (!baseSave) throw new Error('Test checkpoint writer unavailable');

    let interruptedAfterSeal = false;
    context.saveCheckpoint.mockImplementation(async (checkpoint) => {
      await baseSave(checkpoint);
      if (checkpoint.sealed === true && !interruptedAfterSeal) {
        interruptedAfterSeal = true;
        throw new Error('process exited right after sealing');
      }
    });

    await expect(migrateDatasetDocumentTraining(context)).rejects.toThrow(
      'process exited right after sealing'
    );
    expect((await data.listIndexes().toArray()).map((item) => item.name)).toContain(
      TEMP_REBUILDING_INDEX_NAME
    );

    context.saveCheckpoint.mockImplementation(baseSave);
    const createIndexSpy = vi.spyOn(mongo.Collection.prototype, 'createIndex');
    try {
      expect(await migrateDatasetDocumentTraining(context)).toMatchObject({
        candidateData: 1,
        data: 1
      });
      expect(createIndexSpy).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ name: TEMP_REBUILDING_INDEX_NAME })
      );
      expect((await data.listIndexes().toArray()).map((item) => item.name)).not.toContain(
        TEMP_REBUILDING_INDEX_NAME
      );
    } finally {
      createIndexSpy.mockRestore();
      await data.dropIndex(TEMP_REBUILDING_INDEX_NAME).catch(() => undefined);
    }
  });
});
