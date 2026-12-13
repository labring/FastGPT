import type { Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SANDBOX_EVENT_RETENTION_DAYS } from '@fastgpt/global/core/ai/sandbox/constants';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  GetAgentSandboxOpsDetailResponseSchema,
  GetAgentSandboxOpsEventsQuerySchema,
  GetAgentSandboxOpsEventsResponseSchema,
  GetAgentSandboxOpsOverviewResponseSchema
} from '@fastgpt/global/openapi/admin/ops/agentSandbox';
import { injectRepo } from '@fastgpt/dal/db/container';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { closeDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertPhase1APureOceanBaseFailClosed,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMongoTestHarness,
  getCurrentMongoServerTime,
  getMongoServerTime,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { SandboxEventRepoToken } from '@fastgpt/dal/db/repos/sandboxEvent/repo';
import {
  CreateSandboxEventWriteSchema,
  MAX_SANDBOX_EVENT_KEYWORD_LENGTH,
  SandboxEventReadSchema
} from '@fastgpt/dal/db/repos/sandboxEvent/repo.type';
import {
  SandboxEventCollectionName,
  sandboxEventMongoCollection,
  type SandboxEventMongoDoc
} from '../../../db/repos/sandboxEvent/mongo/schema';

const RETENTION_MS = SANDBOX_EVENT_RETENTION_DAYS * 24 * 60 * 60 * 1000;

describe('SandboxEventRepository schema metadata, contract schemas & Phase 1A dialect guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('declares log datasource, expected schema options, and exact 4 managed fg_sandbox_evt_* indexes', () => {
    expect(SandboxEventCollectionName).toBe('agent_sandbox_events');
    expect(sandboxEventMongoCollection.datasource).toBe('log');
    expect(sandboxEventMongoCollection.schema.get('minimize')).toBe(false);
    expect(sandboxEventMongoCollection.schema.get('timestamps')).toBe(false);
    expect(sandboxEventMongoCollection.schema.get('versionKey')).toBe(false);
    expect(
      sandboxEventMongoCollection.indexes.map(({ key, options }) => ({
        key,
        name: options?.name,
        expireAfterSeconds: options?.expireAfterSeconds
      }))
    ).toEqual([
      {
        key: { expireAt: 1 },
        name: 'fg_sandbox_evt_expire',
        expireAfterSeconds: 0
      },
      {
        key: { createdAt: -1, _id: -1 },
        name: 'fg_sandbox_evt_ct_id',
        expireAfterSeconds: undefined
      },
      {
        key: { sandboxId: 1, createdAt: -1, _id: -1 },
        name: 'fg_sandbox_evt_sbx_ct_id',
        expireAfterSeconds: undefined
      },
      {
        key: { errorCategory: 1, createdAt: -1, _id: -1 },
        name: 'fg_sandbox_evt_cat_ct_id',
        expireAfterSeconds: undefined
      }
    ]);
  });

  it('enforces strict write schema and tolerant rolling-upgrade read schema', () => {
    const now = new Date('2026-12-01T00:00:00.000Z');
    const expireAt = new Date(now.getTime() + RETENTION_MS);

    // 写契约拒绝字符串日期、非法日期、空 message 与非法 stages 键
    expect(
      CreateSandboxEventWriteSchema.safeParse({
        createdAt: now.toISOString(),
        level: 'error',
        operation: 'provision',
        errorCategory: 'pod_ready_timeout',
        message: 'timeout'
      }).success
    ).toBe(false);
    expect(
      CreateSandboxEventWriteSchema.safeParse({
        createdAt: new Date('invalid'),
        level: 'error',
        operation: 'provision',
        errorCategory: 'pod_ready_timeout',
        message: 'timeout'
      }).success
    ).toBe(false);
    expect(
      CreateSandboxEventWriteSchema.safeParse({
        level: 'error',
        operation: 'provision',
        errorCategory: 'pod_ready_timeout',
        message: ''
      }).success
    ).toBe(false);
    expect(
      CreateSandboxEventWriteSchema.safeParse({
        level: 'error',
        operation: 'provision',
        errorCategory: 'pod_ready_timeout',
        message: 'timeout',
        stages: { 'bad.key': 10 }
      }).success
    ).toBe(false);
    expect(
      CreateSandboxEventWriteSchema.safeParse({
        level: 'error',
        operation: 'provision',
        errorCategory: 'pod_ready_timeout',
        message: 'timeout',
        stages: { $injected: 10 }
      }).success
    ).toBe(false);

    // 读契约宽容滚动升级未知枚举值与历史 null/脏数值，但严格校验持久化日期
    const parsedRead = SandboxEventReadSchema.parse({
      _id: '68AD85A7463006C963799A10',
      createdAt: now,
      expireAt,
      level: 'future_critical',
      operation: 'future_op',
      errorCategory: 'future_category',
      sourceType: 'future_source',
      phase: null,
      previousStatus: null,
      upstreamStatus: -1,
      upstreamCode: null,
      message: null,
      sandboxId: null,
      durationMs: Number.NaN,
      stages: {
        ensure_volume: 120,
        bad_negative: -5,
        bad_nan: Number.NaN,
        bad_str: 'oops'
      },
      traceId: null
    });

    expect(parsedRead).toEqual({
      _id: '68ad85a7463006c963799a10',
      createdAt: now,
      expireAt,
      level: 'unknown',
      operation: 'unknown',
      phase: undefined,
      previousStatus: undefined,
      errorCategory: 'unknown',
      upstreamStatus: undefined,
      upstreamCode: undefined,
      message: '',
      sandboxId: undefined,
      instanceId: undefined,
      claimName: undefined,
      sourceType: undefined,
      sourceId: undefined,
      teamId: undefined,
      userId: undefined,
      durationMs: undefined,
      stages: { ensure_volume: 120 },
      traceId: undefined
    });

    expect(
      SandboxEventReadSchema.safeParse({
        _id: '68ad85a7463006c963799a10',
        createdAt: now.toISOString(),
        expireAt,
        level: 'error',
        operation: 'provision',
        errorCategory: 'unknown',
        message: 'bad date'
      }).success
    ).toBe(false);
  });

  it('validates extended AgentSandbox Ops OpenAPI schemas including nullable detail instance/probes', () => {
    const query = GetAgentSandboxOpsEventsQuerySchema.parse({});
    expect(query).toMatchObject({
      range: '24h',
      pageNum: 1
    });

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

  it('fails closed with DbConfigurationError under pure oceanbase dialect without fallbackMongo', async () => {
    const repo = injectRepo(SandboxEventRepoToken);
    const now = new Date();

    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () =>
          repo.create({
            data: {
              level: 'error',
              operation: 'provision',
              errorCategory: 'pod_ready_timeout',
              message: 'Pod ready timeout'
            }
          }),
        () => repo.countRecent({ since: now }),
        () => repo.findOpsEventsPage({ since: now, offset: 0, pageSize: 20 }),
        () => repo.findRecentBySandboxId({ sandboxId: 'app-1' })
      ],
      expectedMessagePattern: /SandboxEventRepository/
    });
  });
});

