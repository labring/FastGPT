import { CompiledQuery, sql, type Kysely } from 'kysely';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import type { MongoCollectionDefinition } from '@fastgpt/dal/db/mongo/collection';
import { queryOceanBaseServerTime } from '@fastgpt/dal/db/oceanbase/base';
import { coreOceanBaseTtlRegistry } from '@fastgpt/dal/db/oceanbase/ttl/registry';
import { runOceanBaseTtlCleanup } from '@fastgpt/dal/db/oceanbase/ttl/runner';
import {
  createOceanBaseTtlRegistry,
  validateOceanBaseTtlPolicies
} from '@fastgpt/dal/db/oceanbase/ttl/types';
import { coreMongoCollections, coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import type { DbDatasource } from '@fastgpt/dal/db/types';
import {
  assertOceanBaseExplainEntries,
  createMockOceanBaseKysely,
  createOceanBaseTestHarness,
  withOceanBaseQueryInterceptor,
  type OceanBaseExplainPlanRule
} from '@fastgpt/dal/testing';
import { extractOceanBaseCreateTableNames } from '@fastgpt/dal/testing/schemaGuard';

const LIVE_OB_URI = process.env.FASTGPT_TEST_OCEANBASE_URI?.trim() ?? '';
const REQUIRE_OB = process.env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1';

const MS_PER_SECOND = 1_000;
const MS_PER_HOUR = 60 * 60 * MS_PER_SECOND;
const MS_PER_DAY = 24 * MS_PER_HOUR;

const DEADLINE_TABLES_WITH_GRACE = new Set(['system_timer_locks', 'tmp_datas', 'images']);

const toSnakeCase = (value: string): string =>
  value.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

const buildDdlMap = (ddls: readonly string[]): Map<string, string> => {
  const map = new Map<string, string>();
  for (const ddl of ddls) {
    const names = extractOceanBaseCreateTableNames(ddl);
    if (names.length !== 1 || names[0] === undefined) {
      throw new Error(`Expected exactly one table name in DDL, got ${JSON.stringify(names)}`);
    }
    map.set(names[0], ddl);
  }
  return map;
};

/** 合并集合静态 `indexes` 与当前配置下生效的 `resolveDynamicIndexes()`，与 `syncMongoCollectionIndexes` 保持一致。 */
const collectEffectiveMongoTtlEntries = <
  TCollection extends Pick<
    MongoCollectionDefinition<any>,
    'name' | 'datasource' | 'indexes' | 'resolveDynamicIndexes'
  >
>(
  collections: readonly TCollection[]
) =>
  collections.flatMap((collection) => {
    const effectiveIndexes = [
      ...(collection.indexes ?? []),
      ...(collection.resolveDynamicIndexes?.() ?? [])
    ];
    return effectiveIndexes
      .filter((idx) => idx.options?.expireAfterSeconds !== undefined)
      .map((index) => ({
        collection,
        index
      }));
  });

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

/** 拦截物理连接池的 `Kysely.getExecutor().executeQuery`（避免误拦截无效的 `db.executeQuery`）。 */
const capturePoolQueries = async <T>(
  db: Kysely<any>,
  run: () => Promise<T>
): Promise<{ result: T; queries: CompiledQuery[] }> => {
  const queries: CompiledQuery[] = [];
  const executor = db.getExecutor();
  const originalExecuteQuery = executor.executeQuery.bind(executor);
  const spy = vi.spyOn(executor, 'executeQuery').mockImplementation((compiledQuery, queryId) => {
    queries.push(compiledQuery);
    return originalExecuteQuery(compiledQuery, queryId);
  });
  try {
    const result = await run();
    return { result, queries };
  } finally {
    spy.mockRestore();
  }
};

/** 先确认两个物理池均真实收到各自目标表查询，再校验零跨库访问（杜绝空数组循环静默放行）。 */
const assertPoolIsolation = ({
  mainQueries,
  logQueries,
  mainTables,
  logTables
}: {
  mainQueries: readonly CompiledQuery[];
  logQueries: readonly CompiledQuery[];
  mainTables: readonly string[];
  logTables: readonly string[];
}): void => {
  for (const table of mainTables) {
    expect(
      mainQueries.some((q) => q.sql.includes(`\`${table}\``)),
      `Expected main pool to execute query on main table "${table}" (captured ${mainQueries.length} queries)`
    ).toBe(true);
  }
  for (const table of logTables) {
    expect(
      logQueries.some((q) => q.sql.includes(`\`${table}\``)),
      `Expected log pool to execute query on log table "${table}" (captured ${logQueries.length} queries)`
    ).toBe(true);
  }
  for (const q of mainQueries) {
    for (const table of logTables) {
      expect(q.sql, `Main pool must not touch log table "${table}"`).not.toContain(`\`${table}\``);
    }
  }
  for (const q of logQueries) {
    for (const table of mainTables) {
      expect(q.sql, `Log pool must not touch main table "${table}"`).not.toContain(`\`${table}\``);
    }
  }
};

const withNoBackslashEscapesConnection = async <T>(
  db: Kysely<any>,
  run: (conn: Kysely<any>) => Promise<T>
): Promise<T> =>
  db.connection().execute(async (conn) => {
    const modeRows = await sql<{ mode: string }>`SELECT @@SESSION.sql_mode AS mode`.execute(conn);
    const originalMode = modeRows.rows[0]?.mode ?? '';
    const hasNoBackslashEscapes = originalMode
      .split(',')
      .map((item) => item.trim())
      .includes('NO_BACKSLASH_ESCAPES');
    const strictMode = hasNoBackslashEscapes
      ? originalMode
      : originalMode.length > 0
        ? `${originalMode},NO_BACKSLASH_ESCAPES`
        : 'NO_BACKSLASH_ESCAPES';
    await sql`SET SESSION sql_mode = ${strictMode}`.execute(conn);
    try {
      return await run(conn);
    } finally {
      await sql`SET SESSION sql_mode = ${originalMode}`.execute(conn);
    }
  });

type CapturedTtlExplainRecord = {
  kind:
    | 'pass1_select'
    | 'pass2_cursor_select'
    | 'batch_delete'
    | 'parent_lock_select'
    | 'child_delete'
    | 'child_probe_exists'
    | 'parent_delete';
  table: string;
  query: CompiledQuery;
  plan: string;
  rowCount: number;
  rule: OceanBaseExplainPlanRule;
};

const classifyCapturedCoreTtlQuery = ({
  query,
  fixtureByTable
}: {
  query: CompiledQuery;
  fixtureByTable: ReadonlyMap<string, LivePolicyFixture>;
}): {
  kind: CapturedTtlExplainRecord['kind'];
  table: string;
  rule: OceanBaseExplainPlanRule;
} | null => {
  const sqlText = query.sql.trimStart();
  const lowered = sqlText.toLowerCase();
  if (lowered.includes('`ops_perf_event_resources`')) {
    if (lowered.startsWith('delete ')) {
      return {
        kind: 'child_delete',
        table: 'ops_perf_event_resources',
        rule: {
          label: 'ops_perf_event_resources:child_delete',
          sqlPrefix: 'delete',
          sqlIncludes: /limit\s+\?/i,
          scans: [{ table: 'ops_perf_event_resources', index: 'fg_ops_perf_evt_res_uq' }]
        }
      };
    }
    if (lowered.startsWith('select ') && lowered.includes('`_ttl_exists`')) {
      return {
        kind: 'child_probe_exists',
        table: 'ops_perf_event_resources',
        rule: {
          label: 'ops_perf_event_resources:child_probe_exists',
          sqlPrefix: 'select',
          sqlIncludes: /limit\s+1\b/i,
          scans: [{ table: 'ops_perf_event_resources', index: 'fg_ops_perf_evt_res_uq' }]
        }
      };
    }
    throw new Error(`Unexpected SQL on ops_perf_event_resources: ${sqlText}`);
  }

  for (const [table, fixture] of fixtureByTable) {
    if (!sqlText.includes(`\`${table}\``)) {
      continue;
    }
    if (lowered.startsWith('select ') && lowered.includes('`_ttl_id`')) {
      const isPass2 = lowered.includes(' or ');
      return {
        kind: isPass2 ? 'pass2_cursor_select' : 'pass1_select',
        table,
        rule: {
          label: `${table}:${isPass2 ? 'pass2_cursor_select' : 'pass1_select'}`,
          sqlPrefix: 'select',
          scans: [{ table, index: fixture.expectedTtlIndex }]
        }
      };
    }
    if (lowered.startsWith('select ') && lowered.includes('for update')) {
      return {
        kind: 'parent_lock_select',
        table,
        rule: {
          label: `${table}:parent_lock_select`,
          sqlPrefix: 'select',
          sqlIncludes: /for update/i,
          scans: [{ table, index: 'PRIMARY' }]
        }
      };
    }
    if (lowered.startsWith('delete ')) {
      const isCascadeParent = table === 'ops_perf_events';
      return {
        kind: isCascadeParent ? 'parent_delete' : 'batch_delete',
        table,
        rule: {
          label: `${table}:${isCascadeParent ? 'parent_delete' : 'batch_delete'}`,
          sqlPrefix: 'delete',
          ...(isCascadeParent ? { sqlExcludes: new RegExp(`\`${fixture.timeColumn}\``, 'i') } : {}),
          scans: [{ table, index: 'PRIMARY' }]
        }
      };
    }
  }
  return null;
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
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await closeDbRuntime();
  });

  it('includes active resolveDynamicIndexes TTL entries while keeping non-TTL dynamic indexes excluded', () => {
    const dynamicTtlCollection = {
      name: 'dynamic_ttl_items',
      datasource: 'main' as const,
      indexes: [],
      resolveDynamicIndexes: () => [
        {
          key: { expireAt: 1 as const },
          options: { name: 'fg_dyn_ttl_exp', expireAfterSeconds: 0 }
        }
      ]
    };
    const dynamicNonTtlCollection = {
      name: 'dynamic_non_ttl_items',
      datasource: 'main' as const,
      indexes: [],
      resolveDynamicIndexes: () => [{ key: { teamId: 1 as const, datasetId: 1 as const } }]
    };

    const entries = collectEffectiveMongoTtlEntries([
      dynamicTtlCollection,
      dynamicNonTtlCollection
    ]);
    expect(entries.map((entry) => entry.collection.name)).toEqual(['dynamic_ttl_items']);
    expect(entries[0]?.index.options?.expireAfterSeconds).toBe(0);

    // 实仓开启 DATASET_SYNONYM_ENABLED 后 dataset_datas 的动态同义词索引为非 TTL 索引，不应误计入 TTL 清单。
    vi.stubEnv('DATASET_SYNONYM_ENABLED', 'true');
    const datasetDataCol = coreMongoCollections.find((col) => col.name === 'dataset_datas');
    expect(datasetDataCol).toBeDefined();
    expect((datasetDataCol?.resolveDynamicIndexes?.() ?? []).length).toBeGreaterThan(0);
    expect(collectEffectiveMongoTtlEntries([datasetDataCol!])).toEqual([]);
  });

  it('matches every OB-covered core Mongo TTL collection 1:1 with coreOceanBaseTtlRegistry and OB DDLs', () => {
    const corePolicies = coreOceanBaseTtlRegistry.snapshot();
    expect(() => validateOceanBaseTtlPolicies(corePolicies)).not.toThrow();

    const ddlByTable = buildDdlMap(coreOceanBaseDdls);
    const allMongoTtlCollections = collectEffectiveMongoTtlEntries(coreMongoCollections);
    // 仅对已适配 OceanBase（存在 coreOceanBaseDdls）的集合强制 1:1 TTL 策略对齐；
    // 尚未适配 OB 的新增 Mongo-only 集合由 `db:ob:inspect --gaps` 追踪，且不得提前挂悬空 OB TTL 策略。
    const mongoTtlCollections = allMongoTtlCollections.filter(({ collection }) =>
      ddlByTable.has(collection.name)
    );
    const pendingMongoTtlCollections = allMongoTtlCollections.filter(
      ({ collection }) => !ddlByTable.has(collection.name)
    );
    for (const { collection } of pendingMongoTtlCollections) {
      expect(
        coreOceanBaseTtlRegistry.has(`core.${collection.name}`),
        `Unadapted Mongo-only collection "${collection.name}" must not register a dangling OceanBase TTL policy`
      ).toBe(false);
    }

    // Every OB-covered core Mongo TTL collection must have an exact corresponding OB TTL policy per datasource.
    expect(corePolicies.length).toBe(mongoTtlCollections.length);
    expect(corePolicies.map((p) => p.table).sort()).toEqual(
      MAIN_LOG_FIXTURES.map((f) => f.table).sort()
    );
    const expectedMainTables = mongoTtlCollections
      .filter(({ collection }) => collection.datasource === 'main')
      .map(({ collection }) => collection.name)
      .sort();
    const expectedLogTables = mongoTtlCollections
      .filter(({ collection }) => collection.datasource === 'log')
      .map(({ collection }) => collection.name)
      .sort();
    expect(
      coreOceanBaseTtlRegistry
        .list({ datasource: 'main' })
        .map((policy) => policy.table)
        .sort()
    ).toEqual(expectedMainTables);
    expect(
      coreOceanBaseTtlRegistry
        .list({ datasource: 'log' })
        .map((policy) => policy.table)
        .sort()
    ).toEqual(expectedLogTables);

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

  it('detects cross-pool routing leaks via physical executor capture and fails on misrouted log queries', async () => {
    const serverNow = new Date('2026-12-25T10:00:00.000Z');
    const policies = [
      coreOceanBaseTtlRegistry.get('core.images')!,
      coreOceanBaseTtlRegistry.get('core.llm_request_records')!
    ];
    const runWithResolver = async (routeLogToMain: boolean) => {
      const { db: mainDb } = createMockOceanBaseKysely((query) =>
        query.sql.includes('UTC_TIMESTAMP') ? { rows: [{ now_utc: serverNow }] } : { rows: [] }
      );
      const { db: logDb } = createMockOceanBaseKysely((query) =>
        query.sql.includes('UTC_TIMESTAMP') ? { rows: [{ now_utc: serverNow }] } : { rows: [] }
      );
      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt_main',
        logWriteUrl: 'mysql://root@127.0.0.1:2882/fastgpt_log',
        oceanBaseExecutorResolver: ({ datasource }) =>
          !routeLogToMain && datasource === 'log' ? logDb : mainDb
      });
      const lease = createInMemoryLeaseRunner();
      const capturedMain = await capturePoolQueries(mainDb, () =>
        capturePoolQueries(logDb, () =>
          runOceanBaseTtlCleanup({
            scope: 'core',
            policies,
            leaseCache: lease.leaseCache
          })
        )
      );
      return {
        mainQueries: capturedMain.queries,
        logQueries: capturedMain.result.queries
      };
    };

    // Normal separate routing: main receives 2 queries (UTC_TIMESTAMP + images), log receives 2.
    const normal = await runWithResolver(false);
    expect(normal.mainQueries).toHaveLength(2);
    expect(normal.logQueries).toHaveLength(2);
    assertPoolIsolation({
      mainQueries: normal.mainQueries,
      logQueries: normal.logQueries,
      mainTables: ['images'],
      logTables: ['llm_request_records']
    });

    await closeDbRuntime();

    // Negative counter-example: forcing log queries onto main yields 4 main queries and must throw.
    const misrouted = await runWithResolver(true);
    expect(misrouted.mainQueries).toHaveLength(4);
    expect(misrouted.logQueries).toHaveLength(0);
    expect(() =>
      assertPoolIsolation({
        mainQueries: misrouted.mainQueries,
        logQueries: misrouted.logQueries,
        mainTables: ['images'],
        logTables: ['llm_request_records']
      })
    ).toThrow(/llm_request_records/);
  });

  it('verifies core TTL policies and ER child against live OceanBase/SeekDB using captured real SQL EXPLAIN', async () => {
    if (REQUIRE_OB && LIVE_OB_URI.length === 0) {
      throw new Error(
        'FASTGPT_TEST_REQUIRED_OCEANBASE=1 requires a non-empty FASTGPT_TEST_OCEANBASE_URI'
      );
    }
    if (LIVE_OB_URI.length === 0) {
      return;
    }

    const ddlByTable = buildDdlMap(coreOceanBaseDdls);
    const fixtureByTable = new Map(MAIN_LOG_FIXTURES.map((fixture) => [fixture.table, fixture]));
    const mainTables = MAIN_LOG_FIXTURES.filter((f) => f.datasource === 'main').map((f) => f.table);
    const logParentTables = MAIN_LOG_FIXTURES.filter((f) => f.datasource === 'log').map(
      (f) => f.table
    );
    const logTables = [...logParentTables, 'ops_perf_event_resources'];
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

      // Read authoritative DB UTC clock once via shared base helper.
      const serverNow = await queryOceanBaseServerTime(harness.db);

      // Seed every table with:
      // - 6 expired rows (1 older + 5 tied on the exact same millisecond so pass 1 caps after 2 rows
      //   and pass 2 still executes a non-empty OR cursor continuation batch)
      // - 1 boundary row (inside grace/retention window -> must survive)
      // - 40 active noise rows (for realistic optimizer selectivity)
      // - 1 NULL time row for nullable tables (must survive; usage_tasks also gets a blocked NULL row)
      const expectedSurvivingIds = new Map<string, string[]>();
      const expiredParentEventIds: string[] = [];
      const activeParentEventIds: string[] = [];

      for (const fixture of MAIN_LOG_FIXTURES) {
        const db = dbFor(fixture.datasource);
        const surviving: string[] = [];
        const expiredTs = fixture.expiredTimestamp(serverNow);
        const olderExpiredTs = new Date(expiredTs.getTime() - 60_000);
        const boundaryTs = fixture.boundaryTimestamp(serverNow);
        const activeBaseTs = fixture.activeTimestamp(serverNow);

        const rowsToInsert: Array<Record<string, unknown>> = [];

        // Expired rows: exp0 is strictly older so it is always in the first batch with the lowest tied _id.
        const expiredSpecs = [
          { tag: `${fixture.table}-exp0`, ts: olderExpiredTs },
          { tag: `${fixture.table}-exp1`, ts: expiredTs },
          { tag: `${fixture.table}-exp2`, ts: expiredTs },
          { tag: `${fixture.table}-exp3`, ts: expiredTs },
          { tag: `${fixture.table}-exp4`, ts: expiredTs },
          { tag: `${fixture.table}-exp5`, ts: expiredTs }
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

        // 40 active noise rows (must survive).
        for (let i = 0; i < 40; i += 1) {
          const noiseId = createEntityId();
          if (fixture.table === 'ops_perf_events') {
            activeParentEventIds.push(noiseId);
          }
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

      // Seed ops_perf_event_resources:
      // - expired parent #0 gets 3 child rows (> batchSize=2, forcing multi-batch child cascade + non-empty probe)
      // - remaining expired parents get 1 child each
      // - noise rows spread across ALL 40 active parent rows (2 children each = 80 active children)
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
      for (const [parentIdx, activeParentId] of activeParentEventIds.entries()) {
        for (let c = 0; c < 2; c += 1) {
          const childId = createEntityId();
          activeChildIds.push(childId);
          childRowsToInsert.push({
            _id: childId,
            event_id: activeParentId,
            domain: 'dataset_search',
            create_time: new Date(serverNow.getTime() - MS_PER_HOUR),
            expire_at: new Date(serverNow.getTime() + MS_PER_DAY),
            resource_id: Buffer.from(`act-res-${parentIdx}-${c}`, 'utf8')
          });
        }
      }
      await harness.logDb
        .insertInto('ops_perf_event_resources')
        .values(childRowsToInsert)
        .execute();

      // Analyze all main + log tables (including ER child) before capturing real-SQL EXPLAIN.
      for (const table of mainTables) {
        await sql.raw(`ANALYZE TABLE \`${table}\``).execute(harness.db);
      }
      for (const table of logTables) {
        await sql.raw(`ANALYZE TABLE \`${table}\``).execute(harness.logDb);
      }

      const runtime = getDbRuntime('oceanbase');
      const capturedRecords: CapturedTtlExplainRecord[] = [];
      const txDatasources: DbDatasource[] = [];

      const runCapturedCleanup = async (maxBatchesPerRun: number) => {
        const lease = createInMemoryLeaseRunner();
        const originalGetTxRunner = runtime.getTransactionRunner.bind(runtime);
        const txSpy = vi.spyOn(runtime, 'getTransactionRunner').mockImplementation(() => {
          const runner = originalGetTxRunner();
          return (opts) => {
            txDatasources.push(opts.datasource ?? 'main');
            return runner(opts);
          };
        });
        try {
          const captured = await withNoBackslashEscapesConnection(harness.db, (mainExplainConn) =>
            withNoBackslashEscapesConnection(harness.logDb, (logExplainConn) =>
              capturePoolQueries(harness.db, () =>
                capturePoolQueries(harness.logDb, () =>
                  withOceanBaseQueryInterceptor({
                    runtime,
                    onQuery: async ({ query, execute }) => {
                      const classified = classifyCapturedCoreTtlQuery({ query, fixtureByTable });
                      let plan: string | undefined;
                      if (classified !== null) {
                        const explainConn = logTables.includes(classified.table)
                          ? logExplainConn
                          : mainExplainConn;
                        // Run EXPLAIN before executing the statement so target rows still exist in the DB.
                        const explainRes = await explainConn.executeQuery<Record<string, unknown>>(
                          CompiledQuery.raw(`EXPLAIN ${query.sql}`, [...query.parameters])
                        );
                        plan = explainRes.rows
                          .map((row) => String(row['Query Plan'] ?? ''))
                          .join('\n');
                      }
                      const res = await execute();
                      if (classified !== null && plan !== undefined) {
                        capturedRecords.push({
                          ...classified,
                          query,
                          plan,
                          rowCount: res.rows.length
                        });
                      }
                      return res;
                    },
                    run: () =>
                      runOceanBaseTtlCleanup({
                        scope: 'core',
                        policies: coreOceanBaseTtlRegistry,
                        now: serverNow,
                        defaults: { batchSize: 2, maxBatchesPerRun },
                        leaseCache: lease.leaseCache
                      })
                  })
                )
              )
            )
          );
          const { result: logCaptured, queries: mainQueries } = captured;
          const { result: report, queries: logQueries } = logCaptured;
          return { report, mainQueries, logQueries, leaseKeys: lease.keys };
        } finally {
          txSpy.mockRestore();
        }
      };

      // 1. Pass 1 capped at maxBatchesPerRun: 1 verifies capping, separate routing, and non-empty child probe.
      const pass1 = await runCapturedCleanup(1);
      expect(pass1.leaseKeys).toEqual(['ob-ttl-cleanup:core:main', 'ob-ttl-cleanup:core:log']);
      expect(pass1.report.logMode).toBe('separate');
      expect(pass1.report.datasources).toHaveLength(2);
      for (const ds of pass1.report.datasources) {
        for (const tbl of ds.tables) {
          expect(tbl.status, tbl.id).toBe('capped');
          expect(tbl.reachedBatchLimit, tbl.id).toBe(true);
          expect(tbl.batchesExecuted, tbl.id).toBe(1);
          expect(tbl.errorMessage, tbl.id).toBeUndefined();
        }
      }
      assertPoolIsolation({
        mainQueries: pass1.mainQueries,
        logQueries: pass1.logQueries,
        mainTables,
        logTables: logParentTables
      });

      // 2. Pass 2 completes cleanup (non-cascade tables still have 4 tied expired rows -> non-empty pass 2 cursor).
      const pass2 = await runCapturedCleanup(20);
      expect(pass2.leaseKeys).toEqual(['ob-ttl-cleanup:core:main', 'ob-ttl-cleanup:core:log']);
      for (const ds of pass2.report.datasources) {
        for (const tbl of ds.tables) {
          expect(tbl.status, tbl.id).toBe('completed');
          expect(tbl.reachedBatchLimit, tbl.id).toBe(false);
          expect(tbl.errorMessage, tbl.id).toBeUndefined();
        }
      }
      assertPoolIsolation({
        mainQueries: pass2.mainQueries,
        logQueries: pass2.logQueries,
        mainTables,
        logTables: logParentTables
      });
      // Only ops_perf_events (log datasource) uses child-table cascade transactions.
      expect(txDatasources.length).toBeGreaterThan(0);
      expect(txDatasources.every((ds) => ds === 'log')).toBe(true);

      // 3. Validate every captured real SQL query (normal + tx executors) through assertOceanBaseExplainEntries.
      expect(capturedRecords.length).toBeGreaterThan(0);
      await assertOceanBaseExplainEntries({
        label: 'core OceanBase TTL live queries',
        captured: capturedRecords.map((record) => record.query),
        explainQueries: async () =>
          capturedRecords.map((record) => ({ sql: record.query.sql, plan: record.plan })),
        rules: capturedRecords.map((record) => record.rule)
      });

      // 4. Verify every table executed non-empty pass1/pass2 cursor scans and actual delete/lock/probe statements.
      for (const fixture of MAIN_LOG_FIXTURES) {
        const records = capturedRecords.filter((record) => record.table === fixture.table);
        expect(
          records.some((r) => r.kind === 'pass1_select' && r.rowCount > 0),
          `${fixture.table} must capture non-empty pass1_select`
        ).toBe(true);
        expect(
          records.some((r) => r.kind === 'pass2_cursor_select' && r.rowCount > 0),
          `${fixture.table} must capture non-empty pass2_cursor_select`
        ).toBe(true);

        if (fixture.table === 'ops_perf_events') {
          expect(
            records.some((r) => r.kind === 'parent_lock_select'),
            'ops_perf_events must capture FOR UPDATE parent lock read'
          ).toBe(true);
          expect(
            records.some((r) => r.kind === 'parent_delete'),
            'ops_perf_events must capture parent DELETE by locked IDs'
          ).toBe(true);
          const childRecords = capturedRecords.filter(
            (r) => r.table === 'ops_perf_event_resources'
          );
          expect(
            childRecords.some((r) => r.kind === 'child_delete'),
            'ops_perf_event_resources must capture bounded child DELETE'
          ).toBe(true);
          expect(
            childRecords.some((r) => r.kind === 'child_probe_exists' && r.rowCount > 0),
            'ops_perf_event_resources must capture non-empty remaining-children probe'
          ).toBe(true);
        } else {
          expect(
            records.some((r) => r.kind === 'batch_delete'),
            `${fixture.table} must capture batch DELETE`
          ).toBe(true);
        }
      }

      // 5. Verify exact surviving rows across ALL parent tables + all 80 active ER child rows.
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

      // 6. Empty registry short-circuits with zero Redis lease or DB calls.
      const emptyLease = createInMemoryLeaseRunner();
      const emptyReport = await runOceanBaseTtlCleanup({
        scope: 'core',
        policies: createOceanBaseTtlRegistry([]),
        leaseCache: emptyLease.leaseCache
      });
      expect(emptyReport.totalDeletedRows).toBe(0);
      expect(emptyLease.keys).toEqual([]);

      // 7. Mongo mode rejects OceanBase TTL cleanup cleanly with DbConfigurationError.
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
