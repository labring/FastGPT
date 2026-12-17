import { Types, type Model } from 'mongoose';
import { ZodError } from 'zod';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError, DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { closeDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  assertPhase1APureOceanBaseFailClosed,
  createContractBackends,
  runPhase1AHybridVerification,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { DatasetQaTrainingRepoToken } from '@fastgpt/dal/db/repos/datasetQaTraining/repo';
import { DatasetQaTrainingDomainReadSchema } from '@fastgpt/dal/db/repos/datasetQaTraining/repo.type';
import {
  DatasetQaTrainingCollectionName,
  datasetQaTrainingMongoCollection,
  type DatasetQaTrainingMongoDoc
} from '../../../../db/repos/datasetQaTraining/mongo/schema';

describe('DatasetQaTrainingRepository Phase 1A OceanBase fail-closed guardrail', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('throws DbConfigurationError when pure OceanBase runtime has no fallbackMongo', async () => {
    const repo = injectRepo(DatasetQaTrainingRepoToken);
    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () => repo.exists({ id: createEntityId() }),
        () => repo.findById({ id: createEntityId() }),
        () => repo.list({ teamId: createEntityId() }),
        () => repo.count({ teamId: createEntityId() })
      ],
      expectedMessagePattern: /DatasetQaTrainingRepository/
    });
  });

  it('rejects non-Date persisted timestamps in read schema while normalizing legacy null to undefined (no z.coerce.date)', () => {
    const id = createEntityId();
    const nullDateParsed = DatasetQaTrainingDomainReadSchema.parse({
      _id: id,
      teamId: id,
      tmbId: id,
      datasetId: id,
      collectionId: id,
      q: 'hello',
      createTime: null,
      updateTime: null
    });
    expect(nullDateParsed.createTime).toBeUndefined();
    expect(nullDateParsed.updateTime).toBeUndefined();

    for (const invalidDate of [
      '',
      '2026-12-01T00:00:00.000Z',
      0,
      1700000000000,
      new Date(Number.NaN)
    ]) {
      expect(
        DatasetQaTrainingDomainReadSchema.safeParse({
          _id: id,
          teamId: id,
          tmbId: id,
          datasetId: id,
          collectionId: id,
          q: 'hello',
          createTime: invalidDate,
          updateTime: new Date()
        }).success
      ).toBe(false);
      expect(
        DatasetQaTrainingDomainReadSchema.safeParse({
          _id: id,
          teamId: id,
          tmbId: id,
          datasetId: id,
          collectionId: id,
          q: 'hello',
          createTime: new Date(),
          updateTime: invalidDate
        }).success
      ).toBe(false);
    }
  });

  it('declares document-stage index with chunk ordering and no TTL expiry', () => {
    expect(datasetQaTrainingMongoCollection.indexes).toEqual([
      {
        key: { teamId: 1, datasetId: 1, collectionId: 1, status: 1, chunkIndex: 1, _id: 1 },
        options: { name: 'fg_dataset_qa_training_scope_stage_order' }
      }
    ]);
  });

  it('routes to fallbackMongo in hybrid OceanBase mode and rejects OceanBase tx even on empty/invalid inputs', async () => {
    await runPhase1AHybridVerification({
      collections: [datasetQaTrainingMongoCollection],
      verify: async ({ getOceanBaseTxCalls, assertRejectsOceanBaseTx }) => {
        const repo = injectRepo(DatasetQaTrainingRepoToken);
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const datasetId = createEntityId();
        const collectionId = createEntityId();

        const created = await runInTransaction(
          async (mongoTx) =>
            repo.createMany({
              items: [{ teamId, tmbId, datasetId, collectionId, q: 'hybrid-qa' }],
              tx: mongoTx
            }),
          { repos: [DatasetQaTrainingRepoToken] }
        );
        expect(created).toHaveLength(1);
        expect(getOceanBaseTxCalls()).toBe(0);

        await assertRejectsOceanBaseTx((obTx) => repo.createMany({ items: [], tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) => repo.findById({ id: 'invalid-id', tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) =>
          repo.findOneEditable({
            teamId,
            datasetId,
            collectionId,
            taskId: 'invalid-id',
            includeActive: true,
            tx: obTx
          })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.retryMany({
            teamId,
            datasetId,
            collectionId,
            taskId: 'invalid-id',
            includeActive: true,
            edit: { q: 'ignored' },
            tx: obTx
          })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.countByCollections({ teamId, datasetId, collectionIds: [], tx: obTx })
        );
      }
    });
  });
});

