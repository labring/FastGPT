import { sql } from 'kysely';
import { Mongoose, Schema, Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OpsPerfDomainValues,
  OpsPerfErrorCodeValues,
  OpsPerfEventReasonValues,
  OpsPerfEventStatusValues
} from '@fastgpt/global/common/opsPerf/constants';
import { DatasetSearchEventStagesSchema } from '@fastgpt/global/common/opsPerf/type';
import * as entityIdModule from '@fastgpt/global/common/string/entityId';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { getOceanBaseExecutor } from '@fastgpt/dal/db/oceanbase/base';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  assertLegacyMongoIndexUpgradeInPlace,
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
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { OpsPerfEventRepoToken } from '@fastgpt/dal/db/repos/opsPerfEvent/repo';
import {
  CreateOpsPerfEventWriteSchema,
  type CreateOpsPerfEventWriteInput
} from '@fastgpt/dal/db/repos/opsPerfEvent/repo.type';
import {
  OpsPerfEventCollectionName,
  opsPerfEventMongoCollection,
  type OpsPerfEventMongoDoc
} from '../../../../db/repos/opsPerfEvent/mongo/schema';
import {
  OPS_PERF_EVENT_OCEANBASE_DDL,
  OPS_PERF_EVENT_RESOURCE_OCEANBASE_DDL,
  OpsPerfEventResourceTableName,
  OpsPerfEventTableName,
  type OpsPerfEventsDatabase
} from '../../../../db/repos/opsPerfEvent/oceanbase/table';
import { getDbServerNow as getSharedDbServerNow, parseJsonIfStr } from '../contractHelpers';

const createFutureExpireAt = (baseTime: Date = new Date(), days = 7): Date =>
  new Date(baseTime.getTime() + days * 24 * 3600_000);

const buildLegacyEventSchema = () =>
  new Schema({
    schemaVersion: { type: Number, default: 1 },
    domain: { type: String, required: true, enum: OpsPerfDomainValues },
    createTime: { type: Date, required: true },
    expireAt: { type: Date, required: true },
    reason: { type: String, required: true, enum: OpsPerfEventReasonValues },
    status: { type: String, required: true, enum: OpsPerfEventStatusValues },
    errorCode: { type: String, enum: OpsPerfErrorCodeValues },
    teamId: { type: Schema.Types.ObjectId },
    resourceIds: { type: [String], default: [] },
    totalMs: { type: Number, required: true, min: 0 },
    dims: { type: Object, default: {} },
    stages: { type: Object, default: {} },
    detail: { type: Object, default: {} }
  });

describe('OpsPerfEventRepository Phase 1A dialect, schema purity & contract backend guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('preserves frozen collection name, log datasource, schema options, 5 legacy indexes, and 3 managed tiebreaker indexes', () => {
    expect(OpsPerfEventCollectionName).toBe('ops_perf_events');
    expect(opsPerfEventMongoCollection.datasource).toBe('log');
    expect(opsPerfEventMongoCollection.schema.get('minimize')).toBe(true);
    expect(opsPerfEventMongoCollection.schema.get('timestamps')).toBe(false);
    expect(opsPerfEventMongoCollection.schema.get('versionKey')).toBe(false);
    expect(
      opsPerfEventMongoCollection.indexes.map(({ key, options }) => ({
        key,
        name: options?.name,
        expireAfterSeconds: options?.expireAfterSeconds
      }))
    ).toEqual([
      { key: { domain: 1, createTime: -1 }, name: undefined, expireAfterSeconds: undefined },
      {
        key: { domain: 1, reason: 1, createTime: -1 },
        name: undefined,
        expireAfterSeconds: undefined
      },
      {
        key: { domain: 1, resourceIds: 1, createTime: -1 },
        name: undefined,
        expireAfterSeconds: undefined
      },
      {
        key: { domain: 1, teamId: 1, createTime: -1 },
        name: undefined,
        expireAfterSeconds: undefined
      },
      { key: { expireAt: 1 }, name: undefined, expireAfterSeconds: 0 },
      {
        key: { domain: 1, createTime: -1, _id: -1 },
        name: 'fg_ops_perf_evt_dom_ct_id',
        expireAfterSeconds: undefined
      },
      {
        key: { domain: 1, reason: 1, createTime: -1, _id: -1 },
        name: 'fg_ops_perf_evt_dom_rsn_ct_id',
        expireAfterSeconds: undefined
      },
      {
        key: { domain: 1, resourceIds: 1, createTime: -1, _id: -1 },
        name: 'fg_ops_perf_evt_dom_res_ct_id',
        expireAfterSeconds: undefined
      }
    ]);
  });

  it('routes to OceanBase under oceanbase dialect and rejects foreign mongo DbSessions', async () => {
    const { db, queries } = createMockOceanBaseKysely(async (compiled) => {
      if (compiled.sql.includes('UTC_TIMESTAMP(3)')) {
        return { rows: [{ now_utc: new Date('2026-12-01T00:00:00.000Z') }] };
      }
      return {
        rows: [],
        numAffectedRows: BigInt(1)
      };
    });
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const repo = injectRepo(OpsPerfEventRepoToken);
    const now = new Date();
    const res = await repo.findPage({
      domain: 'dataset.search',
      startTime: now,
      pageNum: 1,
      pageSize: 20
    });
    expect(res).toEqual({ total: 0, list: [] });
    expect(queries.some((query) => query.sql.includes('`ops_perf_events`'))).toBe(true);

    const foreignMongoSession = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'log',
      nativeTx: { engine: 'mongo-mock' }
    }).session;
    await expect(repo.insertManyUnordered({ items: [], tx: foreignMongoSession })).rejects.toThrow(
      /dialect mismatch/i
    );
    await expect(
      repo.findPage({
        domain: 'dataset.search',
        startTime: now,
        tx: foreignMongoSession
      })
    ).rejects.toThrow(/dialect mismatch/i);
  });

  it('registers both mongo and oceanbase backends when OceanBase DDL config is supplied', () => {
    const backends = createContractBackends({
      mongoCollections: [opsPerfEventMongoCollection],
      oceanBaseTables: [OpsPerfEventTableName, OpsPerfEventResourceTableName],
      oceanBaseDdls: [OPS_PERF_EVENT_OCEANBASE_DDL, OPS_PERF_EVENT_RESOURCE_OCEANBASE_DDL],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo', 'oceanbase']);
  });

  it('pushes create_time >= startTime into EXISTS subquery and attributes child-table unique conflicts to ops_perf_event_resources', async () => {
    const startTime = new Date('2026-12-01T00:00:00.000Z');
    const expireAt = createFutureExpireAt(startTime);
    const { db, queries } = createMockOceanBaseKysely(async (compiled) => {
      if (compiled.sql.includes('UTC_TIMESTAMP(3)')) {
        return { rows: [{ now_utc: startTime }] };
      }
      if (compiled.sql.includes('insert into `ops_perf_event_resources`')) {
        throw Object.assign(
          new Error(
            "Duplicate entry 'mock-dup' for key 'ops_perf_event_resources.fg_ops_perf_evt_res_uq'"
          ),
          {
            errno: 1062,
            code: 'ER_DUP_ENTRY'
          }
        );
      }
      return { rows: [], numAffectedRows: BigInt(1) };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const repo = injectRepo(OpsPerfEventRepoToken);
    await repo.findPage({
      domain: 'dataset.search',
      startTime,
      resourceId: 'res-filter-pushdown',
      pageNum: 1,
      pageSize: 10
    });

    const existsQueries = queries.filter((q) => q.sql.includes('exists ('));
    expect(existsQueries).toHaveLength(2);
    for (const q of existsQueries) {
      expect(q.sql).toContain('`ops_perf_event_resources`.`create_time` >= ?');
      expect(q.sql).not.toContain('`ops_perf_event_resources`.`expire_at`');
      // 3 个 Date 参数：主表 create_time >= startTime、预取常量 serverNow（expire_at > serverNow）、子表 create_time >= startTime。
      expect(q.parameters.filter((p) => p instanceof Date)).toHaveLength(3);
    }

    const txSession = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'log',
      nativeTx: { engine: 'ob-mock' }
    }).session;
    let caughtError: unknown;
    try {
      await repo.insertManyUnordered({
        items: [
          {
            domain: 'dataset.search',
            createTime: startTime,
            expireAt,
            reason: 'error',
            status: 'error',
            resourceIds: ['res-dup'],
            totalMs: 12,
            dims: {
              searchMode: 'embedding',
              indexScale: 's_10k',
              usingReRank: false,
              usingExtension: false,
              searchEngine: 'pg'
            },
            stages: {},
            detail: {}
          }
        ],
        tx: txSession
      });
    } catch (error) {
      caughtError = error;
    }
    expect(caughtError).toBeInstanceOf(DbUniqueConflictError);
    expect((caughtError as DbUniqueConflictError).table).toBe(OpsPerfEventResourceTableName);
    expect((caughtError as DbUniqueConflictError).constraint).toBe('fg_ops_perf_evt_res_uq');
  });
});

