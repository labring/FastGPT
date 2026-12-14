import { Schema, Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import z from 'zod';
import { createEntityId, EntityIdSchema } from '@fastgpt/global/common/string/entityId';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbTransactionConflictError,
  DbUniqueConflictError,
  isDbUniqueConflictError,
  withUniqueConflict
} from '@fastgpt/dal/db/errors';
import {
  extractCollidingBulkIndices,
  isPureMongoDuplicateKeyBulkError
} from '@fastgpt/dal/db/mongo/errors';
import { MongoRepositoryBase } from '@fastgpt/dal/db/mongo/base';
import {
  applyKeysetCursor,
  getDashboardDateExpression,
  MAX_MONGO_INSERT_CHUNK_SIZE,
  type MongoUpsertUniqueKey
} from '@fastgpt/dal/db/mongo/query';
import { defineMongoCollection } from '@fastgpt/dal/db/mongo/collection';
import { createMongoRuntimeDeps } from '@fastgpt/dal/db/mongo/runtime';
import { withLocalReplicaReadOpts } from '@fastgpt/dal/db/mongo/session';
import {
  dedupeNonEmptyStrings,
  PersistedDateSchema,
  resolveEntityIdScope
} from '@fastgpt/dal/db/parse';
import { DbRuntime } from '@fastgpt/dal/db/runtime';
import {
  createMongoTestHarness,
  inspectMongoExplainResult,
  type MongoTestHarness
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';

type HelperDemoMongoDoc = {
  teamId: Types.ObjectId;
  code: string;
  label?: string;
  staleNote?: string;
  createTime: Date;
};

const HelperDemoSchema = new Schema<HelperDemoMongoDoc>(
  {
    teamId: { type: Schema.Types.ObjectId, required: true },
    code: { type: String, required: true },
    label: { type: String },
    staleNote: { type: String },
    createTime: { type: Date, required: true }
  },
  { versionKey: false }
);

const helperDemoCollection = defineMongoCollection<HelperDemoMongoDoc>({
  name: 'demo_base_helper_items',
  datasource: 'main',
  schema: HelperDemoSchema,
  indexes: [
    {
      key: { teamId: 1, code: 1 },
      options: { unique: true, name: 'fg_demo_helper_team_code' }
    },
    {
      key: { teamId: 1, _id: 1 },
      options: { name: 'fg_demo_helper_team_id_asc' }
    },
    {
      key: { teamId: 1, createTime: -1, _id: -1 },
      options: { name: 'fg_demo_helper_team_time_desc' }
    }
  ]
});

const HelperDemoReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  code: z.string(),
  label: z.string().optional(),
  staleNote: z.string().optional(),
  createTime: PersistedDateSchema
});

const HELPER_DEMO_PROJECTION = {
  _id: 1,
  teamId: 1,
  code: 1,
  label: 1,
  staleNote: 1,
  createTime: 1
} as const;

class HelperDemoMongoRepo extends MongoRepositoryBase<
  HelperDemoMongoDoc,
  typeof HelperDemoReadSchema
> {
  constructor(runtime?: DbRuntime) {
    super({
      collection: helperDemoCollection,
      readSchema: HelperDemoReadSchema,
      runtime
    });
  }

  public exposeModel() {
    return this.model;
  }

  public insertManyChunked({
    items,
    chunkSize,
    readSchema,
    tx
  }: {
    items: ReadonlyArray<{
      _id?: string;
      teamId: string;
      code: string;
      label?: string;
      staleNote?: string;
      createTime: Date;
    }>;
    chunkSize?: number;
    readSchema?: z.ZodTypeAny;
    tx?: DbSession;
  }) {
    const docs = items.map((item) => ({
      _id: this.oid(item._id ?? createEntityId()),
      teamId: this.oid(item.teamId),
      code: item.code,
      ...(item.label !== undefined ? { label: item.label } : {}),
      ...(item.staleNote !== undefined ? { staleNote: item.staleNote } : {}),
      createTime: item.createTime
    }));

    return this.insertChunked({
      docs,
      ...(chunkSize !== undefined ? { chunkSize } : {}),
      ...(readSchema !== undefined ? { readSchema } : {}),
      tx
    });
  }

  public async insertManyChunkedCount({
    items,
    chunkSize,
    tx
  }: {
    items: ReadonlyArray<{
      _id?: string;
      teamId: string;
      code: string;
      label?: string;
      createTime: Date;
    }>;
    chunkSize?: number;
    tx?: DbSession;
  }) {
    const txOpts = this.txOpts(tx);
    const docs = items.map((item) => ({
      _id: this.oid(item._id ?? createEntityId()),
      teamId: this.oid(item.teamId),
      code: item.code,
      ...(item.label !== undefined ? { label: item.label } : {}),
      createTime: item.createTime
    }));

    return this.insertChunkedCount({
      docs,
      ...(chunkSize !== undefined ? { chunkSize } : {}),
      txOpts
    });
  }

  public async bulkUpsertByTeamAndCode({
    items,
    maxNonTxAttempts,
    tx
  }: {
    items: ReadonlyArray<{
      teamId: string;
      code: string;
      label: string;
      createTime: Date;
    }>;
    maxNonTxAttempts?: number;
    tx?: DbSession;
  }) {
    const txOpts = this.txOpts(tx);
    return this.bulkUpsertChunked({
      uniqueKeyFields: ['teamId', 'code'],
      operations: items.map((item) => ({
        filter: { teamId: this.oid(item.teamId), code: item.code },
        update: {
          $set: { label: item.label },
          $setOnInsert: {
            _id: this.oid(createEntityId()),
            teamId: this.oid(item.teamId),
            code: item.code,
            createTime: item.createTime
          }
        }
      })),
      ...(maxNonTxAttempts !== undefined ? { maxNonTxAttempts } : {}),
      txOpts
    });
  }

  public bulkUpsertCollidingOnly({
    items,
    retryableCodePrefix,
    uniqueConflictConstraint,
    maxNonTxAttempts,
    tx
  }: {
    items: ReadonlyArray<{
      _id?: string;
      teamId: string;
      code: string;
      label: string;
      createTime: Date;
    }>;
    retryableCodePrefix?: string;
    uniqueConflictConstraint?: string;
    maxNonTxAttempts?: number;
    tx?: DbSession;
  }) {
    const txOpts = this.txOpts(tx);
    return this.bulkUpsertChunked({
      uniqueKeyFields: ['teamId', 'code'],
      retryMode: 'collidingOnly',
      ...(retryableCodePrefix !== undefined
        ? {
            canRetryOperation: (op) =>
              typeof op.filter.code === 'string' && op.filter.code.startsWith(retryableCodePrefix)
          }
        : {}),
      ...(uniqueConflictConstraint !== undefined ? { uniqueConflictConstraint } : {}),
      operations: items.map((item) => ({
        filter: { teamId: this.oid(item.teamId), code: item.code },
        update: {
          $set: { label: item.label },
          $setOnInsert: {
            _id: this.oid(item._id ?? createEntityId()),
            teamId: this.oid(item.teamId),
            code: item.code,
            createTime: item.createTime
          }
        }
      })),
      ...(maxNonTxAttempts !== undefined ? { maxNonTxAttempts } : {}),
      txOpts
    });
  }

  public findPageWithDiskUse({
    teamId,
    offset,
    limit,
    allowDiskUse,
    tx
  }: {
    teamId: string;
    offset?: number;
    limit?: number;
    allowDiskUse?: boolean;
    tx?: DbSession;
  }) {
    const readOpts = this.readOpts({ tx });
    return this.findOffsetPage({
      filter: { teamId: this.oid(teamId) },
      projection: HELPER_DEMO_PROJECTION,
      sort: { createTime: -1, _id: -1 },
      offset,
      limit,
      defaultLimit: 10,
      maxLimit: 50,
      allowDiskUse,
      readOpts
    });
  }

  public findByCodesInChunks({
    teamId,
    codes,
    chunkSize,
    onRowError,
    tx
  }: {
    teamId: string;
    codes: readonly string[];
    chunkSize?: number;
    onRowError?: 'skip' | 'strict';
    tx?: DbSession;
  }) {
    const readOpts = this.readOpts({ tx });
    return this.findManyByInChunks({
      values: codes,
      chunkSize,
      onRowError,
      buildFilter: (codeFilter) => ({
        teamId: this.oid(teamId),
        code: codeFilter
      }),
      projection: HELPER_DEMO_PROJECTION,
      readOpts
    });
  }

  public listAllByCursor({
    batchSize,
    tx
  }: {
    batchSize?: number;
    tx?: DbSession;
  } = {}) {
    const readOpts = this.readOpts({ tx });
    return this.findAllByIdCursor({
      projection: HELPER_DEMO_PROJECTION,
      batchSize,
      defaultBatchSize: 2,
      maxBatchSize: 10,
      readOpts
    });
  }

  public findKeysetDemoPage({
    teamId,
    limit,
    overrideLabel,
    tx
  }: {
    teamId: string;
    limit?: number;
    overrideLabel?: string;
    tx?: DbSession;
  }) {
    const readOpts = this.readOpts({ tx });
    return this.findKeysetPage({
      filter: { teamId: this.oid(teamId) },
      projection: HELPER_DEMO_PROJECTION,
      sort: { _id: 1 },
      limit,
      defaultLimit: 10,
      maxLimit: 50,
      cursorSchema: z.object({ _id: EntityIdSchema }).transform((doc) => doc._id),
      ...(overrideLabel !== undefined
        ? {
            transformRaw: (raw) => ({ ...raw, label: overrideLabel })
          }
        : {}),
      readOpts
    });
  }

  public readServerTime() {
    return this.getServerTime();
  }

  public exposeReadOpts(params?: {
    tx?: DbSession;
    useReadReplica?: boolean;
    forcePrimary?: boolean;
  }) {
    return this.readOpts(params);
  }

  public exposeIsPureBulkUniqueConflictOnFields(params: {
    error: unknown;
    fields: readonly string[];
  }) {
    return this.isPureBulkUniqueConflictOnFields(params);
  }

  public upsertByTeamAndCode({
    insertId,
    teamId,
    code,
    label,
    clearStaleNote = false,
    createTime,
    maxNonTxAttempts,
    tx
  }: {
    insertId?: string;
    teamId: string;
    code: string;
    label?: string;
    clearStaleNote?: boolean;
    createTime: Date;
    maxNonTxAttempts?: number;
    tx?: DbSession;
  }) {
    const set: Record<string, unknown> = {
      ...(label !== undefined ? { label } : { label: null })
    };
    if (!clearStaleNote) {
      set.staleNote = 'active-note';
    }
    const unset: Record<string, 1> | undefined = clearStaleNote ? { staleNote: 1 } : undefined;

    return this.upsertRow({
      uniqueKey: { teamId: this.oid(teamId), code },
      set,
      unset,
      setOnInsert: {
        createTime
      },
      insertId,
      projection: HELPER_DEMO_PROJECTION,
      ...(maxNonTxAttempts !== undefined ? { maxNonTxAttempts } : {}),
      tx
    });
  }

  public upsertCustom({
    uniqueKey,
    set,
    unset,
    setOnInsert,
    insertId,
    tx
  }: {
    uniqueKey: MongoUpsertUniqueKey;
    set?: Record<string, unknown>;
    unset?: Record<string, 1 | '' | true>;
    setOnInsert?: Record<string, unknown>;
    insertId?: string;
    tx?: DbSession;
  }) {
    return this.upsertRow({
      uniqueKey,
      ...(set !== undefined ? { set } : {}),
      ...(unset !== undefined ? { unset } : {}),
      ...(setOnInsert !== undefined ? { setOnInsert } : {}),
      ...(insertId !== undefined ? { insertId } : {}),
      projection: HELPER_DEMO_PROJECTION,
      tx
    });
  }

  public async upsertInvalidPayload({
    mutateId,
    unsetId,
    includeSetOnInsertId,
    overlapBusinessKeyInSet,
    overlapBusinessKeyInUnset,
    overlapBusinessKeyInSetOnInsert,
    overlapNestedBusinessKey,
    emptyUniqueKey,
    insertId,
    maxNonTxAttempts,
    tx
  }: {
    mutateId?: boolean;
    unsetId?: boolean;
    includeSetOnInsertId?: boolean;
    overlapBusinessKeyInSet?: boolean;
    overlapBusinessKeyInUnset?: boolean;
    overlapBusinessKeyInSetOnInsert?: boolean;
    overlapNestedBusinessKey?: boolean;
    emptyUniqueKey?: boolean;
    insertId?: string;
    maxNonTxAttempts?: number;
    tx?: DbSession;
  }) {
    const uniqueKey: MongoUpsertUniqueKey = emptyUniqueKey
      ? {}
      : overlapNestedBusinessKey
        ? { 'meta.code': 'x' }
        : { code: 'x' };

    const set: Record<string, unknown> = mutateId
      ? { _id: this.oid(createEntityId()) }
      : overlapBusinessKeyInSet
        ? { code: 'mutated' }
        : overlapNestedBusinessKey
          ? { meta: { code: 'mutated' } }
          : { label: 'x' };

    return this.upsertRow({
      uniqueKey,
      set,
      ...(unsetId
        ? { unset: { _id: 1 } }
        : overlapBusinessKeyInUnset
          ? { unset: { code: 1 } }
          : {}),
      ...(includeSetOnInsertId
        ? { setOnInsert: { _id: this.oid(createEntityId()) } }
        : overlapBusinessKeyInSetOnInsert
          ? { setOnInsert: { code: 'dup' } }
          : {}),
      ...(insertId !== undefined ? { insertId } : {}),
      ...(maxNonTxAttempts !== undefined ? { maxNonTxAttempts } : {}),
      tx
    });
  }

  public listByIdCursor({
    teamId,
    cursorId,
    direction,
    limit
  }: {
    teamId: string;
    cursorId?: string;
    direction: 'asc' | 'desc';
    limit: number;
  }) {
    const readOpts = this.readOpts();
    const filter = applyKeysetCursor({
      filter: { teamId: this.oid(teamId) },
      cursor: cursorId !== undefined ? { id: cursorId } : undefined,
      direction
    });
    const sortDir = direction === 'asc' ? 1 : -1;
    return this.model
      .find(filter, HELPER_DEMO_PROJECTION, {
        ...readOpts,
        sort: { _id: sortDir },
        limit
      })
      .lean();
  }

  public listByCreateTimeCursor({
    teamId,
    cursor,
    direction,
    limit
  }: {
    teamId: string;
    cursor?: { id: string; createTime: Date };
    direction: 'asc' | 'desc';
    limit: number;
  }) {
    const readOpts = this.readOpts();
    const filter = applyKeysetCursor({
      filter: { teamId: this.oid(teamId) },
      cursor:
        cursor !== undefined
          ? { id: cursor.id, sortField: 'createTime', sortValue: cursor.createTime }
          : undefined,
      direction
    });
    const sortDir = direction === 'asc' ? 1 : -1;
    return this.model
      .find(filter, HELPER_DEMO_PROJECTION, {
        ...readOpts,
        sort: { createTime: sortDir, _id: sortDir },
        limit
      })
      .lean();
  }
}