describe('SandboxEventRepository live contract (MongoDB)', () => {
  const backends = createContractBackends({
    mongoCollections: [sandboxEventMongoCollection]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(SandboxEventRepoToken);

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
        getDbRuntime('mongo').bindMongoModel<SandboxEventMongoDoc, Model<SandboxEventMongoDoc>>(
          sandboxEventMongoCollection
        );

      it('creates full and minimal orphan/global events with default 14d expireAt', async () => {
        const createdMinimal = await repo.create({
          data: {
            level: 'warn',
            operation: 'reconcile',
            errorCategory: 'orphan_reconciled',
            message: 'Reconciled orphan PVC'
          }
        });
        expect(createdMinimal._id).toMatch(/^[a-f0-9]{24}$/);
        expect(createdMinimal.createdAt).toBeInstanceOf(Date);
        expect(createdMinimal.expireAt.getTime() - createdMinimal.createdAt.getTime()).toBe(
          RETENTION_MS
        );
        expect(createdMinimal.sandboxId).toBeUndefined();
        expect(createdMinimal.teamId).toBeUndefined();
        expect(createdMinimal.sourceType).toBeUndefined();

        const explicitCreatedAt = new Date('2026-12-01T10:00:00.000Z');
        const explicitExpireAt = new Date('2026-12-15T10:00:00.000Z');
        const createdFull = await repo.create({
          data: {
            createdAt: explicitCreatedAt,
            expireAt: explicitExpireAt,
            level: 'error',
            operation: 'provision',
            phase: 'volumeAssigned',
            previousStatus: 'stopped',
            errorCategory: 'pod_ready_timeout',
            upstreamStatus: 504,
            upstreamCode: 'KUBERNETES::POD_READY_TIMEOUT',
            message: 'Failed to create sandbox: pod ready timeout',
            sandboxId: 'app-a1b2c3d4',
            instanceId: 'sbx-inst-1',
            claimName: 'fastgpt-session-app-a1b2c3d4-0',
            sourceType: ChatSourceTypeEnum.app,
            sourceId: '68ad85a7463006c963799a05',
            teamId: '68ad85a7463006c963799a01',
            userId: '68ad85a7463006c963799a02',
            durationMs: 120450,
            stages: { ensure_volume: 150, provider_ensure: 120300 },
            traceId: '4bf92f3577b34da6a3ce929d0e0e4736'
          }
        });

        expect(createdFull).toMatchObject({
          createdAt: explicitCreatedAt,
          expireAt: explicitExpireAt,
          level: 'error',
          operation: 'provision',
          phase: 'volumeAssigned',
          previousStatus: 'stopped',
          errorCategory: 'pod_ready_timeout',
          upstreamStatus: 504,
          upstreamCode: 'KUBERNETES::POD_READY_TIMEOUT',
          message: 'Failed to create sandbox: pod ready timeout',
          sandboxId: 'app-a1b2c3d4',
          instanceId: 'sbx-inst-1',
          claimName: 'fastgpt-session-app-a1b2c3d4-0',
          sourceType: ChatSourceTypeEnum.app,
          sourceId: '68ad85a7463006c963799a05',
          teamId: '68ad85a7463006c963799a01',
          userId: '68ad85a7463006c963799a02',
          durationMs: 120450,
          stages: { ensure_volume: 150, provider_ensure: 120300 },
          traceId: '4bf92f3577b34da6a3ce929d0e0e4736'
        });
      });

      it('counts recent events within bounded since window with secondaryPreferred read preference', async () => {
        const dbNow = await getCurrentMongoServerTime(sandboxEventMongoCollection);
        const since = new Date(dbNow.getTime() - 24 * 3600_000);
        const older = new Date(since.getTime() - 60_000);
        const futureExpireAt = new Date(dbNow.getTime() + RETENTION_MS);

        await repo.create({
          data: {
            createdAt: older,
            expireAt: futureExpireAt,
            level: 'error',
            operation: 'provision',
            errorCategory: 'volume_error',
            message: 'too old'
          }
        });
        await repo.create({
          data: {
            createdAt: new Date(dbNow.getTime() - 30_000),
            expireAt: futureExpireAt,
            level: 'error',
            operation: 'provision',
            errorCategory: 'pod_ready_timeout',
            message: 'timeout 1'
          }
        });
        await repo.create({
          data: {
            createdAt: new Date(dbNow.getTime() - 10_000),
            expireAt: futureExpireAt,
            level: 'warn',
            operation: 'admission',
            errorCategory: 'quota_exceeded',
            message: 'quota reached'
          }
        });

        // 模拟滚动升级期间写入的未知分类与级别，验证计数与分页分类聚合平滑折叠而非抛错
        await getMongoModel().collection.insertOne({
          createdAt: new Date(dbNow.getTime() - 1_000),
          expireAt: futureExpireAt,
          level: 'future_level',
          operation: 'future_op',
          errorCategory: 'future_cat',
          message: 'future event'
        });

        expect(await repo.countRecent({ since })).toBe(3);

        const pageWithUnknown = await repo.findOpsEventsPage({ since, offset: 0, pageSize: 10 });
        expect(pageWithUnknown.list[0]).toMatchObject({
          level: 'unknown',
          operation: 'unknown',
          errorCategory: 'unknown',
          message: 'future event'
        });
        expect(pageWithUnknown.summaryByCategory).toEqual([
          { category: 'pod_ready_timeout', count: 1 },
          { category: 'quota_exceeded', count: 1 },
          { category: 'unknown', count: 1 }
        ]);

        // 默认开启 useReadReplica: true
        const countSpy = vi.spyOn(getMongoModel(), 'countDocuments');
        await repo.countRecent({ since });
        expect(countSpy).toHaveBeenCalledWith(
          { createdAt: { $gte: since } },
          expect.objectContaining({ readPreference: 'secondaryPreferred' })
        );
        countSpy.mockRestore();
      });

      it('paginates findOpsEventsPage with summaryByCategory excluding errorCategory filter and safe keyword matching', async () => {
        const dbNow = await getCurrentMongoServerTime(sandboxEventMongoCollection);
        const since = new Date(dbNow.getTime() - 3600_000);
        const futureExpireAt = new Date(dbNow.getTime() + RETENTION_MS);

        await repo.create({
          data: {
            createdAt: new Date(dbNow.getTime() - 50_000),
            expireAt: futureExpireAt,
            level: 'error',
            operation: 'provision',
            errorCategory: 'pod_ready_timeout',
            upstreamCode: 'KUBERNETES::POD_READY_TIMEOUT',
            message: 'Pod timeout [ns-4gabgrbc] (pods=20/20)',
            sandboxId: 'app-sbx-1',
            instanceId: 'inst-alpha',
            claimName: 'pvc-claim-alpha',
            sourceId: 'src-alpha',
            teamId: 'team-1',
            userId: 'user-alpha'
          }
        });
        await repo.create({
          data: {
            createdAt: new Date(dbNow.getTime() - 40_000),
            expireAt: futureExpireAt,
            level: 'error',
            operation: 'provision',
            errorCategory: 'volume_error',
            message: 'volume-manager failed [ns-4gabgrbc]',
            sandboxId: 'app-sbx-1',
            teamId: 'team-1',
            userId: 'user-beta'
          }
        });
        await repo.create({
          data: {
            createdAt: new Date(dbNow.getTime() - 30_000),
            expireAt: futureExpireAt,
            level: 'warn',
            operation: 'admission',
            errorCategory: 'quota_exceeded',
            message: 'Team quota reached',
            sandboxId: 'app-sbx-2',
            teamId: 'team-1',
            userId: 'user-gamma'
          }
        });
        await repo.create({
          data: {
            createdAt: new Date(dbNow.getTime() - 20_000),
            expireAt: futureExpireAt,
            level: 'error',
            operation: 'provision',
            errorCategory: 'pod_ready_timeout',
            message: 'Other team timeout',
            sandboxId: 'app-sbx-other',
            teamId: 'team-2',
            userId: 'user-other'
          }
        });

        // 选中 errorCategory = 'pod_ready_timeout' + teamId = 'team-1' + level = 'error' 时：
        // list/total 仅返回 pod_ready_timeout，但 summaryByCategory 保留 team-1 + level=error 下的全部错误分类计数！
        const filtered = await repo.findOpsEventsPage({
          since,
          level: 'error',
          teamId: 'team-1',
          errorCategory: 'pod_ready_timeout',
          offset: 0,
          pageSize: 10
        });
        expect(filtered.total).toBe(1);
        expect(filtered.list).toHaveLength(1);
        expect(filtered.list[0]?.errorCategory).toBe('pod_ready_timeout');
        expect(filtered.summaryByCategory).toEqual([
          { category: 'pod_ready_timeout', count: 1 },
          { category: 'volume_error', count: 1 }
        ]);

        // 正则特殊字符转义 + 8 字段全覆盖检索
        for (const keyword of [
          '[ns-4gabgrbc] (pods=20/20)',
          'KUBERNETES::POD_READY_TIMEOUT',
          'inst-alpha',
          'pvc-claim-alpha',
          'src-alpha',
          'user-alpha',
          'app-sbx-1',
          'team-1'
        ]) {
          const res = await repo.findOpsEventsPage({
            since,
            keyword,
            offset: 0,
            pageSize: 10
          });
          expect(res.total, `keyword=${keyword}`).toBeGreaterThanOrEqual(1);
        }

        // 超长 keyword 自动截断至 128 字符，不抛错且精确匹配前缀
        const longPrefix = 'A'.repeat(MAX_SANDBOX_EVENT_KEYWORD_LENGTH);
        await repo.create({
          data: {
            createdAt: new Date(dbNow.getTime() - 10_000),
            expireAt: futureExpireAt,
            level: 'error',
            operation: 'runtime',
            errorCategory: 'provider_5xx',
            message: `${longPrefix}-tail-stored`
          }
        });
        const truncatedRes = await repo.findOpsEventsPage({
          since,
          keyword: `${longPrefix}-different-suffix-beyond-128-chars`,
          offset: 0,
          pageSize: 10
        });
        expect(truncatedRes.total).toBe(1);

        // 混合字面 unknown 与未来版本未知分类：聚合计数与 errorCategory='unknown' 筛选结果完全一致
        await repo.create({
          data: {
            createdAt: new Date(dbNow.getTime() - 6_000),
            expireAt: futureExpireAt,
            level: 'error',
            operation: 'runtime',
            errorCategory: 'unknown',
            message: 'Literal unknown event',
            teamId: 'team-unknown-mix'
          }
        });
        await getMongoModel().collection.insertOne({
          createdAt: new Date(dbNow.getTime() - 5_000),
          expireAt: futureExpireAt,
          level: 'error',
          operation: 'runtime',
          errorCategory: 'future_unrecognized_category',
          message: 'Future category event',
          teamId: 'team-unknown-mix'
        });
        const unknownFiltered = await repo.findOpsEventsPage({
          since,
          teamId: 'team-unknown-mix',
          errorCategory: 'unknown',
          offset: 0,
          pageSize: 10
        });
        expect(unknownFiltered.summaryByCategory).toEqual([{ category: 'unknown', count: 2 }]);
        expect(unknownFiltered.total).toBe(2);
        expect(unknownFiltered.list).toHaveLength(2);
        expect(unknownFiltered.list.every((item) => item.errorCategory === 'unknown')).toBe(true);

        // 强制校验有界 since（拒绝 Invalid Date）
        await expect(
          repo.findOpsEventsPage({
            since: new Date('invalid'),
            offset: 0,
            pageSize: 10
          })
        ).rejects.toThrow();

        // 同毫秒多条事件严格按 _id 倒序跨页稳定分页（不丢不重）
        const sameMs = new Date(dbNow.getTime() + 5_000);
        for (let i = 0; i < 5; i += 1) {
          await repo.create({
            data: {
              createdAt: sameMs,
              expireAt: futureExpireAt,
              level: 'error',
              operation: 'runtime',
              errorCategory: 'provider_transport',
              sandboxId: 'same-ms-sbx',
              message: `same-ms-${i}`
            }
          });
        }
        const p1 = await repo.findOpsEventsPage({
          since: sameMs,
          sandboxId: 'same-ms-sbx',
          offset: 0,
          pageSize: 2
        });
        const p2 = await repo.findOpsEventsPage({
          since: sameMs,
          sandboxId: 'same-ms-sbx',
          offset: 2,
          pageSize: 2
        });
        const p3 = await repo.findOpsEventsPage({
          since: sameMs,
          sandboxId: 'same-ms-sbx',
          offset: 4,
          pageSize: 2
        });
        const allIds = [...p1.list, ...p2.list, ...p3.list].map((item) => item._id);
        expect(allIds).toHaveLength(5);
        expect(new Set(allIds).size).toBe(5);
        expect(allIds).toEqual([...allIds].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0)));

        // 事务内自动经 runMongoReadPair 串行执行，不触发 ClientSession 并发竞态
        const txPage = await runInTransaction(
          (tx) => repo.findOpsEventsPage({ since, offset: 0, pageSize: 10, tx }),
          { dialect: 'mongo', datasource: 'log' }
        );
        expect(txPage.total).toBeGreaterThanOrEqual(5);
      });

      it('returns recent events by sandboxId sorted by createdAt DESC, _id DESC with default limit 20', async () => {
        const dbNow = await getCurrentMongoServerTime(sandboxEventMongoCollection);
        const futureExpireAt = new Date(dbNow.getTime() + RETENTION_MS);

        for (let i = 0; i < 25; i += 1) {
          await repo.create({
            data: {
              createdAt: new Date(dbNow.getTime() - (25 - i) * 1_000),
              expireAt: futureExpireAt,
              level: 'error',
              operation: 'provision',
              errorCategory: 'pod_ready_timeout',
              sandboxId: 'app-target',
              message: `event-${i}`
            }
          });
        }
        await repo.create({
          data: {
            createdAt: dbNow,
            expireAt: futureExpireAt,
            level: 'error',
            operation: 'provision',
            errorCategory: 'volume_error',
            sandboxId: 'app-other',
            message: 'other'
          }
        });

        const defaultRecent = await repo.findRecentBySandboxId({ sandboxId: 'app-target' });
        expect(defaultRecent).toHaveLength(20);
        expect(defaultRecent[0]?.message).toBe('event-24');
        expect(defaultRecent[19]?.message).toBe('event-5');

        const limitedRecent = await repo.findRecentBySandboxId({
          sandboxId: 'app-target',
          limit: 3
        });
        expect(limitedRecent.map((item) => item.message)).toEqual([
          'event-24',
          'event-23',
          'event-22'
        ]);

        expect(await repo.findRecentBySandboxId({ sandboxId: '   ' })).toEqual([]);
      });
    });
  }
});

