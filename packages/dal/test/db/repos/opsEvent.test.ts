import type { Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_OPS_EVENT_KEYWORD_LENGTH,
  OPS_EVENT_RETENTION_DAYS,
  OPS_EVENT_TIME_RANGE_MS_MAP,
  OpsEventTimeRangeValues
} from '@fastgpt/global/common/opsEvent/constants';
import {
  MAX_SANDBOX_OPS_KEYWORD_LENGTH,
  SANDBOX_EVENT_RETENTION_DAYS,
  SANDBOX_EVENT_TIME_RANGE_MS_MAP,
  SandboxEventTimeRangeValues
} from '@fastgpt/global/core/ai/sandbox/constants';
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

const RETENTION_MS = OPS_EVENT_RETENTION_DAYS * 24 * 60 * 60 * 1000;

describe('OpsEventRepository schema metadata, contract schemas & Phase 1A dialect guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('declares ops_events log datasource, 7d TTL alignment, and exact 4 managed fg_ops_evt_* indexes', () => {
    expect(OpsEventCollectionName).toBe('ops_events');
    expect(OPS_EVENT_RETENTION_DAYS).toBe(7);
    expect(SANDBOX_EVENT_RETENTION_DAYS).toBe(7);
    expect(MAX_SANDBOX_OPS_KEYWORD_LENGTH).toBe(MAX_OPS_EVENT_KEYWORD_LENGTH);
    expect(OpsEventTimeRangeValues).toEqual(['1h', '24h', '7d']);
    expect(SandboxEventTimeRangeValues).toEqual(['1h', '24h', '7d']);
    expect(SANDBOX_EVENT_TIME_RANGE_MS_MAP).toEqual(OPS_EVENT_TIME_RANGE_MS_MAP);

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

  it('fails closed with DbConfigurationError under pure oceanbase dialect without fallbackMongo', async () => {
    const repo = injectRepo(OpsEventRepoToken);
    const now = new Date();

    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () =>
          repo.create({
            data: {
              domain: 'sandbox',
              level: 'error',
              operation: 'provision',
              category: 'pod_ready_timeout',
              message: 'Pod ready timeout'
            }
          }),
        () => repo.countRecent({ domain: 'sandbox', since: now }),
        () => repo.findPage({ domain: 'sandbox', since: now, offset: 0, pageSize: 20 }),
        () => repo.listRecentByResource({ domain: 'sandbox', resourceId: 'app-1' })
      ],
      expectedMessagePattern: /OpsEventRepository/
    });
  });
});

describe('OpsEventRepository live contract (MongoDB)', () => {
  const backends = createContractBackends({
    mongoCollections: [opsEventMongoCollection]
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

      const seedSandbox = (
        overrides: Partial<CreateOpsEventWriteInput> & {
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
      });

      it('counts recent events with domain isolation, rolling-upgrade unknown enums, and secondaryPreferred read preference', async () => {
        const dbNow = await getCurrentMongoServerTime(opsEventMongoCollection);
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
        await getMongoModel().collection.insertOne({
          schemaVersion: 1,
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
        await getMongoModel().collection.insertOne({
          schemaVersion: 1,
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

        // 默认开启 useReadReplica: true
        const countSpy = vi.spyOn(getMongoModel(), 'countDocuments');
        await repo.countRecent({ domain: 'sandbox', since });
        expect(countSpy).toHaveBeenCalledWith(
          { domain: 'sandbox', createdAt: { $gte: since } },
          expect.objectContaining({ readPreference: 'secondaryPreferred' })
        );
        countSpy.mockRestore();
      });

      it('paginates findPage with domain isolation, summaryByCategory excluding category, unknown parity, safe keyword matching, and same-ms stability', async () => {
        const dbNow = await getCurrentMongoServerTime(opsEventMongoCollection);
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
        await getMongoModel().collection.insertOne({
          schemaVersion: 1,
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
        await getMongoModel().collection.insertOne({
          schemaVersion: 1,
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

        // 事务内自动经 runMongoReadPair 串行执行，不触发 ClientSession 并发竞态
        const txPage = await runInTransaction(
          (tx) => repo.findPage({ domain: 'sandbox', since, offset: 0, pageSize: 10, tx }),
          { dialect: 'mongo', datasource: 'log' }
        );
        expect(txPage.total).toBeGreaterThanOrEqual(5);
      });

      it('lists recent events by resourceId with domain isolation, createdAt DESC + _id DESC order, and default limit 20', async () => {
        const dbNow = await getCurrentMongoServerTime(opsEventMongoCollection);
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
        await getMongoModel().collection.insertOne({
          schemaVersion: 1,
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
});