const backends = createContractBackends({
  mongoCollections: [datasetQaTrainingMongoCollection]
});

describe.each(backends)('DatasetQaTrainingRepository contract ($name)', (backend) => {
  let ctx!: ContractBackendContext;

  beforeAll(async () => {
    ctx = await backend.setup();
  }, 60_000);

  afterAll(async () => {
    await backend.teardown();
  });

  beforeEach(async () => {
    await ctx.clearAll();
  });

  it('supports createMany, ordered list, markFailed, retryMany, countByCollections, and delete operations', async () => {
    const repo = injectRepo(DatasetQaTrainingRepoToken);
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const colA = createEntityId();
    const colB = createEntityId();

    const created = await repo.createMany({
      items: [
        { teamId, tmbId, datasetId, collectionId: colA, q: 'second', chunkIndex: 2 },
        { teamId, tmbId, datasetId, collectionId: colA, q: 'first', chunkIndex: 1 },
        {
          teamId,
          tmbId,
          datasetId,
          collectionId: colB,
          q: 'other',
          chunkIndex: 0,
          status: 'error',
          errorMsg: 'boom'
        }
      ]
    });
    expect(created).toHaveLength(3);

    const ordered = await repo.list({
      teamId,
      datasetId,
      collectionId: colA,
      status: 'active',
      sort: 'chunkOrder'
    });
    expect(ordered.map((item) => item.q)).toEqual(['first', 'second']);

    const marked = await repo.markFailed({
      teamId,
      datasetId,
      collectionId: colA,
      id: ordered[0]._id,
      errorMsg: 'llm error'
    });
    expect(marked).toBe(true);

    const counts = await repo.countByCollections({
      teamId,
      datasetId,
      collectionIds: [colA, colB]
    });
    expect(counts).toEqual(
      expect.arrayContaining([
        { _id: colA, activeCount: 1, finalErrorCount: 1 },
        { _id: colB, activeCount: 0, finalErrorCount: 1 }
      ])
    );

    const editable = await repo.findOneEditable({
      teamId,
      datasetId,
      collectionId: colA,
      taskId: ordered[0]._id
    });
    expect(editable?.errorMsg).toBe('llm error');

    const retried = await repo.retryMany({
      teamId,
      datasetId,
      collectionId: colA,
      taskId: ordered[0]._id,
      edit: { q: 'updated first', chunkIndex: 3 }
    });
    expect(retried).toBe(1);

    const reloaded = await repo.findById({
      id: ordered[0]._id,
      scope: { teamId, datasetId, collectionId: colA }
    });
    expect(reloaded).toMatchObject({
      q: 'updated first',
      chunkIndex: 3,
      status: 'active'
    });
    expect(reloaded?.errorMsg).toBeUndefined();

    expect(
      await repo.deleteOne({ id: ordered[0]._id, teamId, datasetId, collectionId: colA })
    ).toBe(1);
    expect(await repo.exists({ id: ordered[0]._id })).toBe(false);
    expect(await repo.deleteMany({ datasetIds: [] })).toBe(0);
    expect(await repo.deleteMany({ teamId: 'invalid-id' })).toBe(0);
    expect(await Reflect.apply(repo.deleteMany, repo, [{}])).toBe(0);
    expect(await repo.count({ teamId, datasetId })).toBe(2);
    expect(await repo.deleteMany({ teamId, datasetId })).toBe(2);
    expect(await repo.count({ teamId, datasetId })).toBe(0);
  });

  it('commits and rolls back atomically inside runInTransaction', async () => {
    const repo = injectRepo(DatasetQaTrainingRepoToken);
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();

    await expect(
      runInTransaction(async (tx) => {
        await repo.createMany({
          items: [{ teamId, tmbId, datasetId, collectionId, q: 'rollback-me' }],
          tx
        });
        expect(await repo.exists({ teamId, datasetId, collectionId, tx })).toBe(true);
        throw new Error('force rollback');
      })
    ).rejects.toThrow('force rollback');

    expect(await repo.exists({ teamId, datasetId, collectionId })).toBe(false);

    await runInTransaction(async (tx) => {
      await repo.createMany({
        items: [{ teamId, tmbId, datasetId, collectionId, q: 'commit-me' }],
        tx
      });
    });
    expect(await repo.count({ teamId, datasetId, collectionId })).toBe(1);
  });

  it('maps duplicate _id in createMany to DbUniqueConflictError, intersects singular/plural filters, and normalizes legacy nulls', async () => {
    const repo = injectRepo(DatasetQaTrainingRepoToken);
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetA = createEntityId();
    const datasetB = createEntityId();
    const collectionId = createEntityId();
    const fixedId = createEntityId();

    await repo.createMany({
      items: [{ _id: fixedId, teamId, tmbId, datasetId: datasetA, collectionId, q: 'first' }]
    });
    await expect(
      repo.createMany({
        items: [{ _id: fixedId, teamId, tmbId, datasetId: datasetA, collectionId, q: 'dup' }]
      })
    ).rejects.toThrow(DbUniqueConflictError);

    // 单复数 datasetId + datasetIds 与 collectionId + collectionIds 必须取交集，绝不互相静默覆盖
    expect(
      await repo.exists({
        teamId,
        datasetId: datasetA,
        collectionId,
        collectionIds: [createEntityId()]
      })
    ).toBe(false);
    expect(
      await repo.exists({
        teamId,
        datasetId: datasetA,
        collectionId,
        collectionIds: [collectionId, createEntityId()]
      })
    ).toBe(true);
    expect(
      await repo.deleteMany({
        teamId,
        datasetId: datasetA,
        datasetIds: [datasetB]
      })
    ).toBe(0);
    expect(await repo.count({ teamId, datasetId: datasetA })).toBe(1);

    // 历史 null 字段经 nullishToDefault 安全归一
    const legacyId = createEntityId();
    const now = new Date();
    await ctx.insertRawRow({
      table: DatasetQaTrainingCollectionName,
      row: {
        _id: new Types.ObjectId(legacyId),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetA),
        collectionId: new Types.ObjectId(collectionId),
        q: 'legacy-q',
        chunkIndex: null,
        status: null,
        retryCount: null,
        errorMsg: null,
        createTime: now,
        updateTime: now
      }
    });
    const loaded = await repo.findById({ id: legacyId });
    expect(loaded).toMatchObject({
      _id: legacyId,
      q: 'legacy-q',
      chunkIndex: 0,
      status: 'active',
      errorMsg: undefined
    });
  });

  it('validates tx dialect and datasource even when createMany receives an empty batch', async () => {
    const repo = injectRepo(DatasetQaTrainingRepoToken);

    expect(await repo.createMany({ items: [] })).toEqual([]);

    const { session: obSession } = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'main',
      nativeTx: {}
    });
    await expect(repo.createMany({ items: [], tx: obSession })).rejects.toThrow(
      DbConfigurationError
    );

    const { session: logSession } = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'log',
      nativeTx: {}
    });
    await expect(repo.createMany({ items: [], tx: logSession })).rejects.toThrow(
      /datasource mismatch/i
    );
  });

  it('normalizes missing/null status to active, degrades unknown persisted status to unknown, and rejects unknown status on write', async () => {
    const repo = injectRepo(DatasetQaTrainingRepoToken);
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const collectionId = createEntityId();
    const missingStatusId = createEntityId();
    const nullStatusId = createEntityId();
    const unknownStatusId = createEntityId();
    const now = new Date();

    await Promise.all([
      ctx.insertRawRow({
        table: DatasetQaTrainingCollectionName,
        row: {
          _id: new Types.ObjectId(missingStatusId),
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          datasetId: new Types.ObjectId(datasetId),
          collectionId: new Types.ObjectId(collectionId),
          q: 'missing-status',
          chunkIndex: 0,
          createTime: now,
          updateTime: now
        }
      }),
      ctx.insertRawRow({
        table: DatasetQaTrainingCollectionName,
        row: {
          _id: new Types.ObjectId(nullStatusId),
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          datasetId: new Types.ObjectId(datasetId),
          collectionId: new Types.ObjectId(collectionId),
          q: 'null-status',
          chunkIndex: 1,
          status: null,
          createTime: now,
          updateTime: now
        }
      }),
      ctx.insertRawRow({
        table: DatasetQaTrainingCollectionName,
        row: {
          _id: new Types.ObjectId(unknownStatusId),
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          datasetId: new Types.ObjectId(datasetId),
          collectionId: new Types.ObjectId(collectionId),
          q: 'future-status',
          chunkIndex: 2,
          status: 'paused_v2',
          createTime: now,
          updateTime: now
        }
      })
    ]);

    expect((await repo.findById({ id: missingStatusId }))?.status).toBe('active');
    expect((await repo.findById({ id: nullStatusId }))?.status).toBe('active');
    expect((await repo.findById({ id: unknownStatusId }))?.status).toBe(UNKNOWN_ENUM_VALUE);

    const allItems = await repo.list({ teamId, datasetId, collectionId });
    expect(allItems.map((item) => [item._id, item.status])).toEqual([
      [missingStatusId, 'active'],
      [nullStatusId, 'active'],
      [unknownStatusId, UNKNOWN_ENUM_VALUE]
    ]);
    // 未知状态不可被调度为 active，也不会被统计为 active/error
    expect(await repo.list({ teamId, datasetId, collectionId, status: 'active' })).toEqual([]);
    expect(
      await repo.countByCollections({ teamId, datasetId, collectionIds: [collectionId] })
    ).toEqual([{ _id: collectionId, activeCount: 0, finalErrorCount: 0 }]);

    // 暂停编辑（includeActive=true）放行已知可编辑状态及历史缺省/null，严禁命中或改写未知状态
    const [activeItem, errorItem] = await repo.createMany({
      items: [
        { teamId, tmbId, datasetId, collectionId, q: 'active-q', chunkIndex: 3, status: 'active' },
        {
          teamId,
          tmbId,
          datasetId,
          collectionId,
          q: 'error-q',
          chunkIndex: 4,
          status: 'error',
          errorMsg: 'failed'
        }
      ]
    });

    expect(
      await repo.findOneEditable({
        teamId,
        datasetId,
        collectionId,
        taskId: 'invalid-id',
        includeActive: true
      })
    ).toBeNull();
    expect(
      await repo.retryMany({
        teamId,
        datasetId,
        collectionId,
        taskId: 'invalid-id',
        includeActive: true,
        edit: { q: 'ignored' }
      })
    ).toBe(0);

    expect(
      await repo.findOneEditable({
        teamId,
        datasetId,
        collectionId,
        taskId: unknownStatusId,
        includeActive: true
      })
    ).toBeNull();
    expect(
      await repo.retryMany({
        teamId,
        datasetId,
        collectionId,
        taskId: unknownStatusId,
        includeActive: true,
        edit: { q: 'should-not-overwrite' }
      })
    ).toBe(0);
    expect(await repo.findById({ id: unknownStatusId })).toMatchObject({
      q: 'future-status',
      status: UNKNOWN_ENUM_VALUE
    });
    if (ctx.dialect === 'mongo') {
      const rawUnknown = await getDbRuntime()
        .bindMongoModel<DatasetQaTrainingMongoDoc, Model<DatasetQaTrainingMongoDoc>>(
          datasetQaTrainingMongoCollection
        )
        .collection.findOne({ _id: new Types.ObjectId(unknownStatusId) });
      expect(rawUnknown).toMatchObject({
        q: 'future-status',
        status: 'paused_v2'
      });
    }

    // 历史缺省/null、active 与 error 在暂停编辑下均保持可编辑语义
    for (const [taskId, expectedStatus, nextQ] of [
      [missingStatusId, 'active', 'edited-missing'],
      [nullStatusId, 'active', 'edited-null'],
      [activeItem._id, 'active', 'edited-active'],
      [errorItem._id, 'error', 'edited-error']
    ] as const) {
      const editable = await repo.findOneEditable({
        teamId,
        datasetId,
        collectionId,
        taskId,
        includeActive: true
      });
      expect(editable).toMatchObject({
        _id: taskId,
        status: expectedStatus
      });
      expect(
        await repo.retryMany({
          teamId,
          datasetId,
          collectionId,
          taskId,
          includeActive: true,
          edit: { q: nextQ }
        })
      ).toBe(1);
      expect(await repo.findById({ id: taskId })).toMatchObject({
        q: nextQ,
        status: 'active'
      });
    }

    for (const invalidStatus of ['paused_v2', UNKNOWN_ENUM_VALUE]) {
      const error: unknown = await Promise.resolve()
        .then(() =>
          Reflect.apply(repo.createMany, repo, [
            {
              items: [{ teamId, tmbId, datasetId, collectionId, q: 'bad', status: invalidStatus }]
            }
          ])
        )
        .catch((err: unknown) => err);
      expect(error).toBeInstanceOf(ZodError);
      if (error instanceof ZodError) {
        expect(error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ code: 'invalid_value', path: ['status'] })
          ])
        );
      }
    }
  });
});
