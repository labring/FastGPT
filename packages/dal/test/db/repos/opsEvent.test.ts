import { sql } from 'kysely';
import type { Model, PipelineStage } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_OPS_EVENT_KEYWORD_LENGTH,
  OPS_EVENT_RETENTION_DAYS,
  OpsEventTimeRangeValues
} from '@fastgpt/global/common/opsEvent/constants';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  GetAgentSandboxOpsDetailResponseSchema,
  GetAgentSandboxOpsEventsQuerySchema,
  GetAgentSandboxOpsEventsResponseSchema,
  GetAgentSandboxOpsOverviewResponseSchema
} from '@fastgpt/global/openapi/admin/ops/agentSandbox';
import * as entityIdModule from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError, DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { getOceanBaseExecutor } from '@fastgpt/dal/db/oceanbase/base';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  captureAndExplainMongoQuery,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  createOceanBaseExplainCapture,
  createOceanBaseTestHarness,
  getMongoServerTime,
  inspectMongoExplainResult,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { OpsEventRepoToken } from '@fastgpt/dal/db/repos/opsEvent/repo';
import {
  CreateOpsEventWriteSchema,
  OpsEventReadSchema,
  type CreateOpsEventWriteInput
} from '@fastgpt/dal/db/repos/opsEvent/repo.type';
import {
  OpsEventCollectionName,
  opsEventMongoCollection,
  type OpsEventMongoDoc
} from '../../../db/repos/opsEvent/mongo/schema';
import {
  OPS_EVENT_OCEANBASE_DDL,
  OpsEventTableName,
  type OpsEventsDatabase
} from '../../../db/repos/opsEvent/oceanbase/table';
import { getDbServerNow as getSharedDbServerNow } from './contractHelpers';

const createEntityId = () => entityIdModule.createEntityId();

const RETENTION_MS = OPS_EVENT_RETENTION_DAYS * 24 * 60 * 60 * 1000;