describe('withUniqueConflict & applyKeysetCursor unit guards', () => {
  it('maps Mongo 11000, OceanBase 1062 / ER_DUP_ENTRY, and nested causes to DbUniqueConflictError while preserving existing errors', async () => {
    await expect(
      withUniqueConflict({
        table: 'demo_table',
        constraint: 'uniq_team_code',
        run: async () => {
          throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
        }
      })
    ).rejects.toMatchObject({
      name: 'DbUniqueConflictError',
      code: 'DB_UNIQUE_CONFLICT',
      table: 'demo_table',
      constraint: 'uniq_team_code'
    });

    await expect(
      withUniqueConflict({
        table: 'ob_table',
        run: async () => {
          throw Object.assign(new Error('Duplicate entry'), { errno: 1062 });
        }
      })
    ).rejects.toBeInstanceOf(DbUniqueConflictError);

    const nestedObError = new Error('query failed', {
      cause: Object.assign(new Error('ER_DUP_ENTRY'), { code: 'ER_DUP_ENTRY' })
    });
    let caughtNested: unknown;
    try {
      await withUniqueConflict({
        table: 'ob_table',
        run: async () => {
          throw nestedObError;
        }
      });
    } catch (error) {
      caughtNested = error;
    }
    expect(caughtNested).toBeInstanceOf(DbUniqueConflictError);
    if (caughtNested instanceof DbUniqueConflictError) {
      expect(caughtNested.cause).toBe(nestedObError);
    }

    const existing = new DbUniqueConflictError({
      table: 'demo_table',
      constraint: 'uniq_team_code'
    });
    let caughtExisting: unknown;
    try {
      await withUniqueConflict({
        table: 'demo_table',
        constraint: 'uniq_team_code',
        run: async () => {
          throw existing;
        }
      });
    } catch (error) {
      caughtExisting = error;
    }
    expect(caughtExisting).toBe(existing);

    const existingWithMessage = new DbUniqueConflictError({
      table: 'demo_table',
      constraint: 'uniq_team_code',
      message: 'custom dup'
    });
    let caughtExistingWithMessage: unknown;
    try {
      await withUniqueConflict({
        table: 'demo_table',
        constraint: 'uniq_team_code',
        message: 'custom dup',
        run: async () => {
          throw existingWithMessage;
        }
      });
    } catch (error) {
      caughtExistingWithMessage = error;
    }
    expect(caughtExistingWithMessage).toBe(existingWithMessage);

    let caughtEnriched: unknown;
    try {
      await withUniqueConflict({
        table: 'demo_table',
        constraint: 'new_constraint',
        run: async () => {
          throw new DbUniqueConflictError({ table: 'demo_table' });
        }
      });
    } catch (error) {
      caughtEnriched = error;
    }
    expect(caughtEnriched).toBeInstanceOf(DbUniqueConflictError);
    if (caughtEnriched instanceof DbUniqueConflictError) {
      expect(caughtEnriched.table).toBe('demo_table');
      expect(caughtEnriched.constraint).toBe('new_constraint');
    }

    const ordinaryError = new Error('transient network timeout');
    await expect(
      withUniqueConflict({
        table: 'demo_table',
        run: async () => {
          throw ordinaryError;
        }
      })
    ).rejects.toBe(ordinaryError);
  });

  it('keeps applyKeysetCursor pure, validates inputs, and composes conflicting filter keys safely', () => {
    const baseId = createEntityId();
    const baseFilter = { teamId: new Types.ObjectId(), _id: { $ne: new Types.ObjectId() } };
    const frozenSnapshot = { ...baseFilter };

    const withoutCursor = applyKeysetCursor({ filter: baseFilter });
    expect(withoutCursor).toEqual(baseFilter);
    expect(withoutCursor).not.toBe(baseFilter);
    expect(baseFilter).toEqual(frozenSnapshot);

    const composedSingle = applyKeysetCursor({
      filter: baseFilter,
      cursor: { id: baseId },
      direction: 'desc'
    });
    expect(composedSingle).toEqual({
      $and: [baseFilter, { _id: { $lt: new Types.ObjectId(baseId) } }]
    });
    expect(baseFilter).toEqual(frozenSnapshot);

    const t = new Date('2026-12-01T00:00:00.000Z');
    const rangeFilter = { createTime: { $gte: t }, $or: [{ code: 'a' }, { code: 'b' }] };
    const composedComposite = applyKeysetCursor({
      filter: rangeFilter,
      cursor: { id: baseId.toUpperCase(), sortField: 'createTime', sortValue: t },
      direction: 'asc'
    });
    expect(composedComposite).toEqual({
      $and: [
        rangeFilter,
        {
          createTime: { $gte: t },
          $or: [
            { createTime: { $gt: t } },
            { createTime: t, _id: { $gt: new Types.ObjectId(baseId) } }
          ]
        }
      ]
    });

    expect(() => applyKeysetCursor({ filter: {}, cursor: { id: 'bad-id' } })).toThrow(RangeError);
    expect(() =>
      applyKeysetCursor({
        filter: {},
        cursor: { id: baseId, sortField: '_id', sortValue: 1 }
      })
    ).toThrow(RangeError);
    expect(() =>
      applyKeysetCursor({
        filter: {},
        cursor: { id: baseId, sortField: '', sortValue: 1 }
      })
    ).toThrow(RangeError);
    expect(() =>
      applyKeysetCursor({
        filter: {},
        cursor: { id: baseId, sortField: '$where', sortValue: 'x' }
      })
    ).toThrow(RangeError);
    expect(() =>
      applyKeysetCursor({
        filter: {},
        cursor: { id: baseId, sortField: 'a\0b', sortValue: 'x' }
      })
    ).toThrow(RangeError);
    expect(() =>
      applyKeysetCursor({
        filter: {},
        cursor: { id: baseId, sortField: 'createTime', sortValue: new Date(Number.NaN) }
      })
    ).toThrow(RangeError);
    expect(() =>
      applyKeysetCursor({
        filter: {},
        cursor: { id: baseId, sortField: 'seq', sortValue: Number.POSITIVE_INFINITY }
      })
    ).toThrow(RangeError);
    for (const badSortField of ['a.$b', '.a', 'a.', '__proto__', 'constructor', 'prototype']) {
      expect(() =>
        applyKeysetCursor({
          filter: {},
          cursor: { id: baseId, sortField: badSortField, sortValue: 'x' }
        })
      ).toThrow(RangeError);
    }
  });
});

