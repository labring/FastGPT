import { Mongoose, Schema, Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OpsPerfDomainValues,
  OpsPerfErrorCodeValues,
  OpsPerfEventReasonValues,
  OpsPerfEventStatusValues
} from '@fastgpt/global/common/opsPerf/constants';
import { DatasetSearchEventStagesSchema } from '@fastgpt/global/common/opsPerf/type';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { closeDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  assertPhase1APureOceanBaseFailClosed,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMongoTestHarness,
  getCurrentMongoServerTime,
  getMongoServerTime,
  runPhase1AHybridVerification,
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

  it('fails closed with DbConfigurationError under pure oceanbase dialect without fallbackMongo', async () => {
    const repo = injectRepo(OpsPerfEventRepoToken);
    const now = new Date();

    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () => repo.insertManyUnordered({ items: [] }),
        () =>
          repo.insertManyUnordered({
            items: [
              {
                domain: 'dataset.search',
                createTime: now,
                expireAt: createFutureExpireAt(now),
                reason: 'error',
                status: 'error',
                errorCode: 'SEARCH_ERROR',
                totalMs: 120,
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
            ]
          }),
        () =>
          repo.findPage({
            domain: 'dataset.search',
            startTime: now,
            pageNum: 1,
            pageSize: 20
          })
      ],
      expectedMessagePattern: /OpsPerfEventRepository/
    });
  });

  it('registers only mongo backend in Phase 1A even when FASTGPT_TEST_REQUIRED_OCEANBASE=1', () => {
    const backends = createContractBackends({
      mongoCollections: [opsPerfEventMongoCollection],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo']);
  });
});

