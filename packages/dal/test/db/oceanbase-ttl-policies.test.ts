import { CompiledQuery, sql, type Kysely } from 'kysely';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { coreOceanBaseTtlRegistry } from '@fastgpt/dal/db/oceanbase/ttl/registry';
import { runOceanBaseTtlCleanup } from '@fastgpt/dal/db/oceanbase/ttl/runner';
import {
  createOceanBaseTtlRegistry,
  validateOceanBaseTtlPolicies
} from '@fastgpt/dal/db/oceanbase/ttl/types';
import { coreMongoCollections, coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  assertOceanBasePlanNoFullTableScan,
  createOceanBaseTestHarness,
  type OceanBaseExplainPlanEntry
} from '@fastgpt/dal/testing';

const LIVE_OB_URI = process.env.FASTGPT_TEST_OCEANBASE_URI?.trim() ?? '';
const REQUIRE_OB = process.env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1';

const MS_PER_SECOND = 1_000;
const MS_PER_HOUR = 60 * 60 * MS_PER_SECOND;
const MS_PER_DAY = 24 * MS_PER_HOUR;

const DEADLINE_TABLES_WITH_GRACE = new Set(['system_timer_locks', 'tmp_datas', 'images']);

const toSnakeCase = (value: string): string =>
  value.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