describe('MongoRepositoryBase insertChunked, upsertRow & applyKeysetCursor live replica set', () => {
  let harness!: MongoTestHarness;
  let repo!: HelperDemoMongoRepo;

  beforeAll(async () => {
    harness = await createMongoTestHarness({ collections: [helperDemoCollection] });
    repo = new HelperDemoMongoRepo();
  }, 60_000);

  afterAll(async () => {
    await harness.close();
  });

  beforeEach(async () => {
    await harness.clearAll();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('insertChunked inserts sequentially in chunks, guards inputs/tx dialect, and rolls back atomically on tx conflict', async () => {
    const model = repo.exposeModel();
    const teamId = createEntityId();
    const now = new Date('2026-12-01T08:00:00.000Z');

    const { session: obSession } = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'main',
      nativeTx: {}
    });
    await expect(repo.insertManyChunked({ items: [], tx: obSession })).rejects.toThrow(
      DbConfigurationError
    );

    const { session: logSession } = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'log',
      nativeTx: {}
    });
    await expect(repo.insertManyChunked({ items: [], tx: logSession })).rejects.toThrow(
      /datasource mismatch/i
    );

    for (const badSize of [0, -1, 1.5, Number.NaN, MAX_MONGO_INSERT_CHUNK_SIZE + 1]) {
      await expect(repo.insertManyChunked({ items: [], chunkSize: badSize })).rejects.toThrow(
        RangeError
      );
    }

    const insertSpy = vi.spyOn(model, 'insertMany');
    expect(await repo.insertManyChunked({ items: [] })).toEqual([]);
    expect(insertSpy).not.toHaveBeenCalled();

    const items = Array.from({ length: 12 }, (_, index) => ({
      teamId,
      code: `code-${String(index).padStart(2, '0')}`,
      createTime: new Date(now.getTime() + index * 1000)
    }));

    const inserted = await repo.insertManyChunked({ items, chunkSize: 5 });
    expect(inserted).toHaveLength(12);
    expect(insertSpy).toHaveBeenCalledTimes(3);
    expect(
      insertSpy.mock.calls.map((call) => (Array.isArray(call[0]) ? call[0].length : -1))
    ).toEqual([5, 5, 2]);
    insertSpy.mockRestore();

    // 第二分片命中唯一冲突时抛 DbUniqueConflictError，且活跃事务内第一分片必须完整回滚。
    const conflictTeamId = createEntityId();
    await expect(
      runInTransaction(async (tx) =>
        repo.insertManyChunked({
          items: [
            { teamId: conflictTeamId, code: 'ok-1', createTime: now },
            { teamId: conflictTeamId, code: 'ok-2', createTime: now },
            { teamId: conflictTeamId, code: 'dup', createTime: now },
            { teamId: conflictTeamId, code: 'dup', createTime: now }
          ],
          chunkSize: 2,
          tx
        })
      )
    ).rejects.toBeInstanceOf(DbUniqueConflictError);

    expect(await model.countDocuments({ teamId: new Types.ObjectId(conflictTeamId) })).toBe(0);

    // 非事务路径唯一冲突同样映射为 DbUniqueConflictError 并附带 table 与 cause。
    await repo.insertManyChunked({
      items: [{ teamId: conflictTeamId, code: 'non-tx-dup', createTime: now }]
    });
    await expect(
      repo.insertManyChunked({
        items: [{ teamId: conflictTeamId, code: 'non-tx-dup', createTime: now }]
      })
    ).rejects.toMatchObject({
      name: 'DbUniqueConflictError',
      code: 'DB_UNIQUE_CONFLICT',
      table: helperDemoCollection.name
    });
  });

  it('upsertRow preserves _id/setOnInsert on conflict, handles concurrent races, and distinguishes non-tx vs active-tx E11000', async () => {
    const model = repo.exposeModel();
    const teamId = createEntityId();
    const originalId = createEntityId();
    const t1 = new Date('2026-12-01T08:00:00.000Z');
    const t2 = new Date('2026-12-01T09:00:00.000Z');

    const invalidGuardSpy = vi.spyOn(model.collection, 'findOneAndUpdate');
    await expect(repo.upsertInvalidPayload({ mutateId: true })).rejects.toThrow(RangeError);
    await expect(repo.upsertInvalidPayload({ unsetId: true })).rejects.toThrow(RangeError);
    await expect(repo.upsertInvalidPayload({ includeSetOnInsertId: true })).rejects.toThrow(
      RangeError
    );
    await expect(repo.upsertInvalidPayload({ overlapBusinessKeyInSet: true })).rejects.toThrow(
      RangeError
    );
    await expect(repo.upsertInvalidPayload({ overlapBusinessKeyInUnset: true })).rejects.toThrow(
      RangeError
    );
    await expect(
      repo.upsertInvalidPayload({ overlapBusinessKeyInSetOnInsert: true })
    ).rejects.toThrow(RangeError);
    await expect(repo.upsertInvalidPayload({ overlapNestedBusinessKey: true })).rejects.toThrow(
      RangeError
    );
    await expect(repo.upsertInvalidPayload({ emptyUniqueKey: true })).rejects.toThrow(RangeError);
    await expect(repo.upsertInvalidPayload({ insertId: 'bad-id' })).rejects.toThrow(RangeError);
    await expect(repo.upsertInvalidPayload({ maxNonTxAttempts: 0 })).rejects.toThrow(RangeError);
    expect(invalidGuardSpy).not.toHaveBeenCalled();
    invalidGuardSpy.mockRestore();

    const { session: obSession } = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'main',
      nativeTx: {}
    });
    await expect(repo.upsertInvalidPayload({ tx: obSession })).rejects.toThrow(
      DbConfigurationError
    );

    const first = await repo.upsertByTeamAndCode({
      insertId: originalId.toUpperCase(),
      teamId: teamId.toUpperCase(),
      code: 'alpha',
      label: 'v1',
      createTime: t1
    });
    expect(first._id).toBe(originalId);
    expect(first.teamId).toBe(teamId);
    expect(first.label).toBe('v1');
    expect(first.staleNote).toBe('active-note');
    expect(first.createTime).toEqual(t1);

    const updated = await repo.upsertByTeamAndCode({
      insertId: createEntityId(),
      teamId,
      code: 'alpha',
      label: 'v2',
      clearStaleNote: true,
      createTime: t2
    });
    expect(updated._id).toBe(originalId);
    expect(updated.label).toBe('v2');
    expect(updated.staleNote).toBeUndefined();
    expect(updated.createTime).toEqual(t1);

    // 并发首次竞争同一业务唯一键收敛为同一 _id 与单条记录
    const raceResults = await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        repo.upsertByTeamAndCode({
          teamId,
          code: 'concurrent-key',
          label: `race-${index}`,
          createTime: t1
        })
      )
    );
    expect(new Set(raceResults.map((item) => item._id)).size).toBe(1);
    expect(
      await model.countDocuments({ teamId: new Types.ObjectId(teamId), code: 'concurrent-key' })
    ).toBe(1);

    // 从真实 Mongo 副本集捕获原生业务键 E11000 与主键 _id E11000
    let realBusinessDupError: unknown;
    try {
      await model.collection.insertOne({
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamId),
        code: 'alpha',
        createTime: t1
      });
    } catch (error) {
      realBusinessDupError = error;
    }
    expect(isDbUniqueConflictError(realBusinessDupError)).toBe(true);

    // 普通非事务 ClientSession（inTransaction === false）命中业务键 E11000 允许按原 session 重试一次并收敛成功
    const plainSession = await model.db.startSession();
    try {
      const findAndUpdateSpy = vi
        .spyOn(model.collection, 'findOneAndUpdate')
        .mockRejectedValueOnce(realBusinessDupError);

      const retried = await repo.upsertByTeamAndCode({
        teamId,
        code: 'plain-session-retry',
        label: 'recovered',
        createTime: t1,
        tx: createManagedDbSession({
          dialect: 'mongo',
          datasource: 'main',
          nativeTx: plainSession
        }).session
      });
      expect(retried.label).toBe('recovered');
      expect(findAndUpdateSpy).toHaveBeenCalledTimes(2);
      expect(findAndUpdateSpy.mock.calls[0]?.[2]?.session).toBe(plainSession);
      expect(findAndUpdateSpy.mock.calls[1]?.[2]?.session).toBe(plainSession);
      findAndUpdateSpy.mockRestore();
    } finally {
      await plainSession.endSession();
    }

    // 活跃事务内命中业务键 E11000：绝不复用已中止会话重试（calls === 1），抛 DbTransactionConflictError 后由外层 runInTransaction 重开会话成功
    let attempts = 0;
    const txSpy = vi
      .spyOn(model.collection, 'findOneAndUpdate')
      .mockRejectedValueOnce(realBusinessDupError);

    const recoveredInNewTx = await runInTransaction(async (tx) => {
      attempts += 1;
      return repo.upsertByTeamAndCode({
        teamId,
        code: 'tx-retry-key',
        label: `attempt-${attempts}`,
        createTime: t1,
        tx
      });
    });
    expect(attempts).toBe(2);
    expect(txSpy).toHaveBeenCalledTimes(2);
    expect(recoveredInNewTx.label).toBe('attempt-2');
    txSpy.mockRestore();

    // 活跃事务内真实触发主键 _id E11000（直接中止服务端事务）：
    // 绝不复用已中止会话重试（calls === 1），映射为 DbUniqueConflictError 而非 251 NoSuchTransaction
    let idConflictCaught: unknown;
    let idConflictCalls = 0;
    const idConflictSpy = vi.spyOn(model.collection, 'findOneAndUpdate');

    try {
      await runInTransaction(
        async (tx) =>
          repo.upsertByTeamAndCode({
            insertId: originalId,
            teamId,
            code: 'brand-new-code',
            label: 'boom',
            createTime: t1,
            tx
          }),
        { maxConflictRetries: 0 }
      );
    } catch (error) {
      idConflictCaught = error;
    } finally {
      idConflictCalls = idConflictSpy.mock.calls.length;
      idConflictSpy.mockRestore();
    }
    expect(idConflictCalls).toBe(1);
    expect(idConflictCaught).toBeInstanceOf(DbUniqueConflictError);

    // 对称回归：业务唯一键对象若附带额外非索引字段（如 state/label），在已有冲突行上绝对不重试（calls === 1，事务回调 1 次），直接映射 DbUniqueConflictError
    const condTeamId = createEntityId();
    await repo.upsertByTeamAndCode({
      teamId: condTeamId,
      code: 'cond-key',
      label: 'closed',
      createTime: t1
    });

    const nonTxExtraFieldSpy = vi.spyOn(model.collection, 'findOneAndUpdate');
    await expect(
      repo.upsertCustom({
        uniqueKey: { teamId: new Types.ObjectId(condTeamId), code: 'cond-key', label: 'open' },
        set: { staleNote: 'should-not-write' },
        setOnInsert: { createTime: t2 }
      })
    ).rejects.toBeInstanceOf(DbUniqueConflictError);
    expect(nonTxExtraFieldSpy).toHaveBeenCalledTimes(1);
    nonTxExtraFieldSpy.mockRestore();

    let extraFieldTxCallbacks = 0;
    const txExtraFieldSpy = vi.spyOn(model.collection, 'findOneAndUpdate');
    await expect(
      runInTransaction(async (tx) => {
        extraFieldTxCallbacks += 1;
        return repo.upsertCustom({
          uniqueKey: { teamId: new Types.ObjectId(condTeamId), code: 'cond-key', label: 'open' },
          set: { staleNote: 'should-not-write' },
          setOnInsert: { createTime: t2 },
          tx
        });
      })
    ).rejects.toBeInstanceOf(DbUniqueConflictError);
    expect(extraFieldTxCallbacks).toBe(1);
    expect(txExtraFieldSpy).toHaveBeenCalledTimes(1);
    txExtraFieldSpy.mockRestore();

    const persistedCondDoc = await model
      .findOne({ teamId: new Types.ObjectId(condTeamId), code: 'cond-key' })
      .lean();
    expect(persistedCondDoc?.label).toBe('closed');
    expect(persistedCondDoc?.staleNote).toBe('active-note');
  });

  it('upsertRow supports equality { _id } primary-key upserts, rejects composite/non-equality keys pre-DB, and handles concurrent/tx conflicts', async () => {
    const model = repo.exposeModel();
    const teamId = createEntityId();
    const t1 = new Date('2026-12-01T08:00:00.000Z');
    const t2 = new Date('2026-12-01T09:00:00.000Z');

    // 1. 空集合按单一主键 uniqueKey: { _id }（省略 insertId）首次写入成功，再次调用按同一主键更新且不覆写 setOnInsert
    const pkId = createEntityId();
    const pkCreated = await repo.upsertCustom({
      uniqueKey: { _id: new Types.ObjectId(pkId) },
      set: { label: 'closed' },
      setOnInsert: { teamId: new Types.ObjectId(teamId), code: 'pk-first', createTime: t1 }
    });
    expect(pkCreated).toMatchObject({
      _id: pkId,
      teamId,
      code: 'pk-first',
      label: 'closed',
      createTime: t1
    });

    const pkUpdated = await repo.upsertCustom({
      uniqueKey: { _id: new Types.ObjectId(pkId) },
      set: { label: 'v2' },
      setOnInsert: {
        teamId: new Types.ObjectId(teamId),
        code: 'pk-should-not-overwrite',
        createTime: t2
      }
    });
    expect(pkUpdated).toMatchObject({
      _id: pkId,
      teamId,
      code: 'pk-first',
      label: 'v2',
      createTime: t1
    });
    expect(await model.countDocuments({ _id: new Types.ObjectId(pkId) })).toBe(1);

    // 复现回归 1：已有相同 _id 行且 label='v2' 时，传入主键加额外条件字段 { _id, label: 'open' } 在普通与事务路径均于任何 DB 调用前被拒绝
    const pkExtraSpy = vi.spyOn(model.collection, 'findOneAndUpdate');
    await expect(
      repo.upsertCustom({
        // @ts-expect-error primary-key mode forbids extra filter fields at compile time and runtime
        uniqueKey: { _id: new Types.ObjectId(pkId), label: 'open' },
        set: { staleNote: 'should-not-write' },
        setOnInsert: { teamId: new Types.ObjectId(teamId), code: 'ignored', createTime: t2 }
      })
    ).rejects.toThrow(RangeError);

    let pkExtraTxAttempts = 0;
    await expect(
      runInTransaction(async (tx) => {
        pkExtraTxAttempts += 1;
        return repo.upsertCustom({
          // @ts-expect-error primary-key mode forbids extra filter fields at compile time and runtime
          uniqueKey: { _id: new Types.ObjectId(pkId), label: 'open' },
          set: { staleNote: 'should-not-write' },
          setOnInsert: { teamId: new Types.ObjectId(teamId), code: 'ignored', createTime: t2 },
          tx
        });
      })
    ).rejects.toThrow(RangeError);
    expect(pkExtraTxAttempts).toBe(1);
    expect(pkExtraSpy).not.toHaveBeenCalled();
    pkExtraSpy.mockRestore();

    // 2. 兼容字符串主键、一致 insertId 及省略 set/unset 的纯插入/无变更 upsert
    const pkHexId = createEntityId();
    const hexCreated = await repo.upsertCustom({
      uniqueKey: { _id: pkHexId.toUpperCase() },
      set: { label: 'hex-v1' },
      setOnInsert: { teamId: new Types.ObjectId(teamId), code: 'pk-hex', createTime: t1 }
    });
    expect(hexCreated._id).toBe(pkHexId);
    const hexUpdated = await repo.upsertCustom({
      uniqueKey: { _id: pkHexId },
      set: { label: 'hex-v2' },
      setOnInsert: { teamId: new Types.ObjectId(teamId), code: 'ignored', createTime: t2 }
    });
    expect(hexUpdated).toMatchObject({ _id: pkHexId, code: 'pk-hex', label: 'hex-v2' });

    const pkMatchId = createEntityId();
    const matchedCreated = await repo.upsertCustom({
      uniqueKey: { _id: new Types.ObjectId(pkMatchId) },
      insertId: pkMatchId.toUpperCase(),
      setOnInsert: {
        teamId: new Types.ObjectId(teamId),
        code: 'pk-match-insert-id',
        createTime: t1
      }
    });
    expect(matchedCreated._id).toBe(pkMatchId);

    // 3. 空集合并发主键 upsert 收敛为单行且 _id 确定
    const pkRaceId = createEntityId();
    const pkRaceResults = await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        repo.upsertCustom({
          uniqueKey: { _id: new Types.ObjectId(pkRaceId) },
          set: { label: `race-${index}` },
          setOnInsert: {
            teamId: new Types.ObjectId(teamId),
            code: `pk-race-${index}`,
            createTime: t1
          }
        })
      )
    );
    expect(new Set(pkRaceResults.map((item) => item._id))).toEqual(new Set([pkRaceId]));
    expect(await model.countDocuments({ _id: new Types.ObjectId(pkRaceId) })).toBe(1);

    // 4. 捕获真实 _id_ E11000 并校验：主键竞争在活跃事务内绝不复用已中止会话，交由外层重开成功；次级唯一键冲突立即抛 DbUniqueConflictError
    let realPkDupError: unknown;
    try {
      await model.collection.insertOne({
        _id: new Types.ObjectId(pkId),
        teamId: new Types.ObjectId(teamId),
        code: 'dup-pk',
        createTime: t1
      });
    } catch (error) {
      realPkDupError = error;
    }
    expect(isDbUniqueConflictError(realPkDupError)).toBe(true);

    const pkTxId = createEntityId();
    let pkTxAttempts = 0;
    const pkTxSpy = vi
      .spyOn(model.collection, 'findOneAndUpdate')
      .mockRejectedValueOnce(realPkDupError);
    const pkTxRecovered = await runInTransaction(async (tx) => {
      pkTxAttempts += 1;
      return repo.upsertCustom({
        uniqueKey: { _id: new Types.ObjectId(pkTxId) },
        set: { label: `tx-attempt-${pkTxAttempts}` },
        setOnInsert: { teamId: new Types.ObjectId(teamId), code: 'pk-tx-key', createTime: t1 },
        tx
      });
    });
    expect(pkTxAttempts).toBe(2);
    expect(pkTxSpy).toHaveBeenCalledTimes(2);
    expect(pkTxRecovered).toMatchObject({ _id: pkTxId, label: 'tx-attempt-2' });
    pkTxSpy.mockRestore();

    const secondaryDupSpy = vi.spyOn(model.collection, 'findOneAndUpdate');
    await expect(
      runInTransaction((tx) =>
        repo.upsertCustom({
          uniqueKey: { _id: new Types.ObjectId(createEntityId()) },
          set: { label: 'secondary-dup' },
          setOnInsert: { teamId: new Types.ObjectId(teamId), code: 'pk-first', createTime: t1 },
          tx
        })
      )
    ).rejects.toBeInstanceOf(DbUniqueConflictError);
    expect(secondaryDupSpy).toHaveBeenCalledTimes(1);
    secondaryDupSpy.mockRestore();

    // 5. 所有不支持的逻辑组合 / 操作符 / 非法标量 / 冲突入参在任何数据库调用前 fail-fast 拒绝
    const idA = createEntityId();
    const idB = createEntityId();
    const guardSpy = vi.spyOn(model.collection, 'findOneAndUpdate');

    // 复现回归 2：双 $and 等值 _id 及各类运算符/非标量入参在编译期与运行期均被拒绝
    await expect(
      repo.upsertCustom({
        // @ts-expect-error logical operators like $and are disallowed by uniqueKey
        uniqueKey: { $and: [{ _id: new Types.ObjectId(idA) }, { _id: new Types.ObjectId(idA) }] }
      })
    ).rejects.toThrow(RangeError);
    await expect(
      repo.upsertCustom({
        // @ts-expect-error query operator $eq is disallowed on uniqueKey._id
        uniqueKey: { _id: { $eq: new Types.ObjectId(idA) } }
      })
    ).rejects.toThrow(RangeError);
    await expect(
      repo.upsertCustom({
        // @ts-expect-error query operator $ne is disallowed on uniqueKey._id
        uniqueKey: { _id: { $ne: new Types.ObjectId(idA) } }
      })
    ).rejects.toThrow(RangeError);
    await expect(
      repo.upsertCustom({
        // @ts-expect-error query operator $in is disallowed on uniqueKey._id
        uniqueKey: { _id: { $in: [new Types.ObjectId(idA)] } }
      })
    ).rejects.toThrow(RangeError);
    await expect(
      repo.upsertCustom({
        // @ts-expect-error logical operators like $or are disallowed by uniqueKey
        uniqueKey: { $or: [{ _id: new Types.ObjectId(idA) }, { code: 'x' }] }
      })
    ).rejects.toThrow(RangeError);
    await expect(
      repo.upsertCustom({
        // @ts-expect-error logical operators like $nor are disallowed by uniqueKey
        uniqueKey: { $nor: [{ _id: new Types.ObjectId(idA) }] }
      })
    ).rejects.toThrow(RangeError);
    await expect(
      repo.upsertCustom({
        // @ts-expect-error query operators are disallowed in business uniqueKey values
        uniqueKey: { code: { $ne: 'x' } }
      })
    ).rejects.toThrow(RangeError);
    await expect(
      repo.upsertCustom({
        // @ts-expect-error undefined value is disallowed in business uniqueKey
        uniqueKey: { teamId: new Types.ObjectId(teamId), code: undefined }
      })
    ).rejects.toThrow(RangeError);
    await expect(
      repo.upsertCustom({
        // @ts-expect-error null value is disallowed in business uniqueKey
        uniqueKey: { teamId: new Types.ObjectId(teamId), code: null }
      })
    ).rejects.toThrow(RangeError);
    await expect(
      repo.upsertCustom({
        // @ts-expect-error undefined _id is disallowed in primary-key mode
        uniqueKey: { _id: undefined }
      })
    ).rejects.toThrow(RangeError);
    await expect(
      repo.upsertCustom({
        // @ts-expect-error numeric _id is disallowed in primary-key mode
        uniqueKey: { _id: 123 }
      })
    ).rejects.toThrow(RangeError);
    await expect(
      repo.upsertCustom({
        // @ts-expect-error null uniqueKey is disallowed
        uniqueKey: null
      })
    ).rejects.toThrow(RangeError);
    await expect(
      repo.upsertCustom({
        // @ts-expect-error array uniqueKey is disallowed
        uniqueKey: []
      })
    ).rejects.toThrow(RangeError);

    const invalidCases: Array<{
      uniqueKey: MongoUpsertUniqueKey;
      insertId?: string;
      set?: Record<string, unknown>;
      unset?: Record<string, 1 | '' | true>;
      setOnInsert?: Record<string, unknown>;
    }> = [
      { uniqueKey: {} },
      { uniqueKey: { '': 'x' } },
      { uniqueKey: { $where: '1' } },
      { uniqueKey: { 'a.$b': 'x' } },
      { uniqueKey: { _id: 'bad-id' } },
      { uniqueKey: { _id: new Types.ObjectId(idA) }, insertId: idB },
      { uniqueKey: { teamId: new Types.ObjectId(teamId), code: Number.NaN } },
      { uniqueKey: { teamId: new Types.ObjectId(teamId), createTime: new Date(Number.NaN) } },
      {
        uniqueKey: { teamId: new Types.ObjectId(teamId), code: 'x' },
        set: { code: 'mutated' }
      },
      {
        uniqueKey: { teamId: new Types.ObjectId(teamId), code: 'x' },
        unset: { teamId: 1 }
      },
      {
        uniqueKey: { teamId: new Types.ObjectId(teamId), code: 'x' },
        setOnInsert: { code: 'contradict' }
      }
    ];

    for (const invalidCase of invalidCases) {
      await expect(repo.upsertCustom(invalidCase)).rejects.toThrow(RangeError);
    }
    expect(guardSpy).not.toHaveBeenCalled();
    guardSpy.mockRestore();
  });

  it('applyKeysetCursor paginates single-key and composite-key queries deterministically and hits IXSCAN with zero COLLSCAN or SORT', async () => {
    const model = repo.exposeModel();
    const teamId = createEntityId();
    const otherTeamId = createEntityId();

    const tA = new Date('2026-12-01T10:00:00.000Z');
    const tB = new Date('2026-12-01T10:00:01.000Z');
    const tC = new Date('2026-12-01T10:00:02.000Z');

    // 构造 7 条含同毫秒时间戳（3 条 tB）的文档，验证复合键游标零漏读、零重复
    const fixedIds = Array.from({ length: 7 }, (_, index) => {
      const hex = (index + 1).toString(16).padStart(2, '0');
      return `692d000000000000000000${hex}`;
    });
    const timestamps = [tA, tB, tB, tB, tC, tA, tC];

    await repo.insertManyChunked({
      items: [
        ...fixedIds.map((id, index) => ({
          _id: id,
          teamId,
          code: `item-${index}`,
          createTime: timestamps[index]!
        })),
        {
          _id: createEntityId(),
          teamId: otherTeamId,
          code: 'other-team',
          createTime: tB
        }
      ]
    });

    const paginateById = async (direction: 'asc' | 'desc') => {
      const collected: string[] = [];
      let cursorId: string | undefined;
      while (true) {
        const page = await repo.listByIdCursor({ teamId, cursorId, direction, limit: 2 });
        if (page.length === 0) break;
        collected.push(...page.map((doc) => String(doc._id)));
        cursorId = String(page.at(-1)!._id);
      }
      return collected;
    };

    expect(await paginateById('asc')).toEqual(fixedIds);
    expect(await paginateById('desc')).toEqual([...fixedIds].reverse());

    const paginateByComposite = async (direction: 'asc' | 'desc') => {
      const collected: string[] = [];
      let cursor: { id: string; createTime: Date } | undefined;
      while (true) {
        const page = await repo.listByCreateTimeCursor({ teamId, cursor, direction, limit: 2 });
        if (page.length === 0) break;
        collected.push(...page.map((doc) => String(doc._id)));
        const last = page.at(-1)!;
        cursor = { id: String(last._id), createTime: last.createTime };
      }
      return collected;
    };

    const fullDesc = (
      await model
        .find({ teamId: new Types.ObjectId(teamId) }, { _id: 1 })
        .sort({ createTime: -1, _id: -1 })
        .lean()
    ).map((doc) => String(doc._id));
    const fullAsc = (
      await model
        .find({ teamId: new Types.ObjectId(teamId) }, { _id: 1 })
        .sort({ createTime: 1, _id: 1 })
        .lean()
    ).map((doc) => String(doc._id));

    expect(await paginateByComposite('desc')).toEqual(fullDesc);
    expect(await paginateByComposite('asc')).toEqual(fullAsc);

    // 使用真实 explain('executionStats') 校验单键与复合游标均命中 IXSCAN 且无 COLLSCAN / SORT
    const singleCursorFilter = applyKeysetCursor({
      filter: { teamId: new Types.ObjectId(teamId) },
      cursor: { id: fixedIds[2]! },
      direction: 'asc'
    });
    const singleExplain = inspectMongoExplainResult(
      await model
        .find(singleCursorFilter, HELPER_DEMO_PROJECTION, { sort: { _id: 1 }, limit: 2 })
        .clone()
        .explain('executionStats')
    );

    const compositeCursorFilter = applyKeysetCursor({
      filter: { teamId: new Types.ObjectId(teamId) },
      cursor: { id: fixedIds[2]!, sortField: 'createTime', sortValue: tB },
      direction: 'desc'
    });
    const compositeExplain = inspectMongoExplainResult(
      await model
        .find(compositeCursorFilter, HELPER_DEMO_PROJECTION, {
          sort: { createTime: -1, _id: -1 },
          limit: 2
        })
        .clone()
        .explain('executionStats')
    );

    for (const [label, inspected, expectedIndex] of [
      ['single-key _id', singleExplain, 'fg_demo_helper_team_id_asc'],
      ['composite (createTime, _id)', compositeExplain, 'fg_demo_helper_team_time_desc']
    ] as const) {
      expect(inspected.hasCollscan, `${label} hit COLLSCAN`).toBe(false);
      expect(inspected.hasSort, `${label} hit SORT`).toBe(false);
      expect(
        inspected.usesIndex(expectedIndex),
        `${label} expected IXSCAN on ${expectedIndex}, got ${JSON.stringify(inspected.stages)}`
      ).toBe(true);
    }
  });

  it('fails closed on closed DbRuntime in insertChunked, insertChunkedCount, bulkUpsertChunked, upsertRow and getServerTime before any DB call', async () => {
    const isolatedRuntime = new DbRuntime({
      dialect: 'mongo',
      mainWriteUrl: 'mongodb://127.0.0.1:27017/closed-helper-test',
      ...createMongoRuntimeDeps({ getMainClient: () => harness.client })
    });
    const boundRepo = new HelperDemoMongoRepo(isolatedRuntime);
    await isolatedRuntime.close();

    const model = boundRepo.exposeModel();
    const insertSpy = vi.spyOn(model, 'insertMany');
    const colInsertSpy = vi.spyOn(model.collection, 'insertMany');
    const bulkSpy = vi.spyOn(model, 'bulkWrite');
    const upsertSpy = vi.spyOn(model.collection, 'findOneAndUpdate');
    const teamId = createEntityId();
    const now = new Date('2026-12-01T08:00:00.000Z');
    await expect(
      boundRepo.insertManyChunked({
        items: [{ teamId, code: 'closed-insert', createTime: now }]
      })
    ).rejects.toThrow(DbConfigurationError);
    await expect(
      boundRepo.insertManyChunkedCount({
        items: [{ teamId, code: 'closed-insert-void', createTime: now }]
      })
    ).rejects.toThrow(DbConfigurationError);
    await expect(
      boundRepo.bulkUpsertByTeamAndCode({
        items: [{ teamId, code: 'closed-bulk-upsert', label: 'v1', createTime: now }]
      })
    ).rejects.toThrow(DbConfigurationError);
    await expect(
      boundRepo.upsertByTeamAndCode({
        teamId,
        code: 'closed-upsert',
        label: 'v1',
        createTime: now
      })
    ).rejects.toThrow(DbConfigurationError);
    expect(() => boundRepo.readServerTime()).toThrow(DbConfigurationError);
    expect(insertSpy).not.toHaveBeenCalled();
    expect(colInsertSpy).not.toHaveBeenCalled();
    expect(bulkSpy).not.toHaveBeenCalled();
    expect(upsertSpy).not.toHaveBeenCalled();
  });

  it('insertChunked fails fast via parseRow, insertChunkedCount inserts zero-hydration batches, and bulkUpsertChunked handles non-tx retry vs active-tx conflict', async () => {
    const teamId = createEntityId();
    const now = new Date('2026-12-01T08:00:00.000Z');
    const model = repo.exposeModel();

    // 1. insertChunked 写后走 Fail-Fast parseRow（不静默吞掉损坏行）
    const strictReadSchema = HelperDemoReadSchema.extend({
      label: z.string().min(1)
    });
    await expect(
      repo.insertManyChunked({
        items: [{ teamId, code: 'missing-label', createTime: now }],
        readSchema: strictReadSchema
      })
    ).rejects.toBeInstanceOf(DbRecordCorruptedError);

    // 2. insertChunkedCount 无水合快速分片写入 + 事务回滚原子性
    expect(await repo.insertManyChunkedCount({ items: [] })).toBe(0);
    const insertedCount = await repo.insertManyChunkedCount({
      items: Array.from({ length: 5 }, (_, i) => ({
        teamId,
        code: `void-${i}`,
        label: `L-${i}`,
        createTime: now
      })),
      chunkSize: 2
    });
    expect(insertedCount).toBe(5);
    expect(await model.countDocuments({ teamId: new Types.ObjectId(teamId), code: /^void-/ })).toBe(
      5
    );

    // 3. bulkUpsertChunked 非事务目标键 E11000 有限次收敛重试 + 活跃事务转 DbTransactionConflictError + 非目标键转 DbUniqueConflictError
    const targetDupError = {
      code: 11000,
      writeErrors: [{ err: { code: 11000, keyPattern: { teamId: 1, code: 1 } } }]
    };
    const bulkSpy = vi.spyOn(model, 'bulkWrite').mockRejectedValueOnce(targetDupError);
    try {
      await repo.bulkUpsertByTeamAndCode({
        items: [{ teamId, code: 'bulk-retry-ok', label: 'v1', createTime: now }]
      });
      expect(bulkSpy).toHaveBeenCalledTimes(2);
    } finally {
      bulkSpy.mockRestore();
    }

    const txBulkSpy = vi.spyOn(model, 'bulkWrite').mockRejectedValue(targetDupError);
    try {
      await expect(
        runInTransaction(
          async (tx) => {
            await repo.bulkUpsertByTeamAndCode({
              items: [{ teamId, code: 'bulk-tx-conflict', label: 'v1', createTime: now }],
              tx
            });
          },
          { maxConflictRetries: 0 }
        )
      ).rejects.toBeInstanceOf(DbTransactionConflictError);
    } finally {
      txBulkSpy.mockRestore();
    }

    const otherIndexDupError = {
      code: 11000,
      writeErrors: [{ err: { code: 11000, keyPattern: { _id: 1 } } }]
    };
    const otherSpy = vi.spyOn(model, 'bulkWrite').mockRejectedValueOnce(otherIndexDupError);
    try {
      await expect(
        repo.bulkUpsertByTeamAndCode({
          items: [{ teamId, code: 'bulk-secondary-dup', label: 'v1', createTime: now }]
        })
      ).rejects.toBeInstanceOf(DbUniqueConflictError);
    } finally {
      otherSpy.mockRestore();
    }

    // 4. readOpts({ forcePrimary: true }) 在非事务非从库路径附带 primary
    expect(repo.exposeReadOpts({ forcePrimary: true })).toEqual({ readPreference: 'primary' });
    expect(repo.exposeReadOpts({ useReadReplica: true, forcePrimary: true })).toEqual({
      readPreference: 'secondaryPreferred'
    });

    // 5. withLocalReplicaReadOpts 仅在显式启用副本读且无会话时附加 local readConcern
    expect(withLocalReplicaReadOpts(repo.exposeReadOpts({ useReadReplica: true }), true)).toEqual({
      readPreference: 'secondaryPreferred',
      readConcern: { level: 'local' }
    });
    expect(withLocalReplicaReadOpts(repo.exposeReadOpts({ useReadReplica: false }), false)).toEqual(
      {}
    );
    expect(
      withLocalReplicaReadOpts(repo.exposeReadOpts({ forcePrimary: true }), undefined)
    ).toEqual({
      readPreference: 'primary'
    });
    const plainSession = await harness.client.startSession();
    try {
      expect(
        withLocalReplicaReadOpts(
          { session: plainSession, readPreference: 'secondaryPreferred' },
          true
        )
      ).toEqual({
        session: plainSession,
        readPreference: 'secondaryPreferred'
      });
    } finally {
      await plainSession.endSession();
    }
    await runInTransaction(async (tx) => {
      const txReadOpts = repo.exposeReadOpts({ useReadReplica: true, tx });
      expect(withLocalReplicaReadOpts(txReadOpts, true)).toBe(txReadOpts);
      expect(txReadOpts.readConcern).toBeUndefined();
    });
  });

  it('rejects real unordered bulkWrite mixed E11000 + CastError while matching real 2-level cause-wrapped and quote-containing target duplicates', async () => {
    const teamId = createEntityId();
    const teamOid = new Types.ObjectId(teamId);
    const now = new Date('2026-12-01T08:00:00.000Z');
    const model = repo.exposeModel();

    const quoteCode = 'How many cm in 12"?';
    const existingId = new Types.ObjectId(createEntityId());
    await model.create({
      _id: existingId,
      teamId: teamOid,
      code: quoteCode,
      label: 'seed',
      createTime: now
    });

    // 1. 真实无序 bulkWrite 同时命中 E11000 与非法 ObjectId 转换失败（error.mongoose.validationErrors 非空且顶层无 results）
    let mixedBulkError: unknown;
    try {
      await Reflect.apply(model.bulkWrite, model, [
        [
          {
            insertOne: {
              document: {
                _id: new Types.ObjectId(createEntityId()),
                teamId: teamOid,
                code: quoteCode,
                label: 'dup-entry',
                createTime: now
              }
            }
          },
          {
            insertOne: {
              document: {
                _id: new Types.ObjectId(createEntityId()),
                teamId: 'not-a-valid-objectid',
                code: 'bad-oid',
                label: 'bad-cast',
                createTime: now
              }
            }
          }
        ],
        { ordered: false }
      ]);
    } catch (error) {
      mixedBulkError = error;
    }
    expect(mixedBulkError).toBeDefined();
    expect(isPureMongoDuplicateKeyBulkError(mixedBulkError)).toBe(false);
    expect(
      repo.exposeIsPureBulkUniqueConflictOnFields({
        error: mixedBulkError,
        fields: ['teamId', 'code']
      })
    ).toBe(false);

    // 2. 真实纯目标键重复（含未转义双引号）与两层 Error.cause 包装均精准返回 true
    let pureTargetDupError: unknown;
    try {
      await model.bulkWrite(
        [
          {
            insertOne: {
              document: {
                _id: new Types.ObjectId(createEntityId()),
                teamId: teamOid,
                code: quoteCode,
                label: 'pure-dup',
                createTime: now
              }
            }
          }
        ],
        { ordered: false }
      );
    } catch (error) {
      pureTargetDupError = error;
    }
    expect(pureTargetDupError).toBeDefined();
    expect(isPureMongoDuplicateKeyBulkError(pureTargetDupError)).toBe(true);
    expect(
      repo.exposeIsPureBulkUniqueConflictOnFields({
        error: pureTargetDupError,
        fields: ['teamId', 'code']
      })
    ).toBe(true);

    const wrappedTwoLevels = new Error('outer', {
      cause: new Error('middle', { cause: pureTargetDupError })
    });
    expect(isPureMongoDuplicateKeyBulkError(wrappedTwoLevels)).toBe(true);
    expect(
      repo.exposeIsPureBulkUniqueConflictOnFields({
        error: wrappedTwoLevels,
        fields: ['teamId', 'code']
      })
    ).toBe(true);

    // 3. 真实 `_id_` 重复（即使文本伪造 `index: fg_demo_helper_team_code dup key:`）仍精准排除
    let idDupError: unknown;
    try {
      await model.bulkWrite(
        [
          {
            insertOne: {
              document: {
                _id: existingId,
                teamId: teamOid,
                code: 'index: fg_demo_helper_team_code dup key: {}',
                label: 'forged',
                createTime: now
              }
            }
          }
        ],
        { ordered: false }
      );
    } catch (error) {
      idDupError = error;
    }
    expect(idDupError).toBeDefined();
    expect(isPureMongoDuplicateKeyBulkError(idDupError)).toBe(true);
    expect(
      repo.exposeIsPureBulkUniqueConflictOnFields({
        error: idDupError,
        fields: ['teamId', 'code']
      })
    ).toBe(false);

    // 4. 缺失索引元信息时严格 fail-closed 返回 false
    expect(
      repo.exposeIsPureBulkUniqueConflictOnFields({
        error: {
          code: 11000,
          writeErrors: [{ err: { code: 11000, errmsg: 'E11000 duplicate key error' } }]
        },
        fields: ['teamId', 'code']
      })
    ).toBe(false);
  });

  it('supports findOffsetPage(allowDiskUse), findManyByInChunks, findAllByIdCursor, and findKeysetPage', async () => {
    const teamId = createEntityId();
    const otherTeamId = createEntityId();
    const baseTime = new Date('2026-06-01T00:00:00.000Z');

    await repo.insertManyChunked({
      items: [
        { teamId, code: 'c1', label: 'l1', createTime: new Date(baseTime.getTime() + 1000) },
        { teamId, code: 'c2', label: 'l2', createTime: new Date(baseTime.getTime() + 2000) },
        { teamId, code: 'c3', label: 'l3', createTime: new Date(baseTime.getTime() + 3000) },
        { teamId, code: 'c4', label: 'l4', createTime: new Date(baseTime.getTime() + 4000) },
        { teamId: otherTeamId, code: 'other', label: 'other', createTime: baseTime }
      ]
    });

    // 1. findOffsetPage with allowDiskUse
    const page = await repo.findPageWithDiskUse({
      teamId,
      offset: 1,
      limit: 2,
      allowDiskUse: true
    });
    expect(page.total).toBe(4);
    expect(page.list.map((row) => row.code)).toEqual(['c3', 'c2']);

    // 2. findManyByInChunks (empty early return + multi-chunk + single-element equality)
    expect(await repo.findByCodesInChunks({ teamId, codes: [] })).toEqual([]);
    const chunked = await repo.findByCodesInChunks({
      teamId,
      codes: ['c1', 'c2', 'c3', 'c4'],
      chunkSize: 2
    });
    expect(chunked.map((row) => row.code).sort()).toEqual(['c1', 'c2', 'c3', 'c4']);

    // 2b. findManyByInChunks handles >150k rows per chunk without spread stack overflow
    // 保留真实 Mongoose Query 契约，仅替换终端 exec() 返回值，确保 .lean() / .lean().exec() 均有效且无类型强转。
    const model = repo.exposeModel();
    const bigRowCount = 160_000;
    const sampleHydratedDoc = new model({
      _id: new Types.ObjectId(),
      teamId: new Types.ObjectId(teamId),
      code: 'bulk-row',
      createTime: baseTime
    });
    const bigDocs = Array.from({ length: bigRowCount }, () => sampleHydratedDoc);
    const originalFind = model.find.bind(model);
    const findSpy = vi.spyOn(model, 'find').mockImplementationOnce((...args) => {
      const query = originalFind(...args);
      vi.spyOn(query, 'exec').mockResolvedValueOnce(bigDocs);
      return query;
    });
    try {
      const parsedBig = await repo.findByCodesInChunks({
        teamId,
        codes: ['bulk-row']
      });
      expect(parsedBig).toHaveLength(bigRowCount);
    } finally {
      findSpy.mockRestore();
    }

    // 3. findAllByIdCursor (multi-batch _id > lastId unconditional full-table cursor)
    const allDocs = await repo.listAllByCursor({ batchSize: 2 });
    expect(allDocs).toHaveLength(5);

    // 4. findKeysetPage (raw tail cursor preserved even when tail doc is skipped by Warn&Skip + transformRaw)
    const corruptedTailId = createEntityId();
    await harness.insertRawRow({
      collection: helperDemoCollection.name,
      doc: {
        _id: new Types.ObjectId(corruptedTailId),
        teamId: new Types.ObjectId(teamId),
        code: 'c5-corrupted',
        createTime: 'not-a-valid-date'
      }
    });
    const extraId = createEntityId();
    await harness.insertRawRow({
      collection: helperDemoCollection.name,
      doc: {
        _id: new Types.ObjectId(extraId),
        teamId: new Types.ObjectId(teamId),
        code: 'c6-valid',
        createTime: new Date(baseTime.getTime() + 6000)
      }
    });

    const keysetPage = await repo.findKeysetDemoPage({
      teamId,
      limit: 5,
      overrideLabel: 'transformed'
    });
    expect(keysetPage.items).toHaveLength(4);
    expect(keysetPage.items.every((item) => item.label === 'transformed')).toBe(true);
    expect(keysetPage.nextCursor).toBe(corruptedTailId);

    // 5. findManyByInChunks onRowError: default 'skip' skips dirty rows while 'strict' fails fast
    const skippedChunked = await repo.findByCodesInChunks({
      teamId,
      codes: ['c1', 'c5-corrupted', 'c6-valid'],
      chunkSize: 2
    });
    expect(skippedChunked.map((row) => row.code).sort()).toEqual(['c1', 'c6-valid']);
    await expect(
      repo.findByCodesInChunks({
        teamId,
        codes: ['c1', 'c5-corrupted', 'c6-valid'],
        chunkSize: 2,
        onRowError: 'strict'
      })
    ).rejects.toBeInstanceOf(DbRecordCorruptedError);
  });

  it('supports bulkUpsertChunked collidingOnly mode: retries only colliding indices and preserves uniqueConflictConstraint', async () => {
    const teamId = createEntityId();
    const createTime = new Date('2026-06-02T00:00:00.000Z');
    const items = [
      { teamId, code: 'ok-1', label: 'v1', createTime },
      { teamId, code: 'retry-2', label: 'v2', createTime }
    ];

    const model = repo.exposeModel();
    const originalBulkWrite = model.bulkWrite.bind(model);
    const seenBatchLengths: number[] = [];
    let attempt = 0;

    vi.spyOn(model, 'bulkWrite').mockImplementation((async (ops, options) => {
      seenBatchLengths.push(ops.length);
      attempt += 1;
      if (attempt === 1) {
        throw {
          code: 11000,
          writeErrors: [
            {
              index: 1,
              code: 11000,
              errmsg:
                'E11000 duplicate key error collection: test.demo index: fg_demo_helper_team_code dup key: { teamId: 1, code: "retry-2" }'
            }
          ]
        };
      }
      return originalBulkWrite(ops, options);
    }) as typeof model.bulkWrite);

    await repo.bulkUpsertCollidingOnly({
      items,
      retryableCodePrefix: 'retry-',
      uniqueConflictConstraint: 'demo_custom_constraint'
    });
    expect(seenBatchLengths).toEqual([2, 1]);

    // Non-retryable colliding op must fail immediately with DbUniqueConflictError + custom constraint
    vi.restoreAllMocks();
    vi.spyOn(model, 'bulkWrite').mockRejectedValueOnce({
      code: 11000,
      writeErrors: [
        {
          index: 0,
          code: 11000,
          errmsg:
            'E11000 duplicate key error collection: test.demo index: fg_demo_helper_team_code dup key: { teamId: 1, code: "ok-1" }'
        }
      ]
    });

    await expect(
      repo.bulkUpsertCollidingOnly({
        items,
        retryableCodePrefix: 'retry-',
        uniqueConflictConstraint: 'demo_custom_constraint'
      })
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DbUniqueConflictError && err.constraint === 'demo_custom_constraint'
    );

    // Real MongoDB non-target unique index collision (_id_ instead of business key teamId+code):
    // must throw DbUniqueConflictError WITHOUT mislabeling constraint as the target business constraint.
    vi.restoreAllMocks();
    const existingId = createEntityId();
    await repo.insertManyChunked({
      items: [{ _id: existingId, teamId, code: 'existing-owner', label: 'orig', createTime }]
    });
    await expect(
      repo.bulkUpsertCollidingOnly({
        items: [{ _id: existingId, teamId, code: 'brand-new-code', label: 'clash', createTime }],
        retryableCodePrefix: 'brand-',
        uniqueConflictConstraint: 'demo_custom_constraint'
      })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof DbUniqueConflictError && err.constraint === undefined
    );
    const stillExisting = await repo.findByCodesInChunks({ teamId, codes: ['existing-owner'] });
    expect(stillExisting).toHaveLength(1);
    expect(stillExisting[0]?.label).toBe('orig');

    // Invalid maxNonTxAttempts must fail fast before writing in both 'all' and 'collidingOnly' modes (including empty operations)
    for (const invalidAttempts of [0, -1, 1.5]) {
      await expect(
        repo.bulkUpsertByTeamAndCode({ items, maxNonTxAttempts: invalidAttempts })
      ).rejects.toThrow(RangeError);
      await expect(
        repo.bulkUpsertCollidingOnly({ items, maxNonTxAttempts: invalidAttempts })
      ).rejects.toThrow(RangeError);
      await expect(
        repo.bulkUpsertByTeamAndCode({ items: [], maxNonTxAttempts: invalidAttempts })
      ).rejects.toThrow(RangeError);
    }
  });
});

