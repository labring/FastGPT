import { sql } from 'kysely';
import { Schema, Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { TrackEnum } from '@fastgpt/global/common/middle/tracks/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbTransactionConflictError,
  DbTransactionOutcomeUnknownError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { isPureMongoDuplicateKeyBulkError } from '@fastgpt/dal/db/mongo/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { getOceanBaseExecutor } from '@fastgpt/dal/db/oceanbase/base';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  createOceanBaseExplainCapture,
  inspectMongoExplainResult,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { TrackRepoToken } from '@fastgpt/dal/db/repos/track/repo';
import {
  CreateTrackWriteSchema,
  TRACK_SHARE_BRAND_EXPOSURE_UNIQUE_CONSTRAINT,
  TRACK_WORKFLOW_BUILDER_CLICK_UNIQUE_CONSTRAINT,
  TrackReadSchema
} from '@fastgpt/dal/db/repos/track/repo.type';
import {
  TrackCollectionName,
  trackMongoCollection,
  type TrackMongoDoc
} from '../../../../db/repos/track/mongo/schema';
import {
  TRACK_OCEANBASE_DDL,
  TrackCountBucketUniqueKeyName,
  TrackTableName,
  TrackWorkflowBuilderClickUniqueKeyName,
  type TracksDatabase
} from '../../../../db/repos/track/oceanbase/table';
import { parseJsonIfStr } from '../contractHelpers';

describe('TrackRepository Phase 1B topology & schema guards', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDbRuntime();
  });

  it('registers both mongo and oceanbase backends when OceanBase DDL config is supplied', () => {
    const backends = createContractBackends({
      mongoCollections: [trackMongoCollection],
      oceanBaseTables: [TrackTableName],
      oceanBaseDdls: [TRACK_OCEANBASE_DDL],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo', 'oceanbase']);
  });

  it('routes to OceanBase under oceanbase dialect and rejects foreign mongo DbSessions', async () => {
    const { db, queries } = createMockOceanBaseKysely(async () => ({
      rows: [],
      numAffectedRows: BigInt(1)
    }));
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const repo = injectRepo(TrackRepoToken);
    const created = await repo.create({
      data: {
        event: TrackEnum.login,
        uid: 'user-ob-1',
        data: { type: 'password' }
      }
    });
    expect(created.uid).toBe('user-ob-1');
    expect(queries.some((query) => query.sql.includes('`tracks`'))).toBe(true);

    const foreignMongoSession = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: { engine: 'mongo-mock' }
    }).session;
    await expect(
      repo.create({
        data: { event: TrackEnum.login, uid: 'u1', data: {} },
        tx: foreignMongoSession
      })
    ).rejects.toThrow(/dialect mismatch/i);
    await expect(repo.flushCountBatch({ items: [], tx: foreignMongoSession })).rejects.toThrow(
      /dialect mismatch/i
    );
    await expect(
      repo.listTeamChatQpmCounts({
        startTime: new Date('2026-11-01T00:00:00.000Z'),
        tx: foreignMongoSession
      })
    ).rejects.toThrow(/dialect mismatch/i);
  });

  it('throws DbConfigurationError when flushCountBatch runs on a non-active OceanBase runtime and maps 1062 targets deterministically', async () => {
    const { db } = createMockOceanBaseKysely(async () => ({
      rows: [],
      numAffectedRows: BigInt(1)
    }));
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });
    const staleRepo = new (
      await import('../../../../db/repos/track/oceanbase/repo')
    ).OceanBaseTrackRepository();
    await closeDbRuntime();
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const bucketTime = new Date('2026-10-28T00:00:00.000Z');
    await expect(
      staleRepo.flushCountBatch({
        items: [
          { event: TrackEnum.teamChatQPM, teamId: 't-stale', count: 1, createTime: bucketTime }
        ]
      })
    ).rejects.toBeInstanceOf(DbConfigurationError);

    let primaryErrCount = 0;
    let seenUpdate = false;
    let targetDupCount = 0;
    const { db: conflictDb } = createMockOceanBaseKysely(async (q) => {
      const normalized = q.sql.replace(/\s+/g, ' ').trim().toUpperCase();
      if (normalized.startsWith('SELECT')) {
        return {
          rows:
            targetDupCount > 0
              ? [{ _id: '672000000000000000000001', data: JSON.stringify({ requestCount: 2 }) }]
              : [],
          numAffectedRows: 0n
        };
      }
      if (normalized.startsWith('UPDATE')) {
        seenUpdate = true;
        return { rows: [], numAffectedRows: 1n };
      }
      if (normalized.startsWith('INSERT')) {
        if (
          q.parameters.some((param) =>
            Buffer.isBuffer(param) ? param.toString('utf8') === 't-primary' : param === 't-primary'
          )
        ) {
          primaryErrCount += 1;
          throw Object.assign(new Error("Duplicate entry 'x' for key 'PRIMARY'"), {
            errno: 1062,
            code: 'ER_DUP_ENTRY',
            sqlMessage: "Duplicate entry 'x' for key 'tracks.PRIMARY'"
          });
        }
        targetDupCount += 1;
        throw Object.assign(
          new Error(`Duplicate entry 'x' for key '${TrackCountBucketUniqueKeyName}'`),
          {
            errno: 1062,
            code: 'ER_DUP_ENTRY',
            sqlMessage: `Duplicate entry 'x' for key 'tracks.${TrackCountBucketUniqueKeyName}'`
          }
        );
      }
      return { rows: [], numAffectedRows: 0n };
    });

    await closeDbRuntime();
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: ({ nativeTx }) =>
        (nativeTx as typeof conflictDb | undefined) ?? conflictDb,
      transactionRunner: async ({ execute }) => execute(conflictDb)
    });

    const activeRepo = injectRepo(TrackRepoToken);
    await expect(
      activeRepo.flushCountBatch({
        items: [
          { event: TrackEnum.teamChatQPM, teamId: 't-primary', count: 1, createTime: bucketTime }
        ]
      })
    ).rejects.toBeInstanceOf(DbUniqueConflictError);
    expect(primaryErrCount).toBe(1);

    await activeRepo.flushCountBatch({
      items: [
        { event: TrackEnum.teamChatQPM, teamId: 't-biz-dup', count: 3, createTime: bucketTime }
      ]
    });
    expect(seenUpdate).toBe(true);

    const clickConflictDb = createMockOceanBaseKysely(async (q) => {
      const normalized = q.sql.replace(/\s+/g, ' ').trim().toUpperCase();
      if (normalized.startsWith('SELECT')) return { rows: [], numAffectedRows: 0n };
      if (normalized.startsWith('INSERT')) {
        throw Object.assign(new Error("Duplicate entry 'id' for key 'PRIMARY'"), {
          errno: 1062,
          code: 'ER_DUP_ENTRY',
          sqlMessage: `Duplicate entry 'id' for key 'tracks.PRIMARY'`
        });
      }
      return { rows: [], numAffectedRows: 0n };
    }).db;
    const localTx = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'main',
      nativeTx: clickConflictDb
    }).session;
    await expect(
      activeRepo.flushCountBatch({
        items: [{ event: TrackEnum.workflowBuilderClick, count: 1, createTime: bucketTime }],
        tx: localTx
      })
    ).rejects.toBeInstanceOf(DbUniqueConflictError);
    expect(TrackWorkflowBuilderClickUniqueKeyName).toBe('fg_trk_wf_click_uq');
  });

  it('surfaces DbTransactionOutcomeUnknownError on 6225 inside implicit OceanBase flushCountBatch', async () => {
    const { db } = createMockOceanBaseKysely(async () => ({
      rows: [],
      numAffectedRows: BigInt(1)
    }));
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db,
      transactionRunner: async () => {
        throw Object.assign(new Error('Unknown commit state'), { errno: 6225 });
      }
    });

    await expect(
      injectRepo(TrackRepoToken).flushCountBatch({
        items: [
          {
            event: TrackEnum.teamChatQPM,
            teamId: 't-6225',
            count: 1,
            createTime: new Date('2026-10-28T00:00:00.000Z')
          }
        ]
      })
    ).rejects.toBeInstanceOf(DbTransactionOutcomeUnknownError);
  });

  it('commits flushCountBatch in bounded chunks when tx is omitted and stays single-tx when tx is supplied', async () => {
    const txChunkSizes: number[] = [];
    const committedTeams = new Set<string>();
    let txCount = 0;

    const createTrackTxDb = (pending: Set<string>, failOnInsert: boolean) =>
      createMockOceanBaseKysely(async (compiled) => {
        const normalized = compiled.sql.replace(/\s+/g, ' ').trim().toUpperCase();
        if (normalized.startsWith('SELECT')) {
          return { rows: [], numAffectedRows: 0n };
        }
        if (normalized.startsWith('INSERT')) {
          if (failOnInsert) {
            throw new Error('simulated track chunk failure');
          }
          const teamParam = compiled.parameters.find(
            (param) =>
              Buffer.isBuffer(param) &&
              /^(?:non-tx|with-tx|partial)-\d{3}$/.test(param.toString('utf8'))
          );
          if (Buffer.isBuffer(teamParam)) {
            pending.add(teamParam.toString('utf8'));
          }
          return { rows: [], numAffectedRows: 1n };
        }
        return { rows: [], numAffectedRows: 0n };
      }).db;

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: ({ nativeTx }) =>
        (nativeTx as ReturnType<typeof createTrackTxDb> | undefined) ??
        createTrackTxDb(new Set(), false),
      transactionRunner: async ({ execute }) => {
        txCount += 1;
        const pending = new Set<string>();
        const result = await execute(createTrackTxDb(pending, false));
        txChunkSizes.push(pending.size);
        for (const teamId of pending) {
          committedTeams.add(teamId);
        }
        return result;
      }
    });

    const repo = injectRepo(TrackRepoToken);
    const bucketTime = new Date('2026-10-28T00:00:00.000Z');
    const makeItems = (count: number, prefix: string) =>
      Array.from({ length: count }, (_, idx) => ({
        event: TrackEnum.teamChatQPM,
        teamId: `${prefix}-${String(idx).padStart(3, '0')}`,
        count: 1,
        createTime: bucketTime
      }));

    await repo.flushCountBatch({ items: makeItems(120, 'non-tx') });
    expect(txCount).toBe(3);
    expect(txChunkSizes).toEqual([50, 50, 20]);
    expect(committedTeams.size).toBe(120);

    const externalPending = new Set<string>();
    const externalTx = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'main',
      nativeTx: createTrackTxDb(externalPending, false)
    }).session;
    txCount = 0;
    await repo.flushCountBatch({ items: makeItems(120, 'with-tx'), tx: externalTx });
    expect(txCount).toBe(0);
    expect(externalPending.size).toBe(120);

    await closeDbRuntime();
    committedTeams.clear();
    txChunkSizes.length = 0;
    let partialTxCount = 0;
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: ({ nativeTx }) =>
        (nativeTx as ReturnType<typeof createTrackTxDb> | undefined) ??
        createTrackTxDb(new Set(), false),
      transactionRunner: async ({ execute }) => {
        partialTxCount += 1;
        const pending = new Set<string>();
        const result = await execute(createTrackTxDb(pending, partialTxCount === 2));
        txChunkSizes.push(pending.size);
        for (const teamId of pending) {
          committedTeams.add(teamId);
        }
        return result;
      }
    });
    await expect(
      injectRepo(TrackRepoToken).flushCountBatch({ items: makeItems(120, 'partial') })
    ).rejects.toThrow('simulated track chunk failure');
    expect(partialTxCount).toBe(2);
    expect(txChunkSizes).toEqual([50]);
    expect(committedTeams.size).toBe(50);
  });

  it('falls back unknown persisted track event on read and strictly rejects unknown write event', () => {
    const parsed = TrackReadSchema.parse({
      _id: createEntityId(),
      event: 'legacyRemovedOrFutureTrackEvent',
      uid: 'u1',
      data: { foo: 1 }
    });
    expect(parsed.event).toBe('unknown');
    expect(parsed.uid).toBe('u1');
    expect(parsed.data).toEqual({ foo: 1 });

    expect(
      CreateTrackWriteSchema.safeParse({
        event: TrackEnum.dailyUserActive,
        uid: 'u1'
      }).success
    ).toBe(true);

    const invalidWrite = CreateTrackWriteSchema.safeParse({
      event: 'legacyRemovedOrFutureTrackEvent',
      uid: 'u1'
    });
    expect(invalidWrite.success).toBe(false);
    if (!invalidWrite.success) {
      expect(invalidWrite.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: 'invalid_value', path: ['event'] })
        ])
      );
    }
  });

  it('upgrades a legacy 2-arg tracks model and all 5 frozen indexes in place with zero drift', async () => {
    const harness = await createMongoTestHarness({ collections: [] });

    try {
      const legacySchema = new Schema({
        event: { type: String, required: true, enum: Object.values(TrackEnum) },
        eventId: String,
        uid: String,
        teamId: String,
        tmbId: String,
        createTime: { type: Date, default: () => new Date() },
        data: Object
      });
      const legacyModel = harness.client.model('tracks', legacySchema);
      expect(legacyModel.collection.name).toBe(trackMongoCollection.name);

      const legacyTime = new Date('2026-10-01T08:00:00.000Z');
      await legacyModel.create({
        event: TrackEnum.teamChatQPM,
        teamId: 'legacy-team',
        createTime: legacyTime,
        data: { requestCount: 25 }
      });
      await harness.insertRawRow({
        collection: TrackCollectionName,
        doc: {
          _id: new Types.ObjectId(),
          event: TrackEnum.dailyUserActive,
          uid: 'legacy-user',
          createTime: legacyTime,
          __v: 0
        }
      });

      const { report: syncSummary, liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: trackMongoCollection,
        legacyIndexes: [
          { key: { event: 1 } },
          {
            key: { event: 1, eventId: 1 },
            options: {
              unique: true,
              partialFilterExpression: {
                event: TrackEnum.shareBrandExposure,
                eventId: { $type: 'string' }
              }
            }
          },
          {
            key: { event: 1, teamId: 1, 'data.datasetId': 1, createTime: -1 },
            options: {
              partialFilterExpression: {
                event: TrackEnum.datasetSearch
              }
            }
          },
          {
            key: { event: 1, createTime: -1, 'data.requestCount': 1 },
            options: {
              partialFilterExpression: {
                event: TrackEnum.teamChatQPM
              }
            }
          },
          {
            key: { event: 1, createTime: 1 },
            options: {
              unique: true,
              partialFilterExpression: { event: TrackEnum.workflowBuilderClick }
            }
          }
        ]
      });
      expect(syncSummary.created).toEqual([]);
      expect(syncSummary.skippedExisting).toHaveLength(5);
      expect(liveIndexes.map((idx) => idx.name).sort()).toEqual([
        '_id_',
        'event_1',
        'event_1_createTime_-1_data.requestCount_1',
        'event_1_createTime_1',
        'event_1_eventId_1',
        'event_1_teamId_1_data.datasetId_1_createTime_-1'
      ]);

      const inspectReport = await inspectMongoIndexes({
        client: harness.client,
        collections: [trackMongoCollection]
      });
      expect(inspectReport.missingIndexes).toEqual([]);
      expect(inspectReport.optionMismatches).toEqual([]);
      expect(inspectReport.extraManagedIndexes).toEqual([]);
      expect(inspectReport.legacyOrCustomerIndexes).toEqual([]);

      const db = harness.client.connection.db!;
      const rawDocs = await db.collection(TrackCollectionName).find({}).toArray();
      const parsedLegacyDocs = rawDocs.map((row) => TrackReadSchema.parse(row));
      expect(parsedLegacyDocs).toHaveLength(2);
      expect(parsedLegacyDocs.find((d) => d.event === TrackEnum.dailyUserActive)?.data).toEqual({});
      expect(parsedLegacyDocs.find((d) => d.event === TrackEnum.teamChatQPM)?.data).toEqual({
        requestCount: 25
      });
    } finally {
      await harness.close();
    }
  });
});