describe('OpsPerfEventRepository live contract (MongoDB + OceanBase shared mode)', () => {
  const backends = createContractBackends({
    mongoCollections: [opsPerfEventMongoCollection],
    oceanBaseTables: [OpsPerfEventTableName, OpsPerfEventResourceTableName],
    oceanBaseDdls: [OPS_PERF_EVENT_OCEANBASE_DDL, OPS_PERF_EVENT_RESOURCE_OCEANBASE_DDL]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(OpsPerfEventRepoToken);

      const getObLogDb = () =>
        getOceanBaseExecutor<OpsPerfEventsDatabase>({
          runtime: getDbRuntime('oceanbase'),
          datasource: 'log'
        });

      const getDbServerNow = () =>
        getSharedDbServerNow({
          dialect: backend.dialect,
          mongoCollection: opsPerfEventMongoCollection,
          getObDb: getObLogDb
        });

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('inserts unordered batches with optional teamId, supports filtered pagination, and validates inputs atomically', async () => {
        const dbNow = await getDbServerNow();
        const baseTime = new Date(dbNow.getTime() - 120_000);
        const teamId = createEntityId();
        const ds1 = createEntityId();
        const ds2 = createEntityId();

        await repo.insertManyUnordered({
          items: [
            {
              domain: 'dataset.search',
              createTime: new Date(baseTime.getTime() + 1000),
              expireAt: createFutureExpireAt(baseTime),
              reason: 'error',
              status: 'error',
              errorCode: 'EMBEDDING_ERROR',
              teamId: teamId.toUpperCase(),
              resourceIds: [ds1, ds2],
              totalMs: 145.67,
              dims: {
                searchMode: 'mixedRecall',
                indexScale: 'm_100k',
                usingReRank: true,
                usingExtension: false,
                searchEngine: 'pg'
              },
              stages: {
                filter: { offsetMs: 0, ms: 12, callCount: 1 },
                embeddingApi: { offsetMs: 12, ms: 130, errorCount: 1 }
              },
              detail: { datasetCount: 2, queryChars: 16 }
            },
            {
              domain: 'dataset.search',
              createTime: new Date(baseTime.getTime() + 2000),
              expireAt: createFutureExpireAt(baseTime),
              reason: 'degraded',
              status: 'degraded',
              errorCode: 'RERANK_FALLBACK',
              resourceIds: [ds2],
              totalMs: 420.5,
              dims: {
                searchMode: 'embedding',
                indexScale: 'l_500k',
                usingReRank: true,
                usingExtension: true,
                searchEngine: 'pg'
              },
              stages: {},
              detail: {}
            },
            {
              domain: 'dataset.search',
              createTime: new Date(baseTime.getTime() + 3000),
              expireAt: createFutureExpireAt(baseTime),
              reason: 'sample',
              status: 'ok',
              resourceIds: [ds1],
              totalMs: 95,
              dims: {
                searchMode: 'embedding',
                indexScale: 'm_100k',
                usingReRank: false,
                usingExtension: false,
                searchEngine: 'pg'
              },
              stages: {},
              detail: {}
            }
          ]
        });

        if (backend.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<
            OpsPerfEventMongoDoc,
            Model<OpsPerfEventMongoDoc>
          >(opsPerfEventMongoCollection);
          const withTeamRaw = await model.collection.findOne({ reason: 'error' });
          expect(withTeamRaw?.teamId).toBeInstanceOf(Types.ObjectId);
          expect(String(withTeamRaw?.teamId)).toBe(teamId);
          expect(Object.hasOwn(withTeamRaw!, '__v')).toBe(false);

          const withoutTeamRaw = await model.collection.findOne({ reason: 'degraded' });
          expect(Object.hasOwn(withoutTeamRaw!, 'teamId')).toBe(false);
          expect(withoutTeamRaw).not.toHaveProperty('stages');
          expect(withoutTeamRaw).not.toHaveProperty('detail');
        } else {
          const withTeamRaw = await getObLogDb()
            .selectFrom(OpsPerfEventTableName)
            .select(['_id', 'team_id'])
            .where('reason', '=', 'error')
            .executeTakeFirst();
          expect(withTeamRaw?.team_id).toBe(teamId);

          const childRows = await getObLogDb()
            .selectFrom(OpsPerfEventResourceTableName)
            .select(['resource_id'])
            .where('event_id', '=', withTeamRaw!._id)
            .execute();
          expect(childRows.map((row) => row.resource_id.toString('utf8')).sort()).toEqual(
            [ds1, ds2].sort()
          );

          const withoutTeamRaw = await getObLogDb()
            .selectFrom(OpsPerfEventTableName)
            .select(['team_id', 'stages', 'detail'])
            .where('reason', '=', 'degraded')
            .executeTakeFirst();
          expect(withoutTeamRaw?.team_id).toBeNull();
          expect(parseJsonIfStr(withoutTeamRaw?.stages)).toEqual({});
          expect(parseJsonIfStr(withoutTeamRaw?.detail)).toEqual({});
        }

        // 分页降序排序（createTime: -1）
        const page1 = await repo.findPage({
          domain: 'dataset.search',
          startTime: baseTime,
          pageNum: 1,
          pageSize: 2,
          useReadReplica: true
        });
        expect(page1.total).toBe(3);
        expect(page1.list.map((e) => e.reason)).toEqual(['sample', 'degraded']);

        const page2 = await repo.findPage({
          domain: 'dataset.search',
          startTime: baseTime,
          pageNum: 2,
          pageSize: 2
        });
        expect(page2.total).toBe(3);
        expect(page2.list).toHaveLength(1);
        expect(page2.list[0]?.reason).toBe('error');
        expect(page2.list[0]?.teamId).toBe(teamId);

        // 组合过滤：reason / searchMode / indexScale / resourceId
        const byResource = await repo.findPage({
          domain: 'dataset.search',
          startTime: baseTime,
          resourceId: ds1,
          searchMode: 'embedding',
          indexScale: 'm_100k',
          pageNum: 1,
          pageSize: 10
        });
        expect(byResource.total).toBe(1);
        expect(byResource.list[0]?.reason).toBe('sample');

        // MongoDB 依赖原生 expireAt TTL 索引异步清理；OceanBase 无原生 TTL 索引，在按域与按资源分页中内联排除未清理过期行
        if (backend.dialect === 'oceanbase') {
          const expiredEventId = createEntityId();
          const expiredAt = new Date(dbNow.getTime() - 1_500);
          const expiredCreateTime = new Date(baseTime.getTime() + 4000);
          await ctx.insertRawRow({
            table: OpsPerfEventCollectionName,
            row: {
              _id: expiredEventId,
              schema_version: 1,
              domain: 'dataset.search',
              create_time: expiredCreateTime,
              expire_at: expiredAt,
              reason: 'error',
              status: 'error',
              team_id: null,
              resource_ids: JSON.stringify([ds1]),
              total_ms: 999,
              dim_search_mode: 'embedding',
              dim_index_scale: 'm_100k',
              dims: JSON.stringify({
                searchMode: 'embedding',
                indexScale: 'm_100k',
                usingReRank: false,
                usingExtension: false,
                searchEngine: 'pg'
              }),
              stages: JSON.stringify({}),
              detail: JSON.stringify({})
            }
          });
          await getObLogDb()
            .insertInto(OpsPerfEventResourceTableName)
            .values({
              _id: createEntityId(),
              event_id: expiredEventId,
              domain: 'dataset.search',
              create_time: expiredCreateTime,
              expire_at: expiredAt,
              resource_id: Buffer.from(ds1, 'utf8')
            })
            .execute();
        }

        const activeDomainPage = await repo.findPage({
          domain: 'dataset.search',
          startTime: baseTime,
          pageNum: 1,
          pageSize: 10
        });
        expect(activeDomainPage.total).toBe(3);

        let activeByRes: Awaited<ReturnType<typeof repo.findPage>> | undefined;
        if (backend.dialect === 'oceanbase') {
          const obLogDb = getObLogDb();
          // 临时写入同域 'dataset.search' 分布于过去 7 天的活跃噪声行并 ANALYZE，
          // 配合常量绑定 serverNow 验证主索引命中（严格拒绝 fg_ops_perf_evt_expire 与 TABLE FULL SCAN）
          // 及 EXISTS 子查询覆盖索引半连接（不回读 ops_perf_event_resources.expire_at）。
          const noiseRows = Array.from({ length: 240 }, (_, idx) => ({
            eventId: createEntityId(),
            noiseTime: new Date(baseTime.getTime() - (idx + 1) * 2_520_000),
            noiseRes: `noise-res-${idx}`
          }));
          const noiseIds = noiseRows.map((row) => row.eventId);
          const noiseExpireAt = createFutureExpireAt(baseTime);
          try {
            await obLogDb
              .insertInto(OpsPerfEventTableName)
              .values(
                noiseRows.map((row) => ({
                  _id: row.eventId,
                  schema_version: 1,
                  domain: 'dataset.search',
                  create_time: row.noiseTime,
                  expire_at: noiseExpireAt,
                  reason: 'sample',
                  status: 'ok',
                  error_code: null,
                  team_id: null,
                  resource_ids: JSON.stringify([row.noiseRes]),
                  total_ms: 10,
                  dim_search_mode: 'embedding',
                  dim_index_scale: 's_10k',
                  dims: JSON.stringify({}),
                  stages: JSON.stringify({}),
                  detail: JSON.stringify({})
                }))
              )
              .execute();
            await obLogDb
              .insertInto(OpsPerfEventResourceTableName)
              .values(
                noiseRows.map((row) => ({
                  _id: createEntityId(),
                  event_id: row.eventId,
                  domain: 'dataset.search',
                  create_time: row.noiseTime,
                  expire_at: noiseExpireAt,
                  resource_id: Buffer.from(row.noiseRes, 'utf8')
                }))
              )
              .execute();
            await sql`ANALYZE TABLE \`ops_perf_events\``.execute(obLogDb);
            await sql`ANALYZE TABLE \`ops_perf_event_resources\``.execute(obLogDb);
            const explainCapture = createOceanBaseExplainCapture<OpsPerfEventsDatabase>({
              executor: obLogDb,
              repoToken: OpsPerfEventRepoToken,
              datasource: 'log'
            });
            const capturedQueries = await explainCapture.captureNonTx(async () => {
              activeByRes = await repo.findPage({
                domain: 'dataset.search',
                startTime: baseTime,
                resourceId: ds1,
                searchMode: 'embedding',
                indexScale: 'm_100k',
                pageNum: 1,
                pageSize: 10
              });
            });
            const queryPlans = (await explainCapture.explainQueries(capturedQueries)).filter(
              (item) => item.sql.includes('ops_perf_events')
            );
            expect(queryPlans).toHaveLength(2);
            const countPlan = queryPlans.find((item) =>
              item.sql.toLowerCase().includes('count(*)')
            );
            const pagePlan = queryPlans.find(
              (item) =>
                item.sql.toLowerCase().includes('select') &&
                item.sql.includes('ops_perf_event_resources') &&
                item.sql.toLowerCase().includes('order by') &&
                item.sql.toLowerCase().includes('limit')
            );
            expect(countPlan, 'missing COUNT(*) plan with resourceId').toBeDefined();
            expect(pagePlan, 'missing page plan with resourceId').toBeDefined();
            for (const entry of queryPlans) {
              expect(entry.sql).not.toContain('ops_perf_event_resources`.`expire_at');
              expect(entry.plan).toContain('ops_perf_event_resources');
              expect(entry.plan).toContain('fg_ops_perf_evt_res_lookup');
              expect(entry.plan).not.toContain('fg_ops_perf_evt_expire');
              expect(entry.plan).not.toMatch(/TABLE FULL SCAN/i);
            }

            // 无资源条件的分页（配套 COUNT + 排序页）必须命中 fg_ops_perf_evt_dom_ct_id，严禁回退 fg_ops_perf_evt_expire 或全表扫。
            let activeNoRes: Awaited<ReturnType<typeof repo.findPage>> | undefined;
            const noResQueries = await explainCapture.captureNonTx(async () => {
              activeNoRes = await repo.findPage({
                domain: 'dataset.search',
                startTime: baseTime,
                pageNum: 1,
                pageSize: 10
              });
            });
            expect(activeNoRes?.total).toBe(3);
            const noResPlans = (await explainCapture.explainQueries(noResQueries)).filter((item) =>
              item.sql.includes('ops_perf_events')
            );
            expect(noResPlans).toHaveLength(2);
            for (const entry of noResPlans) {
              expect(entry.plan).toContain('fg_ops_perf_evt_dom_ct_id');
              expect(entry.plan).not.toContain('fg_ops_perf_evt_expire');
              expect(entry.plan).not.toMatch(/TABLE FULL SCAN/i);
            }

            // 按 reason 过滤的分页（配套 COUNT + 排序页）必须命中 fg_ops_perf_evt_dom_rsn_ct_id，严禁回退 fg_ops_perf_evt_expire。
            let reasonRes: Awaited<ReturnType<typeof repo.findPage>> | undefined;
            const reasonQueries = await explainCapture.captureNonTx(async () => {
              reasonRes = await repo.findPage({
                domain: 'dataset.search',
                startTime: baseTime,
                reason: 'degraded',
                pageNum: 1,
                pageSize: 10
              });
            });
            expect(reasonRes?.total).toBe(1);
            const reasonPlans = (await explainCapture.explainQueries(reasonQueries)).filter(
              (item) => item.sql.includes('ops_perf_events')
            );
            expect(reasonPlans).toHaveLength(2);
            for (const entry of reasonPlans) {
              expect(entry.plan).toContain('fg_ops_perf_evt_dom_rsn_ct_id');
              expect(entry.plan).not.toContain('fg_ops_perf_evt_expire');
              expect(entry.plan).not.toMatch(/TABLE FULL SCAN/i);
            }
          } finally {
            await obLogDb
              .deleteFrom(OpsPerfEventResourceTableName)
              .where('event_id', 'in', noiseIds)
              .execute();
            await obLogDb.deleteFrom(OpsPerfEventTableName).where('_id', 'in', noiseIds).execute();
          }
        } else {
          activeByRes = await repo.findPage({
            domain: 'dataset.search',
            startTime: baseTime,
            resourceId: ds1,
            searchMode: 'embedding',
            indexScale: 'm_100k',
            pageNum: 1,
            pageSize: 10
          });
        }
        expect(activeByRes?.total).toBe(1);
        expect(activeByRes?.list[0]?.reason).toBe('sample');

        // 超大 pageNum（乘积超 MAX_SAFE_INTEGER / 溢出 Infinity）：OceanBase 防 SeekDB INT64 OFFSET 溢出返回空页 + 准确总数。
        if (backend.dialect === 'oceanbase') {
          for (const overflowPageNum of [Number.MAX_SAFE_INTEGER, 1e308]) {
            const overflowPage = await repo.findPage({
              domain: 'dataset.search',
              startTime: baseTime,
              pageNum: overflowPageNum,
              pageSize: 10
            });
            expect(overflowPage).toEqual({ total: 3, list: [] });
          }
        }

        // NO-PAD 精确字节比较：尾随空格不应命中 reason / searchMode / indexScale。
        expect(
          await repo.findPage({
            domain: 'dataset.search',
            startTime: baseTime,
            reason: 'degraded ' as Parameters<typeof repo.findPage<'dataset.search'>>[0]['reason'],
            pageNum: 1,
            pageSize: 10
          })
        ).toEqual({ total: 0, list: [] });
        expect(
          await repo.findPage({
            domain: 'dataset.search',
            startTime: baseTime,
            searchMode: 'embedding ' as Parameters<
              typeof repo.findPage<'dataset.search'>
            >[0]['searchMode'],
            pageNum: 1,
            pageSize: 10
          })
        ).toEqual({ total: 0, list: [] });
        expect(
          await repo.findPage({
            domain: 'dataset.search',
            startTime: baseTime,
            indexScale: 'm_100k ' as Parameters<
              typeof repo.findPage<'dataset.search'>
            >[0]['indexScale'],
            pageNum: 1,
            pageSize: 10
          })
        ).toEqual({ total: 0, list: [] });

        const byReason = await repo.findPage({
          domain: 'dataset.search',
          startTime: baseTime,
          reason: 'degraded',
          pageNum: 1,
          pageSize: 10
        });
        expect(byReason.total).toBe(1);
        expect(byReason.list[0]?.errorCode).toBe('RERANK_FALLBACK');

        // 写契约原子预校验与分片 ordered:false + throwOnValidationError:true
        const protoPoisonedEventStages: Record<string, { offsetMs: number; ms: number }> = {};
        Object.defineProperty(protoPoisonedEventStages, '__proto__', {
          value: { offsetMs: 0, ms: 10 },
          enumerable: true,
          configurable: true,
          writable: true
        });
        const protoPoisonedEventDetail: Record<string, number> = {};
        Object.defineProperty(protoPoisonedEventDetail, '__proto__', {
          value: 1,
          enumerable: true,
          configurable: true,
          writable: true
        });
        for (const badEvent of [
          {
            domain: 'dataset.embedding' as const,
            createTime: baseTime,
            expireAt: createFutureExpireAt(baseTime),
            reason: 'error' as const,
            status: 'error' as const,
            totalMs: 50,
            dims: { model: 'invalid' },
            stages: {},
            detail: {},
            teamId: 'not-valid-24-hex'
          },
          {
            domain: 'dataset.search' as const,
            createTime: baseTime,
            expireAt: createFutureExpireAt(baseTime),
            reason: 'error' as const,
            status: 'error' as const,
            totalMs: 50,
            dims: {
              searchMode: 'embedding' as const,
              indexScale: 's_10k' as const,
              usingReRank: false,
              usingExtension: false,
              searchEngine: 'pg' as const
            },
            stages: protoPoisonedEventStages,
            detail: {}
          },
          {
            domain: 'dataset.search' as const,
            createTime: baseTime,
            expireAt: createFutureExpireAt(baseTime),
            reason: 'error' as const,
            status: 'error' as const,
            totalMs: 50,
            dims: {
              searchMode: 'embedding' as const,
              indexScale: 's_10k' as const,
              usingReRank: false,
              usingExtension: false,
              searchEngine: 'pg' as const
            },
            stages: { filter: { offsetMs: 0, ms: 10, callCount: 0 } },
            detail: {}
          },
          {
            domain: 'dataset.search' as const,
            createTime: baseTime,
            expireAt: createFutureExpireAt(baseTime),
            reason: 'error' as const,
            status: 'error' as const,
            totalMs: 50,
            dims: {
              searchMode: 'embedding' as const,
              indexScale: 's_10k' as const,
              usingReRank: false,
              usingExtension: false,
              searchEngine: 'pg' as const
            },
            stages: {},
            detail: { totalIndexCount: Infinity }
          },
          {
            domain: 'dataset.embedding' as const,
            createTime: baseTime,
            expireAt: createFutureExpireAt(baseTime),
            reason: 'error' as const,
            status: 'error' as const,
            totalMs: 50,
            dims: { model: 'valid' },
            stages: {},
            detail: protoPoisonedEventDetail
          }
        ]) {
          const validItem: CreateOpsPerfEventWriteInput = {
            domain: 'dataset.embedding',
            createTime: baseTime,
            expireAt: createFutureExpireAt(baseTime),
            reason: 'error',
            status: 'error',
            totalMs: 50,
            dims: { model: 'valid' },
            stages: {},
            detail: {}
          };
          const invalidItem = { ...validItem };
          Object.assign(invalidItem, badEvent);
          await expect(
            repo.insertManyUnordered({ items: [validItem, invalidItem] })
          ).rejects.toThrow();
        }
        // 严格域写契约拒绝未知键、非法枚举与跨域字段串写（通过 Schema 直接验证无类型强转）
        for (const badRawEvent of [
          {
            domain: 'dataset.search',
            createTime: baseTime,
            expireAt: createFutureExpireAt(baseTime),
            reason: 'error',
            status: 'error',
            totalMs: 50,
            dims: {
              searchMode: 'invalid_mode',
              indexScale: 's_10k',
              usingReRank: false,
              usingExtension: false,
              searchEngine: 'pg'
            },
            stages: {},
            detail: {}
          },
          {
            domain: 'dataset.search',
            createTime: baseTime,
            expireAt: createFutureExpireAt(baseTime),
            reason: 'error',
            status: 'error',
            totalMs: 50,
            dims: {
              searchMode: 'embedding',
              indexScale: 's_10k',
              usingReRank: false,
              usingExtension: false,
              searchEngine: 'pg'
            },
            stages: { 'bad.stage': { offsetMs: 0, ms: 10 } },
            detail: {}
          },
          {
            domain: 'dataset.embedding',
            createTime: baseTime,
            expireAt: createFutureExpireAt(baseTime),
            reason: 'error',
            status: 'error',
            totalMs: 50,
            dims: { model: 'valid' },
            stages: {},
            detail: { totalIndexCount: 100 }
          },
          {
            domain: 'dataset.search',
            createTime: baseTime,
            expireAt: createFutureExpireAt(baseTime),
            reason: 'sample',
            status: 'ok',
            totalMs: 50,
            dims: {
              searchMode: 'embedding',
              indexScale: 's_10k',
              usingReRank: false,
              usingExtension: false,
              searchEngine: 'pg'
            },
            stages: {},
            detail: { resultCount: '2' }
          },
          {
            domain: 'dataset.rerank',
            createTime: baseTime,
            expireAt: createFutureExpireAt(baseTime),
            reason: 'error',
            status: 'error',
            totalMs: 50,
            dims: { model: 'bge', hasSynonym: false },
            stages: { filter: { offsetMs: 0, ms: 10 } },
            detail: {}
          },
          {
            domain: 'dataset.search',
            createTime: baseTime,
            expireAt: createFutureExpireAt(baseTime),
            reason: 'error',
            status: 'error',
            totalMs: 50,
            dims: {
              searchMode: 'embedding',
              indexScale: 's_10k',
              usingReRank: false,
              usingExtension: false,
              searchEngine: 'pg'
            },
            stages: { vectorPipeline: { offsetMs: 0, ms: 10 } },
            detail: {}
          },
          {
            domain: 'dataset.search',
            createTime: baseTime,
            expireAt: createFutureExpireAt(baseTime),
            reason: 'error',
            status: 'error',
            totalMs: 50,
            dims: {
              searchMode: 'embedding',
              indexScale: 's_10k',
              usingReRank: false,
              usingExtension: false,
              searchEngine: 'pg'
            },
            stages: { filter: { offsetMs: 0, ms: 10, endOffsetMs: Infinity } },
            detail: {}
          }
        ]) {
          expect(() => CreateOpsPerfEventWriteSchema.parse(badRawEvent)).toThrow();
        }
        const allEventStages = Object.fromEntries(
          Object.keys(DatasetSearchEventStagesSchema.shape).map((key) => [
            key,
            { offsetMs: 0, ms: 10 }
          ])
        );
        const parsedAllStagesEvent = CreateOpsPerfEventWriteSchema.parse({
          domain: 'dataset.search',
          createTime: baseTime,
          expireAt: createFutureExpireAt(baseTime),
          reason: 'sample',
          status: 'ok',
          totalMs: 50,
          dims: {
            searchMode: 'embedding',
            indexScale: 's_10k',
            usingReRank: false,
            usingExtension: false,
            searchEngine: 'pg'
          },
          stages: allEventStages,
          detail: {}
        });
        expect(Object.keys(parsedAllStagesEvent.stages)).toEqual(
          Object.keys(DatasetSearchEventStagesSchema.shape)
        );
        expect(await repo.findPage({ domain: 'dataset.embedding', startTime: baseTime })).toEqual({
          total: 0,
          list: []
        });

        // 严格域写契约双端（embedding / queryExtension）读写往返验证
        await repo.insertManyUnordered({
          items: [
            {
              domain: 'dataset.embedding',
              createTime: baseTime,
              expireAt: createFutureExpireAt(baseTime),
              reason: 'sample',
              status: 'ok',
              totalMs: 32,
              dims: { model: 'text-embedding-3-small' },
              stages: {},
              detail: { inputCount: 3, tokens: 120 }
            },
            {
              domain: 'dataset.queryExtension',
              createTime: baseTime,
              expireAt: createFutureExpireAt(baseTime),
              reason: 'degraded',
              status: 'degraded',
              errorCode: 'QUERY_EXTENSION_FALLBACK',
              totalMs: 210,
              dims: { model: 'gpt-4o-mini' },
              stages: {},
              detail: { inputTokens: 80, outputTokens: 20, generatedCount: 3, invalidJson: false }
            }
          ]
        });
        const embPage = await repo.findPage({
          domain: 'dataset.embedding',
          startTime: baseTime
        });
        expect(embPage.list[0]?.detail).toEqual({ inputCount: 3, tokens: 120 });
        const extPage = await repo.findPage({
          domain: 'dataset.queryExtension',
          startTime: baseTime
        });
        expect(extPage.list[0]?.detail).toEqual({
          inputTokens: 80,
          outputTokens: 20,
          generatedCount: 3,
          invalidJson: false
        });

        // >500 条分片写入验证
        const bulk520 = Array.from({ length: 520 }, (_, idx) => ({
          domain: 'dataset.rerank' as const,
          createTime: new Date(baseTime.getTime() + idx),
          expireAt: createFutureExpireAt(baseTime),
          reason: 'sample' as const,
          status: 'ok' as const,
          totalMs: idx,
          dims: { model: 'bge-reranker', hasSynonym: false },
          stages: {},
          detail: {}
        }));

        if (backend.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<
            OpsPerfEventMongoDoc,
            Model<OpsPerfEventMongoDoc>
          >(opsPerfEventMongoCollection);
          const insertSpy = vi.spyOn(model, 'insertMany');
          try {
            await repo.insertManyUnordered({ items: bulk520 });
            expect(insertSpy).toHaveBeenCalledTimes(2);
            for (const index of [1, 2]) {
              expect(insertSpy).toHaveBeenNthCalledWith(
                index,
                expect.any(Array),
                expect.objectContaining({ ordered: false, throwOnValidationError: true })
              );
            }
          } finally {
            insertSpy.mockRestore();
          }
        } else {
          await repo.insertManyUnordered({ items: bulk520 });
        }
        const rerankPage = await repo.findPage({
          domain: 'dataset.rerank',
          startTime: baseTime,
          pageNum: 1,
          pageSize: 10
        });
        expect(rerankPage.total).toBe(520);
        expect(rerankPage.list).toHaveLength(10);
      });

      it('normalizes legacy null fields, unknown errorCode, and warns-and-skips corrupted rows', async () => {
        const dbNow = await getDbServerNow();
        const baseTime = new Date(dbNow.getTime() - 60_000);
        const legacyId = new Types.ObjectId();

        await ctx.insertRawRow({
          table: OpsPerfEventCollectionName,
          row:
            backend.dialect === 'mongo'
              ? {
                  _id: legacyId,
                  schemaVersion: null,
                  domain: 'dataset.search',
                  createTime: baseTime,
                  expireAt: createFutureExpireAt(baseTime),
                  reason: 'sample',
                  status: 'ok',
                  errorCode: 'HISTORICAL_UNKNOWN_ERROR_CODE',
                  teamId: null,
                  resourceIds: null,
                  totalMs: 410,
                  dims: {
                    searchMode: 'fullTextRecall',
                    indexScale: 's_10k',
                    usingReRank: null,
                    usingExtension: null,
                    searchEngine: null
                  },
                  stages: {
                    filter: {
                      offsetMs: 0,
                      ms: 20,
                      endOffsetMs: null,
                      callCount: null,
                      errorCount: null
                    },
                    postProcess: null
                  },
                  detail: {
                    totalIndexCount: 3500,
                    datasetCount: 1,
                    pgUsesHnsw: null,
                    rerankModel: null,
                    queryExtModel: null,
                    resultCount: 4
                  }
                }
              : {
                  _id: legacyId.toHexString(),
                  schema_version: 1,
                  domain: 'dataset.search',
                  create_time: baseTime,
                  expire_at: createFutureExpireAt(baseTime),
                  reason: 'sample',
                  status: 'ok',
                  error_code: 'HISTORICAL_UNKNOWN_ERROR_CODE',
                  team_id: null,
                  resource_ids: null,
                  total_ms: 410,
                  dim_search_mode: 'fullTextRecall',
                  dim_index_scale: 's_10k',
                  dims: JSON.stringify({
                    searchMode: 'fullTextRecall',
                    indexScale: 's_10k',
                    usingReRank: null,
                    usingExtension: null,
                    searchEngine: null
                  }),
                  stages: JSON.stringify({
                    filter: {
                      offsetMs: 0,
                      ms: 20,
                      endOffsetMs: null,
                      callCount: null,
                      errorCount: null
                    },
                    postProcess: null
                  }),
                  detail: JSON.stringify({
                    totalIndexCount: 3500,
                    datasetCount: 1,
                    pgUsesHnsw: null,
                    rerankModel: null,
                    queryExtModel: null,
                    resultCount: 4
                  })
                }
        });

        // 损坏记录（同索引前缀匹配后由 parseList 隔离跳过）
        await ctx.insertRawRow({
          table: OpsPerfEventCollectionName,
          row:
            backend.dialect === 'mongo'
              ? {
                  _id: new Types.ObjectId(),
                  domain: 'dataset.search',
                  createTime: baseTime,
                  expireAt: baseTime.toISOString(),
                  reason: 'error',
                  status: 'error',
                  totalMs: 100,
                  dims: {},
                  stages: {},
                  detail: {}
                }
              : {
                  _id: createEntityId(),
                  schema_version: 1,
                  domain: 'dataset.search',
                  create_time: baseTime,
                  expire_at: createFutureExpireAt(baseTime),
                  reason: 'error',
                  status: 'error',
                  total_ms: -1,
                  dims: JSON.stringify({}),
                  stages: JSON.stringify({}),
                  detail: JSON.stringify({})
                }
        });

        const page = await repo.findPage({
          domain: 'dataset.search',
          startTime: baseTime,
          pageNum: 1,
          pageSize: 10
        });
        expect(page.total).toBe(2);
        expect(page.list).toHaveLength(1);
        const item = page.list[0]!;
        expect(item._id).toBe(String(legacyId));
        expect(item.schemaVersion).toBe(1);
        expect(item.errorCode).toBeUndefined();
        expect(item.teamId).toBeUndefined();
        expect(item.resourceIds).toEqual([]);
        expect(item.dims).toEqual({
          searchMode: 'fullTextRecall',
          indexScale: 's_10k',
          usingReRank: false,
          usingExtension: false,
          searchEngine: 'unknown'
        });
        expect(item.stages.filter).toEqual({
          offsetMs: 0,
          ms: 20,
          endOffsetMs: undefined,
          callCount: undefined,
          errorCount: undefined
        });
        expect(item.stages.postProcess).toBeUndefined();
        expect(item.detail.pgUsesHnsw).toBeUndefined();
        expect(item.detail.rerankModel).toBeUndefined();

        // 滚动升级未知 reason/status 读路径安全回退为 unknown 并保留记录；写契约仍严格拒绝
        const futureEnumId = new Types.ObjectId();
        await ctx.insertRawRow({
          table: OpsPerfEventCollectionName,
          row:
            backend.dialect === 'mongo'
              ? {
                  _id: futureEnumId,
                  domain: 'dataset.search',
                  createTime: new Date(baseTime.getTime() + 1000),
                  expireAt: createFutureExpireAt(baseTime),
                  reason: 'future_reason',
                  status: 'future_status',
                  errorCode: 'FUTURE_CODE',
                  totalMs: 88,
                  dims: {},
                  stages: {},
                  detail: {}
                }
              : {
                  _id: futureEnumId.toHexString(),
                  schema_version: 1,
                  domain: 'dataset.search',
                  create_time: new Date(baseTime.getTime() + 1000),
                  expire_at: createFutureExpireAt(baseTime),
                  reason: 'future_reason',
                  status: 'future_status',
                  error_code: 'FUTURE_CODE',
                  total_ms: 88,
                  dims: JSON.stringify({}),
                  stages: JSON.stringify({}),
                  detail: JSON.stringify({})
                }
        });
        const futurePage = await repo.findPage({
          domain: 'dataset.search',
          startTime: new Date(baseTime.getTime() + 1000),
          pageNum: 1,
          pageSize: 10
        });
        expect(futurePage.list).toHaveLength(1);
        expect(futurePage.list[0]).toMatchObject({
          _id: String(futureEnumId),
          reason: 'unknown',
          status: 'unknown',
          errorCode: undefined
        });
        const baseEventWrite = {
          domain: 'dataset.search' as const,
          createTime: baseTime,
          expireAt: createFutureExpireAt(baseTime),
          reason: 'sample' as const,
          status: 'ok' as const,
          totalMs: 10,
          dims: {
            searchMode: 'embedding' as const,
            indexScale: 's_10k' as const,
            usingReRank: false,
            usingExtension: false,
            searchEngine: 'pg' as const
          }
        };
        expect(CreateOpsPerfEventWriteSchema.safeParse(baseEventWrite).success).toBe(true);

        const invalidReason = CreateOpsPerfEventWriteSchema.safeParse({
          ...baseEventWrite,
          reason: 'future_reason'
        });
        expect(invalidReason.success).toBe(false);
        if (!invalidReason.success) {
          expect(invalidReason.error.issues).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ code: 'invalid_value', path: ['reason'] })
            ])
          );
        }

        const invalidStatus = CreateOpsPerfEventWriteSchema.safeParse({
          ...baseEventWrite,
          status: 'future_status'
        });
        expect(invalidStatus.success).toBe(false);
        if (!invalidStatus.success) {
          expect(invalidStatus.error.issues).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ code: 'invalid_value', path: ['status'] })
            ])
          );
        }

        const invalidErrorCode = CreateOpsPerfEventWriteSchema.safeParse({
          ...baseEventWrite,
          errorCode: 'FUTURE_CODE'
        });
        expect(invalidErrorCode.success).toBe(false);
        if (!invalidErrorCode.success) {
          expect(invalidErrorCode.error.issues).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ code: 'invalid_value', path: ['errorCode'] })
            ])
          );
        }
      });

      it('commits and rolls back log transactions, handles active tx writes/reads, and rejects main DbSession', async () => {
        const baseTime = await getDbServerNow();

        const sampleItem: CreateOpsPerfEventWriteInput = {
          domain: 'dataset.search' as const,
          createTime: baseTime,
          expireAt: createFutureExpireAt(baseTime),
          reason: 'error' as const,
          status: 'error' as const,
          errorCode: 'SEARCH_ERROR' as const,
          totalMs: 88,
          dims: {
            searchMode: 'embedding',
            indexScale: 's_10k',
            usingReRank: false,
            usingExtension: false,
            searchEngine: 'pg'
          },
          stages: {},
          detail: {}
        };

        if (backend.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<
            OpsPerfEventMongoDoc,
            Model<OpsPerfEventMongoDoc>
          >(opsPerfEventMongoCollection);
          const insertSpy = vi.spyOn(model, 'insertMany');
          try {
            await runInTransaction(
              async (tx) => {
                await repo.insertManyUnordered({ items: [sampleItem], tx });
                const inTxPage = await repo.findPage({
                  domain: 'dataset.search',
                  startTime: baseTime,
                  tx,
                  useReadReplica: true
                });
                expect(inTxPage.total).toBe(1);
              },
              { datasource: 'log' }
            );
            expect(insertSpy).toHaveBeenCalledWith(
              expect.any(Array),
              expect.objectContaining({ ordered: true })
            );
          } finally {
            insertSpy.mockRestore();
          }
        } else {
          await runInTransaction(
            async (tx) => {
              expect(tx.dialect).toBe('oceanbase');
              await repo.insertManyUnordered({ items: [sampleItem], tx });
              const inTxPage = await repo.findPage({
                domain: 'dataset.search',
                startTime: baseTime,
                tx,
                useReadReplica: true
              });
              expect(inTxPage.total).toBe(1);
            },
            { datasource: 'log' }
          );
        }

        // 2. 事务回滚丢弃写入
        await expect(
          runInTransaction(
            async (tx) => {
              await repo.insertManyUnordered({
                items: [
                  {
                    ...sampleItem,
                    createTime: new Date(baseTime.getTime() + 5000),
                    resourceIds: ['rb-res-1']
                  }
                ],
                tx
              });
              throw new Error('simulated event tx rollback');
            },
            { datasource: 'log' }
          )
        ).rejects.toThrow('simulated event tx rollback');
        expect((await repo.findPage({ domain: 'dataset.search', startTime: baseTime })).total).toBe(
          1
        );

        if (backend.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<
            OpsPerfEventMongoDoc,
            Model<OpsPerfEventMongoDoc>
          >(opsPerfEventMongoCollection);
          const nonTxSession = await model.db.startSession();
          try {
            const { session: managedLogNonTx } = createManagedDbSession({
              dialect: 'mongo',
              datasource: 'log',
              nativeTx: nonTxSession
            });
            await repo.insertManyUnordered({
              items: [{ ...sampleItem, createTime: new Date(baseTime.getTime() + 6000) }],
              tx: managedLogNonTx
            });
            expect(
              (
                await repo.findPage({
                  domain: 'dataset.search',
                  startTime: baseTime,
                  tx: managedLogNonTx
                })
              ).total
            ).toBe(2);
          } finally {
            await nonTxSession.endSession();
          }
        } else {
          const resCountRow = await getObLogDb()
            .selectFrom(OpsPerfEventResourceTableName)
            .select(sql<string>`COUNT(*)`.as('cnt'))
            .where('resource_id', '=', Buffer.from('rb-res-1', 'utf8'))
            .executeTakeFirst();
          expect(Number(resCountRow?.cnt ?? 0)).toBe(0);
        }

        const foreignDialectTx = createManagedDbSession({
          dialect: backend.dialect === 'mongo' ? 'oceanbase' : 'mongo',
          datasource: 'log',
          nativeTx: { engine: 'foreign-mock' }
        }).session;
        await expect(repo.insertManyUnordered({ items: [], tx: foreignDialectTx })).rejects.toThrow(
          /dialect mismatch/i
        );

        // 4. 传入 main DbSession 必须严格拒绝（含空入参短路路径）
        await runInTransaction(
          async (mainTx) => {
            await expect(repo.insertManyUnordered({ items: [], tx: mainTx })).rejects.toThrow(
              /datasource mismatch/i
            );
            await expect(
              repo.findPage({ domain: 'dataset.search', startTime: baseTime, tx: mainTx })
            ).rejects.toThrow(/datasource mismatch/i);
          },
          { datasource: 'main' }
        );
      });

      it('stores trailing-space and backslash resourceIds without 1062 collision and matches exact bytes in findPage and EXPLAIN', async () => {
        const now = await getDbServerNow();
        const startTime = new Date(now.getTime() - 60_000);
        const expireAt = createFutureExpireAt(now);
        const baseItem = {
          domain: 'dataset.search' as const,
          createTime: now,
          expireAt,
          reason: 'sample' as const,
          status: 'ok' as const,
          totalMs: 12,
          dims: {
            searchMode: 'embedding' as const,
            indexScale: 's_10k' as const,
            usingReRank: false,
            usingExtension: false,
            searchEngine: 'pg' as const
          },
          stages: {},
          detail: {}
        };

        await repo.insertManyUnordered({
          items: [
            {
              ...baseItem,
              createTime: new Date(now.getTime() - 3_000),
              resourceIds: ['ds1', 'ds1 ', 'ds\\1']
            },
            {
              ...baseItem,
              createTime: new Date(now.getTime() - 2_000),
              resourceIds: ['ds1 ']
            },
            {
              ...baseItem,
              createTime: new Date(now.getTime() - 1_000),
              resourceIds: ['ds\\\\1']
            }
          ]
        });

        // 查询 'ds1' 必须精确排除仅包含 'ds1 ' 的记录。
        const exactDs1 = await repo.findPage({
          domain: 'dataset.search',
          startTime,
          resourceId: 'ds1',
          pageNum: 1,
          pageSize: 10
        });
        expect(exactDs1.total).toBe(1);
        expect(exactDs1.list[0]?.resourceIds).toEqual(['ds1', 'ds1 ', 'ds\\1']);

        // 查询 'ds\\1' 必须精确命中单反斜杠记录，排除双反斜杠 'ds\\\\1'。
        const exactSlash = await repo.findPage({
          domain: 'dataset.search',
          startTime,
          resourceId: 'ds\\1',
          pageNum: 1,
          pageSize: 10
        });
        expect(exactSlash.total).toBe(1);
        expect(exactSlash.list[0]?.resourceIds).toEqual(['ds1', 'ds1 ', 'ds\\1']);

        if (backend.dialect === 'oceanbase') {
          const obLogDb = getObLogDb();
          await runInTransaction(
            async (tx) => {
              const txDb = getOceanBaseExecutor<OpsPerfEventsDatabase>({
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
                const slashInMode = await repo.findPage({
                  domain: 'dataset.search',
                  startTime,
                  resourceId: 'ds\\1',
                  pageNum: 1,
                  pageSize: 10,
                  tx
                });
                expect(slashInMode.total).toBe(1);
                expect(slashInMode.list[0]?.resourceIds).toEqual(['ds1', 'ds1 ', 'ds\\1']);

                // 同会话开启 NO_BACKSLASH_ESCAPES 直接新写含 " 与 \ 的 JSON 载荷及 resourceIds，验证零 ERROR 3140 与精确回读。
                const freshResId = 'ds\\mode\\fresh';
                const freshModel = 'emb "quote" \\ path\\model';
                await repo.insertManyUnordered({
                  items: [
                    {
                      ...baseItem,
                      createTime: now,
                      resourceIds: [freshResId],
                      detail: { embeddingModel: freshModel }
                    }
                  ],
                  tx
                });
                const freshPage = await repo.findPage({
                  domain: 'dataset.search',
                  startTime,
                  resourceId: freshResId,
                  pageNum: 1,
                  pageSize: 10,
                  tx
                });
                expect(freshPage.total).toBe(1);
                expect(freshPage.list[0]?.resourceIds).toEqual([freshResId]);
                expect(freshPage.list[0]?.detail).toEqual({ embeddingModel: freshModel });
                const rawResHex = await sql<{ resHex: string }>`
                  SELECT HEX(\`resource_id\`) AS \`resHex\`
                  FROM \`ops_perf_event_resources\`
                  WHERE \`resource_id\` = ${Buffer.from(freshResId, 'utf8')}
                `.execute(txDb);
                expect(rawResHex.rows[0]?.resHex).toBe(
                  Buffer.from(freshResId, 'utf8').toString('hex').toUpperCase()
                );
              } finally {
                await sql`SET SESSION sql_mode = ${prevMode}`.execute(txDb);
              }
            },
            { dialect: 'oceanbase', datasource: 'log' }
          );

          // 补齐多域名噪声并 ANALYZE 后验证实际仓储 SQL 命中 fg_ops_perf_evt_res_lookup。
          const noiseEvents = Array.from({ length: 120 }, (_, idx) => {
            const eventId = createEntityId();
            const noiseTime = new Date(now.getTime() - (idx + 10) * 1_000);
            return { eventId, noiseTime, noiseRes: `noise-res-${idx}` };
          });
          await obLogDb
            .insertInto(OpsPerfEventTableName)
            .values(
              noiseEvents.map((row) => ({
                _id: row.eventId,
                schema_version: 1,
                domain: 'dataset.search',
                create_time: row.noiseTime,
                expire_at: expireAt,
                reason: 'sample',
                status: 'ok',
                error_code: null,
                team_id: null,
                resource_ids: JSON.stringify([row.noiseRes]),
                total_ms: 10,
                dim_search_mode: 'embedding',
                dim_index_scale: 's_10k',
                dims: JSON.stringify({}),
                stages: JSON.stringify({}),
                detail: JSON.stringify({})
              }))
            )
            .execute();
          await obLogDb
            .insertInto(OpsPerfEventResourceTableName)
            .values(
              noiseEvents.map((row) => ({
                _id: createEntityId(),
                event_id: row.eventId,
                domain: 'dataset.search',
                create_time: row.noiseTime,
                expire_at: expireAt,
                resource_id: Buffer.from(row.noiseRes, 'utf8')
              }))
            )
            .execute();
          await sql`ANALYZE TABLE \`ops_perf_events\``.execute(obLogDb);
          await sql`ANALYZE TABLE \`ops_perf_event_resources\``.execute(obLogDb);

          const explainCapture = createOceanBaseExplainCapture<OpsPerfEventsDatabase>({
            executor: obLogDb,
            repoToken: OpsPerfEventRepoToken,
            datasource: 'log'
          });
          const capturedQueries = await explainCapture.captureNonTx(async () => {
            const res = await repo.findPage({
              domain: 'dataset.search',
              startTime: new Date(now.getTime() - 200 * 1_000),
              resourceId: 'ds\\1',
              pageNum: 1,
              pageSize: 10
            });
            expect(res.total).toBe(1);
          });
          const queryPlans = (await explainCapture.explainQueries(capturedQueries)).filter((item) =>
            item.sql.includes('ops_perf_events')
          );
          expect(queryPlans).toHaveLength(2);
          const countPlan = queryPlans.find((item) => item.sql.toLowerCase().includes('count(*)'));
          const pagePlan = queryPlans.find(
            (item) =>
              item.sql.toLowerCase().includes('select') &&
              item.sql.includes('ops_perf_event_resources') &&
              item.sql.toLowerCase().includes('order by')
          );
          expect(countPlan, 'missing COUNT(*) plan with backslash resourceId').toBeDefined();
          expect(pagePlan, 'missing page plan with backslash resourceId').toBeDefined();
          for (const entry of queryPlans) {
            expect(entry.plan).toContain('fg_ops_perf_evt_res_lookup');
            expect(entry.plan).not.toMatch(/TABLE FULL SCAN/i);
          }

          // 实库触发 ops_perf_event_resources 子表 fg_ops_perf_evt_res_uq 的真实 SeekDB 1062 唯一冲突，
          // 校验 error.table / error.constraint 保留驱动物理证据，且同事务父表写入完整回滚。
          const forcedEventId = createEntityId();
          const seedChildId = createEntityId();
          const retryChildId = createEntityId();
          const dupResourceId = 'res-live-uq-dup';
          await obLogDb
            .insertInto(OpsPerfEventResourceTableName)
            .values({
              _id: seedChildId,
              event_id: forcedEventId,
              domain: 'dataset.search',
              create_time: now,
              expire_at: expireAt,
              resource_id: Buffer.from(dupResourceId, 'utf8')
            })
            .execute();

          const idSpy = vi
            .spyOn(entityIdModule, 'createEntityId')
            .mockReturnValueOnce(forcedEventId)
            .mockReturnValueOnce(retryChildId);
          let liveChildConflict: unknown;
          try {
            await repo.insertManyUnordered({
              items: [
                {
                  ...baseItem,
                  createTime: now,
                  resourceIds: [dupResourceId]
                }
              ]
            });
          } catch (error) {
            liveChildConflict = error;
          } finally {
            idSpy.mockRestore();
            await obLogDb
              .deleteFrom(OpsPerfEventResourceTableName)
              .where('_id', '=', seedChildId)
              .execute();
          }

          expect(liveChildConflict).toBeInstanceOf(DbUniqueConflictError);
          expect((liveChildConflict as DbUniqueConflictError).table).toBe(
            OpsPerfEventResourceTableName
          );
          expect((liveChildConflict as DbUniqueConflictError).constraint).toBe(
            'fg_ops_perf_evt_res_uq'
          );
          const leakedParent = await obLogDb
            .selectFrom(OpsPerfEventTableName)
            .select('_id')
            .where('_id', '=', forcedEventId)
            .executeTakeFirst();
          expect(leakedParent).toBeUndefined();
        }
      });
    });
  }
});