describe('Mongo bulk error classifiers, dialect-agnostic parse helpers & explain pipeline $sort detection', () => {
  it('extractCollidingBulkIndices returns sorted unique in-range 11000 indices and null on mixed/out-of-range errors', () => {
    expect(
      extractCollidingBulkIndices(
        {
          code: 11000,
          writeErrors: [
            { index: 2, code: 11000 },
            { index: 0, code: 11000 },
            { index: 2, code: 11000 }
          ]
        },
        3
      )
    ).toEqual([0, 2]);
    expect(
      extractCollidingBulkIndices({ code: 11000, writeErrors: [{ index: 3, code: 11000 }] }, 3)
    ).toBeNull();
    expect(
      extractCollidingBulkIndices(
        {
          code: 11000,
          writeErrors: [
            { index: 0, code: 11000 },
            { index: 1, code: 121 }
          ]
        },
        3
      )
    ).toBeNull();
    expect(extractCollidingBulkIndices({ code: 11000 }, 3)).toBeNull();
  });

  it('classifies pure Mongo 11000 bulk errors consistently across cause chains while rejecting writeConcern, OceanBase 1062, and Mongoose validation errors', () => {
    expect(isPureMongoDuplicateKeyBulkError({ code: 11000 })).toBe(true);
    expect(
      isPureMongoDuplicateKeyBulkError({
        code: 11000,
        writeErrors: [{ code: 11000 }, { err: { code: 11000 } }]
      })
    ).toBe(true);
    expect(
      isPureMongoDuplicateKeyBulkError({
        code: 11000,
        result: {
          getWriteErrors: () => [{ code: 11000 }],
          getWriteConcernError: () => null
        }
      })
    ).toBe(true);
    expect(
      isPureMongoDuplicateKeyBulkError(
        new Error('wrapped bulk dup', {
          cause: { code: 11000, writeErrors: [{ code: 11000 }] }
        })
      )
    ).toBe(true);

    // 因果链内的写关注错、混合错、OceanBase 1062、Mongoose ordered:false 预校验错均必须拒绝
    expect(
      isPureMongoDuplicateKeyBulkError(
        new Error('wrapped write concern', {
          cause: { code: 11000, writeConcernError: { code: 64 } }
        })
      )
    ).toBe(false);
    expect(
      isPureMongoDuplicateKeyBulkError(
        new Error('wrapped mixed errors', {
          cause: { code: 11000, writeErrors: [{ code: 11000 }, { code: 121 }] }
        })
      )
    ).toBe(false);
    expect(isPureMongoDuplicateKeyBulkError({ code: 1062 })).toBe(false);
    expect(isPureMongoDuplicateKeyBulkError({ code: 'ER_DUP_ENTRY' })).toBe(false);
    expect(
      isPureMongoDuplicateKeyBulkError({
        code: 11000,
        writeErrors: [{ code: 11000 }],
        mongoose: { validationErrors: [new Error('schema validation failed')] }
      })
    ).toBe(false);
    expect(
      isPureMongoDuplicateKeyBulkError({
        code: 11000,
        writeErrors: [{ code: 11000 }],
        results: [
          { _id: 'ok-doc' },
          Object.assign(new Error('Validation failed'), { name: 'ValidationError' })
        ]
      })
    ).toBe(false);
    expect(
      isPureMongoDuplicateKeyBulkError({
        code: 11000,
        writeErrors: [{ code: 11000 }, { err: { code: 121 } }]
      })
    ).toBe(false);
    expect(
      isPureMongoDuplicateKeyBulkError({
        code: 11000,
        result: {
          getWriteErrors: () => [{ err: { code: 11000 } }, { err: { code: 121 } }]
        }
      })
    ).toBe(false);
    expect(
      isPureMongoDuplicateKeyBulkError({
        code: 11000,
        writeErrors: [{ code: 11000 }],
        writeConcernError: { code: 64, errmsg: 'wtimeout' }
      })
    ).toBe(false);
    expect(
      isPureMongoDuplicateKeyBulkError({
        code: 11000,
        writeConcernErrors: [{ code: 64 }]
      })
    ).toBe(false);
    expect(
      isPureMongoDuplicateKeyBulkError({
        code: 11000,
        result: {
          writeConcernErrors: [{ code: 64 }]
        }
      })
    ).toBe(false);
    expect(
      isPureMongoDuplicateKeyBulkError({
        code: 11000,
        writeErrors: [{ err: { code: 11000 } }],
        result: {
          getWriteConcernError: () => ({ code: 64, errmsg: 'wtimeout' })
        }
      })
    ).toBe(false);
    expect(isPureMongoDuplicateKeyBulkError({ code: 121 })).toBe(false);
    expect(isPureMongoDuplicateKeyBulkError(null)).toBe(false);
    expect(isPureMongoDuplicateKeyBulkError(undefined)).toBe(false);
  });

  it('provides dialect-agnostic dedupeNonEmptyStrings, resolveEntityIdScope and detects aggregate pipeline $sort', () => {
    expect(dedupeNonEmptyStrings(['', 'a', 'b', 'a', ''])).toEqual(['a', 'b']);

    const idA = createEntityId();
    const idB = createEntityId();
    expect(resolveEntityIdScope({})).toBeUndefined();
    expect(resolveEntityIdScope({ singleId: 'bad' })).toBeNull();
    expect(resolveEntityIdScope({ multiIds: ['bad'] })).toBeNull();
    expect(resolveEntityIdScope({ singleId: idA.toUpperCase(), multiIds: [idB] })).toBeNull();
    expect(resolveEntityIdScope({ singleId: idA.toUpperCase(), multiIds: [idA, idB] })).toEqual([
      idA
    ]);

    const aggExplain = inspectMongoExplainResult({
      stages: [
        {
          $cursor: {
            queryPlanner: { winningPlan: { stage: 'IXSCAN', indexName: 'teamId_1' } },
            executionStats: { nReturned: 2, totalKeysExamined: 2, totalDocsExamined: 2 }
          }
        },
        { $sort: { sortKey: { order: 1 } } }
      ]
    });
    expect(aggExplain.hasCollscan).toBe(false);
    expect(aggExplain.hasSort).toBe(true);

    expect(
      getDashboardDateExpression({ date: '$createTime', timezone: '+08:00', granularity: 'day' })
    ).toEqual({
      $dateToString: { format: '%Y-%m-%d', date: '$createTime', timezone: '+08:00' }
    });
    expect(
      getDashboardDateExpression({ date: '$createTime', timezone: '+08:00', granularity: 'month' })
    ).toEqual({
      $dateToString: { format: '%Y-%m-01', date: '$createTime', timezone: '+08:00' }
    });
    expect(
      getDashboardDateExpression({
        date: '$createTime',
        timezone: '+08:00',
        granularity: 'quarter'
      })
    ).toEqual({
      $dateToString: {
        format: '%Y-%m-%d',
        date: {
          $dateFromParts: {
            year: { $year: { date: '$createTime', timezone: '+08:00' } },
            month: {
              $subtract: [
                { $month: { date: '$createTime', timezone: '+08:00' } },
                {
                  $mod: [
                    { $subtract: [{ $month: { date: '$createTime', timezone: '+08:00' } }, 1] },
                    3
                  ]
                }
              ]
            },
            day: 1
          }
        },
        timezone: 'UTC'
      }
    });
  });
});