describe('TrackRepository live contract (MongoDB + OceanBase)', () => {
  const backends = createContractBackends({
    mongoCollections: [trackMongoCollection],
    oceanBaseTables: [TrackTableName],
    oceanBaseDdls: [TRACK_OCEANBASE_DDL]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(TrackRepoToken);

      const getObDb = () =>
        getOceanBaseExecutor<TracksDatabase>({
          runtime: getDbRuntime('oceanbase'),
          datasource: 'main'
        });

      const countAllTrackRows = async (): Promise<number> => {
        if (backend.dialect === 'mongo') {
          const model = getDbRuntime('mongo').bindMongoModel<TrackMongoDoc, Model<TrackMongoDoc>>(
            trackMongoCollection
          );
          return model.countDocuments();
        }
        const row = await getObDb()
          .selectFrom(TrackTableName)
          .select(sql<string>`COUNT(*)`.as('cnt'))
          .executeTakeFirst();
        return Number(row?.cnt ?? 0);
      };

      const findRawTrackRowsByEvent = async (
        event: string
      ): Promise<
        Array<{ _id: string; teamId?: string | null; createTime?: Date | null; data?: unknown }>
      > => {
        if (backend.dialect === 'mongo') {
          const model = getDbRuntime('mongo').bindMongoModel<TrackMongoDoc, Model<TrackMongoDoc>>(
            trackMongoCollection
          );
          const docs = await model.collection.find({ event }).sort({ createTime: 1 }).toArray();
          return docs.map((doc) => ({
            _id: String(doc._id),
            teamId: doc.teamId,
            createTime: doc.createTime,
            data: doc.data
          }));
        }
        const rows = await getObDb()
          .selectFrom(TrackTableName)
          .select(['_id', 'team_id', 'create_time', 'data'])
          .where('event', '=', event)
          .orderBy('create_time', 'asc')
          .execute();
        return rows.map((row) => ({
          _id: row._id,
          teamId: row.team_id,
          createTime: row.create_time,
          data: parseJsonIfStr(row.data)
        }));
      };

      const findRawQpmRow = async (teamId: string, createTime: Date) => {
        if (backend.dialect === 'mongo') {
          const model = getDbRuntime('mongo').bindMongoModel<TrackMongoDoc, Model<TrackMongoDoc>>(
            trackMongoCollection
          );
          return model.collection.findOne({
            event: TrackEnum.teamChatQPM,
            teamId,
            createTime
          });
        }
        const row = await getObDb()
          .selectFrom(TrackTableName)
          .select(['_id', 'team_id', 'create_time', 'data'])
          .where('event', '=', TrackEnum.teamChatQPM)
          .where('team_id', '=', teamId)
          .where('create_time', '=', createTime)
          .executeTakeFirst();
        return row === undefined
          ? null
          : {
              _id: row._id,
              teamId: row.team_id,
              createTime: row.create_time,
              data: parseJsonIfStr(row.data)
            };
      };

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterEach(() => {
        vi.restoreAllMocks();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('rejects wrong-datasource, wrong-dialect, and unregistered DbSessions before early returns', async () => {
        const startTime = new Date('2026-10-01T00:00:00.000Z');
        let cleanup: () => Promise<void> = async () => undefined;
        let nativeTx: unknown;

        if (backend.dialect === 'mongo') {
          const model = getDbRuntime('mongo').bindMongoModel<TrackMongoDoc, Model<TrackMongoDoc>>(
            trackMongoCollection
          );
          const rawSession = await model.db.startSession();
          nativeTx = rawSession;
          cleanup = () => rawSession.endSession();
        } else {
          nativeTx = getObDb();
        }

        try {
          const wrongDatasourceTx = createManagedDbSession({
            dialect: backend.dialect,
            datasource: 'log',
            nativeTx
          }).session;

          await expect(
            repo.create({
              data: { event: TrackEnum.login, uid: 'u1', data: {} },
              tx: wrongDatasourceTx
            })
          ).rejects.toThrow(/datasource mismatch/i);
          await expect(repo.flushCountBatch({ items: [], tx: wrongDatasourceTx })).rejects.toThrow(
            /datasource mismatch/i
          );
          await expect(
            repo.listTeamChatQpmCounts({ startTime, tx: wrongDatasourceTx })
          ).rejects.toThrow(/datasource mismatch/i);

          const foreignDialectTx = createManagedDbSession({
            dialect: backend.dialect === 'mongo' ? 'oceanbase' : 'mongo',
            datasource: 'main',
            nativeTx: { engine: 'foreign-mock' }
          }).session;

          await expect(
            repo.create({
              data: { event: TrackEnum.login, uid: 'u1', data: {} },
              tx: foreignDialectTx
            })
          ).rejects.toThrow(/dialect mismatch/i);
          await expect(repo.flushCountBatch({ items: [], tx: foreignDialectTx })).rejects.toThrow(
            /dialect mismatch/i
          );
          await expect(
            repo.listTeamChatQpmCounts({ startTime, useReadReplica: true, tx: foreignDialectTx })
          ).rejects.toThrow(/dialect mismatch/i);

          const disposedManaged = createManagedDbSession({
            dialect: backend.dialect,
            datasource: 'main',
            nativeTx
          });
          disposedManaged.dispose('aborted');

          await expect(
            repo.flushCountBatch({ items: [], tx: disposedManaged.session })
          ).rejects.toThrow(/Invalid or unregistered DbSession instance/i);
          await expect(
            repo.listTeamChatQpmCounts({ startTime, tx: disposedManaged.session })
          ).rejects.toThrow(/Invalid or unregistered DbSession instance/i);
        } finally {
          await cleanup();
        }
      });

      it('creates records preserving string IDs and empty data, reads historical null/missing fields, and validates inputs', async () => {
        const explicitId = createEntityId();
        const customCreateTime = new Date('2026-10-15T09:30:00.000Z');
        const hexLikeTeamId = createEntityId();

        const created = await repo.create({
          data: {
            _id: explicitId,
            event: TrackEnum.createApp,
            teamId: hexLikeTeamId,
            tmbId: 'member-1',
            createTime: customCreateTime,
            data: { appId: 'app-1', type: 'workflow' }
          }
        });

        expect(TrackReadSchema.parse(created)).toEqual(created);
        expect(created).toEqual({
          _id: explicitId,
          event: TrackEnum.createApp,
          teamId: hexLikeTeamId,
          tmbId: 'member-1',
          createTime: customCreateTime,
          data: { appId: 'app-1', type: 'workflow' }
        });

        if (backend.dialect === 'mongo') {
          const model = getDbRuntime('mongo').bindMongoModel<TrackMongoDoc, Model<TrackMongoDoc>>(
            trackMongoCollection
          );
          const rawDoc = await model.collection.findOne({ _id: new Types.ObjectId(explicitId) });
          expect(rawDoc).not.toBeNull();
          expect(typeof rawDoc?.teamId).toBe('string');
          expect(rawDoc?.teamId).toBe(hexLikeTeamId);
          expect(typeof rawDoc?.tmbId).toBe('string');
          expect(Object.hasOwn(rawDoc!, 'uid')).toBe(false);
          expect(Object.hasOwn(rawDoc!, 'eventId')).toBe(false);
          expect(Object.hasOwn(rawDoc!, '__v')).toBe(false);
        }

        // 历史空对象落库，读取仍返回 {}
        const emptyDataTrack = await repo.create({
          data: {
            event: TrackEnum.dailyUserActive,
            uid: 'user-empty-data',
            data: {}
          }
        });
        expect(emptyDataTrack.data).toEqual({});
        if (backend.dialect === 'mongo') {
          const model = getDbRuntime('mongo').bindMongoModel<TrackMongoDoc, Model<TrackMongoDoc>>(
            trackMongoCollection
          );
          const emptyDataRaw = await model.collection.findOne({
            _id: new Types.ObjectId(emptyDataTrack._id)
          });
          expect(emptyDataRaw).not.toHaveProperty('data');
        }

        // rootkey 场景下空串 teamId/tmbId 兼容写入
        const rootKeyTrack = await repo.create({
          data: {
            event: TrackEnum.clientError,
            teamId: '',
            tmbId: '',
            data: { route: '/login', log: 'err' }
          }
        });
        expect(rootKeyTrack.teamId).toBe('');
        expect(rootKeyTrack.tmbId).toBe('');

        // 嵌套 Date（保留毫秒与 Date 实例类型）与普通 ISO 字符串在双端写后返回的 DTO 形态必须 1:1 一致
        const requestedAt = new Date('2026-12-18T02:11:10.123Z');
        const scheduledCancelAt = new Date('2026-12-25T02:11:10.456Z');
        const createdWithNestedDate = await repo.create({
          data: {
            event: TrackEnum.createApp,
            uid: 'user-cancellation-dto',
            data: {
              requestedAt,
              nested: { scheduledCancelAt },
              plainIso: '2026-12-18T02:11:10.123Z'
            }
          }
        });
        expect(createdWithNestedDate.data.requestedAt).toBeInstanceOf(Date);
        expect((createdWithNestedDate.data.requestedAt as Date).getTime()).toBe(
          requestedAt.getTime()
        );
        const nestedDto = createdWithNestedDate.data.nested as { scheduledCancelAt: unknown };
        expect(nestedDto.scheduledCancelAt).toBeInstanceOf(Date);
        expect((nestedDto.scheduledCancelAt as Date).getTime()).toBe(scheduledCancelAt.getTime());
        expect(typeof createdWithNestedDate.data.plainIso).toBe('string');
        expect(createdWithNestedDate.data.plainIso).toBe('2026-12-18T02:11:10.123Z');

        // 历史缺失/null 字段在 ReadSchema 边界安全归一，结构损坏行触发 DbRecordCorruptedError
        const legacyMissingDataId = createEntityId();
        const legacyNullFieldsId = createEntityId();
        await ctx.insertRawRow({
          table: TrackCollectionName,
          row:
            backend.dialect === 'mongo'
              ? {
                  _id: new Types.ObjectId(legacyMissingDataId),
                  event: TrackEnum.dailyUserActive,
                  uid: 'legacy-u1',
                  createTime: customCreateTime
                }
              : {
                  _id: legacyMissingDataId,
                  event: TrackEnum.dailyUserActive,
                  uid: 'legacy-u1',
                  create_time: customCreateTime
                }
        });
        await ctx.insertRawRow({
          table: TrackCollectionName,
          row:
            backend.dialect === 'mongo'
              ? {
                  _id: new Types.ObjectId(legacyNullFieldsId),
                  event: TrackEnum.login,
                  eventId: null,
                  uid: null,
                  teamId: null,
                  tmbId: null,
                  createTime: null,
                  data: null,
                  __v: 0
                }
              : {
                  _id: legacyNullFieldsId,
                  event: TrackEnum.login,
                  event_id: null,
                  uid: null,
                  team_id: null,
                  tmb_id: null,
                  create_time: null,
                  data: null
                }
        });

        const parsedMissing = TrackReadSchema.parse(
          backend.dialect === 'mongo'
            ? await getDbRuntime('mongo')
                .bindMongoModel<TrackMongoDoc, Model<TrackMongoDoc>>(trackMongoCollection)
                .collection.findOne({ _id: new Types.ObjectId(legacyMissingDataId) })
            : await (async () => {
                const row = await getObDb()
                  .selectFrom(TrackTableName)
                  .selectAll()
                  .where('_id', '=', legacyMissingDataId)
                  .executeTakeFirst();
                return row === undefined
                  ? null
                  : {
                      _id: row._id,
                      event: row.event,
                      eventId: row.event_id,
                      uid: row.uid,
                      teamId: row.team_id,
                      tmbId: row.tmb_id,
                      createTime: row.create_time,
                      data: parseJsonIfStr(row.data)
                    };
              })()
        );
        expect(parsedMissing).toEqual({
          _id: legacyMissingDataId,
          event: TrackEnum.dailyUserActive,
          uid: 'legacy-u1',
          createTime: customCreateTime,
          data: {}
        });

        const parsedNull = TrackReadSchema.parse(
          backend.dialect === 'mongo'
            ? await getDbRuntime('mongo')
                .bindMongoModel<TrackMongoDoc, Model<TrackMongoDoc>>(trackMongoCollection)
                .collection.findOne({ _id: new Types.ObjectId(legacyNullFieldsId) })
            : await (async () => {
                const row = await getObDb()
                  .selectFrom(TrackTableName)
                  .selectAll()
                  .where('_id', '=', legacyNullFieldsId)
                  .executeTakeFirst();
                return row === undefined
                  ? null
                  : {
                      _id: row._id,
                      event: row.event,
                      eventId: row.event_id,
                      uid: row.uid,
                      teamId: row.team_id,
                      tmbId: row.tmb_id,
                      createTime: row.create_time,
                      data: parseJsonIfStr(row.data)
                    };
              })()
        );
        expect(parsedNull.data).toEqual({});
        expect(parsedNull.eventId).toBeUndefined();
        expect(parsedNull.uid).toBeUndefined();
        expect(parsedNull.teamId).toBeUndefined();
        expect(parsedNull.tmbId).toBeUndefined();
        expect(parsedNull.createTime).toBeUndefined();

        expect(() =>
          TrackReadSchema.parse({
            _id: new Types.ObjectId(),
            event: TrackEnum.login,
            data: 'corrupted-string-data'
          })
        ).toThrow();
        expect(() =>
          TrackReadSchema.parse({
            _id: new Types.ObjectId(),
            event: TrackEnum.login,
            createTime: '2026-10-15T00:00:00.000Z',
            data: {}
          })
        ).toThrow();

        // 严格写契约拒绝非法 _id / 空 eventId / NaN createTime
        await expect(
          repo.create({
            data: { _id: 'bad-id', event: TrackEnum.login, uid: 'u1', data: {} }
          })
        ).rejects.toThrow();
        await expect(
          repo.create({
            data: {
              event: TrackEnum.shareBrandExposure,
              eventId: '',
              teamId: 't1',
              data: {}
            }
          })
        ).rejects.toThrow();
        await expect(
          repo.create({
            data: {
              event: TrackEnum.login,
              uid: 'u1',
              createTime: new Date(Number.NaN),
              data: {}
            }
          })
        ).rejects.toThrow();
      });

      it('maps shareBrandExposure partial unique E11000 with business constraint and distinguishes _id conflicts', async () => {
        const first = await repo.create({
          data: {
            event: TrackEnum.shareBrandExposure,
            eventId: 'exposure-abc',
            teamId: 'team-1',
            data: { appId: 'app-1', shareId: 'share-1' }
          }
        });

        // 重复曝光 eventId 抛 DbUniqueConflictError 且精确携带曝光唯一约束名
        const dupExposureErr = await repo
          .create({
            data: {
              event: TrackEnum.shareBrandExposure,
              eventId: 'exposure-abc',
              teamId: 'team-1',
              data: { appId: 'app-1', shareId: 'share-1' }
            }
          })
          .catch((error: unknown) => error);
        expect(dupExposureErr).toBeInstanceOf(DbUniqueConflictError);
        expect((dupExposureErr as DbUniqueConflictError).table).toBe(TrackCollectionName);
        expect((dupExposureErr as DbUniqueConflictError).constraint).toBe(
          TRACK_SHARE_BRAND_EXPOSURE_UNIQUE_CONSTRAINT
        );

        // 缺少 eventId 的历史曝光记录和点击事件不受部分唯一索引限制
        await repo.create({
          data: { event: TrackEnum.shareBrandExposure, teamId: 'team-1', data: {} }
        });
        await repo.create({
          data: { event: TrackEnum.shareBrandExposure, teamId: 'team-1', data: {} }
        });
        await repo.create({
          data: {
            event: TrackEnum.shareBrandClick,
            eventId: 'exposure-abc',
            teamId: 'team-1',
            data: {}
          }
        });
        await repo.create({
          data: {
            event: TrackEnum.shareBrandClick,
            eventId: 'exposure-abc',
            teamId: 'team-1',
            data: {}
          }
        });

        // _id 主键冲突仍映射 DbUniqueConflictError，但不携带曝光唯一约束名
        const pkErr = await repo
          .create({
            data: {
              _id: first._id,
              event: TrackEnum.shareBrandExposure,
              eventId: 'exposure-distinct',
              teamId: 'team-1',
              data: {}
            }
          })
          .catch((error: unknown) => error);
        expect(pkErr).toBeInstanceOf(DbUniqueConflictError);
        expect((pkErr as DbUniqueConflictError).table).toBe(TrackCollectionName);
        expect((pkErr as DbUniqueConflictError).constraint).not.toBe(
          TRACK_SHARE_BRAND_EXPOSURE_UNIQUE_CONSTRAINT
        );

        // 直接通过 create 写入重复 workflowBuilderClick 小时桶也精确携带对应业务唯一约束名
        const clickHour = new Date('2026-10-27T09:00:00.000Z');
        await repo.create({
          data: {
            event: TrackEnum.workflowBuilderClick,
            createTime: clickHour,
            data: { count: 1 }
          }
        });
        const dupClickErr = await repo
          .create({
            data: {
              event: TrackEnum.workflowBuilderClick,
              createTime: clickHour,
              data: { count: 1 }
            }
          })
          .catch((error: unknown) => error);
        expect(dupClickErr).toBeInstanceOf(DbUniqueConflictError);
        expect((dupClickErr as DbUniqueConflictError).table).toBe(TrackCollectionName);
        expect((dupClickErr as DbUniqueConflictError).constraint).toBe(
          TRACK_WORKFLOW_BUILDER_CLICK_UNIQUE_CONSTRAINT
        );

        // 并发写入相同 shareBrandExposure eventId 与相同 workflowBuilderClick createTime：仅 1 条成功，其余精确映射业务唯一约束
        const concurrentExposureResults = await Promise.allSettled(
          Array.from({ length: 4 }, (_, index) =>
            repo.create({
              data: {
                event: TrackEnum.shareBrandExposure,
                eventId: 'exposure-concurrent',
                teamId: 'team-1',
                data: { seq: index }
              }
            })
          )
        );
        expect(
          concurrentExposureResults.filter((result) => result.status === 'fulfilled')
        ).toHaveLength(1);
        const concurrentExposureRejected = concurrentExposureResults.filter(
          (result): result is PromiseRejectedResult => result.status === 'rejected'
        );
        expect(concurrentExposureRejected).toHaveLength(3);
        for (const rejected of concurrentExposureRejected) {
          expect(rejected.reason).toBeInstanceOf(DbUniqueConflictError);
          expect(rejected.reason).toMatchObject({
            table: TrackCollectionName,
            constraint: TRACK_SHARE_BRAND_EXPOSURE_UNIQUE_CONSTRAINT
          });
        }

        const concurrentClickHour = new Date('2026-10-27T09:30:00.000Z');
        const concurrentClickResults = await Promise.allSettled(
          Array.from({ length: 4 }, (_, index) =>
            repo.create({
              data: {
                event: TrackEnum.workflowBuilderClick,
                createTime: concurrentClickHour,
                data: { count: index + 1 }
              }
            })
          )
        );
        expect(
          concurrentClickResults.filter((result) => result.status === 'fulfilled')
        ).toHaveLength(1);
        const concurrentClickRejected = concurrentClickResults.filter(
          (result): result is PromiseRejectedResult => result.status === 'rejected'
        );
        expect(concurrentClickRejected).toHaveLength(3);
        for (const rejected of concurrentClickRejected) {
          expect(rejected.reason).toBeInstanceOf(DbUniqueConflictError);
          expect(rejected.reason).toMatchObject({
            table: TrackCollectionName,
            constraint: TRACK_WORKFLOW_BUILDER_CLICK_UNIQUE_CONSTRAINT
          });
        }

        if (backend.dialect === 'oceanbase') {
          const meta = await sql<{ column_name: string; column_type: string; extra: string }>`
            SELECT COLUMN_NAME AS column_name, COLUMN_TYPE AS column_type, EXTRA AS extra
            FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE()
              AND TABLE_NAME = ${TrackTableName}
              AND COLUMN_NAME IN ('share_brand_exposure_event_id', 'wf_builder_click_bucket')
            ORDER BY COLUMN_NAME ASC
          `.execute(getObDb());
          expect(meta.rows).toHaveLength(2);
          const metaByName = new Map(meta.rows.map((row) => [row.column_name, row]));
          expect(metaByName.get('share_brand_exposure_event_id')?.extra.toUpperCase()).toContain(
            'STORED GENERATED'
          );
          expect(
            metaByName.get('share_brand_exposure_event_id')?.extra.toUpperCase()
          ).not.toContain('VIRTUAL');
          expect(metaByName.get('share_brand_exposure_event_id')?.column_type.toLowerCase()).toBe(
            'varbinary(1020)'
          );
          expect(metaByName.get('wf_builder_click_bucket')?.extra.toUpperCase()).toContain(
            'STORED GENERATED'
          );
          expect(metaByName.get('wf_builder_click_bucket')?.extra.toUpperCase()).not.toContain(
            'VIRTUAL'
          );
          expect(metaByName.get('wf_builder_click_bucket')?.column_type.toLowerCase()).toBe(
            'varchar(32)'
          );
        }
      });

      it('atomically flushes all 3 counter events across batches, prevents $ injection, and handles concurrent click races', async () => {
        const clickHour1 = new Date('2026-10-27T10:00:00.000Z');
        const clickHour2 = new Date('2026-10-27T11:00:00.000Z');
        const searchBucket = new Date('2026-10-27T10:20:00.000Z');
        const qpmBucket = new Date('2026-10-27T10:23:00.000Z');
        const dollarTeamId = '$dollarTeam';
        const dollarDatasetId = '$dollarDataset';

        await repo.flushCountBatch({ items: [] });
        expect(await countAllTrackRows()).toBe(0);

        await repo.flushCountBatch({
          items: [
            { event: TrackEnum.workflowBuilderClick, count: 2, createTime: clickHour1 },
            { event: TrackEnum.workflowBuilderClick, count: 1, createTime: clickHour2 },
            {
              event: TrackEnum.datasetSearch,
              count: 3,
              teamId: dollarTeamId,
              datasetId: dollarDatasetId,
              createTime: searchBucket
            },
            {
              event: TrackEnum.teamChatQPM,
              count: 4,
              teamId: dollarTeamId,
              createTime: qpmBucket
            }
          ]
        });

        await repo.flushCountBatch({
          items: [
            { event: TrackEnum.workflowBuilderClick, count: 5, createTime: clickHour1 },
            {
              event: TrackEnum.datasetSearch,
              count: 2,
              teamId: dollarTeamId,
              datasetId: dollarDatasetId,
              createTime: searchBucket
            },
            {
              event: TrackEnum.teamChatQPM,
              count: 6,
              teamId: dollarTeamId,
              createTime: qpmBucket
            }
          ]
        });

        const clickDocs = await findRawTrackRowsByEvent(TrackEnum.workflowBuilderClick);
        expect(clickDocs).toHaveLength(2);
        expect(clickDocs[0]?.data).toEqual({ count: 7 });
        expect(clickDocs[1]?.data).toEqual({ count: 1 });

        const searchDocs = await findRawTrackRowsByEvent(TrackEnum.datasetSearch);
        expect(searchDocs).toHaveLength(1);
        expect(searchDocs[0]?.teamId).toBe(dollarTeamId);
        expect(searchDocs[0]?.createTime).toEqual(searchBucket);
        expect(searchDocs[0]?.data).toEqual({ datasetId: dollarDatasetId, count: 5 });

        const qpmDocs = await findRawTrackRowsByEvent(TrackEnum.teamChatQPM);
        expect(qpmDocs).toHaveLength(1);
        expect(qpmDocs[0]?.teamId).toBe(dollarTeamId);
        expect(qpmDocs[0]?.createTime).toEqual(qpmBucket);
        expect(qpmDocs[0]?.data).toEqual({ requestCount: 10 });

        // 并发刷新同一小时 workflowBuilderClick 桶收敛到单文档且计数精确合并
        const raceHour = new Date('2026-10-27T15:00:00.000Z');
        await Promise.all(
          Array.from({ length: 6 }, () =>
            repo.flushCountBatch({
              items: [{ event: TrackEnum.workflowBuilderClick, count: 1, createTime: raceHour }]
            })
          )
        );
        const raceDocs = (await findRawTrackRowsByEvent(TrackEnum.workflowBuilderClick)).filter(
          (doc) => doc.createTime?.getTime() === raceHour.getTime()
        );
        expect(raceDocs).toHaveLength(1);
        expect(raceDocs[0]?.data).toEqual({ count: 6 });

        if (backend.dialect === 'oceanbase') {
          // OceanBase 下两个独立事务同时首次写入同一空 teamChatQPM / datasetSearch 桶严格收敛到单行且累加精确；普通 create() 不受互斥限制
          const concurrentQpmBucket = new Date('2026-10-27T16:01:00.000Z');
          const concurrentSearchBucket = new Date('2026-10-27T16:02:00.000Z');
          await Promise.all([
            runInTransaction(
              (tx) =>
                repo.flushCountBatch({
                  items: [
                    {
                      event: TrackEnum.teamChatQPM,
                      teamId: 'race-qpm-team',
                      count: 2,
                      createTime: concurrentQpmBucket
                    },
                    {
                      event: TrackEnum.datasetSearch,
                      teamId: 'race-ds-team',
                      datasetId: 'race-ds-1',
                      count: 4,
                      createTime: concurrentSearchBucket
                    }
                  ],
                  tx
                }),
              { dialect: 'oceanbase', datasource: 'main' }
            ),
            runInTransaction(
              (tx) =>
                repo.flushCountBatch({
                  items: [
                    {
                      event: TrackEnum.teamChatQPM,
                      teamId: 'race-qpm-team',
                      count: 3,
                      createTime: concurrentQpmBucket
                    },
                    {
                      event: TrackEnum.datasetSearch,
                      teamId: 'race-ds-team',
                      datasetId: 'race-ds-1',
                      count: 5,
                      createTime: concurrentSearchBucket
                    }
                  ],
                  tx
                }),
              { dialect: 'oceanbase', datasource: 'main' }
            )
          ]);

          const concurrentQpmRows = (await findRawTrackRowsByEvent(TrackEnum.teamChatQPM)).filter(
            (doc) => doc.teamId === 'race-qpm-team'
          );
          expect(concurrentQpmRows).toHaveLength(1);
          expect(concurrentQpmRows[0]?.data).toEqual({ requestCount: 5 });

          const concurrentSearchRows = (
            await findRawTrackRowsByEvent(TrackEnum.datasetSearch)
          ).filter((doc) => doc.teamId === 'race-ds-team');
          expect(concurrentSearchRows).toHaveLength(1);
          expect(concurrentSearchRows[0]?.data).toEqual({ datasetId: 'race-ds-1', count: 9 });
        }

        const normalCreateTime = new Date('2026-10-27T16:05:00.000Z');
        await repo.create({
          data: {
            event: TrackEnum.teamChatQPM,
            teamId: 'normal-qpm-team',
            createTime: normalCreateTime,
            data: { requestCount: 1 }
          }
        });
        await repo.create({
          data: {
            event: TrackEnum.teamChatQPM,
            teamId: 'normal-qpm-team',
            createTime: normalCreateTime,
            data: { requestCount: 2 }
          }
        });
        expect(
          (await findRawTrackRowsByEvent(TrackEnum.teamChatQPM)).filter(
            (doc) => doc.teamId === 'normal-qpm-team'
          )
        ).toHaveLength(2);

        // 同时合并既有 count_bucket_key 桶与历史 count_bucket_key=null 桶（datasetSearch & teamChatQPM），不产生重复行
        const legacySearchBucket = new Date('2026-10-27T17:01:00.000Z');
        const legacyQpmBucket = new Date('2026-10-27T17:02:00.000Z');
        await ctx.insertRawRow({
          table: TrackCollectionName,
          row:
            backend.dialect === 'mongo'
              ? {
                  _id: new Types.ObjectId(),
                  event: TrackEnum.datasetSearch,
                  teamId: 'legacy-ds-team',
                  createTime: legacySearchBucket,
                  data: { datasetId: 'legacy-ds-1', count: 4 }
                }
              : {
                  _id: createEntityId(),
                  event: TrackEnum.datasetSearch,
                  team_id: 'legacy-ds-team',
                  dataset_id: 'legacy-ds-1',
                  create_time: legacySearchBucket,
                  count_bucket_key: null,
                  data: JSON.stringify({ datasetId: 'legacy-ds-1', count: 4 })
                }
        });
        await ctx.insertRawRow({
          table: TrackCollectionName,
          row:
            backend.dialect === 'mongo'
              ? {
                  _id: new Types.ObjectId(),
                  event: TrackEnum.teamChatQPM,
                  teamId: 'legacy-qpm-team',
                  createTime: legacyQpmBucket,
                  data: { requestCount: 6 }
                }
              : {
                  _id: createEntityId(),
                  event: TrackEnum.teamChatQPM,
                  team_id: 'legacy-qpm-team',
                  create_time: legacyQpmBucket,
                  count_bucket_key: null,
                  data: JSON.stringify({ requestCount: 6 })
                }
        });

        await repo.flushCountBatch({
          items: [
            {
              event: TrackEnum.datasetSearch,
              teamId: 'legacy-ds-team',
              datasetId: 'legacy-ds-1',
              count: 3,
              createTime: legacySearchBucket
            },
            {
              event: TrackEnum.teamChatQPM,
              teamId: 'legacy-qpm-team',
              count: 5,
              createTime: legacyQpmBucket
            },
            {
              event: TrackEnum.datasetSearch,
              teamId: dollarTeamId,
              datasetId: dollarDatasetId,
              count: 4,
              createTime: searchBucket
            },
            {
              event: TrackEnum.teamChatQPM,
              teamId: dollarTeamId,
              count: 7,
              createTime: qpmBucket
            }
          ]
        });

        const mergedLegacyDs = (await findRawTrackRowsByEvent(TrackEnum.datasetSearch)).filter(
          (doc) => doc.teamId === 'legacy-ds-team'
        );
        expect(mergedLegacyDs).toHaveLength(1);
        expect(mergedLegacyDs[0]?.data).toEqual({ datasetId: 'legacy-ds-1', count: 7 });

        const mergedLegacyQpm = (await findRawTrackRowsByEvent(TrackEnum.teamChatQPM)).filter(
          (doc) => doc.teamId === 'legacy-qpm-team'
        );
        expect(mergedLegacyQpm).toHaveLength(1);
        expect(mergedLegacyQpm[0]?.data).toEqual({ requestCount: 11 });

        const updatedDollarDs = (await findRawTrackRowsByEvent(TrackEnum.datasetSearch)).filter(
          (doc) => doc.teamId === dollarTeamId
        );
        expect(updatedDollarDs).toHaveLength(1);
        expect(updatedDollarDs[0]?.data).toEqual({ datasetId: dollarDatasetId, count: 9 });

        const updatedDollarQpm = (await findRawTrackRowsByEvent(TrackEnum.teamChatQPM)).filter(
          (doc) => doc.teamId === dollarTeamId
        );
        expect(updatedDollarQpm).toHaveLength(1);
        expect(updatedDollarQpm[0]?.data).toEqual({ requestCount: 17 });
      });

      it('uses indexed OceanBase plans (zero TABLE FULL SCAN) for flushCountBatch count_bucket_key and legacy fallback queries', async () => {
        if (backend.dialect !== 'oceanbase') {
          return;
        }

        const obDb = getObDb();
        const baseMs = Date.parse('2026-11-15T00:00:00.000Z');
        const seedRows = Array.from({ length: 650 }, (_, idx) => {
          const event =
            idx % 3 === 0
              ? TrackEnum.teamChatQPM
              : idx % 3 === 1
                ? TrackEnum.datasetSearch
                : TrackEnum.login;
          return {
            _id: createEntityId(),
            event,
            event_id: null,
            uid: null,
            team_id: `explain-team-${idx % 50}`,
            tmb_id: null,
            create_time: new Date(baseMs + idx * 60_000),
            dataset_id: event === TrackEnum.datasetSearch ? `explain-ds-${idx % 30}` : null,
            count_bucket_key:
              idx % 2 === 0 && event !== TrackEnum.login
                ? `seed_key_${String(idx).padStart(8, '0')}`.padEnd(64, '_')
                : null,
            data: JSON.stringify({ requestCount: idx, count: idx })
          };
        });
        for (let i = 0; i < seedRows.length; i += 250) {
          await obDb
            .insertInto(TrackTableName)
            .values(seedRows.slice(i, i + 250))
            .execute();
        }

        // 额外写入 1 组 count_bucket_key-keyed 桶、1 组 legacy count_bucket_key=null 桶与 1 个 workflowBuilderClick 桶
        const keyedBucketTime = new Date('2026-11-16T01:00:00.000Z');
        const legacyBucketTime = new Date('2026-11-16T02:00:00.000Z');
        const wfClickBucketTime = new Date('2026-11-16T03:00:00.000Z');
        await repo.flushCountBatch({
          items: [
            {
              event: TrackEnum.datasetSearch,
              teamId: 'explain-keyed-team',
              datasetId: 'explain-keyed-ds',
              count: 1,
              createTime: keyedBucketTime
            },
            {
              event: TrackEnum.teamChatQPM,
              teamId: 'explain-keyed-team',
              count: 1,
              createTime: keyedBucketTime
            },
            {
              event: TrackEnum.workflowBuilderClick,
              count: 2,
              createTime: wfClickBucketTime
            }
          ]
        });
        await ctx.insertRawRow({
          table: TrackCollectionName,
          row: {
            _id: createEntityId(),
            event: TrackEnum.datasetSearch,
            team_id: 'explain-legacy-team',
            dataset_id: 'explain-legacy-ds',
            create_time: legacyBucketTime,
            count_bucket_key: null,
            data: JSON.stringify({ datasetId: 'explain-legacy-ds', count: 2 })
          }
        });
        await ctx.insertRawRow({
          table: TrackCollectionName,
          row: {
            _id: createEntityId(),
            event: TrackEnum.teamChatQPM,
            team_id: 'explain-legacy-team',
            create_time: legacyBucketTime,
            count_bucket_key: null,
            data: JSON.stringify({ requestCount: 3 })
          }
        });

        await sql.raw('ANALYZE TABLE `tracks`').execute(obDb);

        const flushBatchItems = [
          {
            event: TrackEnum.datasetSearch,
            teamId: 'explain-keyed-team',
            datasetId: 'explain-keyed-ds',
            count: 2,
            createTime: keyedBucketTime
          },
          {
            event: TrackEnum.teamChatQPM,
            teamId: 'explain-keyed-team',
            count: 4,
            createTime: keyedBucketTime
          },
          {
            event: TrackEnum.datasetSearch,
            teamId: 'explain-legacy-team',
            datasetId: 'explain-legacy-ds',
            count: 5,
            createTime: legacyBucketTime
          },
          {
            event: TrackEnum.teamChatQPM,
            teamId: 'explain-legacy-team',
            count: 6,
            createTime: legacyBucketTime
          },
          {
            event: TrackEnum.workflowBuilderClick,
            count: 3,
            createTime: wfClickBucketTime
          }
        ] as const;

        const explainCapture = createOceanBaseExplainCapture<TracksDatabase>({
          executor: obDb,
          repoToken: TrackRepoToken,
          datasource: 'main'
        });
        const capturedQueries = await explainCapture.captureRolledBackTx((tx) =>
          repo.flushCountBatch({
            items: [...flushBatchItems],
            tx
          })
        );
        const explainedEntries = await explainCapture.explainQueries(capturedQueries);
        const selectEntries = explainedEntries.filter((entry) =>
          entry.sql.trimStart().toUpperCase().startsWith('SELECT')
        );
        const updateEntries = explainedEntries.filter((entry) =>
          entry.sql.trimStart().toUpperCase().startsWith('UPDATE')
        );

        // keyed buckets 仅触发 1 次 count_bucket_key 查询；legacy buckets 先查 count_bucket_key 再走复合索引回查；
        // workflowBuilderClick 走独立锁读，共 7 条 SELECT ... FOR UPDATE 与 5 条 UPDATE。
        expect(selectEntries).toHaveLength(7);
        expect(updateEntries).toHaveLength(5);
        for (const entry of explainedEntries) {
          expect(entry.plan).not.toMatch(/TABLE FULL SCAN/i);
        }
        for (const entry of selectEntries) {
          expect(entry.sql.toUpperCase()).not.toContain(' OR ');
        }

        // 按 sortKey 排序执行：workflowBuilderClick(0:) -> datasetSearch(1: keyed, legacy) -> teamChatQPM(2: keyed, legacy)
        expect(selectEntries[0]!.plan).toContain('fg_trk_evt_ct');
        expect(selectEntries[1]!.plan).toContain('TABLE GET');
        expect(selectEntries[1]!.plan).toContain(TrackCountBucketUniqueKeyName);
        expect(selectEntries[2]!.plan).toContain('TABLE GET');
        expect(selectEntries[2]!.plan).toContain(TrackCountBucketUniqueKeyName);
        expect(selectEntries[3]!.plan).toContain('fg_trk_ds_search');
        expect(selectEntries[4]!.plan).toContain('TABLE GET');
        expect(selectEntries[4]!.plan).toContain(TrackCountBucketUniqueKeyName);
        expect(selectEntries[5]!.plan).toContain('TABLE GET');
        expect(selectEntries[5]!.plan).toContain(TrackCountBucketUniqueKeyName);
        expect(selectEntries[6]!.plan).toMatch(/fg_trk_(?:evt_ct|ds_search)/);
        for (const entry of updateEntries) {
          expect(entry.plan).toContain('TABLE GET');
          expect(entry.plan).toContain('range_key([tracks._id])');
        }

        // 真正提交执行并核验计数合并结果未受回滚采样影响
        await repo.flushCountBatch({ items: [...flushBatchItems] });

        const legacyDsUpdated = (await findRawTrackRowsByEvent(TrackEnum.datasetSearch)).find(
          (row) => row.teamId === 'explain-legacy-team'
        );
        expect(legacyDsUpdated?.data).toEqual({ datasetId: 'explain-legacy-ds', count: 7 });
        const legacyQpmUpdated = (await findRawTrackRowsByEvent(TrackEnum.teamChatQPM)).find(
          (row) => row.teamId === 'explain-legacy-team'
        );
        expect(legacyQpmUpdated?.data).toEqual({ requestCount: 9 });
        const wfClickUpdated = (await findRawTrackRowsByEvent(TrackEnum.workflowBuilderClick)).find(
          (row) => row.createTime?.getTime() === wfClickBucketTime.getTime()
        );
        expect(wfClickUpdated?.data).toEqual({ count: 5 });

        const qpmListQueries = await explainCapture.captureNonTx(() =>
          repo.listTeamChatQpmCounts({ startTime: legacyBucketTime })
        );
        const qpmListPlans = await explainCapture.explainQueries(qpmListQueries);
        expect(qpmListPlans).toHaveLength(1);
        expect(qpmListPlans[0]!.plan).toContain('fg_trk_evt_ct');
        expect(qpmListPlans[0]!.plan).not.toContain('TABLE FULL SCAN');
      });

      it('round-trips quotes and backslashes for fresh track create and flushCountBatch writes under NO_BACKSLASH_ESCAPES', async () => {
        if (backend.dialect !== 'oceanbase') {
          return;
        }
        const obDb = getObDb();
        const modeBucketTime = new Date('2026-11-18T03:00:00.000Z');
        const slashTeam = 'team\\mode';
        const slashDataset = 'ds\\mode';
        const slashEventId = 'evt\\mode\\1';
        const slashUid = 'uid\\mode';

        await runInTransaction(
          async (tx) => {
            const txDb = getOceanBaseExecutor<TracksDatabase>({
              runtime: getDbRuntime('oceanbase'),
              datasource: 'main',
              tx
            });
            const prevModeRes = await sql<{ mode: string }>`
              SELECT @@SESSION.sql_mode AS \`mode\`
            `.execute(txDb);
            const prevMode = prevModeRes.rows[0]?.mode ?? '';
            await sql`
              SET SESSION sql_mode = CONCAT_WS(',', NULLIF(@@SESSION.sql_mode, ''), 'NO_BACKSLASH_ESCAPES')
            `.execute(txDb);
            try {
              await repo.create({
                data: {
                  event: TrackEnum.shareBrandExposure,
                  eventId: slashEventId,
                  uid: slashUid,
                  teamId: slashTeam,
                  createTime: modeBucketTime,
                  data: { note: 'a"b\\c', datasetId: slashDataset }
                },
                tx
              });

              await repo.flushCountBatch({
                items: [
                  {
                    event: TrackEnum.datasetSearch,
                    teamId: slashTeam,
                    datasetId: slashDataset,
                    count: 2,
                    createTime: modeBucketTime
                  },
                  {
                    event: TrackEnum.teamChatQPM,
                    teamId: slashTeam,
                    count: 3,
                    createTime: modeBucketTime
                  }
                ],
                tx
              });
              // 同模式二次合并验证 UPDATE json 路径同样免疫 NO_BACKSLASH_ESCAPES
              await repo.flushCountBatch({
                items: [
                  {
                    event: TrackEnum.datasetSearch,
                    teamId: slashTeam,
                    datasetId: slashDataset,
                    count: 5,
                    createTime: modeBucketTime
                  },
                  {
                    event: TrackEnum.teamChatQPM,
                    teamId: slashTeam,
                    count: 4,
                    createTime: modeBucketTime
                  }
                ],
                tx
              });
            } finally {
              await sql`SET SESSION sql_mode = ${prevMode}`.execute(txDb);
            }
          },
          { dialect: 'oceanbase', datasource: 'main' }
        );

        const expRows = await obDb
          .selectFrom(TrackTableName)
          .select(['event_id', 'uid', 'team_id', 'dataset_id', 'data'])
          .where('event', '=', TrackEnum.shareBrandExposure)
          .where('team_id', '=', slashTeam)
          .execute();
        expect(expRows).toHaveLength(1);
        expect(expRows[0]!.event_id).toBe(slashEventId);
        expect(expRows[0]!.uid).toBe(slashUid);
        expect(expRows[0]!.team_id).toBe(slashTeam);
        expect(expRows[0]!.dataset_id).toBe(slashDataset);
        expect(parseJsonIfStr(expRows[0]!.data)).toEqual({
          note: 'a"b\\c',
          datasetId: slashDataset
        });

        const dsRow = await obDb
          .selectFrom(TrackTableName)
          .select(['team_id', 'dataset_id', 'data'])
          .where('event', '=', TrackEnum.datasetSearch)
          .where('team_id', '=', slashTeam)
          .executeTakeFirst();
        expect(dsRow?.team_id).toBe(slashTeam);
        expect(dsRow?.dataset_id).toBe(slashDataset);
        expect(parseJsonIfStr(dsRow?.data)).toEqual({ datasetId: slashDataset, count: 7 });

        const qpmRow = await obDb
          .selectFrom(TrackTableName)
          .select(['team_id', 'data'])
          .where('event', '=', TrackEnum.teamChatQPM)
          .where('team_id', '=', slashTeam)
          .executeTakeFirst();
        expect(qpmRow?.team_id).toBe(slashTeam);
        expect(parseJsonIfStr(qpmRow?.data)).toEqual({ requestCount: 7 });
      });

      it('handles flushCountBatch transaction commit/rollback and Mongo bulkWrite collision retries', async () => {
        if (backend.dialect === 'mongo') {
          const model = getDbRuntime('mongo').bindMongoModel<TrackMongoDoc, Model<TrackMongoDoc>>(
            trackMongoCollection
          );
          const clickHour = new Date('2026-10-28T08:00:00.000Z');
          const qpmBucket = new Date('2026-10-28T08:01:00.000Z');

          await repo.create({
            data: {
              event: TrackEnum.workflowBuilderClick,
              createTime: clickHour,
              data: { count: 1 }
            }
          });
          let realPartialDupError: unknown;
          try {
            await model.bulkWrite<TrackMongoDoc & { 'data.requestCount'?: number }>(
              [
                {
                  updateOne: {
                    filter: {
                      event: TrackEnum.teamChatQPM,
                      teamId: 't-partial',
                      createTime: qpmBucket
                    },
                    update: {
                      $setOnInsert: {
                        event: TrackEnum.teamChatQPM,
                        teamId: 't-partial',
                        createTime: qpmBucket
                      },
                      $inc: { 'data.requestCount': 3 }
                    },
                    upsert: true
                  }
                },
                {
                  insertOne: {
                    document: {
                      _id: new Types.ObjectId(),
                      event: TrackEnum.workflowBuilderClick,
                      createTime: clickHour,
                      data: { count: 2 }
                    }
                  }
                }
              ],
              { ordered: false }
            );
          } catch (error) {
            realPartialDupError = error;
          }
          expect(realPartialDupError).toBeDefined();
          expect(isPureMongoDuplicateKeyBulkError(realPartialDupError)).toBe(true);

          const bulkSpy = vi.spyOn(model, 'bulkWrite').mockRejectedValueOnce(realPartialDupError);
          try {
            await repo.flushCountBatch({
              items: [
                {
                  event: TrackEnum.teamChatQPM,
                  teamId: 't-partial',
                  count: 3,
                  createTime: qpmBucket
                },
                { event: TrackEnum.workflowBuilderClick, count: 2, createTime: clickHour }
              ]
            });
            expect(bulkSpy).toHaveBeenCalledTimes(2);
            expect(bulkSpy.mock.calls[1]?.[0]).toHaveLength(1);
            const clickDoc = await model.collection.findOne({
              event: TrackEnum.workflowBuilderClick,
              createTime: clickHour
            });
            expect(clickDoc?.data).toEqual({ count: 3 });
          } finally {
            bulkSpy.mockRestore();
          }

          let realSingleInsertDupError: unknown;
          try {
            await model.collection.insertOne({
              _id: new Types.ObjectId(),
              event: TrackEnum.workflowBuilderClick,
              createTime: clickHour,
              data: { count: 1 }
            });
          } catch (error) {
            realSingleInsertDupError = error;
          }
          expect(realSingleInsertDupError).toBeDefined();
          const unindexedBulkSpy = vi
            .spyOn(model, 'bulkWrite')
            .mockRejectedValueOnce(realSingleInsertDupError);
          try {
            const unindexedErr = await repo
              .flushCountBatch({
                items: [{ event: TrackEnum.workflowBuilderClick, count: 1, createTime: clickHour }]
              })
              .catch((error: unknown) => error);
            expect(unindexedBulkSpy).toHaveBeenCalledTimes(1);
            expect(unindexedErr).toBeInstanceOf(DbUniqueConflictError);
            expect((unindexedErr as DbUniqueConflictError).constraint).toBe(
              TRACK_WORKFLOW_BUILDER_CLICK_UNIQUE_CONSTRAINT
            );
          } finally {
            unindexedBulkSpy.mockRestore();
          }

          const txConflictHour = new Date('2026-10-28T09:00:00.000Z');
          const txSpy = vi.spyOn(model, 'bulkWrite').mockRejectedValue(realPartialDupError);
          try {
            await expect(
              runInTransaction(
                async (tx) => {
                  await repo.flushCountBatch({
                    items: [
                      {
                        event: TrackEnum.workflowBuilderClick,
                        count: 1,
                        createTime: txConflictHour
                      }
                    ],
                    tx
                  });
                },
                { maxConflictRetries: 0 }
              )
            ).rejects.toBeInstanceOf(DbTransactionConflictError);
            expect(txSpy).toHaveBeenCalledTimes(1);
          } finally {
            txSpy.mockRestore();
          }

          let realMixedBulkError: unknown;
          try {
            await Reflect.apply(model.bulkWrite, model, [
              [
                {
                  insertOne: {
                    document: {
                      _id: new Types.ObjectId(),
                      event: TrackEnum.workflowBuilderClick,
                      createTime: clickHour,
                      data: { count: 1 }
                    }
                  }
                },
                {
                  insertOne: {
                    document: {
                      _id: new Types.ObjectId(),
                      event: TrackEnum.workflowBuilderClick,
                      createTime: 'not-a-valid-date',
                      data: { count: 1 }
                    }
                  }
                }
              ],
              { ordered: false }
            ]);
          } catch (error) {
            realMixedBulkError = error;
          }
          expect(realMixedBulkError).toBeDefined();
          expect(isPureMongoDuplicateKeyBulkError(realMixedBulkError)).toBe(false);

          const mixedSpy = vi.spyOn(model, 'bulkWrite').mockRejectedValueOnce(realMixedBulkError);
          try {
            const caught = await repo
              .flushCountBatch({
                items: [{ event: TrackEnum.workflowBuilderClick, count: 1, createTime: clickHour }]
              })
              .catch((error: unknown) => error);
            expect(caught).toBe(realMixedBulkError);
          } finally {
            mixedSpy.mockRestore();
          }
        }

        // 事务提交与回滚闭环验证（双引擎一致）
        const txCommitBucket = new Date('2026-10-28T10:00:00.000Z');
        const txRollbackBucket = new Date('2026-10-28T11:00:00.000Z');
        await runInTransaction(async (tx) => {
          await repo.flushCountBatch({
            items: [
              {
                event: TrackEnum.teamChatQPM,
                teamId: 'tx-team',
                count: 9,
                createTime: txCommitBucket
              }
            ],
            tx
          });
        });
        expect(await findRawQpmRow('tx-team', txCommitBucket)).toMatchObject({
          data: { requestCount: 9 }
        });

        await expect(
          runInTransaction(async (tx) => {
            await repo.flushCountBatch({
              items: [
                {
                  event: TrackEnum.teamChatQPM,
                  teamId: 'tx-team',
                  count: 11,
                  createTime: txRollbackBucket
                }
              ],
              tx
            });
            throw new Error('rollback flushCountBatch');
          })
        ).rejects.toThrow('rollback flushCountBatch');
        expect(await findRawQpmRow('tx-team', txRollbackBucket)).toBeNull();
      });

      it('lists teamChatQpmCounts with useReadReplica/tx routing, Warn & Skip on corrupted rows, and verifies QPM partial IXSCAN explain', async () => {
        const startTime = new Date('2026-11-10T00:00:00.000Z');

        const insertTrackRow = async (doc: {
          event: TrackEnum | string;
          teamId: string;
          createTime: Date;
          data: Record<string, unknown>;
        }) => {
          await ctx.insertRawRow({
            table: TrackCollectionName,
            row:
              backend.dialect === 'mongo'
                ? {
                    _id: new Types.ObjectId(),
                    event: doc.event,
                    teamId: doc.teamId,
                    createTime: doc.createTime,
                    data: doc.data
                  }
                : {
                    _id: createEntityId(),
                    event: doc.event,
                    team_id: doc.teamId,
                    create_time: doc.createTime,
                    dataset_id: typeof doc.data.datasetId === 'string' ? doc.data.datasetId : null,
                    data: JSON.stringify(doc.data)
                  }
          });
        };

        for (let index = 0; index < 30; index += 1) {
          await insertTrackRow({
            event: TrackEnum.teamChatQPM,
            teamId: `old-team-${index}`,
            createTime: new Date(startTime.getTime() - (index + 1) * 60_000),
            data: { requestCount: index + 1 }
          });
        }
        await insertTrackRow({
          event: TrackEnum.datasetSearch,
          teamId: 'other-team',
          createTime: new Date('2026-11-10T01:00:00.000Z'),
          data: { datasetId: 'ds-1', count: 99 }
        });
        await insertTrackRow({
          event: TrackEnum.teamChatQPM,
          teamId: 'team-in-window-1',
          createTime: new Date('2026-11-10T00:00:00.000Z'),
          data: { requestCount: 12 }
        });
        await insertTrackRow({
          event: TrackEnum.teamChatQPM,
          teamId: 'team-in-window-2',
          createTime: new Date('2026-11-10T00:05:00.000Z'),
          data: { requestCount: 120 }
        });
        await insertTrackRow({
          event: TrackEnum.teamChatQPM,
          teamId: 'team-missing-count',
          createTime: new Date('2026-11-10T00:10:00.000Z'),
          data: {}
        });
        await insertTrackRow({
          event: TrackEnum.teamChatQPM,
          teamId: 'team-corrupted-count',
          createTime: new Date('2026-11-10T00:15:00.000Z'),
          data: { requestCount: 'not-a-number' }
        });
        await ctx.insertRawRow({
          table: TrackCollectionName,
          row:
            backend.dialect === 'mongo'
              ? {
                  _id: new Types.ObjectId(),
                  event: TrackEnum.teamChatQPM,
                  teamId: 'team-scalar-data',
                  createTime: new Date('2026-11-10T00:20:00.000Z'),
                  data: 42
                }
              : {
                  _id: createEntityId(),
                  event: TrackEnum.teamChatQPM,
                  team_id: 'team-scalar-data',
                  create_time: new Date('2026-11-10T00:20:00.000Z'),
                  dataset_id: null,
                  data: JSON.stringify(42)
                }
        });

        if (backend.dialect === 'mongo') {
          const model = getDbRuntime('mongo').bindMongoModel<TrackMongoDoc, Model<TrackMongoDoc>>(
            trackMongoCollection
          );
          const aggSpy = vi.spyOn(model, 'aggregate');
          let capturedAgg: ReturnType<typeof model.aggregate> | undefined;
          let results!: Awaited<ReturnType<typeof repo.listTeamChatQpmCounts>>;
          try {
            results = await repo.listTeamChatQpmCounts({
              startTime,
              useReadReplica: true
            });
            const firstCall = aggSpy.mock.results[0];
            if (firstCall?.type === 'return') {
              capturedAgg = firstCall.value;
            }
          } finally {
            aggSpy.mockRestore();
          }

          expect(results.map((item) => item.qpm).sort((a, b) => a - b)).toEqual([0, 0, 12, 120]);
          expect(results.every((item) => item.count === 1)).toBe(true);

          expect(capturedAgg).toBeDefined();
          if (capturedAgg === undefined) {
            throw new Error('Expected model.aggregate to return an Aggregate instance');
          }
          expect(capturedAgg.options).toMatchObject({
            allowDiskUse: true,
            readPreference: 'secondaryPreferred'
          });

          const rawExplain: unknown = await capturedAgg.explain('executionStats');
          const inspected = inspectMongoExplainResult(rawExplain);
          expect(inspected.hasCollscan).toBe(false);
          expect(inspected.hasSort).toBe(false);
          expect(inspected.usesIndex('event_1_createTime_-1_data.requestCount_1')).toBe(true);
        } else {
          const results = await repo.listTeamChatQpmCounts({
            startTime,
            useReadReplica: true
          });
          expect(results.map((item) => item.qpm).sort((a, b) => a - b)).toEqual([0, 0, 12, 120]);
          expect(results.every((item) => item.count === 1)).toBe(true);
        }

        // 活跃事务内忽略 useReadReplica 强制走主库并读己之写
        await runInTransaction(async (tx) => {
          await repo.flushCountBatch({
            items: [
              {
                event: TrackEnum.teamChatQPM,
                teamId: 'tx-qpm-team',
                count: 500,
                createTime: new Date('2026-11-10T02:00:00.000Z')
              }
            ],
            tx
          });

          if (backend.dialect === 'mongo') {
            const model = getDbRuntime('mongo').bindMongoModel<TrackMongoDoc, Model<TrackMongoDoc>>(
              trackMongoCollection
            );
            const txAggSpy = vi.spyOn(model, 'aggregate');
            let capturedTxAgg: ReturnType<typeof model.aggregate> | undefined;
            let txRows!: Awaited<ReturnType<typeof repo.listTeamChatQpmCounts>>;
            try {
              txRows = await repo.listTeamChatQpmCounts({
                startTime,
                useReadReplica: true,
                tx
              });
              const txResult = txAggSpy.mock.results[0];
              if (txResult?.type === 'return') {
                capturedTxAgg = txResult.value;
              }
            } finally {
              txAggSpy.mockRestore();
            }

            expect(txRows.some((item) => item.qpm === 500)).toBe(true);
            expect(capturedTxAgg?.options).toMatchObject({ allowDiskUse: true });
            expect(capturedTxAgg?.options?.readPreference).toBeUndefined();
            expect(capturedTxAgg?.options?.session).toBeDefined();
          } else {
            const txRows = await repo.listTeamChatQpmCounts({
              startTime,
              useReadReplica: true,
              tx
            });
            expect(txRows.some((item) => item.qpm === 500)).toBe(true);
          }
        });

        await expect(
          repo.listTeamChatQpmCounts({ startTime: new Date(Number.NaN) })
        ).rejects.toThrow();
      });

      it('distinguishes trailing-space keys in shareBrandExposure unique constraint and flushCountBatch slotted/legacy buckets', async () => {
        // 1. shareBrandExposure 按原始字节去重：'abc' 与 'abc ' 并存，第二次 'abc' 冲突；非曝光事件及空 eventId 仍允许多行。
        const exp1 = await repo.create({
          data: {
            event: TrackEnum.shareBrandExposure,
            eventId: 'abc',
            teamId: 'team-exp',
            data: { seq: 1 }
          }
        });
        const exp2 = await repo.create({
          data: {
            event: TrackEnum.shareBrandExposure,
            eventId: 'abc ',
            teamId: 'team-exp',
            data: { seq: 2 }
          }
        });
        const dupExpErr = await repo
          .create({
            data: {
              event: TrackEnum.shareBrandExposure,
              eventId: 'abc',
              teamId: 'team-exp',
              data: { seq: 3 }
            }
          })
          .catch((error: unknown) => error);
        expect(dupExpErr).toBeInstanceOf(DbUniqueConflictError);
        expect((dupExpErr as DbUniqueConflictError).constraint).toBe(
          TRACK_SHARE_BRAND_EXPOSURE_UNIQUE_CONSTRAINT
        );

        await repo.create({
          data: { event: TrackEnum.shareBrandExposure, teamId: 'team-exp', data: { seq: 4 } }
        });
        await repo.create({
          data: { event: TrackEnum.shareBrandExposure, teamId: 'team-exp', data: { seq: 5 } }
        });
        await repo.create({
          data: {
            event: TrackEnum.shareBrandClick,
            eventId: 'abc',
            teamId: 'team-exp',
            data: {}
          }
        });
        await repo.create({
          data: {
            event: TrackEnum.shareBrandClick,
            eventId: 'abc ',
            teamId: 'team-exp',
            data: {}
          }
        });
        await repo.create({
          data: {
            event: TrackEnum.shareBrandClick,
            eventId: 'abc',
            teamId: 'team-exp',
            data: {}
          }
        });

        const persistedExposures =
          backend.dialect === 'mongo'
            ? (
                await getDbRuntime('mongo')
                  .bindMongoModel<TrackMongoDoc, Model<TrackMongoDoc>>(trackMongoCollection)
                  .collection.find({ event: TrackEnum.shareBrandExposure })
                  .toArray()
              ).map((doc) => ({ _id: String(doc._id), eventId: doc.eventId ?? null }))
            : (
                await getObDb()
                  .selectFrom(TrackTableName)
                  .select(['_id', 'event_id'])
                  .where('event', '=', TrackEnum.shareBrandExposure)
                  .execute()
              ).map((row) => ({ _id: row._id, eventId: row.event_id }));
        expect(
          persistedExposures
            .filter((row) => row.eventId !== null)
            .sort((a, b) => Buffer.compare(Buffer.from(a.eventId!), Buffer.from(b.eventId!)))
        ).toEqual([
          { _id: exp1._id, eventId: 'abc' },
          { _id: exp2._id, eventId: 'abc ' }
        ]);
        expect(persistedExposures.filter((row) => row.eventId === null)).toHaveLength(2);

        const loadRowsForBucket = async (event: TrackEnum, createTime: Date) => {
          if (backend.dialect === 'mongo') {
            const docs = await getDbRuntime('mongo')
              .bindMongoModel<TrackMongoDoc, Model<TrackMongoDoc>>(trackMongoCollection)
              .collection.find({ event, createTime })
              .toArray();
            return docs.map((doc) => ({
              _id: String(doc._id),
              teamId: String(doc.teamId ?? ''),
              datasetId:
                doc.data &&
                typeof doc.data === 'object' &&
                'datasetId' in doc.data &&
                typeof doc.data.datasetId === 'string'
                  ? doc.data.datasetId
                  : null,
              data: doc.data as Record<string, unknown>
            }));
          }
          const rows = await getObDb()
            .selectFrom(TrackTableName)
            .select(['_id', 'team_id', 'dataset_id', 'data'])
            .where('event', '=', event)
            .where('create_time', '=', createTime)
            .execute();
          return rows.map((row) => ({
            _id: row._id,
            teamId: row.team_id ?? '',
            datasetId: row.dataset_id,
            data: parseJsonIfStr(row.data) as Record<string, unknown>
          }));
        };
        const compareKeyPair = (
          a: { teamId: string; datasetId: string | null },
          b: { teamId: string; datasetId: string | null }
        ) =>
          Buffer.compare(Buffer.from(a.teamId), Buffer.from(b.teamId)) ||
          Buffer.compare(Buffer.from(a.datasetId ?? ''), Buffer.from(b.datasetId ?? ''));

        // 2. 新写入带 count_bucket_key 的计数桶按原始字节区分尾空格
        const slottedTime = new Date('2026-11-20T10:00:00.000Z');
        await repo.flushCountBatch({
          items: [
            {
              event: TrackEnum.datasetSearch,
              teamId: 't1',
              datasetId: 'd1',
              count: 1,
              createTime: slottedTime
            },
            {
              event: TrackEnum.datasetSearch,
              teamId: 't1',
              datasetId: 'd1 ',
              count: 1,
              createTime: slottedTime
            },
            {
              event: TrackEnum.datasetSearch,
              teamId: 't1 ',
              datasetId: 'd1',
              count: 1,
              createTime: slottedTime
            },
            { event: TrackEnum.teamChatQPM, teamId: 't1', count: 1, createTime: slottedTime },
            { event: TrackEnum.teamChatQPM, teamId: 't1 ', count: 1, createTime: slottedTime }
          ]
        });
        await repo.flushCountBatch({
          items: [
            {
              event: TrackEnum.datasetSearch,
              teamId: 't1',
              datasetId: 'd1',
              count: 1,
              createTime: slottedTime
            },
            { event: TrackEnum.teamChatQPM, teamId: 't1', count: 1, createTime: slottedTime }
          ]
        });

        const slottedDs = (await loadRowsForBucket(TrackEnum.datasetSearch, slottedTime)).sort(
          compareKeyPair
        );
        expect(
          slottedDs.map((row) => ({
            teamId: row.teamId,
            datasetId: row.datasetId,
            data: row.data
          }))
        ).toEqual([
          { teamId: 't1', datasetId: 'd1', data: { datasetId: 'd1', count: 2 } },
          { teamId: 't1', datasetId: 'd1 ', data: { datasetId: 'd1 ', count: 1 } },
          { teamId: 't1 ', datasetId: 'd1', data: { datasetId: 'd1', count: 1 } }
        ]);
        const slottedQpm = (await loadRowsForBucket(TrackEnum.teamChatQPM, slottedTime)).sort(
          compareKeyPair
        );
        expect(slottedQpm.map((row) => ({ teamId: row.teamId, data: row.data }))).toEqual([
          { teamId: 't1', data: { requestCount: 2 } },
          { teamId: 't1 ', data: { requestCount: 1 } }
        ]);

        // 3. 历史无槽位（count_bucket_key IS NULL）旧桶回查也按 NO-PAD 精确匹配，且不误命中带槽位邻键
        const legacyTime = new Date('2026-11-20T11:00:00.000Z');
        const legacyDsAId = createEntityId();
        const legacyDsBId = createEntityId();
        const legacyDsCId = createEntityId();
        const legacyQpmAId = createEntityId();
        const legacyQpmBId = createEntityId();
        const insertLegacyBucket = async (params: {
          _id: string;
          event: typeof TrackEnum.datasetSearch | typeof TrackEnum.teamChatQPM;
          teamId: string;
          datasetId?: string;
          data: Record<string, unknown>;
        }) => {
          await ctx.insertRawRow({
            table: TrackCollectionName,
            row:
              backend.dialect === 'mongo'
                ? {
                    _id: new Types.ObjectId(params._id),
                    event: params.event,
                    teamId: params.teamId,
                    createTime: legacyTime,
                    data: params.data
                  }
                : {
                    _id: params._id,
                    event: params.event,
                    team_id: params.teamId,
                    dataset_id: params.datasetId ?? null,
                    create_time: legacyTime,
                    count_bucket_key: null,
                    data: JSON.stringify(params.data)
                  }
          });
        };

        await insertLegacyBucket({
          _id: legacyDsAId,
          event: TrackEnum.datasetSearch,
          teamId: 'leg-t',
          datasetId: 'leg-d',
          data: { datasetId: 'leg-d', count: 1 }
        });
        await insertLegacyBucket({
          _id: legacyDsBId,
          event: TrackEnum.datasetSearch,
          teamId: 'leg-t',
          datasetId: 'leg-d ',
          data: { datasetId: 'leg-d ', count: 1 }
        });
        await insertLegacyBucket({
          _id: legacyDsCId,
          event: TrackEnum.datasetSearch,
          teamId: 'leg-t ',
          datasetId: 'leg-d',
          data: { datasetId: 'leg-d', count: 1 }
        });
        await insertLegacyBucket({
          _id: legacyQpmAId,
          event: TrackEnum.teamChatQPM,
          teamId: 'leg-q',
          data: { requestCount: 1 }
        });
        await insertLegacyBucket({
          _id: legacyQpmBId,
          event: TrackEnum.teamChatQPM,
          teamId: 'leg-q ',
          data: { requestCount: 1 }
        });
        // 同时写入带槽位的尾空格邻键，验证旧桶 'leg-s' 回查只匹配无槽位行
        await repo.flushCountBatch({
          items: [
            {
              event: TrackEnum.teamChatQPM,
              teamId: 'leg-s ',
              count: 5,
              createTime: legacyTime
            }
          ]
        });
        await insertLegacyBucket({
          _id: createEntityId(),
          event: TrackEnum.teamChatQPM,
          teamId: 'leg-s',
          data: { requestCount: 1 }
        });

        await repo.flushCountBatch({
          items: [
            {
              event: TrackEnum.datasetSearch,
              teamId: 'leg-t',
              datasetId: 'leg-d ',
              count: 2,
              createTime: legacyTime
            },
            {
              event: TrackEnum.datasetSearch,
              teamId: 'leg-t ',
              datasetId: 'leg-d',
              count: 4,
              createTime: legacyTime
            },
            { event: TrackEnum.teamChatQPM, teamId: 'leg-q ', count: 3, createTime: legacyTime },
            { event: TrackEnum.teamChatQPM, teamId: 'leg-s', count: 2, createTime: legacyTime }
          ]
        });

        const legacyDs = (await loadRowsForBucket(TrackEnum.datasetSearch, legacyTime)).sort(
          compareKeyPair
        );
        expect(legacyDs).toEqual([
          {
            _id: legacyDsAId,
            teamId: 'leg-t',
            datasetId: 'leg-d',
            data: { datasetId: 'leg-d', count: 1 }
          },
          {
            _id: legacyDsBId,
            teamId: 'leg-t',
            datasetId: 'leg-d ',
            data: { datasetId: 'leg-d ', count: 3 }
          },
          {
            _id: legacyDsCId,
            teamId: 'leg-t ',
            datasetId: 'leg-d',
            data: { datasetId: 'leg-d', count: 5 }
          }
        ]);
        const legacyQpm = (await loadRowsForBucket(TrackEnum.teamChatQPM, legacyTime)).sort(
          compareKeyPair
        );
        expect(legacyQpm.map((row) => ({ teamId: row.teamId, data: row.data }))).toEqual([
          { teamId: 'leg-q', data: { requestCount: 1 } },
          { teamId: 'leg-q ', data: { requestCount: 4 } },
          { teamId: 'leg-s', data: { requestCount: 3 } },
          { teamId: 'leg-s ', data: { requestCount: 5 } }
        ]);
      });
    });
  }
});