describe('OpsPerfEventRepository separate log database, legacy index upgrade, explain & hybrid mode', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('routes exclusively to logClient in logMode=separate, upgrades legacy indexes in-place, and avoids blocking SORT in explain', async () => {
    const harness = await createMongoTestHarness({
      collections: [],
      logCollections: [],
      logMode: 'separate'
    });

    try {
      const logClient = harness.logClient!;
      const mainDb = harness.client.connection.db!;
      const logDb = logClient.connection.db!;

      // 1. 验证旧版 2-arg model('ops_perf_events', legacySchema) 物理集合名完全一致（在隔离 Mongoose 实例上校验避免污染 DAL binder）
      const legacyProbeClient = new Mongoose();
      const legacyModel = legacyProbeClient.model('ops_perf_events', buildLegacyEventSchema());
      expect(legacyModel.collection.name).toBe(OpsPerfEventCollectionName);

      const { liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: logClient,
        collection: opsPerfEventMongoCollection,
        legacyIndexes: [
          { key: { domain: 1, createTime: -1 } },
          { key: { domain: 1, reason: 1, createTime: -1 } },
          { key: { domain: 1, resourceIds: 1, createTime: -1 } },
          { key: { domain: 1, teamId: 1, createTime: -1 } },
          { key: { expireAt: 1 }, options: { expireAfterSeconds: 0 } }
        ]
      });
      expect(liveIndexes.map((idx) => idx.name).sort()).toEqual([
        '_id_',
        'domain_1_createTime_-1',
        'domain_1_reason_1_createTime_-1',
        'domain_1_resourceIds_1_createTime_-1',
        'domain_1_teamId_1_createTime_-1',
        'expireAt_1',
        'fg_ops_perf_evt_dom_ct_id',
        'fg_ops_perf_evt_dom_res_ct_id',
        'fg_ops_perf_evt_dom_rsn_ct_id'
      ]);

      const inspect = await inspectMongoIndexes({
        client: logClient,
        collections: [opsPerfEventMongoCollection],
        datasource: 'log'
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);

      // 2. 写入多维样本验证 separate 隔离与三条分页查询路径 explain 均命中 fg_ops_perf_evt_* 复合索引（IXSCAN，零内存 SORT）
      const repo = injectRepo(OpsPerfEventRepoToken);
      const dbNow = await getMongoServerTime(logClient);
      const targetDsId = createEntityId();

      await repo.insertManyUnordered({
        items: Array.from({ length: 24 }, (_, idx) => {
          const createTime = new Date(dbNow.getTime() - idx * 60_000);
          return {
            domain: 'dataset.search' as const,
            createTime,
            expireAt: createFutureExpireAt(createTime),
            reason: idx % 3 === 0 ? ('error' as const) : ('degraded' as const),
            status: idx % 3 === 0 ? ('error' as const) : ('degraded' as const),
            resourceIds: idx % 2 === 0 ? [targetDsId] : [createEntityId()],
            totalMs: 100 + idx,
            dims: {
              searchMode: 'mixedRecall',
              indexScale: 'm_100k',
              usingReRank: true,
              usingExtension: false,
              searchEngine: 'pg'
            },
            stages: {},
            detail: {}
          };
        })
      });

      expect(await mainDb.listCollections({ name: OpsPerfEventCollectionName }).toArray()).toEqual(
        []
      );
      expect(await logDb.collection(OpsPerfEventCollectionName).countDocuments()).toBe(24);

      const boundModel = harness.getModel(opsPerfEventMongoCollection);
      const startTime = new Date(dbNow.getTime() - 60 * 60_000);

      // 2a. 默认按 (domain, createTime, _id) 倒序分页 -> fg_ops_perf_evt_dom_ct_id
      const defaultExplain = await captureAndExplainMongoQuery({
        model: boundModel,
        method: 'find',
        run: () => repo.findPage({ domain: 'dataset.search', startTime, pageNum: 1, pageSize: 10 })
      });
      expect(defaultExplain.sort).toEqual({ createTime: -1, _id: -1 });
      expect(defaultExplain.explain.hasCollscan).toBe(false);
      expect(defaultExplain.explain.hasSort).toBe(false);
      expect(defaultExplain.explain.usesIndex('fg_ops_perf_evt_dom_ct_id')).toBe(true);
      const nextExplain = inspectMongoExplainResult(
        await boundModel
          .find(defaultExplain.filter)
          .sort({ createTime: -1, _id: -1 })
          .skip(10)
          .limit(10)
          .explain('executionStats')
      );
      expect(nextExplain.hasCollscan).toBe(false);
      expect(nextExplain.hasSort).toBe(false);
      expect(nextExplain.usesIndex('fg_ops_perf_evt_dom_ct_id')).toBe(true);

      // 2b. 按 (domain, reason, createTime, _id) 过滤分页 -> fg_ops_perf_evt_dom_rsn_ct_id
      const reasonExplain = await captureAndExplainMongoQuery({
        model: boundModel,
        method: 'find',
        run: () =>
          repo.findPage({
            domain: 'dataset.search',
            startTime,
            reason: 'error',
            pageNum: 1,
            pageSize: 10
          })
      });
      expect(reasonExplain.explain.hasCollscan).toBe(false);
      expect(reasonExplain.explain.hasSort).toBe(false);
      expect(reasonExplain.explain.usesIndex('fg_ops_perf_evt_dom_rsn_ct_id')).toBe(true);

      // 2c. 按 (domain, resourceIds, createTime, _id) 过滤分页 -> fg_ops_perf_evt_dom_res_ct_id
      const resourceExplain = await captureAndExplainMongoQuery({
        model: boundModel,
        method: 'find',
        run: () =>
          repo.findPage({
            domain: 'dataset.search',
            startTime,
            resourceId: targetDsId,
            pageNum: 1,
            pageSize: 10
          })
      });
      expect(resourceExplain.explain.hasCollscan).toBe(false);
      expect(resourceExplain.explain.hasSort).toBe(false);
      expect(resourceExplain.explain.usesIndex('fg_ops_perf_evt_dom_res_ct_id')).toBe(true);

      // 2d. 同毫秒稳定跨页分页验证：相同 createTime 严格按 _id 倒序跨页，不丢不重不漂移
      const sameMsTime = new Date(dbNow.getTime() + 1_000);
      await repo.insertManyUnordered({
        items: Array.from({ length: 5 }, (_, idx) => ({
          domain: 'dataset.embedding' as const,
          createTime: sameMsTime,
          expireAt: createFutureExpireAt(sameMsTime),
          reason: 'error' as const,
          status: 'error' as const,
          totalMs: idx + 1,
          dims: { model: `same-ms-${idx}` },
          stages: {},
          detail: {}
        }))
      });
      const sameMsPage1 = await repo.findPage({
        domain: 'dataset.embedding',
        startTime: sameMsTime,
        pageNum: 1,
        pageSize: 2
      });
      const sameMsPage2 = await repo.findPage({
        domain: 'dataset.embedding',
        startTime: sameMsTime,
        pageNum: 2,
        pageSize: 2
      });
      const sameMsPage3 = await repo.findPage({
        domain: 'dataset.embedding',
        startTime: sameMsTime,
        pageNum: 3,
        pageSize: 2
      });
      const allSameMsIds = [...sameMsPage1.list, ...sameMsPage2.list, ...sameMsPage3.list].map(
        (row) => row._id
      );
      expect(allSameMsIds).toHaveLength(5);
      expect(new Set(allSameMsIds).size).toBe(5);
      expect(allSameMsIds).toEqual([...allSameMsIds].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0)));

      const query = { domain: 'dataset.embedding' as const, startTime: sameMsTime };
      for (const offset of [0, 1, 2, 4, 5]) {
        const page = await repo.findPage({ ...query, offset, limit: 2 });
        expect(page.total).toBe(5);
        expect(page.list.map((row) => row._id)).toEqual(allSameMsIds.slice(offset, offset + 2));
      }
      expect(
        await repo.findPage({ ...query, pageNum: 2, pageSize: 3, offset: 0, limit: 2 })
      ).toEqual(sameMsPage1);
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
      tables: [OpsPerfEventTableName, OpsPerfEventResourceTableName],
      ddls: [],
      logMode: 'separate'
    });

    try {
      await sql.raw(OPS_PERF_EVENT_OCEANBASE_DDL).execute(harness.logDb);
      await sql.raw(OPS_PERF_EVENT_RESOURCE_OCEANBASE_DDL).execute(harness.logDb);

      const mainTablesRes = await sql<{ cnt: string }>`
        SELECT COUNT(*) AS \`cnt\`
        FROM information_schema.tables
        WHERE table_schema = DATABASE()
          AND table_name IN (${OpsPerfEventTableName}, ${OpsPerfEventResourceTableName})
      `.execute(harness.db);
      expect(Number(mainTablesRes.rows[0]?.cnt ?? 0)).toBe(0);

      const repo = injectRepo(OpsPerfEventRepoToken);
      const now = new Date();
      const eventItem: CreateOpsPerfEventWriteInput = {
        domain: 'dataset.search',
        createTime: now,
        expireAt: createFutureExpireAt(now),
        reason: 'error',
        status: 'error',
        resourceIds: ['sep-ds-1'],
        totalMs: 75,
        dims: {
          searchMode: 'embedding',
          indexScale: 's_10k',
          usingReRank: false,
          usingExtension: false,
          searchEngine: 'pg'
        },
        stages: {},
        detail: {}
      };

      await repo.insertManyUnordered({ items: [eventItem] });
      const byRes = await repo.findPage({
        domain: 'dataset.search',
        startTime: now,
        resourceId: 'sep-ds-1'
      });
      expect(byRes.total).toBe(1);

      await runInTransaction(
        async (logTx) => {
          expect(logTx.datasource).toBe('log');
          await repo.insertManyUnordered({
            items: [{ ...eventItem, resourceIds: ['sep-ds-commit'] }],
            tx: logTx
          });
        },
        { dialect: 'oceanbase', datasource: 'log' }
      );
      expect(
        (
          await repo.findPage({
            domain: 'dataset.search',
            startTime: now,
            resourceId: 'sep-ds-commit'
          })
        ).total
      ).toBe(1);

      await expect(
        runInTransaction(
          async (logTx) => {
            await repo.insertManyUnordered({
              items: [{ ...eventItem, resourceIds: ['sep-ds-rb'] }],
              tx: logTx
            });
            throw new Error('simulated ob separate event rollback');
          },
          { dialect: 'oceanbase', datasource: 'log' }
        )
      ).rejects.toThrow('simulated ob separate event rollback');
      expect(
        (
          await repo.findPage({
            domain: 'dataset.search',
            startTime: now,
            resourceId: 'sep-ds-rb'
          })
        ).total
      ).toBe(0);

      await runInTransaction(
        async (mainTx) => {
          expect(mainTx.datasource).toBe('main');
          await expect(repo.insertManyUnordered({ items: [], tx: mainTx })).rejects.toThrow(
            /datasource mismatch/i
          );
          await expect(
            repo.findPage({ domain: 'dataset.search', startTime: now, tx: mainTx })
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
        repo.findPage({ domain: 'dataset.search', startTime: now, tx: foreignMongoSession })
      ).rejects.toThrow(/dialect mismatch/i);
    } finally {
      await harness.close();
    }
  }, 90_000);
});
