import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  end: vi.fn(),
  query: vi.fn(),
  monitor: vi.fn(),
  on: vi.fn(),
  warn: vi.fn(),
  options: vi.fn(),
  memory: vi.fn(),
  error: vi.fn(),
  info: vi.fn()
}));
vi.mock('@fastgpt/service/common/vectorDB/pg/indexMemory', () => ({
  configurePgIndexMemory: mocks.memory
}));
vi.mock('pg', async (importOriginal) => {
  const actual = await importOriginal<typeof import('pg') & { default: typeof import('pg') }>();
  const driver = actual.default ?? actual;
  class MockClient {
    constructor(options: unknown) {
      mocks.options(options);
    }
    connect = mocks.connect;
    end = mocks.end;
    query = mocks.query;
    on = mocks.on;
  }
  return {
    ...actual,
    default: { ...driver, Client: MockClient }
  };
});
vi.mock('@fastgpt/service/common/vectorDB/pg/controller', () => ({
  PgClient: { query: mocks.monitor }
}));
vi.mock('@fastgpt/service/common/logger', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getLogger: () => ({ info: mocks.info, warn: mocks.warn, error: mocks.error })
}));
import {
  ensurePgDatasetIndex,
  getPgDatasetIndexName,
  removePgDatasetIndex,
  cancelPgDatasetIndexBuild
} from '@fastgpt/service/common/vectorDB/pg/datasetIndex';

const scope = { teamId: '507f1f77bcf86cd799439011', datasetId: '507f1f77bcf86cd799439012' };
const validIndex = {
  valid: true,
  ready: true,
  on_table: true,
  method: 'hnsw',
  opclass: 'halfvec_ip_ops',
  columns: 1,
  expression: '(vector)::halfvec(16)',
  predicate: `((dataset_id)::text = '${scope.datasetId}'::text)`
};
type Index = typeof validIndex;
let index: Index | undefined;
let rows: number;
let locked: boolean;
let table: { schema: string; vector_type: string; dimensions: number } | undefined;
let ddl: (() => Promise<void>) | undefined;
const callbacks = {
  onBuilding: vi.fn(async () => {}),
  onRemoving: vi.fn(async () => {}),
  onProgress: vi.fn()
};

beforeEach(() => {
  index = undefined;
  rows = 10001;
  locked = true;
  ddl = undefined;
  table = { schema: 'public', vector_type: 'vector', dimensions: 16 };
  Object.values(mocks).forEach((mock) => mock.mockReset());
  callbacks.onBuilding.mockReset().mockResolvedValue(undefined);
  callbacks.onRemoving.mockReset().mockResolvedValue(undefined);
  callbacks.onProgress.mockReset();
  mocks.connect.mockResolvedValue(undefined);
  mocks.end.mockResolvedValue(undefined);
  mocks.monitor.mockResolvedValue({ rows: [] });
  mocks.memory.mockResolvedValue({
    source: 'estimate',
    estimatedMB: 256,
    budgetMB: 256,
    configuredMB: 64
  });
  mocks.query.mockImplementation(async (sql: string) => {
    if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked }] };
    if (sql.includes('pg_advisory_lock')) return { rows: [] };
    if (sql.includes('JOIN pg_attribute')) return { rows: table ? [table] : [] };
    if (sql.includes('JOIN pg_index')) return { rows: index ? [index] : [] };
    if (sql.includes('SELECT count(*)')) return { rows: [{ count: String(rows) }] };
    if (sql.includes('DROP INDEX')) {
      index = undefined;
      return { rows: [] };
    }
    if (sql.includes('pg_backend_pid'))
      return { rows: [{ pid: 42, maintenance_work_mem: '1GB', parallel_workers: '2' }] };
    if (sql.includes('CREATE INDEX')) {
      await ddl?.();
      index = { ...validIndex };
      return { rows: [] };
    }
    throw new Error(`Unexpected SQL: ${sql}`);
  });
});
afterEach(() => vi.useRealTimers());