describe('OpsPerfEventRepository live contract (Phase 1A MongoDB shared mode)', () => {
  const backends = createContractBackends({
    mongoCollections: [opsPerfEventMongoCollection]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(OpsPerfEventRepoToken);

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
        const dbNow = await getCurrentMongoServerTime(opsPerfEventMongoCollection);
        const baseTime = new Date(dbNow.getTime() - 120_000);
        const teamId = createEntityId();
        const ds1 = createEntityId();
        const ds2 = createEntityId();
        const model = getDbRuntime().bindMongoModel<
          OpsPerfEventMongoDoc,
          Model<OpsPerfEventMongoDoc>
        >(opsPerfEventMongoCollection);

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

        // 校验物理落库：teamId 有值时落 ObjectId、缺失时省略；无 __v
        const withTeamRaw = await model.collection.findOne({ reason: 'error' });
        expect(withTeamRaw?.teamId).toBeInstanceOf(Types.ObjectId);
        expect(String(withTeamRaw?.teamId)).toBe(teamId);
        expect(Object.hasOwn(withTeamRaw!, '__v')).toBe(false);

        const withoutTeamRaw = await model.collection.findOne({ reason: 'degraded' });
        expect(Object.hasOwn(withoutTeamRaw!, 'teamId')).toBe(false);
        expect(withoutTeamRaw).not.toHaveProperty('stages');
        expect(withoutTeamRaw).not.toHaveProperty('detail');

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
        const insertSpy = vi.spyOn(model, 'insertMany');
        try {
          await repo.insertManyUnordered({
            items: Array.from({ length: 520 }, (_, idx) => ({
              domain: 'dataset.rerank' as const,
              createTime: new Date(baseTime.getTime() + idx),
              expireAt: createFutureExpireAt(baseTime),
              reason: 'sample' as const,
              status: 'ok' as const,
              totalMs: idx,
              dims: { model: 'bge-reranker', hasSynonym: false },
              stages: {},
              detail: {}
            }))
          });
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
        const rerankPage = await repo.findPage({
          domain: 'dataset.rerank',
          startTime: baseTime,
          pageNum: 1,
          pageSize: 10
        });
        expect(rerankPage.total).toBe(520);
        expect(rerankPage.list).toHaveLength(10);
      });

      it('normalizes legacy BSON null fields, unknown errorCode, and warns-and-skips corrupted rows', async () => {
        const dbNow = await getCurrentMongoServerTime(opsPerfEventMongoCollection);
        const baseTime = new Date(dbNow.getTime() - 60_000);
        const legacyId = new Types.ObjectId();

        await ctx.insertRawRow({
          table: OpsPerfEventCollectionName,
          row: {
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
              filter: { offsetMs: 0, ms: 20, endOffsetMs: null, callCount: null, errorCount: null },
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
        });

        // 损坏记录：expireAt 为字符串（同索引前缀匹配后由 parseRepoRows 隔离跳过）
        await ctx.insertRawRow({
          table: OpsPerfEventCollectionName,
          row: {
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
        });

        const page = await repo.findPage({
          domain: 'dataset.search',
          startTime: baseTime,
          pageNum: 1,
          pageSize: 10
        });
        // countDocuments 与过滤前一致为 2，parseList 跳过 1 条损坏记录并保留 1 条合法历史记录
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
          row: {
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

      it('commits and rolls back log transactions, handles active tx ordered writes/reads, and rejects main DbSession', async () => {
        const baseTime = await getCurrentMongoServerTime(opsPerfEventMongoCollection);
        const model = getDbRuntime().bindMongoModel<
          OpsPerfEventMongoDoc,
          Model<OpsPerfEventMongoDoc>
        >(opsPerfEventMongoCollection);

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

        // 1. 活跃事务内使用 ordered:true 并通过 runReadPair 串行读取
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

        // 2. 事务回滚丢弃写入
        await expect(
          runInTransaction(
            async (tx) => {
              await repo.insertManyUnordered({
                items: [{ ...sampleItem, createTime: new Date(baseTime.getTime() + 5000) }],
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

        // 3. 普通非事务 ClientSession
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
    } finally {
      await harness.close();
    }
  });

  it.each(['shared', 'separate'] as const)(
    'routes to fallbackMongo in OceanBase hybrid mode (%s), runs { dialect: "mongo", datasource: "log" } tx, and rejects OceanBase DbSession',
    async (logMode) => {
      await runPhase1AHybridVerification({
        collections: logMode === 'shared' ? [opsPerfEventMongoCollection] : [],
        logCollections: logMode === 'separate' ? [opsPerfEventMongoCollection] : [],
        logMode,
        datasource: 'log',
        verify: async ({ getOceanBaseTxCalls, assertRejectsOceanBaseTx }) => {
          const repo = injectRepo(OpsPerfEventRepoToken);
          const now = await getCurrentMongoServerTime(opsPerfEventMongoCollection);
          const eventItem = {
            domain: 'dataset.embedding' as const,
            createTime: now,
            expireAt: createFutureExpireAt(now),
            reason: 'error' as const,
            status: 'error' as const,
            totalMs: 75,
            dims: { model: `hybrid_${logMode}` },
            stages: {},
            detail: {}
          };

          await runInTransaction(
            async (mongoLogTx) => repo.insertManyUnordered({ items: [eventItem], tx: mongoLogTx }),
            { dialect: 'mongo', datasource: 'log' }
          );
          expect(getOceanBaseTxCalls()).toBe(0);
          const committed = await repo.findPage({
            domain: 'dataset.embedding',
            startTime: now
          });
          expect(committed.total).toBe(1);
          expect(committed.list[0]?.dims.model).toBe(`hybrid_${logMode}`);

          await expect(
            runInTransaction(
              async (mongoLogTx) => {
                await repo.insertManyUnordered({
                  items: [{ ...eventItem, createTime: new Date(now.getTime() + 1000) }],
                  tx: mongoLogTx
                });
                throw new Error('simulated hybrid event tx failure');
              },
              { dialect: 'mongo', datasource: 'log' }
            )
          ).rejects.toThrow('simulated hybrid event tx failure');
          expect((await repo.findPage({ domain: 'dataset.embedding', startTime: now })).total).toBe(
            1
          );

          await assertRejectsOceanBaseTx((obTx) =>
            repo.insertManyUnordered({ items: [], tx: obTx })
          );
          await assertRejectsOceanBaseTx((obTx) =>
            repo.findPage({ domain: 'dataset.embedding', startTime: now, tx: obTx })
          );
        }
      });
    }
  );
});