const extractTableNameFromDdl = (ddl: string): string => {
  const match = /CREATE TABLE IF NOT EXISTS `([^`]+)`/i.exec(ddl);
  if (match === null || match[1] === undefined) {
    throw new Error(`Unable to extract table name from DDL:\n${ddl}`);
  }
  return match[1];
};

const buildDdlMap = (ddls: readonly string[]): Map<string, string> => {
  const map = new Map<string, string>();
  for (const ddl of ddls) {
    map.set(extractTableNameFromDdl(ddl), ddl);
  }
  return map;
};

const extractIndexedLeadingColumns = (ddl: string): Map<string, string[]> => {
  const indexColumns = new Map<string, string[]>();
  const keyRe = /(?:UNIQUE\s+)?KEY\s+`([^`]+)`\s*\(([^)]+)\)/gi;
  for (const match of ddl.matchAll(keyRe)) {
    const indexName = match[1];
    const columnList = match[2];
    if (indexName === undefined || columnList === undefined) {
      continue;
    }
    const cols = Array.from(columnList.matchAll(/`([^`]+)`/g), (colMatch) => colMatch[1] ?? '');
    indexColumns.set(indexName, cols);
  }
  return indexColumns;
};

const extractPlanScans = (plan: string): Array<{ table: string; index: string }> => {
  const scans: Array<{ table: string; index: string }> = [];
  const lineRe =
    /\|\s*\d+\s*\|[^|]*TABLE (?:RANGE SCAN|GET|FULL SCAN)\s*\|\s*([^|(]+?)(?:\(([^)]*)\))?\s*\|/gi;
  for (const match of plan.matchAll(lineRe)) {
    const table = (match[1] ?? '').trim();
    const rawMeta = (match[2] ?? '').trim();
    const index = rawMeta.length === 0 ? 'PRIMARY' : rawMeta.split(',')[0]!.trim();
    scans.push({ table, index });
  }
  return scans;
};

const createInMemoryLeaseRunner = () => {
  const keys: string[] = [];
  return {
    keys,
    leaseCache: {
      withLease: async <T>({
        key,
        fn
      }: {
        key: string;
        fn: (context: { signal: AbortSignal; assertValid: () => void }) => Promise<T>;
      }): Promise<T> => {
        keys.push(key);
        return fn({ signal: new AbortController().signal, assertValid: () => undefined });
      }
    }
  };
};

const captureExecutorQueries = async <T>(
  executor: Kysely<any>,
  run: () => Promise<T>
): Promise<{ result: T; queries: CompiledQuery[] }> => {
  const queries: CompiledQuery[] = [];
  const originalExecuteQuery = executor.executeQuery.bind(executor);
  executor.executeQuery = (async (compiledQuery: CompiledQuery) => {
    queries.push(compiledQuery);
    return originalExecuteQuery(compiledQuery);
  }) as Kysely<any>['executeQuery'];
  try {
    const result = await run();
    return { result, queries };
  } finally {
    executor.executeQuery = originalExecuteQuery;
  }
};

type SeedRowBuilder = (params: {
  id: string;
  timestamp: Date | null;
  tag: string;
}) => Record<string, unknown>;

type LivePolicyFixture = {
  policyId: string;
  table: string;
  datasource: 'main' | 'log';
  timeColumn: string;
  nullableTime: boolean;
  expectedTtlIndex: string;
  /** 返回刚好未达到物理删除阈值但已进入宽限期/即将到期的边界时间戳（相对 `serverNow`）。 */
  boundaryTimestamp: (serverNow: Date) => Date;
  /** 返回绝对过期时间戳（确保落在 `cutoff` 之前）。 */
  expiredTimestamp: (serverNow: Date) => Date;
  /** 返回远未过期的活跃时间戳。 */
  activeTimestamp: (serverNow: Date) => Date;
  buildRow: SeedRowBuilder;
};

const MAIN_LOG_FIXTURES: readonly LivePolicyFixture[] = [
  {
    policyId: 'core.buffer_tts',
    table: 'buffer_tts',
    datasource: 'main',
    timeColumn: 'create_time',
    nullableTime: true,
    expectedTtlIndex: 'fg_buffer_tts_create_time',
    boundaryTimestamp: (now) => new Date(now.getTime() - 24 * MS_PER_HOUR + 60_000),
    expiredTimestamp: (now) => new Date(now.getTime() - 25 * MS_PER_HOUR),
    activeTimestamp: (now) => new Date(now.getTime() - MS_PER_HOUR),
    buildRow: ({ id, timestamp, tag }) => ({
      _id: id,
      buffer_id: Buffer.from(`buf-${tag}`, 'utf8'),
      text: `text-${tag}`,
      buffer: Buffer.from('audio', 'utf8'),
      create_time: timestamp
    })
  },
  {
    policyId: 'core.system_timer_locks',
    table: 'system_timer_locks',
    datasource: 'main',
    timeColumn: 'expired_time',
    nullableTime: true,
    expectedTtlIndex: 'fg_timer_locks_expired_time',
    // graceMs = 5s: serverNow - 2s must be retained!
    boundaryTimestamp: (now) => new Date(now.getTime() - 2_000),
    expiredTimestamp: (now) => new Date(now.getTime() - 30_000),
    activeTimestamp: (now) => new Date(now.getTime() + 60_000),
    buildRow: ({ id, timestamp, tag }) => ({
      _id: id,
      timer_id: Buffer.from(`timer-${tag}`, 'utf8'),
      expired_time: timestamp,
      owner_token: Buffer.from(`owner-${tag}`, 'utf8')
    })
  },
  {
    policyId: 'core.system_count_limits',
    table: 'system_count_limits',
    datasource: 'main',
    timeColumn: 'create_time',
    nullableTime: true,
    expectedTtlIndex: 'fg_count_limits_create_time',
    boundaryTimestamp: (now) => new Date(now.getTime() - 30 * MS_PER_DAY + 60_000),
    expiredTimestamp: (now) => new Date(now.getTime() - 31 * MS_PER_DAY),
    activeTimestamp: (now) => new Date(now.getTime() - MS_PER_DAY),
    buildRow: ({ id, timestamp, tag }) => ({
      _id: id,
      type: Buffer.from('login', 'utf8'),
      key: Buffer.from(`limit-${tag}`, 'utf8'),
      count: 1,
      create_time: timestamp
    })
  },
  {
    policyId: 'core.s3_download_aliases',
    table: 's3_download_aliases',
    datasource: 'main',
    timeColumn: 'purge_at',
    nullableTime: false,
    expectedTtlIndex: 'fg_s3_da_purge_at',
    boundaryTimestamp: (now) => new Date(now.getTime() + 60_000),
    expiredTimestamp: (now) => new Date(now.getTime() - 60_000),
    activeTimestamp: (now) => new Date(now.getTime() + MS_PER_HOUR),
    buildRow: ({ id, timestamp, tag }) => ({
      _id: id,
      alias_id: `aid-${tag}`,
      alias_key: `akey-${tag}`,
      bucket_name: 'private',
      object_key: `obj/${tag}`,
      create_time: new Date(Date.now() - 10_000),
      update_time: new Date(Date.now() - 10_000),
      last_issued_at: new Date(Date.now() - 10_000),
      purge_at: timestamp
    })
  },
  {
    policyId: 'core.images',
    table: 'images',
    datasource: 'main',
    timeColumn: 'expired_time',
    nullableTime: true,
    expectedTtlIndex: 'fg_images_expired_time',
    // graceMs = 1h: serverNow - 30m must be physically retained!
    boundaryTimestamp: (now) => new Date(now.getTime() - 30 * 60_000),
    expiredTimestamp: (now) => new Date(now.getTime() - 2 * MS_PER_HOUR),
    activeTimestamp: (now) => new Date(now.getTime() + MS_PER_HOUR),
    buildRow: ({ id, timestamp, tag }) => ({
      _id: id,
      team_id: createEntityId(),
      related_id: Buffer.from(`rel-${tag}`, 'utf8'),
      create_time: new Date(Date.now() - 3 * MS_PER_HOUR),
      expired_time: timestamp,
      binary: Buffer.from('img', 'utf8'),
      metadata: JSON.stringify({ mime: 'image/png' })
    })
  },
  {
    policyId: 'core.model_status_probe_records',
    table: 'model_status_probe_records',
    datasource: 'main',
    timeColumn: 'request_ended_at',
    nullableTime: true,
    expectedTtlIndex: 'fg_model_probe_ended_at',
    boundaryTimestamp: (now) => new Date(now.getTime() - 30 * MS_PER_DAY + 60_000),
    expiredTimestamp: (now) => new Date(now.getTime() - 31 * MS_PER_DAY),
    activeTimestamp: (now) => new Date(now.getTime() - MS_PER_DAY),
    buildRow: ({ id, timestamp, tag }) => ({
      _id: id,
      model_id: `model-${tag}`,
      name: 'probe',
      model: 'gpt-4o-mini',
      provider: 'openai',
      type: 'llm',
      status: 'normal',
      latency_ms: 120,
      attempts: 1,
      started_at: timestamp,
      request_started_at: timestamp,
      request_ended_at: timestamp
    })
  },
  {
    policyId: 'core.s3_upload_sessions',
    table: 's3_upload_sessions',
    datasource: 'main',
    timeColumn: 'expires_at',
    nullableTime: false,
    expectedTtlIndex: 'fg_s3_us_expires_at',
    boundaryTimestamp: (now) => new Date(now.getTime() + 60_000),
    expiredTimestamp: (now) => new Date(now.getTime() - 60_000),
    activeTimestamp: (now) => new Date(now.getTime() + MS_PER_HOUR),
    buildRow: ({ id, timestamp, tag }) => ({
      _id: id,
      token_hash: `th-${tag}`,
      bucket_name: 'private',
      object_key: `upload/${tag}`,
      max_size: 1024,
      upload_policy: JSON.stringify({ allow: true }),
      create_time: new Date(Date.now() - 10_000),
      expires_at: timestamp
    })
  },
  {
    policyId: 'core.tmp_datas',
    table: 'tmp_datas',
    datasource: 'main',
    timeColumn: 'expire_at',
    nullableTime: true,
    expectedTtlIndex: 'fg_tmp_datas_expire_at',
    // graceMs = 5s: serverNow - 2s must be retained!
    boundaryTimestamp: (now) => new Date(now.getTime() - 2_000),
    expiredTimestamp: (now) => new Date(now.getTime() - 30_000),
    activeTimestamp: (now) => new Date(now.getTime() + 60_000),
    buildRow: ({ id, timestamp, tag }) => ({
      _id: id,
      data_id: Buffer.from(`tmp-${tag}`, 'utf8'),
      data: JSON.stringify({ tag }),
      expire_at: timestamp
    })
  },
  {
    policyId: 'core.usage_items',
    table: 'usage_items',
    datasource: 'main',
    timeColumn: 'time',
    nullableTime: true,
    expectedTtlIndex: 'fg_usage_items_time_id',
    boundaryTimestamp: (now) => new Date(now.getTime() - 360 * MS_PER_DAY + 60_000),
    expiredTimestamp: (now) => new Date(now.getTime() - 361 * MS_PER_DAY),
    activeTimestamp: (now) => new Date(now.getTime() - MS_PER_DAY),
    buildRow: ({ id, timestamp, tag }) => ({
      _id: id,
      team_id: createEntityId(),
      usage_id: createEntityId(),
      name: `item-${tag}`,
      amount: 1,
      time: timestamp
    })
  },
  {
    policyId: 'core.usages',
    table: 'usages',
    datasource: 'main',
    timeColumn: 'time',
    nullableTime: false,
    expectedTtlIndex: 'fg_usages_time_id',
    boundaryTimestamp: (now) => new Date(now.getTime() - 360 * MS_PER_DAY + 60_000),
    expiredTimestamp: (now) => new Date(now.getTime() - 361 * MS_PER_DAY),
    activeTimestamp: (now) => new Date(now.getTime() - MS_PER_DAY),
    buildRow: ({ id, timestamp, tag }) => ({
      _id: id,
      team_id: createEntityId(),
      tmb_id: createEntityId(),
      source: 'api',
      app_name: `app-${tag}`,
      total_points: 1,
      time: timestamp
    })
  },
  {
    policyId: 'core.usage_tasks',
    table: 'usage_tasks',
    datasource: 'main',
    timeColumn: 'expires_at',
    nullableTime: true,
    expectedTtlIndex: 'fg_usage_task_expiry',
    boundaryTimestamp: (now) => new Date(now.getTime() + 60_000),
    expiredTimestamp: (now) => new Date(now.getTime() - 60_000),
    activeTimestamp: (now) => new Date(now.getTime() + MS_PER_HOUR),
    buildRow: ({ id, timestamp, tag }) => ({
      _id: id,
      team_id: createEntityId(),
      created_at: new Date(Date.now() - MS_PER_HOUR),
      payload_hash: `hash-${tag}`,
      status: timestamp === null ? (tag.includes('blocked') ? 'blocked' : 'pending') : 'settled',
      expires_at: timestamp
    })
  },
  {
    policyId: 'core.llm_request_records',
    table: 'llm_request_records',
    datasource: 'log',
    timeColumn: 'expired_time',
    nullableTime: true,
    expectedTtlIndex: 'fg_llm_req_expired_time',
    boundaryTimestamp: (now) => new Date(now.getTime() + 60_000),
    expiredTimestamp: (now) => new Date(now.getTime() - 60_000),
    activeTimestamp: (now) => new Date(now.getTime() + 48 * MS_PER_HOUR),
    buildRow: ({ id, timestamp, tag }) => ({
      _id: id,
      team_id: createEntityId(),
      request_id: Buffer.from(`req-${tag}`, 'utf8'),
      body: JSON.stringify({ prompt: tag }),
      response: JSON.stringify({ ok: true }),
      // Legacy row has created_at set while expired_time is NULL; new rows omit created_at.
      created_at: timestamp === null ? new Date(Date.now() - 10 * MS_PER_DAY) : null,
      expired_time: timestamp
    })
  },
  {
    policyId: 'core.ops_perf_buckets',
    table: 'ops_perf_buckets',
    datasource: 'log',
    timeColumn: 'expire_at',
    nullableTime: false,
    expectedTtlIndex: 'fg_ops_perf_bkt_expire',
    boundaryTimestamp: (now) => new Date(now.getTime() + 60_000),
    expiredTimestamp: (now) => new Date(now.getTime() - 60_000),
    activeTimestamp: (now) => new Date(now.getTime() + MS_PER_DAY),
    buildRow: ({ id, timestamp, tag }) => ({
      _id: id,
      schema_version: 1,
      domain: 'dataset_search',
      granularity: '1h',
      bucket_time: new Date(Date.now() - MS_PER_HOUR),
      expire_at: timestamp,
      dim_key: Buffer.from(`dim-${tag}`, 'utf8')
    })
  },
  {
    policyId: 'core.ops_perf_events',
    table: 'ops_perf_events',
    datasource: 'log',
    timeColumn: 'expire_at',
    nullableTime: false,
    expectedTtlIndex: 'fg_ops_perf_evt_expire',
    boundaryTimestamp: (now) => new Date(now.getTime() + 60_000),
    expiredTimestamp: (now) => new Date(now.getTime() - 60_000),
    activeTimestamp: (now) => new Date(now.getTime() + MS_PER_DAY),
    buildRow: ({ id, timestamp, tag }) => ({
      _id: id,
      schema_version: 1,
      domain: 'dataset_search',
      create_time: new Date(Date.now() - MS_PER_HOUR),
      expire_at: timestamp,
      reason: 'sample',
      status: 'ok',
      total_ms: 12.5,
      resource_ids: JSON.stringify([`res-${tag}`])
    })
  },
  {
    policyId: 'core.ops_events',
    table: 'ops_events',
    datasource: 'log',
    timeColumn: 'expire_at',
    nullableTime: false,
    expectedTtlIndex: 'fg_ops_evt_expire',
    boundaryTimestamp: (now) => new Date(now.getTime() + 60_000),
    expiredTimestamp: (now) => new Date(now.getTime() - 60_000),
    activeTimestamp: (now) => new Date(now.getTime() + MS_PER_DAY),
    buildRow: ({ id, timestamp, tag }) => ({
      _id: id,
      schema_version: 1,
      domain: 'sandbox',
      created_at: new Date(Date.now() - MS_PER_HOUR),
      expire_at: timestamp,
      level: 'error',
      operation: 'exec',
      category: 'timeout',
      message: `msg-${tag}`
    })
  }
];

describe('Core OceanBase TTL policies (WP 2.3b)', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDbRuntime();
  });

  it('matches every core Mongo TTL collection 1:1 with coreOceanBaseTtlRegistry and OB DDLs', () => {
    const corePolicies = coreOceanBaseTtlRegistry.snapshot();
    expect(() => validateOceanBaseTtlPolicies(corePolicies)).not.toThrow();

    const ddlByTable = buildDdlMap(coreOceanBaseDdls);
    const mongoTtlCollections = coreMongoCollections.flatMap((collection) => {
      const ttlIndexes = (collection.indexes ?? []).filter(
        (idx) => idx.options?.expireAfterSeconds !== undefined
      );
      return ttlIndexes.map((idx) => ({
        collection,
        index: idx
      }));
    });

    // Every core Mongo TTL collection must have an exact corresponding OB TTL policy.
    expect(corePolicies.length).toBe(mongoTtlCollections.length);
    expect(corePolicies.map((p) => p.table).sort()).toEqual(
      MAIN_LOG_FIXTURES.map((f) => f.table).sort()
    );
    expect(coreOceanBaseTtlRegistry.list({ datasource: 'main' })).toHaveLength(11);
    expect(coreOceanBaseTtlRegistry.list({ datasource: 'log' })).toHaveLength(4);

    for (const { collection, index } of mongoTtlCollections) {
      const policy = coreOceanBaseTtlRegistry.get(`core.${collection.name}`);
      expect(policy, `Missing OB TTL policy for ${collection.name}`).toBeDefined();
      const ttlKeys = Object.keys(index.key);
      expect(ttlKeys).toHaveLength(1);
      const expectedTimeColumn = toSnakeCase(ttlKeys[0]!);
      const expireAfterMs = (index.options?.expireAfterSeconds ?? 0) * MS_PER_SECOND;

      expect(policy?.table).toBe(collection.name);
      expect(policy?.datasource).toBe(collection.datasource);
      expect(policy?.timeColumn).toBe(expectedTimeColumn);

      if (expireAfterMs === 0 || DEADLINE_TABLES_WITH_GRACE.has(collection.name)) {
        expect(policy?.retention.mode, collection.name).toBe('deadline');
        if (policy?.retention.mode === 'deadline') {
          expect(policy.retention.graceMs ?? 0, collection.name).toBe(expireAfterMs);
        }
      } else {
        expect(policy?.retention.mode, collection.name).toBe('fixed_retention');
        if (policy?.retention.mode === 'fixed_retention') {
          expect(policy.retention.retentionMs, collection.name).toBe(expireAfterMs);
        }
      }

      const ddl = ddlByTable.get(collection.name);
      expect(ddl, `Missing OB DDL for ${collection.name}`).toBeDefined();
      const indexCols = extractIndexedLeadingColumns(ddl!);
      const hasLeadingTimeIndex = Array.from(indexCols.entries()).some(
        ([idxName, cols]) => idxName.startsWith('fg_') && cols[0] === expectedTimeColumn
      );
      expect(
        hasLeadingTimeIndex,
        `Table ${collection.name} lacks fg_* index leading with ${expectedTimeColumn}`
      ).toBe(true);

      for (const child of policy?.childTables ?? []) {
        const childDdl = ddlByTable.get(child.table);
        expect(childDdl, `Missing OB DDL for child table ${child.table}`).toBeDefined();
        const childIndexCols = extractIndexedLeadingColumns(childDdl!);
        const hasLeadingFkIndex = Array.from(childIndexCols.entries()).some(
          ([idxName, cols]) => idxName.startsWith('fg_') && cols[0] === child.foreignKeyColumn
        );
        expect(
          hasLeadingFkIndex,
          `Child table ${child.table} lacks fg_* index leading with ${child.foreignKeyColumn}`
        ).toBe(true);
      }
    }

    // workflow_checkpoints was replaced by active-only chat_checkpoints without TTL (#8875).
    const chatCheckpointCollection = coreMongoCollections.find(
      (col) => col.name === 'chat_checkpoints'
    );
    expect(chatCheckpointCollection).toBeDefined();
    expect(
      (chatCheckpointCollection?.indexes ?? []).some(
        (idx) => idx.options?.expireAfterSeconds !== undefined
      )
    ).toBe(false);
    expect(coreOceanBaseTtlRegistry.has('core.workflow_checkpoints')).toBe(false);
    expect(coreOceanBaseTtlRegistry.has('core.chat_checkpoints')).toBe(false);

    // llm_request_records uses per-row expired_time computed at write time (#8530), never double-subtracting retentionHours.
    expect(coreOceanBaseTtlRegistry.get('core.llm_request_records')).toMatchObject({
      table: 'llm_request_records',
      datasource: 'log',
      timeColumn: 'expired_time',
      retention: { mode: 'deadline' }
    });
    expect(coreOceanBaseTtlRegistry.get('core.ops_perf_events')?.childTables).toEqual([
      {
        table: 'ops_perf_event_resources',
        foreignKeyColumn: 'event_id',
        parentColumn: '_id'
      }
    ]);
  });

  it('verifies all 15 core TTL policies (11 main + 4 log + ER child) against live OceanBase/SeekDB with EXPLAIN', async () => {
    if (REQUIRE_OB && LIVE_OB_URI.length === 0) {
      throw new Error(
        'FASTGPT_TEST_REQUIRED_OCEANBASE=1 requires a non-empty FASTGPT_TEST_OCEANBASE_URI'
      );
    }
    if (LIVE_OB_URI.length === 0) {
      return;
    }

    const ddlByTable = buildDdlMap(coreOceanBaseDdls);
    const mainTables = MAIN_LOG_FIXTURES.filter((f) => f.datasource === 'main').map((f) => f.table);
    const logTables = [
      ...MAIN_LOG_FIXTURES.filter((f) => f.datasource === 'log').map((f) => f.table),
      'ops_perf_event_resources'
    ];
    const mainDdls = mainTables.map((t) => ddlByTable.get(t)!);
    const logDdls = logTables.map((t) => ddlByTable.get(t)!);

    const harness = await createOceanBaseTestHarness({
      uri: LIVE_OB_URI,
      tables: [...mainTables, ...logTables],
      ddls: mainDdls,
      logMode: 'separate'
    });

    try {
      for (const ddl of logDdls) {
        await sql.raw(ddl).execute(harness.logDb);
      }

      const dbFor = (datasource: 'main' | 'log') =>
        datasource === 'log' ? harness.logDb : harness.db;

      // Read authoritative DB UTC clock once as our test reference.
      const clockRes = await sql<{ now_utc: Date }>`SELECT UTC_TIMESTAMP(3) AS now_utc`.execute(
        harness.db
      );
      const serverNow = new Date(clockRes.rows[0]!.now_utc);

      // Seed every table with:
      // - 4 expired rows (3 sharing the exact same millisecond to force cursor tie-break across batchSize=2)
      // - 1 boundary row (inside grace/retention window -> must survive)
      // - 12 active noise rows (for realistic optimizer selectivity)
      // - 1 NULL time row for nullable tables (must survive; usage_tasks also gets a blocked NULL row)
      const expectedSurvivingIds = new Map<string, string[]>();
      const expiredParentEventIds: string[] = [];
      const activeParentEventId = createEntityId();

      for (const fixture of MAIN_LOG_FIXTURES) {
        const db = dbFor(fixture.datasource);
        const surviving: string[] = [];
        const expiredTs = fixture.expiredTimestamp(serverNow);
        const olderExpiredTs = new Date(expiredTs.getTime() - 60_000);
        const boundaryTs = fixture.boundaryTimestamp(serverNow);
        const activeBaseTs = fixture.activeTimestamp(serverNow);

        const rowsToInsert: Array<Record<string, unknown>> = [];

        // Expired rows: 1 older + 3 tied on the same millisecond (forces pass-2 OR cursor continuation with batchSize=2).
        const expiredSpecs = [
          { tag: `${fixture.table}-exp0`, ts: olderExpiredTs },
          { tag: `${fixture.table}-exp1`, ts: expiredTs },
          { tag: `${fixture.table}-exp2`, ts: expiredTs },
          { tag: `${fixture.table}-exp3`, ts: expiredTs }
        ];
        for (const spec of expiredSpecs) {
          const id = createEntityId();
          rowsToInsert.push(fixture.buildRow({ id, timestamp: spec.ts, tag: spec.tag }));
          if (fixture.table === 'ops_perf_events') {
            expiredParentEventIds.push(id);
          }
        }

        // Boundary row (must survive).
        const boundaryId = createEntityId();
        surviving.push(boundaryId);
        rowsToInsert.push(
          fixture.buildRow({
            id: boundaryId,
            timestamp: boundaryTs,
            tag: `${fixture.table}-boundary`
          })
        );

        // Active noise rows (must survive).
        for (let i = 0; i < 40; i += 1) {
          const noiseId =
            fixture.table === 'ops_perf_events' && i === 0 ? activeParentEventId : createEntityId();
          surviving.push(noiseId);
          const noiseTs = new Date(activeBaseTs.getTime() + i * 60_000);
          rowsToInsert.push(
            fixture.buildRow({
              id: noiseId,
              timestamp: noiseTs,
              tag: `${fixture.table}-act-${i}`
            })
          );
        }

        // NULL timestamp rows (must survive).
        if (fixture.nullableTime) {
          const nullId = createEntityId();
          surviving.push(nullId);
          rowsToInsert.push(
            fixture.buildRow({
              id: nullId,
              timestamp: null,
              tag: `${fixture.table}-null-pending`
            })
          );

          if (fixture.table === 'usage_tasks') {
            const blockedNullId = createEntityId();
            surviving.push(blockedNullId);
            rowsToInsert.push(
              fixture.buildRow({
                id: blockedNullId,
                timestamp: null,
                tag: `${fixture.table}-null-blocked`
              })
            );
          }
        }

        await db.insertInto(fixture.table).values(rowsToInsert).execute();
        expectedSurvivingIds.set(fixture.table, surviving.sort());
      }

      // Seed ops_perf_event_resources in a single batch:
      // - first expired parent gets 3 child rows (> batchSize=2, forcing multi-batch child cascade before parent delete)
      // - remaining expired parents get 1 child each
      // - active parent gets 2 child rows (must remain untouched)
      const childRowsToInsert: Array<Record<string, unknown>> = [];
      for (const [idx, parentId] of expiredParentEventIds.entries()) {
        const childCount = idx === 0 ? 3 : 1;
        for (let c = 0; c < childCount; c += 1) {
          childRowsToInsert.push({
            _id: createEntityId(),
            event_id: parentId,
            domain: 'dataset_search',
            create_time: new Date(serverNow.getTime() - MS_PER_HOUR),
            expire_at: new Date(serverNow.getTime() - 60_000),
            resource_id: Buffer.from(`exp-res-${idx}-${c}`, 'utf8')
          });
        }
      }
      const activeChildIds: string[] = [];
      for (let c = 0; c < 2; c += 1) {
        const childId = createEntityId();
        activeChildIds.push(childId);
        childRowsToInsert.push({
          _id: childId,
          event_id: activeParentEventId,
          domain: 'dataset_search',
          create_time: new Date(serverNow.getTime() - MS_PER_HOUR),
          expire_at: new Date(serverNow.getTime() + MS_PER_DAY),
          resource_id: Buffer.from(`act-res-${c}`, 'utf8')
        });
      }
      await harness.logDb
        .insertInto('ops_perf_event_resources')
        .values(childRowsToInsert)
        .execute();

      // Analyze all main + log tables before EXPLAIN.
      for (const table of mainTables) {
        await sql.raw(`ANALYZE TABLE \`${table}\``).execute(harness.db);
      }
      for (const table of logTables) {
        await sql.raw(`ANALYZE TABLE \`${table}\``).execute(harness.logDb);
      }

      // 1. Validate EXPLAIN for every policy's pass-1 SELECT, pass-2 OR cursor SELECT,
      //    non-child DELETE, and ops_perf_event_resources child probe/DELETE on pinned connections
      //    with NO_BACKSLASH_ESCAPES enabled and restored in finally!
      const explainDatasourceFixtures = async (datasource: 'main' | 'log') => {
        const db = dbFor(datasource);
        const fixtures = MAIN_LOG_FIXTURES.filter((f) => f.datasource === datasource);
        await db.connection().execute(async (conn) => {
          const modeRows = await sql<{ mode: string }>`SELECT @@SESSION.sql_mode AS mode`.execute(
            conn
          );
          const originalMode = modeRows.rows[0]!.mode;
          try {
            await sql
              .raw(`SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_BACKSLASH_ESCAPES')`)
              .execute(conn);

            for (const fixture of fixtures) {
              const policy = coreOceanBaseTtlRegistry.get(fixture.policyId)!;
              const expiredTs = fixture.expiredTimestamp(serverNow);
              const olderExpiredTs = new Date(expiredTs.getTime() - 60_000);
              const cutoff = (() => {
                if (policy.retention.mode === 'deadline') {
                  return new Date(serverNow.getTime() - (policy.retention.graceMs ?? 0));
                }
                if (policy.retention.mode === 'fixed_retention') {
                  return new Date(serverNow.getTime() - policy.retention.retentionMs);
                }
                throw new Error(`Unexpected dynamic retention mode for ${policy.id}`);
              })();
              const sampleIds = [createEntityId(), createEntityId()];

              const queriesToExplain: Array<{
                label: string;
                query: CompiledQuery;
                expectedTable: string;
                expectedIndexes: readonly string[];
              }> = [
                {
                  label: `${fixture.table}:pass1_select`,
                  query:
                    sql`SELECT ${sql.ref('_id')} AS \`_ttl_id\`, ${sql.ref(fixture.timeColumn)} AS \`_ttl_time\` FROM ${sql.table(fixture.table)} WHERE ${sql.ref(fixture.timeColumn)} <= ${cutoff} ORDER BY ${sql.ref(fixture.timeColumn)} ASC, ${sql.ref('_id')} ASC LIMIT 2`.compile(
                      conn
                    ),
                  expectedTable: fixture.table,
                  expectedIndexes: [fixture.expectedTtlIndex]
                },
                {
                  label: `${fixture.table}:pass2_cursor_select`,
                  query:
                    sql`SELECT ${sql.ref('_id')} AS \`_ttl_id\`, ${sql.ref(fixture.timeColumn)} AS \`_ttl_time\` FROM ${sql.table(fixture.table)} WHERE ${sql.ref(fixture.timeColumn)} >= ${olderExpiredTs} AND ${sql.ref(fixture.timeColumn)} <= ${cutoff} AND (${sql.ref(fixture.timeColumn)} > ${olderExpiredTs} OR ${sql.ref('_id')} > ${sampleIds[0]!}) ORDER BY ${sql.ref(fixture.timeColumn)} ASC, ${sql.ref('_id')} ASC LIMIT 2`.compile(
                      conn
                    ),
                  expectedTable: fixture.table,
                  expectedIndexes: [fixture.expectedTtlIndex]
                },
                {
                  label: `${fixture.table}:batch_delete`,
                  query:
                    sql`DELETE FROM ${sql.table(fixture.table)} WHERE ${sql.ref('_id')} IN (${sql.join(sampleIds)}) AND ${sql.ref(fixture.timeColumn)} <= ${cutoff}`.compile(
                      conn
                    ),
                  expectedTable: fixture.table,
                  expectedIndexes: ['PRIMARY']
                }
              ];

              if (fixture.table === 'ops_perf_events') {
                queriesToExplain.push(
                  {
                    label: 'ops_perf_event_resources:probe_exists',
                    query:
                      sql`SELECT 1 AS \`_ttl_exists\` FROM ${sql.table('ops_perf_event_resources')} WHERE ${sql.ref('event_id')} IN (${sql.join(expiredParentEventIds.slice(0, 2))}) LIMIT 1`.compile(
                        conn
                      ),
                    expectedTable: 'ops_perf_event_resources',
                    expectedIndexes: ['fg_ops_perf_evt_res_uq']
                  },
                  {
                    label: 'ops_perf_event_resources:child_delete',
                    query:
                      sql`DELETE FROM ${sql.table('ops_perf_event_resources')} WHERE ${sql.ref('event_id')} IN (${sql.join(expiredParentEventIds.slice(0, 2))}) LIMIT 2`.compile(
                        conn
                      ),
                    expectedTable: 'ops_perf_event_resources',
                    expectedIndexes: ['fg_ops_perf_evt_res_uq']
                  }
                );
              }

              for (const item of queriesToExplain) {
                const explainRes = await conn.executeQuery<Record<string, unknown>>(
                  CompiledQuery.raw(`EXPLAIN ${item.query.sql}`, [...item.query.parameters])
                );
                const plan = explainRes.rows
                  .map((row) => String(row['Query Plan'] ?? ''))
                  .join('\n');
                const entry: OceanBaseExplainPlanEntry = { sql: item.query.sql, plan };
                assertOceanBasePlanNoFullTableScan(entry);
                const scans = extractPlanScans(plan);
                expect(
                  scans.length,
                  `${item.label} must contain scan operator:\n${plan}`
                ).toBeGreaterThan(0);
                expect(
                  scans.some(
                    (scan) =>
                      scan.table === item.expectedTable && item.expectedIndexes.includes(scan.index)
                  ),
                  `${item.label} expected index ${item.expectedIndexes.join('|')} on ${item.expectedTable}, got ${JSON.stringify(scans)}\n${plan}`
                ).toBe(true);
              }
            }
          } finally {
            await sql`SET SESSION sql_mode = ${originalMode}`.execute(conn);
          }
        });
      };

      await explainDatasourceFixtures('main');
      await explainDatasourceFixtures('log');

      // 2. First pass capped at maxBatchesPerRun: 1 with batchSize: 2 verifies capping and separate main/log lease routing.
      const leasePass1 = createInMemoryLeaseRunner();
      const cappedReport = await runOceanBaseTtlCleanup({
        scope: 'core',
        policies: coreOceanBaseTtlRegistry,
        now: serverNow,
        defaults: { batchSize: 2, maxBatchesPerRun: 1 },
        leaseCache: leasePass1.leaseCache
      });

      expect(leasePass1.keys).toEqual(['ob-ttl-cleanup:core:main', 'ob-ttl-cleanup:core:log']);
      expect(cappedReport.logMode).toBe('separate');
      expect(cappedReport.datasources).toHaveLength(2);
      for (const ds of cappedReport.datasources) {
        for (const tbl of ds.tables) {
          expect(tbl.status, tbl.id).toBe('capped');
          expect(tbl.reachedBatchLimit, tbl.id).toBe(true);
          expect(tbl.batchesExecuted, tbl.id).toBe(1);
          expect(tbl.errorMessage, tbl.id).toBeUndefined();
        }
      }

      // 3. Capture real cleanup queries on pass 2+ to confirm both main and log pools complete cleanly.
      const leasePass2 = createInMemoryLeaseRunner();
      const { result: finalReport, queries: mainQueries } = await captureExecutorQueries(
        harness.db,
        async () =>
          runOceanBaseTtlCleanup({
            scope: 'core',
            policies: coreOceanBaseTtlRegistry,
            now: serverNow,
            defaults: { batchSize: 2, maxBatchesPerRun: 20 },
            leaseCache: leasePass2.leaseCache
          })
      );

      expect(leasePass2.keys).toEqual(['ob-ttl-cleanup:core:main', 'ob-ttl-cleanup:core:log']);
      for (const ds of finalReport.datasources) {
        for (const tbl of ds.tables) {
          expect(tbl.status, tbl.id).toBe('completed');
          expect(tbl.reachedBatchLimit, tbl.id).toBe(false);
          expect(tbl.errorMessage, tbl.id).toBeUndefined();
        }
      }
      // Verify main DB never touched log tables.
      for (const q of mainQueries) {
        expect(q.sql).not.toContain('llm_request_records');
        expect(q.sql).not.toContain('ops_perf_buckets');
        expect(q.sql).not.toContain('ops_perf_events');
        expect(q.sql).not.toContain('ops_events');
      }

      // 4. Verify exact surviving rows across ALL 15 parent tables + child table ops_perf_event_resources.
      for (const fixture of MAIN_LOG_FIXTURES) {
        const db = dbFor(fixture.datasource);
        const rows = await db.selectFrom(fixture.table).select('_id').execute();
        const actualIds = rows.map((r) => String(r._id)).sort();
        expect(actualIds, `Surviving rows mismatch for ${fixture.table}`).toEqual(
          expectedSurvivingIds.get(fixture.table)
        );
      }

      const remainingChildren = await harness.logDb
        .selectFrom('ops_perf_event_resources')
        .select('_id')
        .execute();
      expect(remainingChildren.map((r) => String(r._id)).sort()).toEqual(activeChildIds.sort());

      // 5. Empty registry short-circuits with zero Redis lease or DB calls.
      const emptyLease = createInMemoryLeaseRunner();
      const emptyReport = await runOceanBaseTtlCleanup({
        scope: 'core',
        policies: createOceanBaseTtlRegistry([]),
        leaseCache: emptyLease.leaseCache
      });
      expect(emptyReport.totalDeletedRows).toBe(0);
      expect(emptyLease.keys).toEqual([]);

      // 6. Mongo mode rejects OceanBase TTL cleanup cleanly with DbConfigurationError.
      await closeDbRuntime();
      configureDbRuntime({
        dialect: 'mongo',
        mainWriteUrl: 'mongodb://127.0.0.1:27017/fastgpt'
      });
      const mongoLease = createInMemoryLeaseRunner();
      await expect(
        runOceanBaseTtlCleanup({
          scope: 'core',
          policies: coreOceanBaseTtlRegistry,
          leaseCache: mongoLease.leaseCache
        })
      ).rejects.toBeInstanceOf(DbConfigurationError);
      expect(mongoLease.keys).toEqual([]);
    } finally {
      await harness.close();
    }
  }, 300_000);
});