describe('SandboxEventRepository separate log datasource & MongoDB IXSCAN explain verification', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('routes strictly to separate log datasource and uses exact fg_sandbox_evt_* indexes with zero blocking SORT', async () => {
    const harness = await createMongoTestHarness({
      collections: [],
      logCollections: [sandboxEventMongoCollection],
      logMode: 'separate'
    });

    try {
      const logClient = harness.logClient!;
      const mainDb = harness.client.connection.db!;
      const logDb = logClient.connection.db!;
      const repo = injectRepo(SandboxEventRepoToken);
      const dbNow = await getMongoServerTime(logClient);
      const futureExpireAt = new Date(dbNow.getTime() + RETENTION_MS);

      for (let i = 0; i < 12; i += 1) {
        await repo.create({
          data: {
            createdAt: new Date(dbNow.getTime() - i * 60_000),
            expireAt: futureExpireAt,
            level: i % 3 === 0 ? 'warn' : 'error',
            operation: 'provision',
            errorCategory: i % 2 === 0 ? 'pod_ready_timeout' : 'volume_error',
            sandboxId: i % 2 === 0 ? 'app-idx-target' : `app-idx-${i}`,
            message: `indexed-event-${i}`
          }
        });
      }

      expect(await mainDb.listCollections({ name: SandboxEventCollectionName }).toArray()).toEqual(
        []
      );
      expect(await logDb.collection(SandboxEventCollectionName).countDocuments()).toBe(12);

      const inspectReport = await inspectMongoIndexes({
        client: logClient,
        collections: [sandboxEventMongoCollection],
        datasource: 'log'
      });
      expect(inspectReport.missingIndexes).toEqual([]);
      expect(inspectReport.optionMismatches).toEqual([]);
      expect(inspectReport.extraManagedIndexes).toEqual([]);

      const boundModel = harness.getModel(sandboxEventMongoCollection);
      const since = new Date(dbNow.getTime() - 24 * 3600_000);

      // 1. 默认分页 -> fg_sandbox_evt_ct_id，无 COLLSCAN 无内存 SORT
      const defaultExplain = await captureAndExplainMongoQuery({
        model: boundModel,
        method: 'find',
        run: () => repo.findOpsEventsPage({ since, offset: 0, pageSize: 10 })
      });
      expect(defaultExplain.sort).toEqual({ createdAt: -1, _id: -1 });
      expect(defaultExplain.explain.hasCollscan).toBe(false);
      expect(defaultExplain.explain.hasSort).toBe(false);
      expect(defaultExplain.explain.usesIndex('fg_sandbox_evt_ct_id')).toBe(true);

      // 2. 按 sandboxId 查询近期异常 -> fg_sandbox_evt_sbx_ct_id，无 COLLSCAN 无内存 SORT
      const bySandboxExplain = await captureAndExplainMongoQuery({
        model: boundModel,
        method: 'find',
        run: () => repo.findRecentBySandboxId({ sandboxId: 'app-idx-target', limit: 10 })
      });
      expect(bySandboxExplain.sort).toEqual({ createdAt: -1, _id: -1 });
      expect(bySandboxExplain.explain.hasCollscan).toBe(false);
      expect(bySandboxExplain.explain.hasSort).toBe(false);
      expect(bySandboxExplain.explain.usesIndex('fg_sandbox_evt_sbx_ct_id')).toBe(true);

      // 3. 按 errorCategory 筛选分页 -> fg_sandbox_evt_cat_ct_id，无 COLLSCAN 无内存 SORT
      const byCategoryExplain = await captureAndExplainMongoQuery({
        model: boundModel,
        method: 'find',
        run: () =>
          repo.findOpsEventsPage({
            since,
            errorCategory: 'pod_ready_timeout',
            offset: 0,
            pageSize: 10
          })
      });
      expect(byCategoryExplain.sort).toEqual({ createdAt: -1, _id: -1 });
      expect(byCategoryExplain.explain.hasCollscan).toBe(false);
      expect(byCategoryExplain.explain.hasSort).toBe(false);
      expect(byCategoryExplain.explain.usesIndex('fg_sandbox_evt_cat_ct_id')).toBe(true);
    } finally {
      await harness.close();
    }
  });
});