describe('OpsEventRepository schema metadata, contract schemas & Phase 1B dialect guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('declares ops_events log datasource, 7d TTL alignment, and exact 4 managed fg_ops_evt_* indexes', () => {
    expect(OpsEventCollectionName).toBe('ops_events');
    expect(OPS_EVENT_RETENTION_DAYS).toBe(7);
    expect(MAX_OPS_EVENT_KEYWORD_LENGTH).toBe(200);
    expect(OpsEventTimeRangeValues).toEqual(['1h', '24h', '7d']);

    expect(opsEventMongoCollection.datasource).toBe('log');
    expect(opsEventMongoCollection.schema.get('minimize')).toBe(false);
    expect(opsEventMongoCollection.schema.get('timestamps')).toBe(false);
    expect(opsEventMongoCollection.schema.get('versionKey')).toBe(false);

    const declaredIndexes = opsEventMongoCollection.indexes.map(({ key, options }) => ({
      key,
      name: options?.name,
      expireAfterSeconds: options?.expireAfterSeconds
    }));
    expect(declaredIndexes).toEqual([
      {
        key: { expireAt: 1 },
        name: 'fg_ops_evt_expire',
        expireAfterSeconds: 0
      },
      {
        key: { domain: 1, createdAt: -1, _id: -1 },
        name: 'fg_ops_evt_dom_ct_id',
        expireAfterSeconds: undefined
      },
      {
        key: { domain: 1, resourceId: 1, createdAt: -1, _id: -1 },
        name: 'fg_ops_evt_dom_res_ct_id',
        expireAfterSeconds: undefined
      },
      {
        key: { domain: 1, category: 1, createdAt: -1, _id: -1 },
        name: 'fg_ops_evt_dom_cat_ct_id',
        expireAfterSeconds: undefined
      }
    ]);
    for (const index of declaredIndexes) {
      expect(index.name).toMatch(/^fg_ops_evt_[a-z0-9_]+$/);
      expect(Buffer.byteLength(index.name ?? '', 'utf8')).toBeLessThanOrEqual(63);
    }
  });

  it('enforces strict write schema (detail & stages safety) and tolerant rolling-upgrade read schema', () => {
    const now = new Date('2026-12-01T00:00:00.000Z');
    const expireAt = new Date(now.getTime() + RETENTION_MS);

    const validWrite = {
      domain: 'sandbox' as const,
      level: 'error' as const,
      operation: 'provision' as const,
      category: 'pod_ready_timeout' as const,
      message: 'timeout'
    };

    // 写契约拒绝未知 domain、字符串日期、非法日期、空 message、非法 detail 数值与危险 stages 键
    const protoPollutedStages: unknown = JSON.parse('{"__proto__": 10}');
    for (const invalid of [
      { domain: 'unknown_domain' },
      { createdAt: now.toISOString() },
      { createdAt: new Date('invalid') },
      { message: '' },
      { detail: { phase: '' } },
      { detail: { durationMs: -1 } },
      { detail: { durationMs: Number.NaN } },
      { detail: { durationMs: Number.POSITIVE_INFINITY } },
      { detail: { upstreamStatus: -1 } },
      { detail: { upstreamStatus: 504.5 } },
      { detail: { stages: { 'bad.key': 10 } } },
      { detail: { stages: { $injected: 10 } } },
      { detail: { stages: protoPollutedStages } },
      { detail: { stages: { constructor: 10 } } },
      { detail: { stages: { prototype: 10 } } },
      { detail: { stages: { '': 10 } } },
      { detail: { stages: { ensure_volume: -1 } } },
      { detail: { stages: { ensure_volume: Number.NaN } } },
      { detail: { stages: { ensure_volume: Number.POSITIVE_INFINITY } } }
    ]) {
      expect(
        CreateOpsEventWriteSchema.safeParse({ ...validWrite, ...invalid }).success,
        `expected invalid write to fail: ${JSON.stringify(invalid)}`
      ).toBe(false);
    }

    // 读契约宽容滚动升级未知枚举值、缺失 schemaVersion、历史 null/脏数值及 detail 异常字段
    const parsedRead = OpsEventReadSchema.parse({
      _id: '68AD85A7463006C963799A10',
      schemaVersion: null,
      domain: 'sandbox',
      createdAt: now,
      expireAt,
      level: 'future_critical',
      operation: 'future_op',
      category: 'future_category',
      resourceType: null,
      resourceId: null,
      sourceType: 'future_source',
      sourceId: null,
      teamId: null,
      userId: null,
      message: null,
      traceId: null,
      detail: {
        phase: null,
        previousStatus: null,
        upstreamStatus: -1,
        upstreamCode: null,
        instanceId: null,
        claimName: null,
        durationMs: Number.NaN,
        stages: {
          ensure_volume: 120,
          bad_negative: -5,
          bad_nan: Number.NaN,
          bad_str: 'oops',
          $bad: 10,
          'bad.dot': 20,
          constructor: 30
        }
      }
    });

    expect(parsedRead).toEqual({
      _id: '68ad85a7463006c963799a10',
      schemaVersion: 1,
      domain: 'sandbox',
      createdAt: now,
      expireAt,
      level: 'unknown',
      operation: 'unknown',
      category: 'unknown',
      resourceType: undefined,
      resourceId: undefined,
      sourceType: undefined,
      sourceId: undefined,
      teamId: undefined,
      userId: undefined,
      message: '',
      traceId: undefined,
      detail: { stages: { ensure_volume: 120 } }
    });

    // detail 为 null 或非对象时安全归一为 {}
    const parsedNullDetail = OpsEventReadSchema.parse({
      _id: '68ad85a7463006c963799a10',
      domain: 'sandbox',
      createdAt: now,
      expireAt,
      level: 'error',
      operation: 'provision',
      category: 'unknown',
      message: 'null detail',
      detail: null
    });
    expect(parsedNullDetail.schemaVersion).toBe(1);
    expect(parsedNullDetail.detail).toEqual({});

    // 读契约严格拒绝非 Date 持久化时间与未知 domain
    expect(
      OpsEventReadSchema.safeParse({
        _id: '68ad85a7463006c963799a10',
        domain: 'sandbox',
        createdAt: now.toISOString(),
        expireAt,
        level: 'error',
        operation: 'provision',
        category: 'unknown',
        message: 'bad date'
      }).success
    ).toBe(false);

    expect(
      OpsEventReadSchema.safeParse({
        _id: '68ad85a7463006c963799a10',
        domain: 'unknown_domain',
        createdAt: now,
        expireAt,
        level: 'error',
        operation: 'provision',
        category: 'unknown',
        message: 'bad domain'
      }).success
    ).toBe(false);
  });

  it('validates AgentSandbox Ops OpenAPI schemas with 7d range (no 14d) and flat event item', () => {
    const defaultQuery = GetAgentSandboxOpsEventsQuerySchema.parse({});
    expect(defaultQuery).toMatchObject({
      range: '24h',
      pageNum: 1
    });
    for (const validRange of ['1h', '24h', '7d'] as const) {
      expect(GetAgentSandboxOpsEventsQuerySchema.parse({ range: validRange }).range).toBe(
        validRange
      );
    }
    expect(GetAgentSandboxOpsEventsQuerySchema.safeParse({ range: '14d' }).success).toBe(false);

    const overview = GetAgentSandboxOpsOverviewResponseSchema.parse({
      config: { enabled: true, runtime: 'kubernetes', currentImage: 'img:v1' },
      quota: { activeCount: 1, maxEditDebug: 100, maxPerTeam: 10, teamsAtLimitCount: 0 },
      statusCounts: {
        total: 1,
        running: 1,
        stopped: 0,
        archived: 0,
        transitional: 0,
        errorCount: 0
      },
      storage: { totalArchiveSizeBytes: 0, warmVolumeCount: 1 },
      outdatedImageCount: 0,
      topTeams: [],
      recentEvents24hCount: 3
    });
    expect(overview.recentEvents24hCount).toBe(3);

    const eventItem = {
      id: '68ad85a7463006c963799a10',
      createdAt: '2026-12-01T00:00:00.000Z',
      level: 'error' as const,
      operation: 'provision' as const,
      errorCategory: 'pod_ready_timeout' as const,
      message: 'Failed to create sandbox: KUBERNETES::POD_READY_TIMEOUT',
      sandboxId: 'app-0123456789abcdef',
      sourceName: null,
      sourceDeleted: false,
      teamName: null,
      userName: null
    };

    const eventsResponse = GetAgentSandboxOpsEventsResponseSchema.parse({
      total: 1,
      list: [eventItem],
      summaryByCategory: [{ category: 'pod_ready_timeout', count: 1 }]
    });
    expect(eventsResponse.summaryByCategory).toEqual([{ category: 'pod_ready_timeout', count: 1 }]);

    const detailWithoutInstance = GetAgentSandboxOpsDetailResponseSchema.parse({
      instance: null,
      probes: null,
      recentEvents: [eventItem]
    });
    expect(detailWithoutInstance.instance).toBeNull();
    expect(detailWithoutInstance.probes).toBeNull();
    expect(detailWithoutInstance.recentEvents).toHaveLength(1);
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

    const repo = injectRepo(OpsEventRepoToken);
    const now = new Date();
    const res = await repo.listRecentByResource({ domain: 'sandbox', resourceId: 'app-1' });
    expect(res).toEqual([]);
    expect(queries.some((query) => query.sql.includes('`ops_events`'))).toBe(true);

    const foreignMongoSession = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'log',
      nativeTx: { engine: 'mongo-mock' }
    }).session;
    await expect(
      repo.countRecent({ domain: 'sandbox', since: now, tx: foreignMongoSession })
    ).rejects.toThrow(/dialect mismatch/i);
    await expect(
      repo.findPage({
        domain: 'sandbox',
        since: now,
        offset: 0,
        pageSize: 20,
        tx: foreignMongoSession
      })
    ).rejects.toThrow(/dialect mismatch/i);
  });

  it('registers both mongo and oceanbase backends when OceanBase DDL config is supplied', () => {
    const backends = createContractBackends({
      mongoCollections: [opsEventMongoCollection],
      oceanBaseTables: [OpsEventTableName],
      oceanBaseDdls: [OPS_EVENT_OCEANBASE_DDL],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo', 'oceanbase']);
  });

  it('includes expire_at > UTC_TIMESTAMP(3) in every multi-partition findPage query including detail re-fetch and excludes events expired before re-fetch', async () => {
    const activeId = createEntityId();
    const expiredBeforeRefetchId = createEntityId();
    const now = new Date('2026-12-01T10:00:00.000Z');
    const expireAt = new Date('2026-12-08T10:00:00.000Z');
    const since = new Date('2026-12-01T00:00:00.000Z');

    const { db, queries } = createMockOceanBaseKysely(async (compiled) => {
      const isKeywordPartition = !compiled.sql.includes('NOT (');

      if (/count\(\*\)\s+as\s+`total`/i.test(compiled.sql)) {
        return { rows: [{ total: isKeywordPartition ? '2' : '0' }] };
      }

      if (/group\s+by\s+`category`/i.test(compiled.sql)) {
        return {
          rows: isKeywordPartition ? [{ category: 'pod_ready_timeout', count: '2' }] : []
        };
      }

      if (/select\s+`_id`,\s*`created_at`/i.test(compiled.sql)) {
        return {
          rows: isKeywordPartition
            ? [
                { _id: activeId, created_at: new Date(now.getTime() + 1_000) },
                { _id: expiredBeforeRefetchId, created_at: now }
              ]
            : []
        };
      }

      if (/select\s+`_id`,\s*`schema_version`/i.test(compiled.sql)) {
        const hasTtlFilter = /`expire_at`\s*>\s*UTC_TIMESTAMP\(3\)/i.test(compiled.sql);
        const makeRow = (id: string, createdAt: Date, message: string) => ({
          _id: id,
          schema_version: 1,
          domain: 'sandbox',
          created_at: createdAt,
          expire_at: expireAt,
          level: 'error',
          operation: 'provision',
          category: 'pod_ready_timeout',
          resource_type: 'sandbox',
          resource_id: 'app-refetch',
          source_type: null,
          source_id: null,
          team_id: 'team-1',
          user_id: null,
          message,
          trace_id: null,
          detail: JSON.stringify({})
        });
        // 仅当详情回查 SQL 包含 expire_at > UTC_TIMESTAMP(3) 时过滤掉回查前刚过期的行；撤回修复时该行会漏入 list。
        const allRows = [
          makeRow(activeId, new Date(now.getTime() + 1_000), 'active-row'),
          makeRow(expiredBeforeRefetchId, now, 'expired-between-key-and-detail')
        ];
        return {
          rows: hasTtlFilter ? allRows.slice(0, 1) : allRows
        };
      }

      return { rows: [] };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const repo = injectRepo(OpsEventRepoToken);
    const matchedUserIds = Array.from(
      { length: 2500 },
      (_, index) => `user-${String(index).padStart(4, '0')}`
    );

    const page = await repo.findPage({
      domain: 'sandbox',
      since,
      keyword: 'timeout',
      matchedUserIds,
      offset: 0,
      pageSize: 10
    });

    // 1 keyword + 5 userIds 分区 = 6 个分区：6 total + 6 category + 6 key fetch + 1 detail re-fetch = 19 条 SQL
    expect(queries).toHaveLength(19);
    for (const compiled of queries) {
      expect(compiled.sql).toMatch(/`expire_at`\s*>\s*UTC_TIMESTAMP\(3\)/i);
    }

    const detailQuery = queries.at(-1)!;
    expect(detailQuery.sql).toMatch(/select\s+`_id`,\s*`schema_version`/i);
    expect(detailQuery.sql).toMatch(/`_id`\s+in\s*\(/i);
    expect(detailQuery.parameters).toEqual([activeId, expiredBeforeRefetchId]);

    expect(page.total).toBe(2);
    expect(page.list.map((item) => item._id)).toEqual([activeId]);
    expect(page.list[0]?.message).toBe('active-row');
  });
});

describe('OpsEventRepository live contract (MongoDB + OceanBase)', () => {
  const backends = createContractBackends({
    mongoCollections: [opsEventMongoCollection],
    oceanBaseTables: [OpsEventTableName],
    oceanBaseDdls: [OPS_EVENT_OCEANBASE_DDL]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(OpsEventRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      const getMongoModel = () =>
        getDbRuntime('mongo').bindMongoModel<OpsEventMongoDoc, Model<OpsEventMongoDoc>>(
          opsEventMongoCollection
        );

      const getObLogDb = () =>
        getOceanBaseExecutor<OpsEventsDatabase>({
          runtime: getDbRuntime('oceanbase'),
          datasource: 'log'
        });

      const getDbServerNow = () =>
        getSharedDbServerNow({
          dialect: backend.dialect,
          mongoCollection: opsEventMongoCollection,
          getObDb: getObLogDb
        });

      const insertRawEvent = async (doc: {
        domain: string;
        createdAt: Date;
        expireAt: Date;
        level: string;
        operation: string;
        category: string;
        resourceId?: string;
        teamId?: string;
        userId?: string;
        message: string;
        detail?: Record<string, unknown>;
      }) => {
        await ctx.insertRawRow({
          table: OpsEventCollectionName,
          row:
            backend.dialect === 'mongo'
              ? { schemaVersion: 1, ...doc }
              : {
                  _id: createEntityId(),
                  schema_version: 1,
                  domain: doc.domain,
                  created_at: doc.createdAt,
                  expire_at: doc.expireAt,
                  level: doc.level,
                  operation: doc.operation,
                  category: doc.category,
                  resource_id: doc.resourceId ?? null,
                  team_id: doc.teamId ?? null,
                  user_id: doc.userId ?? null,
                  message: doc.message,
                  detail: doc.detail !== undefined ? JSON.stringify(doc.detail) : null
                }
        });
      };

      const seedSandbox = (
        overrides: Partial<Extract<CreateOpsEventWriteInput, { domain: 'sandbox' }>> & {
          message: string;
        }
      ) =>
        repo.create({
          data: {
            domain: 'sandbox',
            level: 'error',
            operation: 'provision',
            category: 'pod_ready_timeout',
            ...overrides
          }
        });

      it('creates minimal orphan/global and full sandbox events with schemaVersion 1 and default 7d expireAt', async () => {
        const createdMinimal = await seedSandbox({
          level: 'warn',
          operation: 'reconcile',
          category: 'orphan_reconciled',
          message: 'Reconciled orphan PVC'
        });
        expect(createdMinimal._id).toMatch(/^[a-f0-9]{24}$/);
        expect(createdMinimal.schemaVersion).toBe(1);
        expect(createdMinimal.domain).toBe('sandbox');
        expect(createdMinimal.createdAt).toBeInstanceOf(Date);
        expect(createdMinimal.expireAt.getTime() - createdMinimal.createdAt.getTime()).toBe(
          RETENTION_MS
        );
        expect(createdMinimal.resourceType).toBeUndefined();
        expect(createdMinimal.resourceId).toBeUndefined();
        expect(createdMinimal.teamId).toBeUndefined();
        expect(createdMinimal.sourceType).toBeUndefined();
        expect(createdMinimal.detail).toEqual({});

        // 空 stages 对象在落库边界自动剥离
        const createdEmptyStages = await seedSandbox({
          message: 'empty stages stripped',
          detail: { phase: 'claimed', stages: {} }
        });
        expect(createdEmptyStages.detail).toEqual({ phase: 'claimed' });

        const fullInput: CreateOpsEventWriteInput = {
          domain: 'sandbox',
          createdAt: new Date('2026-12-01T10:00:00.000Z'),
          expireAt: new Date('2026-12-08T10:00:00.000Z'),
          level: 'error',
          operation: 'provision',
          category: 'pod_ready_timeout',
          resourceType: 'sandbox',
          resourceId: 'app-a1b2c3d4',
          sourceType: ChatSourceTypeEnum.app,
          sourceId: '68ad85a7463006c963799a05',
          teamId: '68ad85a7463006c963799a01',
          userId: '68ad85a7463006c963799a02',
          message: 'Failed to create sandbox: pod ready timeout',
          traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
          detail: {
            phase: 'volumeAssigned',
            previousStatus: 'stopped',
            upstreamStatus: 504,
            upstreamCode: 'KUBERNETES::POD_READY_TIMEOUT',
            instanceId: 'sbx-inst-1',
            claimName: 'fastgpt-session-app-a1b2c3d4-0',
            durationMs: 120450,
            stages: { ensure_volume: 150, provider_ensure: 120300 }
          }
        };
        const createdFull = await repo.create({ data: fullInput });
        expect(createdFull).toMatchObject({
          ...fullInput,
          schemaVersion: 1
        });

        // 验证无长度上限的通用 message 列可无损写入并读取超过 64KB（TEXT 上限）的内容（含 ASCII 与多字节 CJK）。
        const dbNow = await getDbServerNow();
        const futureExpireAt = new Date(dbNow.getTime() + RETENTION_MS);
        const longAsciiMessage = 'A'.repeat(70_000);
        const longCjkMessage = '栈'.repeat(25_000);
        const createdLongAscii = await seedSandbox({
          createdAt: dbNow,
          expireAt: futureExpireAt,
          resourceId: 'res-mediumtext-ascii',
          message: longAsciiMessage
        });
        const createdLongCjk = await seedSandbox({
          createdAt: new Date(dbNow.getTime() + 1_000),
          expireAt: futureExpireAt,
          resourceId: 'res-mediumtext-cjk',
          message: longCjkMessage
        });
        expect(createdLongAscii.message).toBe(longAsciiMessage);
        expect(createdLongCjk.message).toBe(longCjkMessage);
        const readBackAscii = await repo.listRecentByResource({
          domain: 'sandbox',
          resourceId: 'res-mediumtext-ascii'
        });
        const readBackCjk = await repo.listRecentByResource({
          domain: 'sandbox',
          resourceId: 'res-mediumtext-cjk'
        });
        expect(readBackAscii[0]?.message).toBe(longAsciiMessage);
        expect(readBackCjk[0]?.message).toBe(longCjkMessage);
      });

      it('counts recent events with domain isolation, rolling-upgrade unknown enums, and secondaryPreferred read preference', async () => {
        const dbNow = await getDbServerNow();
        const since = new Date(dbNow.getTime() - 24 * 3600_000);
        const futureExpireAt = new Date(dbNow.getTime() + RETENTION_MS);

        await seedSandbox({
          createdAt: new Date(since.getTime() - 60_000),
          expireAt: futureExpireAt,
          category: 'volume_error',
          message: 'too old'
        });
        await seedSandbox({
          createdAt: new Date(dbNow.getTime() - 30_000),
          expireAt: futureExpireAt,
          message: 'timeout 1'
        });
        await seedSandbox({
          createdAt: new Date(dbNow.getTime() - 10_000),
          expireAt: futureExpireAt,
          level: 'warn',
          operation: 'admission',
          category: 'quota_exceeded',
          message: 'quota reached'
        });

        // 注入其他业务域文档，验证 countRecent 与 findPage 严格按 domain 物理隔离
        await insertRawEvent({
          domain: 'other_domain',
          createdAt: new Date(dbNow.getTime() - 5_000),
          expireAt: futureExpireAt,
          level: 'error',
          operation: 'run',
          category: 'pod_ready_timeout',
          resourceId: 'app-other-domain',
          message: 'other domain event'
        });

        // 模拟滚动升级期间写入的未知分类与级别，验证计数与分页分类聚合平滑折叠而非抛错
        await insertRawEvent({
          domain: 'sandbox',
          createdAt: new Date(dbNow.getTime() - 1_000),
          expireAt: futureExpireAt,
          level: 'future_level',
          operation: 'future_op',
          category: 'future_cat',
          message: 'future event',
          detail: {}
        });

        expect(await repo.countRecent({ domain: 'sandbox', since })).toBe(3);

        const pageWithUnknown = await repo.findPage({
          domain: 'sandbox',
          since,
          offset: 0,
          pageSize: 10
        });
        expect(pageWithUnknown.total).toBe(3);
        expect(pageWithUnknown.list[0]).toMatchObject({
          domain: 'sandbox',
          level: 'unknown',
          operation: 'unknown',
          category: 'unknown',
          message: 'future event',
          detail: {}
        });
        expect(pageWithUnknown.summaryByCategory).toEqual([
          { category: 'pod_ready_timeout', count: 1 },
          { category: 'quota_exceeded', count: 1 },
          { category: 'unknown', count: 1 }
        ]);

        if (backend.dialect === 'mongo') {
          const countSpy = vi.spyOn(getMongoModel(), 'countDocuments');
          await repo.countRecent({ domain: 'sandbox', since });
          expect(countSpy).toHaveBeenCalledWith(
            {
              domain: 'sandbox',
              createdAt: { $gte: since }
            },
            expect.objectContaining({ readPreference: 'secondaryPreferred' })
          );
          countSpy.mockRestore();
        }

        // MongoDB 依赖原生 expireAt TTL 索引异步清理；OceanBase 无原生 TTL 索引，在读路径内联排除未清理过期行
        if (backend.dialect === 'oceanbase') {
          const expiredCreatedAt = new Date(dbNow.getTime() - 5_000);
          const expiredAt = new Date(dbNow.getTime() - 1_500);
          await insertRawEvent({
            domain: 'sandbox',
            createdAt: expiredCreatedAt,
            expireAt: expiredAt,
            level: 'error',
            operation: 'provision',
            category: 'pod_ready_timeout',
            resourceId: 'app-expired-inline',
            message: 'expired event before purge'
          });
          await insertRawEvent({
            domain: 'sandbox',
            createdAt: new Date(dbNow.getTime() - 1_000),
            expireAt: futureExpireAt,
            level: 'error',
            operation: 'provision',
            category: 'pod_ready_timeout',
            resourceId: 'app-expired-inline',
            message: 'active event'
          });

          expect(await repo.countRecent({ domain: 'sandbox', since })).toBe(4);
          const pageWithExpired = await repo.findPage({
            domain: 'sandbox',
            since,
            resourceId: 'app-expired-inline',
            offset: 0,
            pageSize: 10
          });
          expect(pageWithExpired.total).toBe(1);
          expect(pageWithExpired.list.map((row) => row.message)).toEqual(['active event']);
          expect(pageWithExpired.summaryByCategory).toEqual([
            { category: 'pod_ready_timeout', count: 1 }
          ]);

          const recentByRes = await repo.listRecentByResource({
            domain: 'sandbox',
            resourceId: 'app-expired-inline',
            limit: 10
          });
          expect(recentByRes.map((row) => row.message)).toEqual(['active event']);
        }
      });

      it('paginates findPage with domain isolation, summaryByCategory excluding category, unknown parity, safe keyword matching, and same-ms stability', async () => {
        const dbNow = await getDbServerNow();
        const since = new Date(dbNow.getTime() - 3600_000);
        const futureExpireAt = new Date(dbNow.getTime() + RETENTION_MS);

        await seedSandbox({
          createdAt: new Date(dbNow.getTime() - 50_000),
          expireAt: futureExpireAt,
          resourceType: 'sandbox',
          resourceId: 'app-sbx-1',
          sourceId: 'src-alpha',
          teamId: 'team-1',
          userId: 'user-alpha',
          message: 'Pod timeout [ns-4gabgrbc] (pods=20/20)',
          detail: {
            upstreamCode: 'KUBERNETES::POD_READY_TIMEOUT',
            instanceId: 'inst-alpha',
            claimName: 'pvc-claim-alpha'
          }
        });
        await seedSandbox({
          createdAt: new Date(dbNow.getTime() - 40_000),
          expireAt: futureExpireAt,
          category: 'volume_error',
          resourceType: 'sandbox',
          resourceId: 'app-sbx-1',
          teamId: 'team-1',
          userId: 'user-beta',
          message: 'volume-manager failed [ns-4gabgrbc]'
        });
        await seedSandbox({
          createdAt: new Date(dbNow.getTime() - 30_000),
          expireAt: futureExpireAt,
          level: 'warn',
          operation: 'admission',
          category: 'quota_exceeded',
          resourceType: 'sandbox',
          resourceId: 'app-sbx-2',
          teamId: 'team-1',
          userId: 'user-gamma',
          message: 'Team quota reached'
        });
        await seedSandbox({
          createdAt: new Date(dbNow.getTime() - 20_000),
          expireAt: futureExpireAt,
          resourceType: 'sandbox',
          resourceId: 'app-sbx-other',
          teamId: 'team-2',
          userId: 'user-other',
          message: 'Other team timeout'
        });

        // 其他业务域同 teamId/resourceId/关键词事件不得串入 sandbox 域结果或分类计数
        await insertRawEvent({
          domain: 'other_domain',
          createdAt: new Date(dbNow.getTime() - 15_000),
          expireAt: futureExpireAt,
          level: 'error',
          operation: 'provision',
          category: 'pod_ready_timeout',
          resourceId: 'app-sbx-1',
          teamId: 'team-1',
          userId: 'user-alpha',
          message: 'Pod timeout [ns-4gabgrbc] (pods=20/20)'
        });

        // 选中 category = 'pod_ready_timeout' + teamId = 'team-1' + level = 'error' 时：
        // list/total 仅返回 pod_ready_timeout，但 summaryByCategory 保留 team-1 + level=error 下的全部错误分类计数
        const filtered = await repo.findPage({
          domain: 'sandbox',
          since,
          level: 'error',
          teamId: 'team-1',
          category: 'pod_ready_timeout',
          offset: 0,
          pageSize: 10
        });
        expect(filtered.total).toBe(1);
        expect(filtered.list).toHaveLength(1);
        expect(filtered.list[0]?.category).toBe('pod_ready_timeout');
        expect(filtered.summaryByCategory).toEqual([
          { category: 'pod_ready_timeout', count: 1 },
          { category: 'volume_error', count: 1 }
        ]);

        // 单分区超大 offset 溢出保护：覆盖 INT64 内安全上界与超 INT64 有限值 1e308。
        for (const overflowOffset of [Number.MAX_SAFE_INTEGER, 1e308]) {
          const overflowPage = await repo.findPage({
            domain: 'sandbox',
            since,
            level: 'error',
            teamId: 'team-1',
            category: 'pod_ready_timeout',
            offset: overflowOffset,
            pageSize: 10
          });
          expect(overflowPage, `offset=${overflowOffset}`).toEqual({
            total: 1,
            list: [],
            summaryByCategory: [
              { category: 'pod_ready_timeout', count: 1 },
              { category: 'volume_error', count: 1 }
            ]
          });
        }

        // 正则特殊字符转义 + 仅匹配 resourceId/sourceId/message 与 matchedUserIds（屏蔽 detail 内字段）
        for (const keyword of ['[ns-4gabgrbc] (pods=20/20)', 'src-alpha', 'app-sbx-1']) {
          const res = await repo.findPage({
            domain: 'sandbox',
            since,
            keyword,
            offset: 0,
            pageSize: 10
          });
          expect(res.total, `keyword=${keyword}`).toBeGreaterThanOrEqual(1);
        }
        for (const excluded of ['KUBERNETES::POD_READY_TIMEOUT', 'inst-alpha', 'pvc-claim-alpha']) {
          const res = await repo.findPage({
            domain: 'sandbox',
            since,
            keyword: excluded,
            offset: 0,
            pageSize: 10
          });
          expect(res.total, `excluded=${excluded}`).toBe(0);
        }
        const byMatchedUser = await repo.findPage({
          domain: 'sandbox',
          since,
          keyword: 'unmatched-username',
          matchedUserIds: ['user-alpha'],
          offset: 0,
          pageSize: 10
        });
        expect(byMatchedUser.total).toBe(1);
        expect(byMatchedUser.list[0]?.userId).toBe('user-alpha');

        // 字面量匹配 !、%、_ 与单反斜杠（排除双反斜杠干扰行），覆盖 message / resource_id / source_id 三列。
        // OceanBase 下额外在同一连接切换 NO_BACKSLASH_ESCAPES 验证列表、总数与分类统计均与默认模式/Mongo 一致。
        await seedSandbox({
          createdAt: new Date(dbNow.getTime() - 12_000),
          expireAt: futureExpireAt,
          operation: 'runtime',
          category: 'provider_5xx',
          resourceId: 'res-a\\b-literal',
          sourceId: 'src-a\\b-literal',
          message: 'literal bang! pct% under_ slash\\end'
        });
        await seedSandbox({
          createdAt: new Date(dbNow.getTime() - 11_500),
          expireAt: futureExpireAt,
          operation: 'runtime',
          category: 'volume_error',
          resourceId: 'res-a\\\\b-double-slash',
          sourceId: 'src-a\\\\b-double-slash',
          message: 'literal slash\\\\end'
        });
        await seedSandbox({
          createdAt: new Date(dbNow.getTime() - 11_000),
          expireAt: futureExpireAt,
          operation: 'runtime',
          category: 'provider_4xx',
          resourceId: 'res-like-decoy',
          message: 'literal bang pctX underY slashZ end'
        });
        const literalCases = [
          {
            keyword: 'bang!',
            expectedResourceIds: ['res-a\\b-literal'],
            expectedSummary: [{ category: 'provider_5xx', count: 1 }]
          },
          {
            keyword: 'pct%',
            expectedResourceIds: ['res-a\\b-literal'],
            expectedSummary: [{ category: 'provider_5xx', count: 1 }]
          },
          {
            keyword: 'under_',
            expectedResourceIds: ['res-a\\b-literal'],
            expectedSummary: [{ category: 'provider_5xx', count: 1 }]
          },
          {
            keyword: 'slash\\end',
            expectedResourceIds: ['res-a\\b-literal'],
            expectedSummary: [{ category: 'provider_5xx', count: 1 }]
          },
          {
            keyword: 'slash\\\\end',
            expectedResourceIds: ['res-a\\\\b-double-slash'],
            expectedSummary: [{ category: 'volume_error', count: 1 }]
          },
          {
            keyword: 'res-a\\b',
            expectedResourceIds: ['res-a\\b-literal'],
            expectedSummary: [{ category: 'provider_5xx', count: 1 }]
          },
          {
            keyword: 'src-a\\b',
            expectedResourceIds: ['res-a\\b-literal'],
            expectedSummary: [{ category: 'provider_5xx', count: 1 }]
          }
        ] as const;
        for (const literalCase of literalCases) {
          const res = await repo.findPage({
            domain: 'sandbox',
            since,
            keyword: literalCase.keyword,
            offset: 0,
            pageSize: 10
          });
          expect(res.total, `total keyword=${literalCase.keyword}`).toBe(
            literalCase.expectedResourceIds.length
          );
          expect(
            res.list.map((row) => row.resourceId),
            `list keyword=${literalCase.keyword}`
          ).toEqual(literalCase.expectedResourceIds);
          expect(res.summaryByCategory, `summary keyword=${literalCase.keyword}`).toEqual(
            literalCase.expectedSummary
          );
        }
        if (backend.dialect === 'oceanbase') {
          await runInTransaction(
            async (logTx) => {
              const txDb = getOceanBaseExecutor<OpsEventsDatabase>({
                runtime: getDbRuntime('oceanbase'),
                datasource: 'log',
                tx: logTx
              });
              const prevModeRes = await sql<{ mode: string }>`
                SELECT @@SESSION.sql_mode AS \`mode\`
              `.execute(txDb);
              const prevMode = prevModeRes.rows[0]?.mode ?? '';
              await sql`
                SET SESSION sql_mode = CONCAT_WS(',', NULLIF(@@SESSION.sql_mode, ''), 'NO_BACKSLASH_ESCAPES')
              `.execute(txDb);
              try {
                for (const literalCase of literalCases) {
                  const res = await repo.findPage({
                    domain: 'sandbox',
                    since,
                    keyword: literalCase.keyword,
                    offset: 0,
                    pageSize: 10,
                    tx: logTx
                  });
                  expect(
                    res.total,
                    `NO_BACKSLASH_ESCAPES total keyword=${literalCase.keyword}`
                  ).toBe(literalCase.expectedResourceIds.length);
                  expect(
                    res.list.map((row) => row.resourceId),
                    `NO_BACKSLASH_ESCAPES list keyword=${literalCase.keyword}`
                  ).toEqual(literalCase.expectedResourceIds);
                  expect(
                    res.summaryByCategory,
                    `NO_BACKSLASH_ESCAPES summary keyword=${literalCase.keyword}`
                  ).toEqual(literalCase.expectedSummary);
                }
              } finally {
                await sql`SET SESSION sql_mode = ${prevMode}`.execute(txDb);
              }
            },
            { dialect: 'oceanbase', datasource: 'log' }
          );
        }

        // 超长 keyword 自动截断至 200 字符，不抛错且精确匹配前缀
        const longPrefix = 'A'.repeat(MAX_OPS_EVENT_KEYWORD_LENGTH);
        await seedSandbox({
          createdAt: new Date(dbNow.getTime() - 10_000),
          expireAt: futureExpireAt,
          operation: 'runtime',
          category: 'provider_5xx',
          message: `${longPrefix}-tail-stored`
        });
        expect(
          (
            await repo.findPage({
              domain: 'sandbox',
              since,
              keyword: `${longPrefix}-different-suffix-beyond-200-chars`,
              offset: 0,
              pageSize: 10
            })
          ).total
        ).toBe(1);

        // 混合字面 unknown 与未来版本未知分类：聚合计数与 category='unknown' 筛选结果完全一致
        await seedSandbox({
          createdAt: new Date(dbNow.getTime() - 6_000),
          expireAt: futureExpireAt,
          operation: 'runtime',
          category: 'unknown',
          message: 'Literal unknown event',
          teamId: 'team-unknown-mix'
        });
        await insertRawEvent({
          domain: 'sandbox',
          createdAt: new Date(dbNow.getTime() - 5_000),
          expireAt: futureExpireAt,
          level: 'error',
          operation: 'runtime',
          category: 'future_unrecognized_category',
          message: 'Future category event',
          teamId: 'team-unknown-mix'
        });
        const unknownFiltered = await repo.findPage({
          domain: 'sandbox',
          since,
          teamId: 'team-unknown-mix',
          category: 'unknown',
          offset: 0,
          pageSize: 10
        });
        expect(unknownFiltered.summaryByCategory).toEqual([{ category: 'unknown', count: 2 }]);
        expect(unknownFiltered.total).toBe(2);
        expect(unknownFiltered.list).toHaveLength(2);
        expect(unknownFiltered.list.every((item) => item.category === 'unknown')).toBe(true);

        // 强制校验有界 since（拒绝 Invalid Date）
        await expect(
          repo.findPage({
            domain: 'sandbox',
            since: new Date('invalid'),
            offset: 0,
            pageSize: 10
          })
        ).rejects.toThrow();

        // 同毫秒多条事件严格按 _id 倒序跨页稳定分页（不丢不重）
        const sameMs = new Date(dbNow.getTime() + 5_000);
        for (let i = 0; i < 5; i += 1) {
          await seedSandbox({
            createdAt: sameMs,
            expireAt: futureExpireAt,
            operation: 'runtime',
            category: 'provider_transport',
            resourceId: 'same-ms-sbx',
            message: `same-ms-${i}`
          });
        }
        const pages = await Promise.all(
          [0, 2, 4].map((offset) =>
            repo.findPage({
              domain: 'sandbox',
              since: sameMs,
              resourceId: 'same-ms-sbx',
              offset,
              pageSize: 2
            })
          )
        );
        const allIds = pages.flatMap((p) => p.list.map((item) => item._id));
        expect(allIds).toHaveLength(5);
        expect(new Set(allIds).size).toBe(5);
        expect(allIds).toEqual([...allIds].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0)));

        // 事务内自动经 runReadPair 串行执行，不触发会话并发竞态
        const txPage = await runInTransaction(
          (tx) => repo.findPage({ domain: 'sandbox', since, offset: 0, pageSize: 10, tx }),
          { dialect: backend.dialect, datasource: 'log' }
        );
        expect(txPage.total).toBeGreaterThanOrEqual(5);
      });

      it('bounds >CHUNK_SIZE (2500) matchedUserIds with keyword intersection dedup, NULL nullable columns, summaryByCategory, and tie-break pagination', async () => {
        const dbNow = await getDbServerNow();
        const since = new Date(dbNow.getTime() - 3600_000);
        const futureExpireAt = new Date(dbNow.getTime() + RETENTION_MS);
        const chunkTeamId = 'team-chunked-2500';
        const matchedUserIds = Array.from(
          { length: 2500 },
          (_, i) => `sbx-bulk-user-${String(i).padStart(4, '0')}`
        );

        const tNewer = new Date(dbNow.getTime() + 20_000);
        const tTie = new Date(dbNow.getTime() + 10_000);
        const tOlder = new Date(dbNow.getTime() + 5_000);
        const tOldest = new Date(dbNow.getTime() + 1_000);

        const evKwOnly = await seedSandbox({
          createdAt: tNewer,
          expireAt: futureExpireAt,
          teamId: chunkTeamId,
          userId: 'outside-kw-user',
          category: 'pod_ready_timeout',
          message: 'chunk-needle-only'
        });
        // 同时命中 keyword 与 第 4 片 matchedUserIds[2498]，不得在 total / summaryByCategory / list 重复计数
        const evOverlap = await seedSandbox({
          createdAt: tTie,
          expireAt: futureExpireAt,
          teamId: chunkTeamId,
          userId: matchedUserIds[2498]!,
          category: 'volume_error',
          message: 'chunk-needle-overlap'
        });
        // resource_id / source_id 为 NULL 的第 0 片样本，验证 NOT(keywordMatchSql) 三值逻辑不会误丢行，并与 evOverlap 同毫秒按 _id 决胜
        const evChunk0NullCols = await seedSandbox({
          createdAt: tTie,
          expireAt: futureExpireAt,
          teamId: chunkTeamId,
          userId: matchedUserIds[0]!,
          category: 'volume_error',
          message: 'plain-chunk-0'
        });
        const evChunk2NullCols = await seedSandbox({
          createdAt: tOlder,
          expireAt: futureExpireAt,
          teamId: chunkTeamId,
          userId: matchedUserIds[1001]!,
          category: 'quota_exceeded',
          message: 'plain-chunk-2'
        });
        const evChunk4Only = await seedSandbox({
          createdAt: tOldest,
          expireAt: futureExpireAt,
          teamId: chunkTeamId,
          userId: matchedUserIds[2499]!,
          resourceId: 'res-chunk-4',
          category: 'quota_exceeded',
          message: 'plain-chunk-4'
        });
        // 干扰项：不命中 keyword 且不在 matchedUserIds 内
        await seedSandbox({
          createdAt: tNewer,
          expireAt: futureExpireAt,
          teamId: chunkTeamId,
          userId: 'unrelated-user',
          category: 'pod_ready_timeout',
          message: 'unrelated-message'
        });

        const tiePairOrdered =
          evOverlap._id > evChunk0NullCols._id
            ? [evOverlap._id, evChunk0NullCols._id]
            : [evChunk0NullCols._id, evOverlap._id];
        const expectedOrder = [
          evKwOnly._id,
          ...tiePairOrdered,
          evChunk2NullCols._id,
          evChunk4Only._id
        ];

        const page1 = await repo.findPage({
          domain: 'sandbox',
          since,
          teamId: chunkTeamId,
          keyword: 'chunk-needle',
          matchedUserIds,
          offset: 0,
          pageSize: 2
        });
        const page2 = await repo.findPage({
          domain: 'sandbox',
          since,
          teamId: chunkTeamId,
          keyword: 'chunk-needle',
          matchedUserIds,
          offset: 2,
          pageSize: 2
        });
        const page3 = await repo.findPage({
          domain: 'sandbox',
          since,
          teamId: chunkTeamId,
          keyword: 'chunk-needle',
          matchedUserIds,
          offset: 4,
          pageSize: 2
        });

        expect(page1.total).toBe(5);
        expect(page2.total).toBe(5);
        expect(page3.total).toBe(5);
        expect(page1.summaryByCategory).toEqual([
          { category: 'quota_exceeded', count: 2 },
          { category: 'volume_error', count: 2 },
          { category: 'pod_ready_timeout', count: 1 }
        ]);
        expect([...page1.list, ...page2.list, ...page3.list].map((item) => item._id)).toEqual(
          expectedOrder
        );

        // 附加 category 筛选且在活跃事务内串行执行：total 仅计 volume_error (2)，summaryByCategory 保留全部 3 类计数
        const txFiltered = await runInTransaction(
          (tx) =>
            repo.findPage({
              domain: 'sandbox',
              since,
              teamId: chunkTeamId,
              keyword: 'chunk-needle',
              matchedUserIds,
              category: 'volume_error',
              offset: 0,
              pageSize: 10,
              tx
            }),
          { dialect: backend.dialect, datasource: 'log' }
        );
        expect(txFiltered.total).toBe(2);
        expect(txFiltered.list.map((item) => item._id)).toEqual(tiePairOrdered);
        expect(txFiltered.summaryByCategory).toEqual([
          { category: 'quota_exceeded', count: 2 },
          { category: 'volume_error', count: 2 },
          { category: 'pod_ready_timeout', count: 1 }
        ]);
      });

      it('aligns Unicode 14 case-insensitive keyword search (İSTANBUL/istanbul, 300K), NO_BACKSLASH_ESCAPES specials, and NOT(...) nullable-column complement with Mongo', async () => {
        const dbNow = await getDbServerNow();
        const since = new Date(dbNow.getTime() - 3600_000);
        const futureExpireAt = new Date(dbNow.getTime() + RETENTION_MS);
        const foldTeamId = 'team-unicode14-fold';
        const bulkMatchedUserIds = Array.from(
          { length: 501 },
          (_, i) => `fold-bulk-user-${String(i).padStart(4, '0')}`
        );

        // resource_id / source_id 均保持 NULL，同时验证 Unicode 折叠一致性与 NOT(keywordMatchSql) 三值逻辑互补。
        const evIstanbul = await seedSandbox({
          createdAt: new Date(dbNow.getTime() - 30_000),
          expireAt: futureExpireAt,
          teamId: foldTeamId,
          userId: 'user-istanbul-upper',
          category: 'provider_5xx',
          message: 'city İSTANBUL temp 300K'
        });
        const evSpecial = await seedSandbox({
          createdAt: new Date(dbNow.getTime() - 20_000),
          expireAt: futureExpireAt,
          teamId: foldTeamId,
          userId: 'user-special-chars',
          category: 'volume_error',
          message: 'special a\\b%c_d!e'
        });
        const evPlainNullCols = await seedSandbox({
          createdAt: new Date(dbNow.getTime() - 10_000),
          expireAt: futureExpireAt,
          teamId: foldTeamId,
          userId: bulkMatchedUserIds[0]!,
          category: 'quota_exceeded',
          message: 'plain null cols event'
        });

        const runAssertions = async (tx?: Parameters<typeof repo.findPage>[0]['tx']) => {
          const exactUpper = await repo.findPage({
            domain: 'sandbox',
            since,
            teamId: foldTeamId,
            keyword: 'İSTANBUL',
            offset: 0,
            pageSize: 10,
            ...(tx !== undefined ? { tx } : {})
          });
          expect(exactUpper.total).toBe(1);
          expect(exactUpper.list.map((row) => row._id)).toEqual([evIstanbul._id]);

          const lowerAscii = await repo.findPage({
            domain: 'sandbox',
            since,
            teamId: foldTeamId,
            keyword: 'istanbul',
            offset: 0,
            pageSize: 10,
            ...(tx !== undefined ? { tx } : {})
          });
          expect(lowerAscii.total).toBe(0);
          expect(lowerAscii.list).toEqual([]);

          const specialMatch = await repo.findPage({
            domain: 'sandbox',
            since,
            teamId: foldTeamId,
            keyword: 'a\\b%c_d!e',
            offset: 0,
            pageSize: 10,
            ...(tx !== undefined ? { tx } : {})
          });
          expect(specialMatch.total).toBe(1);
          expect(specialMatch.list.map((row) => row._id)).toEqual([evSpecial._id]);

          const negatedWithUpper = await repo.findPage({
            domain: 'sandbox',
            since,
            teamId: foldTeamId,
            keyword: 'İSTANBUL',
            matchedUserIds: [...bulkMatchedUserIds, 'user-istanbul-upper'],
            offset: 0,
            pageSize: 10,
            ...(tx !== undefined ? { tx } : {})
          });
          expect(negatedWithUpper.total).toBe(2);
          expect(negatedWithUpper.list.map((row) => row._id)).toEqual([
            evPlainNullCols._id,
            evIstanbul._id
          ]);

          const negatedWithLower = await repo.findPage({
            domain: 'sandbox',
            since,
            teamId: foldTeamId,
            keyword: 'istanbul',
            matchedUserIds: bulkMatchedUserIds,
            offset: 0,
            pageSize: 10,
            ...(tx !== undefined ? { tx } : {})
          });
          expect(negatedWithLower.total).toBe(1);
          expect(negatedWithLower.list.map((row) => row._id)).toEqual([evPlainNullCols._id]);
        };

        await runAssertions();

        if (backend.dialect === 'oceanbase') {
          await runInTransaction(
            async (logTx) => {
              const txDb = getOceanBaseExecutor<OpsEventsDatabase>({
                runtime: getDbRuntime('oceanbase'),
                datasource: 'log',
                tx: logTx
              });
              const prevModeRes = await sql<{ mode: string }>`
                SELECT @@SESSION.sql_mode AS \`mode\`
              `.execute(txDb);
              const prevMode = prevModeRes.rows[0]?.mode ?? '';
              await sql`
                SET SESSION sql_mode = CONCAT_WS(',', NULLIF(@@SESSION.sql_mode, ''), 'NO_BACKSLASH_ESCAPES')
              `.execute(txDb);
              try {
                await runAssertions(logTx);
              } finally {
                await sql`SET SESSION sql_mode = ${prevMode}`.execute(txDb);
              }
            },
            { dialect: 'oceanbase', datasource: 'log' }
          );
        }
      });

      it('preserves NO-PAD userId semantics across chunked matchedUserIds and whitespace-only users without double counting', async () => {
        const dbNow = await getDbServerNow();
        const since = new Date(dbNow.getTime() - 10 * 60_000);
        const teamId = createEntityId();

        const createdU1 = await repo.create({
          data: {
            domain: 'sandbox',
            createdAt: new Date(dbNow.getTime() - 4000),
            level: 'error',
            operation: 'provision',
            category: 'pod_ready_timeout',
            teamId,
            userId: 'u1',
            message: 'np u1'
          }
        });
        const createdU1Space = await repo.create({
          data: {
            domain: 'sandbox',
            createdAt: new Date(dbNow.getTime() - 3000),
            level: 'error',
            operation: 'provision',
            category: 'pod_ready_timeout',
            teamId,
            userId: 'u1 ',
            message: 'np u1 space'
          }
        });
        const createdBlank = await repo.create({
          data: {
            domain: 'sandbox',
            createdAt: new Date(dbNow.getTime() - 2000),
            level: 'warn',
            operation: 'runtime',
            category: 'quota_exceeded',
            teamId,
            userId: ' ',
            message: 'np blank'
          }
        });
        const createdTab = await repo.create({
          data: {
            domain: 'sandbox',
            createdAt: new Date(dbNow.getTime() - 1000),
            level: 'warn',
            operation: 'runtime',
            category: 'volume_error',
            teamId,
            userId: '\t',
            message: 'np tab'
          }
        });

        // 1. 单块查询仅传 'u1' 时，不得误命中 'u1 '。
        const onlyU1 = await repo.findPage({
          domain: 'sandbox',
          since,
          teamId,
          matchedUserIds: ['u1'],
          offset: 0,
          pageSize: 10
        });
        expect(onlyU1.total).toBe(1);
        expect(onlyU1.list.map((item) => item._id)).toEqual([createdU1._id]);

        // 2. 跨 500 分片拆分 'u1'（chunk 0）与 'u1 '（chunk 1），total 与 summaryByCategory 不得重复计数。
        const matchedUserIds = [
          'u1',
          ' ',
          ...Array.from({ length: 500 }, (_, idx) => `ops-pad-dummy-${idx}`),
          'u1 ',
          '\t'
        ];
        const page = await repo.findPage({
          domain: 'sandbox',
          since,
          teamId,
          matchedUserIds,
          offset: 0,
          pageSize: 10
        });
        expect(page.total).toBe(4);
        expect(page.list.map((item) => item._id)).toEqual([
          createdTab._id,
          createdBlank._id,
          createdU1Space._id,
          createdU1._id
        ]);
        expect(page.summaryByCategory).toEqual([
          { category: 'pod_ready_timeout', count: 2 },
          { category: 'quota_exceeded', count: 1 },
          { category: 'volume_error', count: 1 }
        ]);

        // 3. OceanBase EXPLAIN 确认 CAST(user_id AS BINARY) IN (...) 仍走 fg_ops_evt_dom_ct_id 索引。
        if (backend.dialect === 'oceanbase') {
          const obDb = getOceanBaseExecutor<OpsEventsDatabase>({
            runtime: getDbRuntime('oceanbase'),
            datasource: 'log'
          });
          const noiseRows = Array.from({ length: 120 }, (_, idx) => ({
            _id: createEntityId(),
            schema_version: 1,
            domain: 'sandbox',
            created_at: new Date(dbNow.getTime() - 20 * 60_000 - idx * 1000),
            expire_at: new Date(dbNow.getTime() + RETENTION_MS),
            level: 'error',
            operation: 'provision',
            category: 'pod_ready_timeout',
            resource_type: null,
            resource_id: null,
            source_type: null,
            source_id: null,
            team_id: createEntityId(),
            user_id: `noise-user-${idx}`,
            message: `noise-${idx}`,
            trace_id: null,
            detail: '{}'
          }));
          await obDb.insertInto(OpsEventTableName).values(noiseRows).execute();
          await sql`ANALYZE TABLE \`ops_events\``.execute(obDb);

          const explainCapture = createOceanBaseExplainCapture<OpsEventsDatabase>({
            executor: obDb,
            repoToken: OpsEventRepoToken,
            datasource: 'log'
          });
          let userFilterRes: Awaited<ReturnType<typeof repo.findPage>> | undefined;
          const userFilterQueries = await explainCapture.captureNonTx(async () => {
            userFilterRes = await repo.findPage({
              domain: 'sandbox',
              since,
              matchedUserIds: ['u1', 'u1 '],
              offset: 0,
              pageSize: 10
            });
          });
          expect(userFilterRes?.total).toBeGreaterThan(0);
          const userFilterPlans = await explainCapture.explainQueries(userFilterQueries);
          expect(userFilterPlans).toHaveLength(3);
          for (const entry of userFilterPlans) {
            expect(entry.plan).not.toMatch(/TABLE FULL SCAN/i);
          }
          const countPlans = userFilterPlans.filter((entry) => {
            const lowerSql = entry.sql.toLowerCase();
            return lowerSql.includes('count(*)') && !lowerSql.includes('group by');
          });
          const listPlans = userFilterPlans.filter((entry) => {
            const lowerSql = entry.sql.toLowerCase();
            return lowerSql.includes('order by') && lowerSql.includes('limit');
          });
          const groupPlans = userFilterPlans.filter((entry) =>
            entry.sql.toLowerCase().includes('group by')
          );
          expect(countPlans).toHaveLength(1);
          expect(listPlans).toHaveLength(1);
          expect(groupPlans).toHaveLength(1);
          expect(countPlans[0]!.plan).toContain('fg_ops_evt_dom_ct_id');
          expect(listPlans[0]!.plan).toContain('fg_ops_evt_dom_ct_id');
          expect(groupPlans[0]!.plan).toMatch(/fg_ops_evt_dom_cat_ct_id|fg_ops_evt_dom_ct_id/);
        }
      });

      it('lists recent events by resourceId with domain isolation, createdAt DESC + _id DESC order, and default limit 20', async () => {
        const dbNow = await getDbServerNow();
        const futureExpireAt = new Date(dbNow.getTime() + RETENTION_MS);

        for (let i = 0; i < 25; i += 1) {
          await seedSandbox({
            createdAt: new Date(dbNow.getTime() - (25 - i) * 1_000),
            expireAt: futureExpireAt,
            resourceType: 'sandbox',
            resourceId: 'app-target',
            message: `event-${i}`
          });
        }
        await seedSandbox({
          createdAt: dbNow,
          expireAt: futureExpireAt,
          category: 'volume_error',
          resourceType: 'sandbox',
          resourceId: 'app-other',
          message: 'other'
        });
        // 同 resourceId 但不同 domain 的事件必须隔离
        await insertRawEvent({
          domain: 'other_domain',
          createdAt: new Date(dbNow.getTime() + 1_000),
          expireAt: futureExpireAt,
          level: 'error',
          operation: 'provision',
          category: 'pod_ready_timeout',
          resourceId: 'app-target',
          message: 'other-domain-target'
        });

        const defaultRecent = await repo.listRecentByResource({
          domain: 'sandbox',
          resourceId: 'app-target'
        });
        expect(defaultRecent).toHaveLength(20);
        expect(defaultRecent[0]?.message).toBe('event-24');
        expect(defaultRecent[19]?.message).toBe('event-5');

        const limitedRecent = await repo.listRecentByResource({
          domain: 'sandbox',
          resourceId: 'app-target',
          limit: 3
        });
        expect(limitedRecent.map((item) => item.message)).toEqual([
          'event-24',
          'event-23',
          'event-22'
        ]);

        expect(await repo.listRecentByResource({ domain: 'sandbox', resourceId: '   ' })).toEqual(
          []
        );
      });

      it('enforces NO-PAD and NO_BACKSLASH_ESCAPES exact matching for teamId and resourceId while keeping fg_ops_evt_dom_res_ct_id in EXPLAIN', async () => {
        const dbNow = await getDbServerNow();
        const since = new Date(dbNow.getTime() - 60_000);
        const exactTeam = 'team-np';
        const exactTeamSpace = 'team-np ';
        const exactTeamSlash = 'team\\np';
        const doubleTeamSlash = 'team\\\\np';
        const exactRes = 'res-np';
        const exactResSpace = 'res-np ';
        const exactResSlash = 'res\\np';
        const doubleResSlash = 'res\\\\np';

        const createdExact = await repo.create({
          data: {
            domain: 'sandbox',
            createdAt: new Date(dbNow.getTime() - 4_000),
            level: 'error',
            operation: 'provision',
            category: 'pod_ready_timeout',
            teamId: exactTeam,
            resourceId: exactRes,
            message: 'exact'
          }
        });
        await repo.create({
          data: {
            domain: 'sandbox',
            createdAt: new Date(dbNow.getTime() - 3_000),
            level: 'error',
            operation: 'provision',
            category: 'pod_ready_timeout',
            teamId: exactTeamSpace,
            resourceId: exactResSpace,
            message: 'trailing-space'
          }
        });
        const createdSlash = await repo.create({
          data: {
            domain: 'sandbox',
            createdAt: new Date(dbNow.getTime() - 2_000),
            level: 'error',
            operation: 'provision',
            category: 'pod_ready_timeout',
            teamId: exactTeamSlash,
            resourceId: exactResSlash,
            message: 'single-slash'
          }
        });
        await repo.create({
          data: {
            domain: 'sandbox',
            createdAt: new Date(dbNow.getTime() - 1_000),
            level: 'error',
            operation: 'provision',
            category: 'pod_ready_timeout',
            teamId: doubleTeamSlash,
            resourceId: doubleResSlash,
            message: 'double-slash'
          }
        });

        // 尾空格过滤与 MongoDB trim 后精确等值一致：命中 'team-np'/'res-np'，排除 'team-np '/'res-np '。
        for (const teamQuery of [exactTeam, exactTeamSpace]) {
          const teamPage = await repo.findPage({
            domain: 'sandbox',
            since,
            teamId: teamQuery,
            offset: 0,
            pageSize: 10
          });
          expect(teamPage.total).toBe(1);
          expect(teamPage.list.map((item) => item._id)).toEqual([createdExact._id]);
        }
        for (const resQuery of [exactRes, exactResSpace]) {
          const resPage = await repo.findPage({
            domain: 'sandbox',
            since,
            resourceId: resQuery,
            offset: 0,
            pageSize: 10
          });
          expect(resPage.total).toBe(1);
          expect(resPage.list.map((item) => item._id)).toEqual([createdExact._id]);
          const recent = await repo.listRecentByResource({
            domain: 'sandbox',
            resourceId: resQuery,
            limit: 10
          });
          expect(recent.map((item) => item._id)).toEqual([createdExact._id]);
        }

        const slashPage = await repo.findPage({
          domain: 'sandbox',
          since,
          teamId: exactTeamSlash,
          resourceId: exactResSlash,
          offset: 0,
          pageSize: 10
        });
        expect(slashPage.total).toBe(1);
        expect(slashPage.list.map((item) => item._id)).toEqual([createdSlash._id]);
        expect(
          (
            await repo.listRecentByResource({
              domain: 'sandbox',
              resourceId: exactResSlash,
              limit: 10
            })
          ).map((item) => item._id)
        ).toEqual([createdSlash._id]);

        if (backend.dialect === 'oceanbase') {
          const obDb = getOceanBaseExecutor<OpsEventsDatabase>({
            runtime: getDbRuntime('oceanbase'),
            datasource: 'log'
          });
          await runInTransaction(
            async (tx) => {
              const txDb = getOceanBaseExecutor<OpsEventsDatabase>({
                runtime: getDbRuntime('oceanbase'),
                datasource: 'log',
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
                const modePage = await repo.findPage({
                  domain: 'sandbox',
                  since,
                  teamId: exactTeamSlash,
                  resourceId: exactResSlash,
                  offset: 0,
                  pageSize: 10,
                  tx
                });
                expect(modePage.total).toBe(1);
                expect(modePage.list.map((item) => item._id)).toEqual([createdSlash._id]);

                const modeRecent = await repo.listRecentByResource({
                  domain: 'sandbox',
                  resourceId: exactResSlash,
                  limit: 10,
                  tx
                });
                expect(modeRecent.map((item) => item._id)).toEqual([createdSlash._id]);

                // 同会话直接新写含 " 与 \ 的文本和 JSON detail，验证零 ERROR 3140 与无翻倍 5C5C。
                const freshResId = 'res\\fresh\\1';
                const freshTeamId = 'team\\fresh\\1';
                const freshMessage = 'fresh "quote" \\ backslash';
                const freshDetail = {
                  phase: 'create "sandbox" \\ init',
                  upstreamCode: 'ERR\\"1'
                };
                const freshCreated = await repo.create({
                  data: {
                    domain: 'sandbox',
                    createdAt: dbNow,
                    level: 'error',
                    operation: 'provision',
                    category: 'pod_ready_timeout',
                    teamId: freshTeamId,
                    resourceId: freshResId,
                    message: freshMessage,
                    detail: freshDetail
                  },
                  tx
                });
                const freshByRes = await repo.listRecentByResource({
                  domain: 'sandbox',
                  resourceId: freshResId,
                  limit: 10,
                  tx
                });
                expect(freshByRes).toHaveLength(1);
                expect(freshByRes[0]?._id).toBe(freshCreated._id);
                expect(freshByRes[0]?.message).toBe(freshMessage);
                expect(freshByRes[0]?.detail).toEqual(freshDetail);
                const freshPage = await repo.findPage({
                  domain: 'sandbox',
                  since,
                  teamId: freshTeamId,
                  resourceId: freshResId,
                  offset: 0,
                  pageSize: 10,
                  tx
                });
                expect(freshPage.total).toBe(1);
                expect(freshPage.list[0]?._id).toBe(freshCreated._id);
                const rawHex = await sql<{ resHex: string }>`
                  SELECT HEX(\`resource_id\`) AS \`resHex\`
                  FROM \`ops_events\`
                  WHERE \`_id\` = ${freshCreated._id}
                `.execute(txDb);
                expect(rawHex.rows[0]?.resHex).toBe(
                  Buffer.from(freshResId, 'utf8').toString('hex').toUpperCase()
                );
              } finally {
                await sql`SET SESSION sql_mode = ${prevMode}`.execute(txDb);
              }
            },
            { dialect: 'oceanbase', datasource: 'log' }
          );

          await obDb
            .insertInto(OpsEventTableName)
            .values(
              Array.from({ length: 120 }, (_, idx) => ({
                _id: createEntityId(),
                schema_version: 1,
                domain: 'sandbox',
                created_at: new Date(dbNow.getTime() - (idx + 20) * 1_000),
                expire_at: new Date(dbNow.getTime() + RETENTION_MS),
                level: 'error',
                operation: 'provision',
                category: 'pod_ready_timeout',
                resource_type: 'sandbox',
                resource_id: `res-noise-${idx}`,
                source_type: null,
                source_id: null,
                team_id: `team-noise-${idx}`,
                user_id: null,
                message: `noise-${idx}`,
                trace_id: null,
                detail: '{}'
              }))
            )
            .execute();
          await sql`ANALYZE TABLE \`ops_events\``.execute(obDb);

          const explainCapture = createOceanBaseExplainCapture<OpsEventsDatabase>({
            executor: obDb,
            repoToken: OpsEventRepoToken,
            datasource: 'log'
          });
          let recentCount = 0;
          const countRecentQueries = await explainCapture.captureNonTx(async () => {
            recentCount = await repo.countRecent({ domain: 'sandbox', since });
          });
          expect(recentCount).toBeGreaterThan(0);
          const countRecentPlans = await explainCapture.explainQueries(countRecentQueries);
          expect(countRecentPlans).toHaveLength(1);
          expect(countRecentPlans[0]!.plan).toContain('fg_ops_evt_dom_ct_id');
          expect(countRecentPlans[0]!.plan).not.toMatch(/TABLE FULL SCAN/i);

          let recentItems: Awaited<ReturnType<typeof repo.listRecentByResource>> = [];
          const recentQueries = await explainCapture.captureNonTx(async () => {
            recentItems = await repo.listRecentByResource({
              domain: 'sandbox',
              resourceId: exactResSlash,
              limit: 10
            });
          });
          expect(recentItems.length).toBeGreaterThan(0);
          const recentPlans = await explainCapture.explainQueries(recentQueries);
          expect(recentPlans).toHaveLength(1);
          expect(recentPlans[0]!.plan).toContain('fg_ops_evt_dom_res_ct_id');
          expect(recentPlans[0]!.plan).not.toMatch(/TABLE FULL SCAN/i);

          let pageRes: Awaited<ReturnType<typeof repo.findPage>> | undefined;
          const pageQueries = await explainCapture.captureNonTx(async () => {
            pageRes = await repo.findPage({
              domain: 'sandbox',
              since,
              resourceId: exactResSlash,
              offset: 0,
              pageSize: 10
            });
          });
          expect(pageRes?.total).toBeGreaterThan(0);
          expect(pageRes?.summaryByCategory.length).toBeGreaterThan(0);
          const pagePlans = await explainCapture.explainQueries(pageQueries);
          expect(pagePlans).toHaveLength(3);
          for (const entry of pagePlans) {
            expect(entry.plan).toContain('fg_ops_evt_dom_res_ct_id');
            expect(entry.plan).not.toMatch(/TABLE FULL SCAN/i);
          }

          // 补齐 505 条命中行并触发 keyword + userIds 多分片 batchSize=500 翻批 keyset OR 分支 EXPLAIN。
          await obDb
            .insertInto(OpsEventTableName)
            .values(
              Array.from({ length: 505 }, (_, idx) => ({
                _id: createEntityId(),
                schema_version: 1,
                domain: 'sandbox',
                created_at: new Date(dbNow.getTime() - (idx + 200) * 1_000),
                expire_at: new Date(dbNow.getTime() + RETENTION_MS),
                level: 'error',
                operation: 'provision',
                category: 'pod_ready_timeout',
                resource_type: 'sandbox',
                resource_id: `res-bulk-${idx}`,
                source_type: null,
                source_id: null,
                team_id: `team-bulk-${idx}`,
                user_id: null,
                message: `bulk-cursor-${idx}`,
                trace_id: null,
                detail: '{}'
              }))
            )
            .execute();
          await sql`ANALYZE TABLE \`ops_events\``.execute(obDb);

          let multiChunkRes: Awaited<ReturnType<typeof repo.findPage>> | undefined;
          const multiChunkQueries = await explainCapture.captureNonTx(async () => {
            multiChunkRes = await repo.findPage({
              domain: 'sandbox',
              since: new Date(dbNow.getTime() - 1_000 * 1_000),
              keyword: 'bulk-cursor-',
              matchedUserIds: Array.from({ length: 501 }, (_, idx) => `u-extra-${idx}`),
              offset: 500,
              pageSize: 5
            });
          });
          expect(multiChunkRes?.total).toBe(505);
          expect(multiChunkRes?.list).toHaveLength(5);
          expect(multiChunkRes?.summaryByCategory.length).toBeGreaterThan(0);
          const multiChunkPlans = await explainCapture.explainQueries(multiChunkQueries);
          const countPlans = multiChunkPlans.filter(
            (item) =>
              item.sql.toLowerCase().includes('count(*)') &&
              !item.sql.toLowerCase().includes('group by')
          );
          const summaryPlans = multiChunkPlans.filter((item) =>
            item.sql.toLowerCase().includes('group by')
          );
          const idFetchPlans = multiChunkPlans.filter((item) =>
            item.sql.toLowerCase().includes('`_id` in (')
          );
          const cursorOrPlan = multiChunkPlans.find((item) => {
            const lowerSql = item.sql.toLowerCase();
            return (
              lowerSql.includes('order by') &&
              lowerSql.includes('limit') &&
              lowerSql.includes('`created_at` <') &&
              lowerSql.includes(' or ')
            );
          });
          expect(countPlans.length).toBeGreaterThan(0);
          expect(summaryPlans.length).toBeGreaterThan(0);
          expect(idFetchPlans.length).toBeGreaterThan(0);
          expect(
            cursorOrPlan,
            'missing multi-chunk keyset OR query in opsEvent.findPage'
          ).toBeDefined();
          expect(cursorOrPlan!.plan).toContain('fg_ops_evt_dom_ct_id');
          for (const idPlan of idFetchPlans) {
            expect(idPlan.plan).toMatch(/range_key\(\[ops_events\._id\]\)|TABLE GET/i);
          }
          for (const entry of multiChunkPlans) {
            expect(entry.plan).not.toMatch(/TABLE FULL SCAN/i);
          }
        }
      });

      if (backend.dialect === 'oceanbase') {
        it('keeps optional Type 2 queue methods undefined on OceanBase without altering sandbox contract', async () => {
          expect(repo.createQueueEvent).toBeUndefined();
          expect(repo.countRecentQueueEvents).toBeUndefined();
          expect(repo.findQueueEventsPage).toBeUndefined();
        });
      }

      it.skipIf(backend.dialect === 'oceanbase')(
        'supports optional queue event methods (createQueueEvent, countRecentQueueEvents, findQueueEventsPage) with rolling-upgrade unknown enums, unique conflict classification, foreign tx guard, and strict isolation from sandbox',
        async () => {
          const dbNow = await getDbServerNow();
          const since = new Date(dbNow.getTime() - 3600_000);
          const futureExpireAt = new Date(dbNow.getTime() + RETENTION_MS);

          await seedSandbox({
            createdAt: new Date(dbNow.getTime() - 20_000),
            expireAt: futureExpireAt,
            resourceId: 'collectionUpdate',
            message: 'sandbox event sharing resourceId must remain isolated'
          });

          const evTransient = await repo.createQueueEvent!({
            data: {
              domain: 'queue',
              createdAt: new Date(dbNow.getTime() - 10_000),
              expireAt: futureExpireAt,
              level: 'error',
              operation: 'job_failed',
              category: 'job_transient_failed',
              resourceType: 'queue',
              resourceId: 'collectionUpdate',
              sourceType: 'collection',
              sourceId: '68ad85a7463006c963799a05',
              teamId: '68ad85a7463006c963799a01',
              message: 'Collection update failed: mongo write timeout',
              traceId: 'trace-queue-001',
              detail: {
                jobId: 'collection-update-68ad85a7463006c963799a05',
                jobName: 'updateCollection',
                attemptsMade: 3,
                maxAttempts: 3,
                removeOnFail: true,
                durationMs: 420,
                targetSummary: 'collectionId=68ad85a7463006c963799a05'
              }
            }
          });
          expect(evTransient.domain).toBe('queue');
          expect(evTransient.detail).toEqual({
            jobId: 'collection-update-68ad85a7463006c963799a05',
            jobName: 'updateCollection',
            attemptsMade: 3,
            maxAttempts: 3,
            removeOnFail: true,
            durationMs: 420,
            targetSummary: 'collectionId=68ad85a7463006c963799a05'
          });

          await repo.createQueueEvent!({
            data: {
              domain: 'queue',
              createdAt: new Date(dbNow.getTime() - 5_000),
              expireAt: futureExpireAt,
              level: 'warn',
              operation: 'worker_closed',
              category: 'worker_disconnected',
              resourceType: 'queue',
              resourceId: 'wechatPoll',
              message: 'BullMQ worker closed, attempting restart'
            }
          });

          await insertRawEvent({
            domain: 'queue',
            createdAt: new Date(dbNow.getTime() - 1_000),
            expireAt: futureExpireAt,
            level: 'future_level',
            operation: 'future_queue_op',
            category: 'future_queue_cat',
            resourceId: 'collectionUpdate',
            message: 'rolling upgrade future queue event',
            detail: { jobId: 'j-future', attemptsMade: -5, removeOnFail: 'bad' }
          });

          expect(await repo.countRecentQueueEvents!({ since })).toBe(3);
          expect(await repo.countRecent({ domain: 'sandbox', since })).toBe(1);

          const queuePage = await repo.findQueueEventsPage!({
            since,
            category: 'unknown',
            offset: 0,
            pageSize: 10
          });
          expect(queuePage.total).toBe(1);
          expect(queuePage.list[0]).toMatchObject({
            domain: 'queue',
            level: 'unknown',
            operation: 'unknown',
            category: 'unknown',
            detail: { jobId: 'j-future' }
          });
          expect(queuePage.summaryByCategory).toEqual([
            { category: 'job_transient_failed', count: 1 },
            { category: 'unknown', count: 1 },
            { category: 'worker_disconnected', count: 1 }
          ]);

          // 唯一冲突归类对齐：sandbox 与 queue 同域重复主键均须抛出 DbUniqueConflictError 并保留原始 cause 与首条记录。
          const dupSandboxId = entityIdModule.createEntityId();
          const dupQueueId = entityIdModule.createEntityId();
          const idSpy = vi.spyOn(entityIdModule, 'createEntityId');
          try {
            idSpy.mockReturnValue(dupSandboxId);
            await seedSandbox({
              createdAt: new Date(dbNow.getTime() - 2_000),
              expireAt: futureExpireAt,
              resourceId: 'sbx-dup',
              message: 'first sandbox event'
            });
            const sandboxDupError = await seedSandbox({
              createdAt: new Date(dbNow.getTime() - 2_000),
              expireAt: futureExpireAt,
              resourceId: 'sbx-dup',
              message: 'second sandbox event'
            }).catch((err: unknown) => err);
            expect(sandboxDupError).toBeInstanceOf(DbUniqueConflictError);
            expect((sandboxDupError as DbUniqueConflictError).table).toBe(OpsEventCollectionName);
            expect((sandboxDupError as DbUniqueConflictError).cause).toBeDefined();

            idSpy.mockReturnValue(dupQueueId);
            await repo.createQueueEvent!({
              data: {
                domain: 'queue',
                createdAt: new Date(dbNow.getTime() - 2_000),
                expireAt: futureExpireAt,
                level: 'error',
                operation: 'job_failed',
                category: 'job_final_failed',
                resourceType: 'queue',
                resourceId: 'dupQueue',
                message: 'first queue event'
              }
            });
            const queueDupError = await repo.createQueueEvent!({
              data: {
                domain: 'queue',
                createdAt: new Date(dbNow.getTime() - 2_000),
                expireAt: futureExpireAt,
                level: 'error',
                operation: 'job_failed',
                category: 'job_final_failed',
                resourceType: 'queue',
                resourceId: 'dupQueue',
                message: 'second queue event'
              }
            }).catch((err: unknown) => err);
            expect(queueDupError).toBeInstanceOf(DbUniqueConflictError);
            expect((queueDupError as DbUniqueConflictError).table).toBe(OpsEventCollectionName);
            expect((queueDupError as DbUniqueConflictError).cause).toBeDefined();
          } finally {
            idSpy.mockRestore();
          }

          const dupSandboxRows = await repo.findPage({
            domain: 'sandbox',
            since,
            resourceId: 'sbx-dup',
            offset: 0,
            pageSize: 10
          });
          expect(dupSandboxRows.list.map((item) => item.message)).toEqual(['first sandbox event']);
          const dupQueueRows = await repo.findQueueEventsPage!({
            since,
            resourceId: 'dupQueue',
            offset: 0,
            pageSize: 10
          });
          expect(dupQueueRows.list.map((item) => item.message)).toEqual(['first queue event']);

          // 外方言事务拒绝：全部 3 个保留的可选 queue 方法均抛 DbConfigurationError。
          const foreignTx = createManagedDbSession({
            dialect: 'oceanbase',
            datasource: 'log',
            nativeTx: {}
          }).session;
          await expect(
            repo.createQueueEvent!({
              data: {
                domain: 'queue',
                level: 'error',
                operation: 'job_failed',
                category: 'job_final_failed',
                resourceType: 'queue',
                resourceId: 'foreignTxQueue',
                message: 'must reject foreign tx'
              },
              tx: foreignTx
            })
          ).rejects.toBeInstanceOf(DbConfigurationError);
          await expect(
            repo.countRecentQueueEvents!({ since, tx: foreignTx })
          ).rejects.toBeInstanceOf(DbConfigurationError);
          await expect(
            repo.findQueueEventsPage!({
              since,
              offset: 0,
              pageSize: 10,
              tx: foreignTx
            })
          ).rejects.toBeInstanceOf(DbConfigurationError);

          // 回归：传入多余 domain 字段的变量不得覆盖 findQueueEventsPage 的固定 queue 域（混域场景核对 total/list/summary）。
          const sneakyQueueQuery = {
            since,
            offset: 0,
            pageSize: 20,
            domain: 'sandbox'
          };
          const guardedQueuePage = await repo.findQueueEventsPage!(sneakyQueueQuery);
          expect(guardedQueuePage.total).toBe(4);
          expect(guardedQueuePage.list).toHaveLength(4);
          expect(guardedQueuePage.list.every((item) => item.domain === 'queue')).toBe(true);
          expect(guardedQueuePage.summaryByCategory).toEqual([
            { category: 'job_final_failed', count: 1 },
            { category: 'job_transient_failed', count: 1 },
            { category: 'unknown', count: 1 },
            { category: 'worker_disconnected', count: 1 }
          ]);

          // 回归：DAL §3.1 首行解析会话优先级 — 非法域 + 外方言会话同时传入时，countRecent 与 findPage 均须先抛 DbConfigurationError 而非 ZodError。
          const invalidDomain: 'sandbox' = JSON.parse('"queue"');
          await expect(
            repo.countRecent({
              domain: invalidDomain,
              since,
              tx: foreignTx
            })
          ).rejects.toBeInstanceOf(DbConfigurationError);
          await expect(
            repo.findPage({
              domain: invalidDomain,
              since,
              offset: 0,
              pageSize: 10,
              tx: foreignTx
            })
          ).rejects.toBeInstanceOf(DbConfigurationError);
        }
      );
    });
  }
});

describe('OpsEventRepository separate log datasource & MongoDB IXSCAN explain verification', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('routes strictly to separate log datasource and uses exact fg_ops_evt_* indexes with zero COLLSCAN and zero blocking SORT', async () => {
    const harness = await createMongoTestHarness({
      collections: [],
      logCollections: [opsEventMongoCollection],
      logMode: 'separate'
    });

    try {
      const logClient = harness.logClient!;
      const mainDb = harness.client.connection.db!;
      const logDb = logClient.connection.db!;
      const repo = injectRepo(OpsEventRepoToken);
      const dbNow = await getMongoServerTime(logClient);
      const futureExpireAt = new Date(dbNow.getTime() + RETENTION_MS);

      for (let i = 0; i < 12; i += 1) {
        await repo.create({
          data: {
            domain: 'sandbox',
            createdAt: new Date(dbNow.getTime() - i * 60_000),
            expireAt: futureExpireAt,
            level: i % 3 === 0 ? 'warn' : 'error',
            operation: 'provision',
            category: i % 2 === 0 ? 'pod_ready_timeout' : 'volume_error',
            resourceType: 'sandbox',
            resourceId: i % 2 === 0 ? 'app-idx-target' : `app-idx-${i}`,
            message: `indexed-event-${i}`
          }
        });
      }

      expect(await mainDb.listCollections({ name: OpsEventCollectionName }).toArray()).toEqual([]);
      expect(await logDb.collection(OpsEventCollectionName).countDocuments()).toBe(12);

      const inspectReport = await inspectMongoIndexes({
        client: logClient,
        collections: [opsEventMongoCollection],
        datasource: 'log'
      });
      expect(inspectReport.missingIndexes).toEqual([]);
      expect(inspectReport.optionMismatches).toEqual([]);
      expect(inspectReport.extraManagedIndexes).toEqual([]);

      const boundModel = harness.getModel(opsEventMongoCollection);
      const since = new Date(dbNow.getTime() - 24 * 3600_000);

      // 3 条分页/明细查询全部命中精确 fg_ops_evt_* 索引，零 COLLSCAN 与阻塞内存 SORT
      for (const [indexName, run] of [
        [
          'fg_ops_evt_dom_ct_id',
          () => repo.findPage({ domain: 'sandbox', since, offset: 0, pageSize: 10 })
        ],
        [
          'fg_ops_evt_dom_res_ct_id',
          () =>
            repo.listRecentByResource({
              domain: 'sandbox',
              resourceId: 'app-idx-target',
              limit: 10
            })
        ],
        [
          'fg_ops_evt_dom_cat_ct_id',
          () =>
            repo.findPage({
              domain: 'sandbox',
              since,
              category: 'pod_ready_timeout',
              offset: 0,
              pageSize: 10
            })
        ]
      ] as const) {
        const captured = await captureAndExplainMongoQuery({
          model: boundModel,
          method: 'find',
          run
        });
        expect(captured.sort).toEqual({ createdAt: -1, _id: -1 });
        expect(captured.explain.hasCollscan).toBe(false);
        expect(captured.explain.hasSort).toBe(false);
        expect(captured.explain.usesIndex(indexName)).toBe(true);
      }
    } finally {
      await harness.close();
    }
  });

  it('uses exact fg_ops_evt_* indexes for domain=queue category page 1, page 2 (skip), and resource aggregation', async () => {
    const harness = await createMongoTestHarness({
      collections: [],
      logCollections: [opsEventMongoCollection],
      logMode: 'separate'
    });

    try {
      const logClient = harness.logClient!;
      const logDb = logClient.connection.db!;
      const repo = injectRepo(OpsEventRepoToken);
      const dbNow = await getMongoServerTime(logClient);
      const futureExpireAt = new Date(dbNow.getTime() + RETENTION_MS);

      // 写入 55 条目标 queue 事件 + 其他队列/域干扰数据，验证第 1 页(50) 与第 2 页(5) 真实 query/skip 与真实 aggregate 管道计划。
      for (let i = 0; i < 55; i += 1) {
        await repo.createQueueEvent!({
          data: {
            domain: 'queue',
            createdAt: new Date(dbNow.getTime() - i * 1_000),
            expireAt: futureExpireAt,
            level: 'error',
            operation: 'job_failed',
            category: 'job_final_failed',
            resourceType: 'queue',
            resourceId: i % 2 === 0 ? 'collectionUpdate' : 'datasetTraining',
            message: `queue-final-fail-${i}`
          }
        });
      }
      for (let i = 0; i < 4; i += 1) {
        await repo.createQueueEvent!({
          data: {
            domain: 'queue',
            createdAt: new Date(dbNow.getTime() - (60 + i) * 1_000),
            expireAt: futureExpireAt,
            level: 'error',
            operation: 'worker_error',
            category: 'worker_error',
            resourceType: 'queue',
            resourceId: i < 2 ? 'collectionUpdate' : 'wechatPoll',
            message: `queue-worker-err-${i}`
          }
        });
      }
      await repo.create({
        data: {
          domain: 'sandbox',
          createdAt: new Date(dbNow.getTime() - 1_000),
          expireAt: futureExpireAt,
          level: 'error',
          operation: 'provision',
          category: 'pod_ready_timeout',
          resourceType: 'sandbox',
          resourceId: 'collectionUpdate',
          message: 'sandbox-noise'
        }
      });

      const boundModel = harness.getModel(opsEventMongoCollection);
      const since = new Date(dbNow.getTime() - 24 * 3600_000);

      const runWithCapturedQueryAndPipeline = async <T>(fn: () => Promise<T>) => {
        const capturedFinds: Array<ReturnType<typeof boundModel.find>> = [];
        const capturedPipelines: PipelineStage[][] = [];

        const origFind = boundModel.find.bind(boundModel);
        const findSpy = vi
          .spyOn(boundModel, 'find')
          .mockImplementation((...args: Parameters<typeof boundModel.find>) => {
            const query = origFind(...args);
            const origLean = query.lean.bind(query);
            vi.spyOn(query, 'lean').mockImplementation(
              (...leanArgs: Parameters<typeof query.lean>) => {
                capturedFinds.push(query.clone());
                return origLean(...leanArgs);
              }
            );
            return query;
          });

        const origAggregate = boundModel.aggregate.bind(boundModel);
        const aggSpy = vi.spyOn(boundModel, 'aggregate').mockImplementation(((
          pipeline?: PipelineStage[],
          options?: unknown
        ) => {
          if (Array.isArray(pipeline)) {
            capturedPipelines.push(pipeline);
          }
          return (
            origAggregate as (
              p?: PipelineStage[],
              o?: unknown
            ) => ReturnType<typeof boundModel.aggregate>
          )(pipeline, options);
        }) as typeof boundModel.aggregate);

        try {
          const result = await fn();
          return { result, capturedFinds, capturedPipelines };
        } finally {
          findSpy.mockRestore();
          aggSpy.mockRestore();
        }
      };

      // 1. 分类过滤第 1 页（命中 fg_ops_evt_dom_cat_ct_id，真实 skip=0）
      const p1 = await runWithCapturedQueryAndPipeline(() =>
        repo.findQueueEventsPage!({
          since,
          category: 'job_final_failed',
          offset: 0,
          pageSize: 50
        })
      );
      expect(p1.result.total).toBe(55);
      expect(p1.result.list).toHaveLength(50);
      expect(p1.result.summaryByCategory).toEqual([
        { category: 'job_final_failed', count: 55 },
        { category: 'worker_error', count: 4 }
      ]);
      expect(p1.capturedFinds).toHaveLength(1);
      const p1RawExplain = (await p1.capturedFinds[0]!.explain('executionStats')) as {
        executionStats?: { nReturned?: number; totalKeysExamined?: number };
      };
      const p1Inspected = inspectMongoExplainResult(p1RawExplain);
      expect(p1Inspected.hasCollscan).toBe(false);
      expect(p1Inspected.hasSort).toBe(false);
      expect(p1Inspected.usesIndex('fg_ops_evt_dom_cat_ct_id')).toBe(true);
      expect(p1RawExplain.executionStats?.nReturned).toBe(50);

      // 2. 分类过滤第 2 页（直接解释真实 skip=50 Query，断言返回 5 条且扫描 55 键）
      const p2 = await runWithCapturedQueryAndPipeline(() =>
        repo.findQueueEventsPage!({
          since,
          category: 'job_final_failed',
          offset: 50,
          pageSize: 10
        })
      );
      expect(p2.result.total).toBe(55);
      expect(p2.result.list).toHaveLength(5);
      const page1Ids = new Set(p1.result.list.map((item) => item._id));
      for (const item of p2.result.list) {
        expect(page1Ids.has(item._id)).toBe(false);
      }
      expect(p2.capturedFinds).toHaveLength(1);
      expect(p2.capturedFinds[0]!.getOptions().skip).toBe(50);
      const p2RawExplain = (await p2.capturedFinds[0]!.explain('executionStats')) as {
        executionStats?: { nReturned?: number; totalKeysExamined?: number };
      };
      const p2Inspected = inspectMongoExplainResult(p2RawExplain);
      expect(p2Inspected.hasCollscan).toBe(false);
      expect(p2Inspected.hasSort).toBe(false);
      expect(p2Inspected.usesIndex('fg_ops_evt_dom_cat_ct_id')).toBe(true);
      expect(p2RawExplain.executionStats?.nReturned).toBe(5);
      expect(p2RawExplain.executionStats?.totalKeysExamined).toBe(55);

      // 3. 捕获仓储真实 aggregate 管道并用 inspectMongoExplainResult 检查胜出计划（不含手写 expireAt）
      const resAgg = await runWithCapturedQueryAndPipeline(() =>
        repo.findQueueEventsPage!({
          since,
          resourceId: 'collectionUpdate',
          offset: 0,
          pageSize: 10
        })
      );
      expect(resAgg.capturedPipelines).toHaveLength(1);
      const realPipeline = resAgg.capturedPipelines[0]!;
      expect(JSON.stringify(realPipeline)).not.toContain('expireAt');
      const aggExplain = await logDb.command({
        explain: {
          aggregate: OpsEventCollectionName,
          pipeline: realPipeline,
          cursor: {}
        },
        verbosity: 'executionStats'
      });
      const aggInspected = inspectMongoExplainResult(aggExplain);
      expect(aggInspected.hasCollscan).toBe(false);
      expect(aggInspected.hasSort).toBe(false);
      expect(aggInspected.usesIndex('fg_ops_evt_dom_res_ct_id')).toBe(true);

      // 4. 捕获并解释 countRecentQueueEvents 自身的 COUNT_SCAN 执行计划（命中 fg_ops_evt_dom_ct_id）
      const countPlan = await captureAndExplainMongoQuery({
        model: boundModel,
        method: 'countDocuments',
        run: async () => {
          expect(await repo.countRecentQueueEvents!({ since })).toBe(59);
        }
      });
      expect(countPlan.explain.hasCollscan).toBe(false);
      expect(countPlan.explain.usesIndex('fg_ops_evt_dom_ct_id')).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it('routes reads, writes, and transactions exclusively to logDb under OceanBase logMode=separate and rejects foreign sessions', async () => {
    const uri = process.env.FASTGPT_TEST_OCEANBASE_URI;
    if (uri === undefined || uri.trim().length === 0) {
      if (process.env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1') {
        throw new Error(
          'FASTGPT_TEST_REQUIRED_OCEANBASE=1 requires FASTGPT_TEST_OCEANBASE_URI for separate logMode test'
        );
      }
      return;
    }

    const harness = await createOceanBaseTestHarness({
      uri,
      tables: [OpsEventTableName],
      ddls: [],
      logMode: 'separate'
    });

    try {
      await sql.raw(OPS_EVENT_OCEANBASE_DDL).execute(harness.logDb);

      const mainTablesRes = await sql<{ cnt: string }>`
        SELECT COUNT(*) AS \`cnt\`
        FROM information_schema.tables
        WHERE table_schema = DATABASE()
          AND table_name = ${OpsEventTableName}
      `.execute(harness.db);
      expect(Number(mainTablesRes.rows[0]?.cnt ?? 0)).toBe(0);

      const repo = injectRepo(OpsEventRepoToken);
      const now = new Date();
      const created = await repo.create({
        data: {
          domain: 'sandbox',
          createdAt: now,
          level: 'error',
          operation: 'provision',
          category: 'pod_ready_timeout',
          resourceId: 'ob-sep-res',
          message: 'separate log write'
        }
      });
      expect(created.resourceId).toBe('ob-sep-res');
      expect(await repo.countRecent({ domain: 'sandbox', since: now })).toBe(1);

      await runInTransaction(
        async (logTx) => {
          expect(logTx.datasource).toBe('log');
          await repo.create({
            data: {
              domain: 'sandbox',
              createdAt: now,
              level: 'warn',
              operation: 'runtime',
              category: 'quota_exceeded',
              resourceId: 'ob-sep-tx',
              message: 'separate log tx commit'
            },
            tx: logTx
          });
        },
        { dialect: 'oceanbase', datasource: 'log' }
      );
      expect(await repo.countRecent({ domain: 'sandbox', since: now })).toBe(2);

      await expect(
        runInTransaction(
          async (logTx) => {
            await repo.create({
              data: {
                domain: 'sandbox',
                createdAt: now,
                level: 'error',
                operation: 'runtime',
                category: 'volume_error',
                resourceId: 'ob-sep-rb',
                message: 'separate log tx rollback'
              },
              tx: logTx
            });
            throw new Error('simulated ob separate opsEvent rollback');
          },
          { dialect: 'oceanbase', datasource: 'log' }
        )
      ).rejects.toThrow('simulated ob separate opsEvent rollback');
      expect(await repo.countRecent({ domain: 'sandbox', since: now })).toBe(2);

      await runInTransaction(
        async (mainTx) => {
          expect(mainTx.datasource).toBe('main');
          await expect(
            repo.countRecent({ domain: 'sandbox', since: now, tx: mainTx })
          ).rejects.toThrow(/datasource mismatch/i);
          await expect(
            repo.findPage({ domain: 'sandbox', since: now, offset: 0, pageSize: 10, tx: mainTx })
          ).rejects.toThrow(/datasource mismatch/i);
        },
        { dialect: 'oceanbase', datasource: 'main' }
      );

      const foreignMongoSession = createManagedDbSession({
        dialect: 'mongo',
        datasource: 'log',
        nativeTx: { engine: 'mongo-mock' }
      }).session;
      await expect(
        repo.listRecentByResource({
          domain: 'sandbox',
          resourceId: 'ob-sep-res',
          tx: foreignMongoSession
        })
      ).rejects.toThrow(/dialect mismatch/i);
    } finally {
      await harness.close();
    }
  }, 90_000);
});