describe('getPgDatasetIndexName', () => {
  it('derives stable bounded names and rejects unsafe IDs', () => {
    expect(getPgDatasetIndexName(scope.datasetId)).toBe(`modeldata_fp16_${scope.datasetId}`);
    expect(getPgDatasetIndexName(scope.datasetId.toUpperCase())).toBe(
      `modeldata_fp16_${scope.datasetId}`
    );
    expect(() => getPgDatasetIndexName("bad'--")).toThrow(ZodError);
  });
});

describe('cancelPgDatasetIndexBuild', () => {
  it.each([
    { backends: [] },
    { backends: [{ pid: 42, terminated: true }] },
    { backends: [{ pid: 42, terminated: false }] }
  ])('only targets the same database, role and dataset build session: %j', async ({ backends }) => {
    mocks.monitor.mockResolvedValueOnce({ rows: backends });
    await cancelPgDatasetIndexBuild(scope);
    expect(mocks.monitor).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('pg_terminate_backend(pid)'),
      [`fastgpt-modeldata_fp16_${scope.datasetId}`]
    );
    const sql = mocks.monitor.mock.calls[0][0];
    for (const condition of [
      'datname = current_database()',
      'usename = current_user',
      "backend_type = 'client backend'",
      'application_name = $1',
      'pid <> pg_backend_pid()'
    ])
      expect(sql).toContain(condition);
    expect(mocks.info).toHaveBeenCalledTimes(backends.length > 0 ? 1 : 0);
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it('propagates connection or permission failures to the cleanup notifier', async () => {
    mocks.monitor.mockRejectedValueOnce(new Error('permission denied'));
    await expect(cancelPgDatasetIndexBuild(scope)).rejects.toThrow('permission denied');
  });
});

describe('ensurePgDatasetIndex', () => {
  it('reuses canonical lowercase PG index and predicate when scope IDs are uppercase 24-hex', async () => {
    rows = 20000;
    index = { ...validIndex };
    expect(
      await ensurePgDatasetIndex({
        teamId: scope.teamId.toUpperCase(),
        datasetId: scope.datasetId.toUpperCase(),
        ...callbacks
      })
    ).toEqual({
      pgIndex: 'ready',
      created: false
    });
    const countQuery = mocks.query.mock.calls.find(([sql]) =>
      String(sql).includes('SELECT count(*)')
    )?.[0];
    expect(countQuery).toContain(`team_id = '${scope.teamId}'`);
    expect(countQuery).toContain(`dataset_id = '${scope.datasetId}'`);
  });

  it.each([false, true])(
    'never builds during cleanup after rows rebound above 10000, with invalid index=%s',
    async (exists) => {
      rows = 40000;
      if (exists) index = { ...validIndex, valid: false, ready: false };
      expect(await ensurePgDatasetIndex({ ...scope, ...callbacks, allowCreate: false })).toEqual({
        pgIndex: 'none',
        created: false
      });
      expect(index).toBeUndefined();
      expect(callbacks.onRemoving).toHaveBeenCalledTimes(exists ? 1 : 0);
      expect(callbacks.onBuilding).not.toHaveBeenCalled();
      expect(mocks.memory).not.toHaveBeenCalled();
      expect(mocks.options).toHaveBeenCalledWith(
        expect.objectContaining({ application_name: 'fastgpt-dataset-index' })
      );
      expect(mocks.query.mock.calls.some(([sql]) => sql.includes('CREATE INDEX'))).toBe(false);
    }
  );

  it('retains an existing valid index when cleanup sees rows rebound to 5000', async () => {
    index = { ...validIndex };
    rows = 5000;
    expect(await ensurePgDatasetIndex({ ...scope, ...callbacks, allowCreate: false })).toEqual({
      pgIndex: 'ready',
      created: false
    });
    expect(callbacks.onRemoving).not.toHaveBeenCalled();
    expect(mocks.query.mock.calls.some(([sql]) => /CREATE INDEX|DROP INDEX/.test(sql))).toBe(false);
  });

  it('does not build when the business record became unavailable while waiting for maintenance', async () => {
    const result = await ensurePgDatasetIndex({
      ...scope,
      ...callbacks,
      onBuilding: async () => false
    });
    expect(result).toEqual({ pgIndex: 'none', created: false });
    expect(mocks.query.mock.calls.some(([sql]) => sql.includes('CREATE INDEX'))).toBe(false);
    expect(mocks.query.mock.calls.some(([sql]) => sql.includes('pg_backend_pid'))).toBe(false);
    expect(mocks.end).toHaveBeenCalledOnce();
  });

  it.each([0, 4999])(
    'removes an owned valid index with %i rows before returning none',
    async (count) => {
      index = { ...validIndex };
      rows = count;
      callbacks.onRemoving.mockImplementationOnce(async () => {
        expect(index).toBeDefined();
        expect(mocks.query.mock.calls.some(([sql]) => sql.includes('DROP INDEX'))).toBe(false);
      });
      expect(await ensurePgDatasetIndex({ ...scope, ...callbacks })).toEqual({
        pgIndex: 'none',
        created: false
      });
      expect(index).toBeUndefined();
      expect(callbacks.onRemoving).toHaveBeenCalledOnce();
      expect(callbacks.onBuilding).not.toHaveBeenCalled();
      expect(mocks.memory).not.toHaveBeenCalled();
      expect(mocks.query.mock.calls.some(([sql]) => sql.includes('CREATE INDEX'))).toBe(false);
      expect(mocks.end).toHaveBeenCalledOnce();
    }
  );

  it('retains an index if rows recover before the maintenance lock is acquired', async () => {
    index = { ...validIndex };
    rows = 4999;
    const query = mocks.query.getMockImplementation()!;
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes('pg_try_advisory_lock')) rows = 25000;
      return query(sql);
    });
    expect(await ensurePgDatasetIndex({ ...scope, ...callbacks })).toEqual({
      pgIndex: 'ready',
      created: false
    });
    expect(callbacks.onRemoving).not.toHaveBeenCalled();
    expect(mocks.query.mock.calls.some(([sql]) => sql.includes('DROP INDEX'))).toBe(false);
  });

  it('keeps the physical index if switching the query path fails', async () => {
    index = { ...validIndex };
    rows = 0;
    callbacks.onRemoving.mockRejectedValueOnce(new Error('Mongo offline'));
    await expect(ensurePgDatasetIndex({ ...scope, ...callbacks })).rejects.toThrow('Mongo offline');
    expect(index).toBeDefined();
    expect(mocks.query.mock.calls.some(([sql]) => sql.includes('DROP INDEX'))).toBe(false);
    expect(mocks.end).toHaveBeenCalledOnce();
  });

  it('closes a failed DROP session and allows a later retry to finish removing the index', async () => {
    index = { ...validIndex };
    rows = 0;
    const query = mocks.query.getMockImplementation()!;
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes('DROP INDEX')) throw new Error('PG disconnected');
      return query(sql);
    });
    await expect(ensurePgDatasetIndex({ ...scope, ...callbacks })).rejects.toThrow(
      'PG disconnected'
    );
    expect(index).toBeDefined();
    expect(mocks.end).toHaveBeenCalledOnce();
    mocks.query.mockImplementation(query);
    expect(await ensurePgDatasetIndex({ ...scope, ...callbacks })).toEqual({
      pgIndex: 'none',
      created: false
    });
    expect(index).toBeUndefined();
    expect(mocks.end).toHaveBeenCalledTimes(2);
  });

  it('builds a dataset-only FP16 index, keeps counts tenant-scoped and closes its dedicated session', async () => {
    expect(await ensurePgDatasetIndex({ ...scope, ...callbacks })).toEqual({
      pgIndex: 'ready',
      created: true
    });
    expect(mocks.options).toHaveBeenCalledWith(
      expect.objectContaining({
        query_timeout: 0,
        statement_timeout: 0,
        application_name: `fastgpt-modeldata_fp16_${scope.datasetId}`
      })
    );
    expect(mocks.query.mock.calls.find(([sql]) => sql.includes('CREATE INDEX'))?.[0]).toContain(
      'USING hnsw ((vector::halfvec(16)) halfvec_ip_ops)'
    );
    expect(mocks.query.mock.calls.find(([sql]) => sql.includes('CREATE INDEX'))?.[0]).toContain(
      'WITH (m = 32, ef_construction = 256)'
    );
    const createSql = mocks.query.mock.calls.find(([sql]) => sql.includes('CREATE INDEX'))![0];
    expect(createSql).toContain(`WHERE dataset_id = '${scope.datasetId}'`);
    expect(createSql).not.toContain('team_id');
    expect(mocks.query.mock.calls.find(([sql]) => sql.includes('SELECT count(*)'))?.[0]).toContain(
      `WHERE team_id = '${scope.teamId}' AND dataset_id = '${scope.datasetId}'`
    );
    expect(callbacks.onBuilding).toHaveBeenCalledOnce();
    expect(mocks.end).toHaveBeenCalledOnce();
    const connectionError = mocks.on.mock.calls.find(([event]) => event === 'error')![1];
    connectionError(new Error('socket reset'));
    const notice = mocks.on.mock.calls.find(([event]) => event === 'notice')![1];
    notice({ message: 'graph no longer fits', detail: 'slow', hint: 'more memory' });
    expect(mocks.warn).toHaveBeenCalledWith(
      'PG dataset index build notice',
      expect.objectContaining({ hint: 'more memory' })
    );
  });

  it.each([5000, 10000, 10001])(
    'retains a valid index with %i rows without starting DDL',
    async (count) => {
      index = { ...validIndex };
      rows = count;
      expect(await ensurePgDatasetIndex({ ...scope, ...callbacks })).toEqual({
        pgIndex: 'ready',
        created: false
      });
      expect(callbacks.onBuilding).not.toHaveBeenCalled();
      expect(callbacks.onRemoving).not.toHaveBeenCalled();
      expect(mocks.query.mock.calls.filter(([sql]) => sql.includes('count(*)'))).toHaveLength(1);
      expect(
        mocks.query.mock.calls.some(([sql]) =>
          /DROP INDEX|CREATE INDEX|pg_try_advisory_lock/.test(sql)
        )
      ).toBe(false);
      expect(mocks.memory).not.toHaveBeenCalled();
    }
  );

  it.each([
    {
      source: 'estimate',
      estimatedMB: 256,
      configuredMB: 64,
      budgetMB: 256,
      warning: true,
      diskBasedBuildMayBeNeeded: false
    },
    {
      source: 'postgres',
      estimatedMB: 8192,
      configuredMB: 8192,
      budgetMB: 8192,
      warning: false,
      diskBasedBuildMayBeNeeded: false
    },
    {
      source: 'capped',
      estimatedMB: 8192,
      configuredMB: 4096,
      budgetMB: 2048,
      warning: true,
      diskBasedBuildMayBeNeeded: true
    }
  ])(
    'warns when the estimate exceeds the original PG budget: $source/$configuredMB',
    async ({ warning, diskBasedBuildMayBeNeeded, ...memory }) => {
      mocks.memory.mockResolvedValue(memory);
      expect(await ensurePgDatasetIndex({ ...scope, ...callbacks })).toMatchObject({
        created: true
      });
      if (warning) {
        expect(mocks.warn).toHaveBeenCalledOnce();
        expect(mocks.warn).toHaveBeenCalledWith(
          'PG index memory estimate exceeds maintenance_work_mem; review memory configuration',
          {
            ...scope,
            indexName: getPgDatasetIndexName(scope.datasetId),
            ...memory,
            diskBasedBuildMayBeNeeded
          }
        );
      } else {
        expect(mocks.warn).not.toHaveBeenCalled();
      }
    }
  );

  it('does not start DDL when reading or setting the session budget fails', async () => {
    mocks.memory.mockRejectedValue(new Error('PG connection lost'));
    await expect(ensurePgDatasetIndex({ ...scope, ...callbacks })).rejects.toThrow(
      'PG connection lost'
    );
    expect(callbacks.onBuilding).not.toHaveBeenCalled();
    expect(mocks.query.mock.calls.some(([sql]) => /DROP INDEX|CREATE INDEX/.test(sql))).toBe(false);
    expect(mocks.end).toHaveBeenCalledOnce();
  });

  it('builds the same FP16 partial index for halfvec storage and reuses its simplified column key', async () => {
    table!.vector_type = 'halfvec';
    const query = mocks.query.getMockImplementation()!;
    mocks.query.mockImplementation(async (sql: string) => {
      const result = await query(sql);
      if (sql.includes('CREATE INDEX')) index!.expression = 'vector';
      return result;
    });

    expect(await ensurePgDatasetIndex({ ...scope, ...callbacks })).toEqual({
      pgIndex: 'ready',
      created: true
    });
    expect(await ensurePgDatasetIndex({ ...scope, ...callbacks })).toEqual({
      pgIndex: 'ready',
      created: false
    });
    expect(callbacks.onBuilding).toHaveBeenCalledOnce();
  });

  it('repairs only a definition-matching invalid concurrent index', async () => {
    index = { ...validIndex, valid: false, ready: false };
    await ensurePgDatasetIndex({ ...scope, ...callbacks });
    const statements = mocks.query.mock.calls.map(([sql]) => sql as string);
    expect(statements.findIndex((sql) => sql.includes('DROP INDEX CONCURRENTLY'))).toBeLessThan(
      statements.findIndex((sql) => sql.includes('CREATE INDEX CONCURRENTLY'))
    );
  });

  it('accepts catalog quoting of the expected column and dataset field', async () => {
    index = {
      ...validIndex,
      expression: '("vector")::halfvec(16)',
      predicate: validIndex.predicate.replace('dataset_id', '"dataset_id"')
    };
    expect(await ensurePgDatasetIndex({ ...scope, ...callbacks })).toEqual({
      pgIndex: 'ready',
      created: false
    });
  });

  it.each([
    { on_table: false },
    { method: 'btree' },
    { opclass: 'vector_ip_ops' },
    { columns: 2 },
    { expression: 'vector::halfvec(8)' },
    { expression: 'vector' },
    { expression: '"v ector"::halfvec(16)' },
    { predicate: validIndex.predicate.replace(scope.datasetId, ` ${scope.datasetId}`) },
    { predicate: null }
  ])('never removes a mismatched same-name index: %j', async (overrides) => {
    rows = 4999;
    index = { ...validIndex, ...overrides } as Index;
    await expect(ensurePgDatasetIndex({ ...scope, ...callbacks })).rejects.toThrow('Refusing');
    expect(mocks.query.mock.calls.some(([sql]) => /DROP INDEX|CREATE INDEX/.test(sql))).toBe(false);
    expect(mocks.end).toHaveBeenCalledOnce();
  });

  it('skips building if the delayed dataset has shrunk to the threshold', async () => {
    rows = 10000;
    expect(await ensurePgDatasetIndex({ ...scope, ...callbacks })).toEqual({
      pgIndex: 'none',
      created: false
    });
    expect(callbacks.onBuilding).not.toHaveBeenCalled();
  });

  it('removes a matching failed index when the dataset shrinks below the build threshold', async () => {
    rows = 10000;
    index = { ...validIndex, valid: false };
    expect(await ensurePgDatasetIndex({ ...scope, ...callbacks })).toEqual({
      pgIndex: 'none',
      created: false
    });
    expect(mocks.query.mock.calls.some(([sql]) => sql.includes('DROP INDEX CONCURRENTLY'))).toBe(
      true
    );
    expect(mocks.query.mock.calls.some(([sql]) => sql.includes('CREATE INDEX'))).toBe(false);
  });

  it('rechecks the catalog after acquiring the lock if a previous worker has just finished', async () => {
    const query = mocks.query.getMockImplementation()!;
    let reads = 0;
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes('JOIN pg_index')) return { rows: ++reads === 1 ? [] : [validIndex] };
      return query(sql);
    });
    expect(await ensurePgDatasetIndex({ ...scope, ...callbacks })).toEqual({
      pgIndex: 'ready',
      created: false
    });
    expect(callbacks.onBuilding).not.toHaveBeenCalled();
  });

  it.each([
    undefined,
    { schema: 'public', vector_type: 'bit', dimensions: 16 },
    { schema: 'public', vector_type: 'vector', dimensions: -1 },
    { schema: 'public', vector_type: 'vector', dimensions: 4001 }
  ])('rejects unsupported storage without creating an index', async (value) => {
    table = value;
    await expect(ensurePgDatasetIndex({ ...scope, ...callbacks })).rejects.toThrow(
      'vector or halfvec column'
    );
    expect(callbacks.onBuilding).not.toHaveBeenCalled();
  });

  it.each([false, true])('blocks conflicting DDL with an existing index=%s', async (exists) => {
    if (exists) {
      index = { ...validIndex };
      rows = 0;
    }
    locked = false;
    await expect(ensurePgDatasetIndex({ ...scope, ...callbacks })).rejects.toThrow('still running');
    expect(callbacks.onBuilding).not.toHaveBeenCalled();
    expect(callbacks.onRemoving).not.toHaveBeenCalled();
    expect(index).toEqual(exists ? validIndex : undefined);
    expect(mocks.query.mock.calls.some(([sql]) => /DROP INDEX|CREATE INDEX/.test(sql))).toBe(false);
    expect(mocks.end).toHaveBeenCalledOnce();
  });

  it.each(['connect', 'DDL', 'ownership'] as const)(
    'closes the session after a %s failure',
    async (phase) => {
      if (phase === 'connect') mocks.connect.mockRejectedValueOnce(new Error('connect failed'));
      if (phase === 'DDL') {
        ddl = async () => {
          throw new Error('out of memory');
        };
      }
      if (phase === 'ownership') {
        ddl = async () => {
          table!.dimensions = 8;
        };
      }
      const message = { connect: 'connect failed', DDL: 'out of memory', ownership: 'Refusing' };
      await expect(ensurePgDatasetIndex({ ...scope, ...callbacks })).rejects.toThrow(
        message[phase]
      );
      expect(mocks.end).toHaveBeenCalledOnce();
    }
  );

  it.each([undefined, { ...validIndex, valid: false }, { ...validIndex, ready: false }])(
    'does not declare success if the final index catalog state is invalid',
    async (built) => {
      const query = mocks.query.getMockImplementation()!;
      let reads = 0;
      mocks.query.mockImplementation(async (sql: string) => {
        if (sql.includes('JOIN pg_index')) return { rows: ++reads <= 2 || !built ? [] : [built] };
        return query(sql);
      });
      await expect(ensurePgDatasetIndex({ ...scope, ...callbacks })).rejects.toThrow(
        'not valid after build'
      );
    }
  );

  it('reports actual PG progress without overlapping polls, tolerates monitor errors and clears timers', async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    ddl = () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      });
    mocks.monitor.mockRejectedValueOnce(new Error('stats unavailable')).mockResolvedValue({
      rows: [
        {
          phase: 'loading tuples',
          blocks_done: '10',
          blocks_total: '20',
          tuples_done: '2',
          tuples_total: '0'
        }
      ]
    });
    const building = ensurePgDatasetIndex({ ...scope, ...callbacks });
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    await vi.advanceTimersByTimeAsync(5000);
    expect(mocks.warn).toHaveBeenCalledWith(
      'PG dataset index progress query failed',
      expect.anything()
    );
    await vi.advanceTimersByTimeAsync(5000);
    expect(callbacks.onProgress).toHaveBeenCalledWith({
      phase: 'loading tuples',
      blocksDone: 10,
      blocksTotal: 20,
      tuplesDone: 2,
      tuplesTotal: 0
    });
    let resolveProgress!: (value: unknown) => void;
    mocks.monitor.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveProgress = resolve;
        })
    );
    await vi.advanceTimersByTimeAsync(15000);
    expect(mocks.monitor).toHaveBeenCalledTimes(3);
    resolveProgress({ rows: [] });
    finish();
    await building;
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('removePgDatasetIndex', () => {
  it.each([
    { valid: true, ready: true },
    { valid: false, ready: false },
    { valid: false, ready: true }
  ])('removes an owned index regardless of row count and validity: %j', async (state) => {
    index = { ...validIndex, ...state };
    rows = 1_000_000;
    await removePgDatasetIndex(scope);
    expect(index).toBeUndefined();
    expect(mocks.query).toHaveBeenCalledWith(
      'SELECT pg_try_advisory_lock($1) AS locked',
      [41823001]
    );
    expect(mocks.query).toHaveBeenCalledWith(
      `DROP INDEX CONCURRENTLY IF EXISTS "public"."${getPgDatasetIndexName(scope.datasetId)}"`
    );
    expect(mocks.query.mock.calls.some(([sql]) => /count\(\*\)|CREATE INDEX/.test(sql))).toBe(
      false
    );
    expect(mocks.memory).not.toHaveBeenCalled();
    expect(mocks.end).toHaveBeenCalledOnce();
  });

  it('waits for the maintenance lock before checking absence, including repeated deletion', async () => {
    await removePgDatasetIndex(scope);
    await removePgDatasetIndex(scope);
    const queries = mocks.query.mock.calls.map(([sql]) => sql as string);
    expect(queries.indexOf('SELECT pg_try_advisory_lock($1) AS locked')).toBeLessThan(
      queries.findIndex((sql) => sql.includes('JOIN pg_index'))
    );
    expect(queries.some((sql) => sql.includes('DROP INDEX'))).toBe(false);
    expect(mocks.end).toHaveBeenCalledTimes(2);
  });

  it('refuses an index belonging to another dataset', async () => {
    index = { ...validIndex, predicate: "dataset_id='other'" };
    await expect(removePgDatasetIndex(scope)).rejects.toThrow('Refusing');
    expect(mocks.query.mock.calls.some(([sql]) => sql.includes('DROP INDEX'))).toBe(false);
    expect(index).toBeDefined();
  });

  it('propagates DROP errors and allows a later retry to verify removal', async () => {
    index = { ...validIndex };
    const query = mocks.query.getMockImplementation()!;
    let failed = false;
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes('DROP INDEX') && !failed) {
        failed = true;
        throw new Error('PG connection lost');
      }
      return query(sql);
    });
    await expect(removePgDatasetIndex(scope)).rejects.toThrow('PG connection lost');
    expect(index).toBeDefined();
    await removePgDatasetIndex(scope);
    expect(index).toBeUndefined();
    expect(mocks.end).toHaveBeenCalledTimes(2);
  });

  it('does not report success if the index is still present after DROP', async () => {
    index = { ...validIndex };
    const query = mocks.query.getMockImplementation()!;
    mocks.query.mockImplementation(async (sql: string) =>
      sql.includes('DROP INDEX') ? { rows: [] } : query(sql)
    );
    await expect(removePgDatasetIndex(scope)).rejects.toThrow('still exists');
  });

  it('allows removal checks without imposing index-build dimension requirements', async () => {
    table!.dimensions = 5000;
    await expect(removePgDatasetIndex(scope)).resolves.toBeUndefined();
    table = undefined;
    await expect(removePgDatasetIndex(scope)).resolves.toBeUndefined();
  });
});
