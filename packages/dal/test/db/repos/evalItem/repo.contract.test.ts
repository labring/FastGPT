import { Schema, Types, type Model } from 'mongoose';
import { sql, type Kysely } from 'kysely';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { EvaluationStatusEnum } from '@fastgpt/global/core/app/evaluation/constants';
import { defineRepoToken, injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { getOceanBaseExecutor } from '@fastgpt/dal/db/oceanbase/base';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  captureAndExplainOceanBaseQueries,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  inspectMongoExplainResult,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import {
  createManagedDbSession,
  resolveTransactionDialect,
  runInTransaction,
  unwrapNativeDbSession
} from '@fastgpt/dal/db/transaction';
import { EvalItemRepoToken } from '@fastgpt/dal/db/repos/evalItem/repo';
import { EvaluationRepoToken } from '@fastgpt/dal/db/repos/evaluation/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { UsageTaskRepoToken } from '@fastgpt/dal/db/repos/usageTask/repo';
import {
  CreateEvalItemWriteSchema,
  DEFAULT_EVAL_ITEM_EXPORT_BATCH_LIMIT,
  DEFAULT_EVAL_ITEM_RETRY,
  MAX_EVAL_ITEM_EXPORT_BATCH_LIMIT,
  MAX_EVAL_ITEM_PAGE_LIMIT
} from '@fastgpt/dal/db/repos/evalItem/repo.type';
import {
  EvalItemCollectionName,
  evalItemMongoCollection,
  type EvalItemMongoDoc
} from '../../../../db/repos/evalItem/mongo/schema';
import {
  EVAL_ITEM_OCEANBASE_DDL,
  EvalItemTableName,
  type EvalItemDatabase
} from '../../../../db/repos/evalItem/oceanbase/table';

describe('EvalItemRepository OceanBase DDL, L0 SQL & dialect registration', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('declares native OceanBase utf8mb4_bin DDL with MEDIUMTEXT, DATETIME(3) and fg_ indexes', () => {
    expect(EVAL_ITEM_OCEANBASE_DDL).toContain('CREATE TABLE IF NOT EXISTS `eval_items`');
    expect(EVAL_ITEM_OCEANBASE_DDL).toContain('`_id` VARCHAR(24) NOT NULL');
    expect(EVAL_ITEM_OCEANBASE_DDL).toContain('`question` MEDIUMTEXT NOT NULL');
    expect(EVAL_ITEM_OCEANBASE_DDL).toContain('`claim_expired_at` DATETIME(3) NULL');
    expect(EVAL_ITEM_OCEANBASE_DDL).toContain('`sort_priority` TINYINT GENERATED ALWAYS AS');
    expect(EVAL_ITEM_OCEANBASE_DDL).toContain(
      'KEY `fg_eval_item_eval_sort_id` (`eval_id`, `sort_priority`, `_id`)'
    );
    expect(EVAL_ITEM_OCEANBASE_DDL).toContain(
      'KEY `fg_eval_items_eval_status_id` (`eval_id`, `status`, `_id`)'
    );
    expect(EVAL_ITEM_OCEANBASE_DDL).toContain('KEY `fg_eval_items_eval_id` (`eval_id`, `_id`)');
    expect(EVAL_ITEM_OCEANBASE_DDL).toContain('DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;');
  });

  it('compiles OceanBase Kysely queries and normalizes JSON/AVG/COUNT rows without requiring Docker', async () => {
    const evalId = createEntityId();
    const id = createEntityId();

    const { db, queries } = createMockOceanBaseKysely((q) => {
      if (q.sql.includes('group by `eval_id`')) {
        return {
          rows: [
            {
              eval_id: evalId,
              total_count: '2',
              completed_count: '1',
              error_count: '0',
              avg_score: '0.85'
            }
          ]
        };
      }
      if (q.sql.includes('AVG(score)')) {
        return { rows: [{ avg_score: '0.85' }] };
      }
      return {
        rows: [
          {
            _id: id,
            eval_id: evalId,
            question: 'Q',
            expected_response: 'A',
            history: null,
            global_variables: '{"lang":"zh"}',
            response: null,
            response_time: null,
            status: null,
            retry: null,
            finish_time: null,
            accuracy: null,
            relevance: null,
            semantic_accuracy: null,
            score: null,
            error_message: null
          }
        ]
      };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const repo = injectRepo(EvalItemRepoToken);
    const found = await repo.findById({ id: id.toUpperCase() });
    expect(found).toEqual({
      _id: id,
      evalId,
      question: 'Q',
      expectedResponse: 'A',
      globalVariables: { lang: 'zh' },
      status: EvaluationStatusEnum.queuing,
      retry: DEFAULT_EVAL_ITEM_RETRY
    });
    expect(queries[0]?.sql).toContain('`eval_items`');
    expect(queries[0]?.parameters).toEqual([id, 1]);

    expect(await repo.getStatsByEvalIds({ evalIds: [evalId.toUpperCase(), 'bad'] })).toEqual([
      {
        _id: evalId,
        totalCount: 2,
        completedCount: 1,
        errorCount: 0,
        avgScore: 0.85
      }
    ]);
    expect(await repo.getCompletedAverageScore({ evalId })).toBe(0.85);
  });

  it('allows mixing EvalItem, Evaluation, UsageTask, and DatasetCollection (all dual-engine) and rejects a mongo-only repo token in hybrid mode', () => {
    const mongoOnlyTestRepoToken = defineRepoToken('TestMongoOnlyRepo', { mongo: () => ({}) });
    const mockOb = createMockOceanBaseKysely(() => ({ rows: [] }));
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => mockOb.db,
      fallbackMongo: {
        mainWriteUrl: 'mongodb://127.0.0.1:27017/fastgpt'
      }
    });

    expect(resolveTransactionDialect([TeamRepoToken])).toBe('oceanbase');
    expect(resolveTransactionDialect([EvalItemRepoToken, EvaluationRepoToken])).toBe('oceanbase');
    expect(resolveTransactionDialect([EvalItemRepoToken, UsageTaskRepoToken])).toBe('oceanbase');
    expect(
      resolveTransactionDialect([EvalItemRepoToken, EvaluationRepoToken, UsageTaskRepoToken])
    ).toBe('oceanbase');
    expect(resolveTransactionDialect([EvalItemRepoToken, DatasetCollectionRepoToken])).toBe(
      'oceanbase'
    );
    expect(() => resolveTransactionDialect([EvalItemRepoToken, mongoOnlyTestRepoToken])).toThrow(
      DbConfigurationError
    );
    expect(() => resolveTransactionDialect([EvalItemRepoToken, mongoOnlyTestRepoToken])).toThrow(
      /Cannot mix oceanbase-capable and mongo-only/
    );
  });

  it('registers both mongo and oceanbase backends when oceanBaseTables and oceanBaseDdls are configured', () => {
    const backends = createContractBackends({
      mongoCollections: [evalItemMongoCollection],
      oceanBaseTables: [EvalItemTableName],
      oceanBaseDdls: [EVAL_ITEM_OCEANBASE_DDL],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo', 'oceanbase']);
  });
});

describe('EvalItemRepository dual-engine live contract (MongoDB + optional OceanBase/SeekDB)', () => {
  const backends = createContractBackends({
    mongoCollections: [evalItemMongoCollection],
    oceanBaseTables: [EvalItemTableName],
    oceanBaseDdls: [EVAL_ITEM_OCEANBASE_DDL]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(EvalItemRepoToken);

      const getMongoModel = () =>
        getDbRuntime().bindMongoModel<EvalItemMongoDoc, Model<EvalItemMongoDoc>>(
          evalItemMongoCollection
        );

      const getObExecutor = () => getOceanBaseExecutor<EvalItemDatabase>();

      const insertRawCompatRow = async (doc: {
        _id: string;
        evalId: string;
        question?: unknown;
        expectedResponse?: unknown;
        history?: string | null;
        globalVariables?: unknown;
        response?: string | null;
        responseTime?: Date | null;
        status?: number | null;
        retry?: number | null;
        finishTime?: Date | null;
        accuracy?: number | null;
        relevance?: number | null;
        semanticAccuracy?: number | null;
        score?: number | null;
        errorMessage?: string | null;
        claimExpiredAt?: Date | null;
        claimToken?: string | null;
      }) => {
        if (ctx.dialect === 'mongo') {
          await ctx.insertRawRow({
            table: EvalItemCollectionName,
            row: {
              _id: new Types.ObjectId(doc._id),
              evalId: new Types.ObjectId(doc.evalId),
              ...(doc.question !== undefined ? { question: doc.question } : {}),
              ...(doc.expectedResponse !== undefined
                ? { expectedResponse: doc.expectedResponse }
                : {}),
              ...(doc.history !== undefined ? { history: doc.history } : {}),
              ...(doc.globalVariables !== undefined
                ? { globalVariables: doc.globalVariables }
                : {}),
              ...(doc.response !== undefined ? { response: doc.response } : {}),
              ...(doc.responseTime !== undefined ? { responseTime: doc.responseTime } : {}),
              ...(doc.status !== undefined ? { status: doc.status } : {}),
              ...(doc.retry !== undefined ? { retry: doc.retry } : {}),
              ...(doc.finishTime !== undefined ? { finishTime: doc.finishTime } : {}),
              ...(doc.accuracy !== undefined ? { accuracy: doc.accuracy } : {}),
              ...(doc.relevance !== undefined ? { relevance: doc.relevance } : {}),
              ...(doc.semanticAccuracy !== undefined
                ? { semanticAccuracy: doc.semanticAccuracy }
                : {}),
              ...(doc.score !== undefined ? { score: doc.score } : {}),
              ...(doc.errorMessage !== undefined ? { errorMessage: doc.errorMessage } : {}),
              ...(doc.claimExpiredAt !== undefined ? { claimExpiredAt: doc.claimExpiredAt } : {}),
              ...(doc.claimToken !== undefined ? { claimToken: doc.claimToken } : {})
            }
          });
          return;
        }

        const isCorruptedQuestion = typeof doc.question !== 'string';
        const serializedVars =
          doc.globalVariables !== undefined
            ? doc.globalVariables === null
              ? null
              : JSON.stringify(doc.globalVariables)
            : isCorruptedQuestion
              ? JSON.stringify('corrupted-vars')
              : null;

        await ctx.insertRawRow({
          table: EvalItemTableName,
          row: {
            _id: doc._id,
            eval_id: doc.evalId,
            question: typeof doc.question === 'string' ? doc.question : 'Corrupted row fallback',
            expected_response:
              typeof doc.expectedResponse === 'string' ? doc.expectedResponse : 'Corrupted A',
            history: doc.history ?? null,
            global_variables: serializedVars,
            response: doc.response ?? null,
            response_time: doc.responseTime ?? null,
            status: doc.status === undefined ? 0 : doc.status,
            retry: doc.retry === undefined ? DEFAULT_EVAL_ITEM_RETRY : doc.retry,
            finish_time: doc.finishTime ?? null,
            accuracy: doc.accuracy ?? null,
            relevance: doc.relevance ?? null,
            semantic_accuracy: doc.semanticAccuracy ?? null,
            score: doc.score ?? null,
            error_message: doc.errorMessage ?? null,
            claim_expired_at: doc.claimExpiredAt ?? null,
            claim_token: doc.claimToken ?? null
          }
        });
      };

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('supports batch createMany, strict validation, projections, sorting pagination, keyset export, stats & delete', async () => {
        const evalId1 = createEntityId();
        const evalId2 = createEntityId();

        // 1. 非法 ID / 空数组 / 非法游标 / 非法 leaseMs 早退守卫
        expect(await repo.createMany({ items: [] })).toBe(0);
        expect(await repo.findById({ id: 'bad-id' })).toBeNull();
        expect(await repo.findPageByEvalId({ evalId: 'bad-id' })).toEqual({ total: 0, list: [] });
        expect(await repo.findExportBatchByEvalId({ evalId: 'bad-id' })).toEqual({ items: [] });
        await expect(
          repo.findExportBatchByEvalId({ evalId: evalId1, cursor: 'bad-cursor' })
        ).rejects.toBeInstanceOf(RangeError);
        expect(await repo.getStatsByEvalIds({ evalIds: [] })).toEqual([]);
        expect(await repo.getStatsByEvalIds({ evalIds: ['bad-id'] })).toEqual([]);
        expect(await repo.getCompletedAverageScore({ evalId: 'bad-id' })).toBe(0);
        expect(await repo.claimNextRunnableItem({ evalId: 'bad-id' })).toEqual({ status: 'empty' });
        await expect(
          repo.claimNextRunnableItem({ evalId: evalId1, leaseMs: 0 })
        ).rejects.toBeInstanceOf(RangeError);
        expect(await repo.deleteByIdAndEvalId({ id: 'bad-id', evalId: evalId1 })).toBe(0);
        expect(await repo.deleteByIdAndEvalId({ id: evalId1, evalId: 'bad-id' })).toBe(0);
        expect(await repo.deleteByEvalIds({ evalIds: [] })).toBe(0);
        expect(await repo.deleteByEvalIds({ evalIds: ['bad-id'] })).toEqual(0);

        // 2. 写契约严格校验
        await expect(
          repo.createMany({
            items: [{ evalId: 'bad-id', question: 'q', expectedResponse: 'a' }]
          })
        ).rejects.toThrow();
        await expect(
          repo.createMany({
            items: [{ evalId: evalId1, question: 'q', expectedResponse: 'a', retry: -1 }]
          })
        ).rejects.toThrow();
        expect(
          CreateEvalItemWriteSchema.safeParse({
            evalId: evalId1,
            question: 'q',
            expectedResponse: 'a',
            status: 99
          }).success
        ).toBe(false);
        expect(
          CreateEvalItemWriteSchema.safeParse({
            evalId: evalId1,
            question: 'q',
            expectedResponse: 'a',
            status: 'queuing'
          }).success
        ).toBe(false);
        await expect(
          repo.saveItemResponse({ id: 'bad-id', claimToken: 't', response: 'r' })
        ).rejects.toThrow();
        await expect(repo.renewItemLease({ id: 'bad-id', claimToken: 't' })).rejects.toThrow();
        await expect(
          repo.renewItemLease({ id: evalId1, claimToken: '', leaseMs: 1000 })
        ).rejects.toThrow();
        await expect(
          repo.renewItemLease({ id: evalId1, claimToken: 't', leaseMs: 0 })
        ).rejects.toThrow();
        await expect(
          repo.saveItemResponse({ id: evalId1, claimToken: '', response: 'r' })
        ).rejects.toThrow();
        await expect(
          repo.completeItem({ id: evalId1, claimToken: 't', score: Number.NaN })
        ).rejects.toThrow();
        await expect(
          repo.recordItemRetryError({ id: 'bad-id', claimToken: 't', errorMessage: 'e' })
        ).rejects.toThrow();
        await expect(
          repo.failItemPermanently({ id: 'bad-id', claimToken: 't', errorMessage: 'e' })
        ).rejects.toThrow();
        await expect(repo.resetForRetry({ id: evalId1, retry: 0 })).rejects.toThrow();

        // 3. 批量创建（大写 ID 归一化、默认 status=queuing / retry=3、原始 BSON 类型）
        const baseMs = Math.floor(Date.now() / 1000) * 1000;
        const idDone2 = createEntityId(baseMs + 1000);
        const idDone1 = createEntityId(baseMs + 2000);
        const idQueue = createEntityId(baseMs + 3000);
        const idEval = createEntityId(baseMs + 4000);
        const idErr = createEntityId(baseMs + 5000);
        expect(idDone2 < idDone1 && idDone1 < idQueue && idQueue < idEval && idEval < idErr).toBe(
          true
        );

        const insertedCount = await repo.createMany({
          items: [
            {
              _id: idQueue.toUpperCase(),
              evalId: evalId1.toUpperCase(),
              question: 'q-queue',
              expectedResponse: 'a-queue',
              history: '[]',
              globalVariables: { lang: 'zh' }
            },
            {
              _id: idEval,
              evalId: evalId1,
              question: 'q-evaluating',
              expectedResponse: 'a-evaluating',
              status: EvaluationStatusEnum.evaluating
            },
            {
              _id: idDone1,
              evalId: evalId1,
              question: 'q-done-1',
              expectedResponse: 'a-done-1',
              status: EvaluationStatusEnum.completed,
              score: 0.9
            },
            {
              _id: idDone2,
              evalId: evalId1,
              question: 'q-done-2',
              expectedResponse: 'a-done-2',
              status: EvaluationStatusEnum.completed,
              score: 0.7
            },
            {
              _id: idErr,
              evalId: evalId1,
              question: 'q-err',
              expectedResponse: 'a-err',
              status: EvaluationStatusEnum.completed,
              errorMessage: 'Network error'
            },
            {
              evalId: evalId2,
              question: 'q-other',
              expectedResponse: 'a-other',
              status: EvaluationStatusEnum.completed,
              score: 0.5
            }
          ]
        });
        expect(insertedCount).toBe(6);

        if (ctx.dialect === 'mongo') {
          const rawQueueDoc = await getMongoModel().collection.findOne({
            _id: new Types.ObjectId(idQueue)
          });
          expect(rawQueueDoc?._id).toBeInstanceOf(Types.ObjectId);
          expect(rawQueueDoc?.evalId).toBeInstanceOf(Types.ObjectId);
          expect(rawQueueDoc?.status).toBe(EvaluationStatusEnum.queuing);
          expect(rawQueueDoc?.retry).toBe(DEFAULT_EVAL_ITEM_RETRY);
          expect(Object.hasOwn(rawQueueDoc ?? {}, '__v')).toBe(false);
        } else {
          const rawQueueRow = await getObExecutor()
            .selectFrom(EvalItemTableName)
            .selectAll()
            .where('_id', '=', idQueue)
            .executeTakeFirst();
          expect(rawQueueRow?.eval_id).toBe(evalId1);
          expect(rawQueueRow?.status).toBe(EvaluationStatusEnum.queuing);
          expect(rawQueueRow?.retry).toBe(DEFAULT_EVAL_ITEM_RETRY);
        }

        // 4. findPageByEvalId：errorMessage 优先 -> evaluating -> queuing -> completed，再按 _id 升序；窄投影不含 history
        const page = await repo.findPageByEvalId({
          evalId: evalId1,
          offset: -1,
          limit: MAX_EVAL_ITEM_PAGE_LIMIT + 50
        });
        expect(page.total).toBe(5);
        expect(page.list.map((item) => item._id)).toEqual([
          idErr,
          idEval,
          idQueue,
          idDone2,
          idDone1
        ]);
        for (const item of page.list) {
          expect(Object.hasOwn(item, 'history')).toBe(false);
          expect(Object.hasOwn(item, 'responseTime')).toBe(false);
          expect(Object.hasOwn(item, 'finishTime')).toBe(false);
        }

        const pageSlice = await repo.findPageByEvalId({ evalId: evalId1, offset: 1, limit: 2 });
        expect(pageSlice.total).toBe(5);
        expect(pageSlice.list.map((item) => item._id)).toEqual([idEval, idQueue]);

        // 5. findExportBatchByEvalId：keyset _id 升序批扫，完整不重不漏
        const exportedIds: string[] = [];
        let cursor: string | undefined;
        let batchCalls = 0;
        while (true) {
          const batch = await repo.findExportBatchByEvalId({
            evalId: evalId1,
            cursor,
            limit: Math.min(2, MAX_EVAL_ITEM_EXPORT_BATCH_LIMIT)
          });
          batchCalls += 1;
          for (const item of batch.items) {
            exportedIds.push(item._id);
            expect(Object.hasOwn(item, 'history')).toBe(false);
          }
          if (batch.nextCursor === undefined) {
            break;
          }
          cursor = batch.nextCursor;
        }
        expect(batchCalls).toBe(3);
        expect(exportedIds).toEqual([idDone2, idDone1, idQueue, idEval, idErr]);

        // 6. getStatsByEvalIds 批量统计
        const corruptedId = createEntityId();
        await insertRawCompatRow({
          _id: corruptedId,
          evalId: evalId2,
          question: 12345,
          expectedResponse: null
        });
        expect(await repo.findEvalIdById({ id: corruptedId })).toBe(evalId2);
        expect(await repo.findEvalIdById({ id: 'invalid-id' })).toBeNull();
        expect(await repo.findEvalIdById({ id: createEntityId() })).toBeNull();
        await repo.deleteByIdAndEvalId({ id: corruptedId, evalId: evalId2 });

        const stats = await repo.getStatsByEvalIds({
          evalIds: [evalId1, evalId1.toUpperCase(), evalId2]
        });
        const statsById = new Map(stats.map((row) => [row._id, row]));
        expect(statsById.get(evalId1)).toEqual({
          _id: evalId1,
          totalCount: 5,
          completedCount: 3,
          errorCount: 1,
          avgScore: 0.8
        });
        expect(statsById.get(evalId2)).toEqual({
          _id: evalId2,
          totalCount: 1,
          completedCount: 1,
          errorCount: 0,
          avgScore: 0.5
        });

        // 7. 删除隔离与批量删除
        expect(await repo.deleteByIdAndEvalId({ id: idQueue, evalId: evalId2 })).toBe(0);
        expect(await repo.deleteByIdAndEvalId({ id: idQueue, evalId: evalId1 })).toBe(1);
        expect(await repo.findById({ id: idQueue })).toBeNull();
        expect(await repo.deleteByEvalIds({ evalIds: [evalId1] })).toBe(4);
        expect((await repo.findPageByEvalId({ evalId: evalId2 })).total).toBe(1);

        // 8. 重复 _id 唯一冲突映射 & 大批量分片写入 (> 500)
        const dupId = createEntityId();
        await expect(
          repo.createMany({
            items: [
              { _id: dupId, evalId: evalId2, question: 'q1', expectedResponse: 'a1' },
              { _id: dupId, evalId: evalId2, question: 'q2', expectedResponse: 'a2' }
            ]
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        const chunkEvalId = createEntityId();
        const chunkItems = Array.from({ length: 505 }, (_, i) => ({
          evalId: chunkEvalId,
          question: `chunk-q-${i}`,
          expectedResponse: `chunk-a-${i}`
        }));
        expect(await repo.createMany({ items: chunkItems })).toBe(505);
        expect((await repo.findPageByEvalId({ evalId: chunkEvalId, limit: 10 })).total).toBe(505);
      });

      it('claims runnable items atomically under Promise.all concurrency, recovers legacy evaluating items, and preserves $unset & average semantics', async () => {
        const evalId = createEntityId();

        // 1. 并发抢占防重抢（6 个 queuing + 4 个冗余并发 Worker）
        const queuedIds = Array.from({ length: 6 }, (_, idx) =>
          createEntityId(Date.now() + idx * 1000)
        );
        await repo.createMany({
          items: queuedIds.map((id, idx) => ({
            _id: id,
            evalId,
            question: `Concurrent Q${idx}`,
            expectedResponse: `Concurrent A${idx}`
          }))
        });

        const concurrentClaims = await Promise.all(
          Array.from({ length: 10 }, () => repo.claimNextRunnableItem({ evalId, leaseMs: 60_000 }))
        );
        const claimedEntries = concurrentClaims.filter(
          (result): result is Extract<typeof result, { status: 'claimed' }> =>
            result.status === 'claimed'
        );
        expect(claimedEntries).toHaveLength(6);
        expect(concurrentClaims.filter((result) => result.status === 'leased')).toHaveLength(4);
        expect(new Set(claimedEntries.map((entry) => entry.item._id)).size).toBe(6);
        expect(new Set(claimedEntries.map((entry) => entry.claimToken)).size).toBe(6);
        expect(claimedEntries.map((entry) => entry.item._id).sort()).toEqual([...queuedIds].sort());
        const claimTokenById = new Map(
          claimedEntries.map((entry) => [entry.item._id, entry.claimToken])
        );

        // 活跃租约不可被其他 Worker 抢走，且返回 leased + retryAfterMs
        const activeLeaseClaim = await repo.claimNextRunnableItem({ evalId, leaseMs: 60_000 });
        expect(activeLeaseClaim.status).toBe('leased');
        if (activeLeaseClaim.status === 'leased') {
          expect(activeLeaseClaim.retryAfterMs).toBeGreaterThanOrEqual(1000);
        }

        // 2. 过期租约可接管；无 claimExpiredAt 的遗留/崩溃 evaluating 项可无损恢复；retry=0 不可抢占
        const expiredLeaseId = queuedIds[0]!;
        const legacyCrashId = createEntityId(Date.now() + 9000);
        const zeroRetryId = createEntityId(Date.now() + 10000);
        if (ctx.dialect === 'mongo') {
          const model = getMongoModel();
          await model.collection.updateOne(
            { _id: new Types.ObjectId(expiredLeaseId) },
            { $set: { claimExpiredAt: new Date(Date.now() - 5000) } }
          );
        } else {
          await getObExecutor()
            .updateTable(EvalItemTableName)
            .set({ claim_expired_at: sql<Date>`DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 5 SECOND)` })
            .where('_id', '=', expiredLeaseId)
            .execute();
        }
        await insertRawCompatRow({
          _id: legacyCrashId,
          evalId,
          question: 'Crashed legacy item',
          expectedResponse: 'Expected',
          status: EvaluationStatusEnum.evaluating,
          retry: 2,
          claimExpiredAt: null,
          claimToken: null
        });
        await insertRawCompatRow({
          _id: zeroRetryId,
          evalId,
          question: 'Exhausted item',
          expectedResponse: 'Expected',
          status: EvaluationStatusEnum.evaluating,
          retry: 0,
          claimToken: 'zero-retry-token',
          claimExpiredAt: new Date(Date.now() + 60_000)
        });

        const reclaimedExpired = await repo.claimNextRunnableItem({ evalId });
        expect(reclaimedExpired.status).toBe('claimed');
        if (reclaimedExpired.status !== 'claimed') {
          throw new Error('Expected reclaimedExpired to succeed');
        }
        expect(reclaimedExpired.item._id).toBe(expiredLeaseId);
        expect(reclaimedExpired.claimToken).not.toBe(claimTokenById.get(expiredLeaseId));
        // 租约易主后，旧 Worker 持有的过期 claimToken 必须被拒绝写回
        expect(
          await repo.saveItemResponse({
            id: expiredLeaseId,
            claimToken: claimTokenById.get(expiredLeaseId)!,
            response: 'Stale late response'
          })
        ).toBe(false);

        // 无租约的 evaluating 也可能仍在旧 Worker 中执行。首次发现只设置一次宽限期，不消耗重试。
        const waiting = await Promise.all([
          repo.claimNextRunnableItem({ evalId }),
          repo.claimNextRunnableItem({ evalId })
        ]);
        expect(waiting.map((result) => result.status)).toEqual(['leased', 'leased']);
        if (ctx.dialect === 'mongo') {
          const legacyFilter = { _id: new Types.ObjectId(legacyCrashId) };
          const legacy = await getMongoModel().collection.findOne(legacyFilter);
          expect(legacy?.claimToken).toBeUndefined();
          expect(legacy?.claimExpiredAt).toBeInstanceOf(Date);
          expect(legacy?.retry).toBe(2);
          await getMongoModel().collection.updateOne(legacyFilter, {
            $set: { claimExpiredAt: new Date(0) }
          });
        } else {
          const legacy = await getObExecutor()
            .selectFrom(EvalItemTableName)
            .selectAll()
            .where('_id', '=', legacyCrashId)
            .executeTakeFirst();
          expect(legacy?.claim_token).toBeNull();
          expect(legacy?.claim_expired_at).toBeInstanceOf(Date);
          expect(legacy?.retry).toBe(2);
          await getObExecutor()
            .updateTable(EvalItemTableName)
            .set({ claim_expired_at: new Date(0) })
            .where('_id', '=', legacyCrashId)
            .execute();
        }
        const recoveredLegacy = await repo.claimNextRunnableItem({ evalId });
        expect(recoveredLegacy.status).toBe('claimed');
        if (recoveredLegacy.status !== 'claimed') {
          throw new Error('Expected recoveredLegacy to succeed');
        }
        expect(recoveredLegacy.item._id).toBe(legacyCrashId);
        expect((await repo.claimNextRunnableItem({ evalId })).status).toBe('leased');

        // 3. saveItemResponse、recordItemRetryError（防 $ 注入与 retry 非负钳制）、completeItem（$unset 清理）
        const responseTime = new Date('2026-05-10T01:00:00.000Z');
        expect(
          await repo.saveItemResponse({
            id: recoveredLegacy.item._id,
            claimToken: recoveredLegacy.claimToken,
            response: 'Model answer',
            responseTime
          })
        ).toBe(true);
        const injectionMessage = '$set.score';
        expect(
          await repo.recordItemRetryError({
            id: recoveredLegacy.item._id,
            claimToken: recoveredLegacy.claimToken,
            errorMessage: injectionMessage
          })
        ).toBe(true);
        const afterError = await repo.findById({ id: recoveredLegacy.item._id });
        expect(afterError?.retry).toBe(1);
        expect(afterError?.errorMessage).toBe(injectionMessage);

        // 本轮租约立即到期且移除 claimToken，旧 token 失效，可直接再次抢占并重试成功，completeItem 必须 $unset errorMessage/claimExpiredAt/claimToken
        expect(
          await repo.completeItem({
            id: recoveredLegacy.item._id,
            claimToken: recoveredLegacy.claimToken,
            accuracy: 0,
            score: 0
          })
        ).toBe(false);
        const retriedClaim = await repo.claimNextRunnableItem({ evalId });
        expect(retriedClaim.status).toBe('claimed');
        if (retriedClaim.status !== 'claimed') {
          throw new Error('Expected retriedClaim to succeed');
        }
        expect(retriedClaim.item._id).toBe(recoveredLegacy.item._id);
        expect(
          await repo.completeItem({
            id: retriedClaim.item._id,
            claimToken: retriedClaim.claimToken,
            accuracy: 0,
            score: 0,
            finishTime: new Date('2026-05-10T02:00:00.000Z')
          })
        ).toBe(true);

        if (ctx.dialect === 'mongo') {
          const completedRaw = await getMongoModel().collection.findOne({
            _id: new Types.ObjectId(retriedClaim.item._id)
          });
          expect(Object.hasOwn(completedRaw ?? {}, 'errorMessage')).toBe(false);
          expect(Object.hasOwn(completedRaw ?? {}, 'claimExpiredAt')).toBe(false);
          expect(Object.hasOwn(completedRaw ?? {}, 'claimToken')).toBe(false);
        } else {
          const completedRaw = await getObExecutor()
            .selectFrom(EvalItemTableName)
            .selectAll()
            .where('_id', '=', retriedClaim.item._id)
            .executeTakeFirst();
          expect(completedRaw?.error_message).toBeNull();
          expect(completedRaw?.claim_expired_at).toBeNull();
          expect(completedRaw?.claim_token).toBeNull();
        }

        // 3b. 租约到期后（尚未被他人接管）旧 Worker 续约与写回必须 fail-closed；renewItemLease 可延长活跃租约
        const leaseEvalId = createEntityId();
        await repo.createMany({
          items: [
            { evalId: leaseEvalId, question: 'Lease expire Q', expectedResponse: 'A' },
            { evalId: leaseEvalId, question: 'Lease renew Q', expectedResponse: 'A' }
          ]
        });
        const expiredClaim = await repo.claimNextRunnableItem({ evalId: leaseEvalId, leaseMs: 1 });
        expect(expiredClaim.status).toBe('claimed');
        if (expiredClaim.status !== 'claimed') {
          throw new Error('Expected expiredClaim to succeed');
        }
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(
          await repo.renewItemLease({
            id: expiredClaim.item._id,
            claimToken: expiredClaim.claimToken,
            leaseMs: 5000
          })
        ).toBe(false);
        expect(
          await repo.saveItemResponse({
            id: expiredClaim.item._id,
            claimToken: expiredClaim.claimToken,
            response: 'Expired response'
          })
        ).toBe(false);
        expect(
          await repo.completeItem({
            id: expiredClaim.item._id,
            claimToken: expiredClaim.claimToken,
            score: 1
          })
        ).toBe(false);
        expect(
          await repo.recordItemRetryError({
            id: expiredClaim.item._id,
            claimToken: expiredClaim.claimToken,
            errorMessage: 'Expired retry'
          })
        ).toBe(false);
        expect(
          await repo.failItemPermanently({
            id: expiredClaim.item._id,
            claimToken: expiredClaim.claimToken,
            errorMessage: 'Expired fatal'
          })
        ).toBe(false);
        const untouchedExpired = await repo.findById({ id: expiredClaim.item._id });
        expect(untouchedExpired?.status).toBe(EvaluationStatusEnum.evaluating);
        expect(untouchedExpired?.response).toBeUndefined();
        expect(untouchedExpired?.score).toBeUndefined();
        expect(untouchedExpired?.errorMessage).toBeUndefined();

        const renewedClaim = await repo.claimNextRunnableItem({
          evalId: leaseEvalId,
          leaseMs: 1200
        });
        expect(renewedClaim.status).toBe('claimed');
        if (renewedClaim.status !== 'claimed') {
          throw new Error('Expected renewedClaim to succeed');
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(
          await repo.renewItemLease({
            id: renewedClaim.item._id,
            claimToken: renewedClaim.claimToken,
            leaseMs: 5000
          })
        ).toBe(true);
        await new Promise((resolve) => setTimeout(resolve, 1250));
        expect(
          await repo.completeItem({
            id: renewedClaim.item._id,
            claimToken: renewedClaim.claimToken,
            accuracy: 0.9,
            score: 0.9,
            finishTime: new Date('2026-05-10T02:30:00.000Z')
          })
        ).toBe(true);

        // 4. failItemPermanently、历史 errorMessage: null 与 getCompletedAverageScore 口径校验
        expect(
          await repo.failItemPermanently({
            id: queuedIds[1]!,
            claimToken: claimTokenById.get(queuedIds[1]!)!,
            errorMessage: 'Model unavailable'
          })
        ).toBe(true);
        // 造一个历史遗留 errorMessage: null 的已完成项，验证聚合包容与均值
        if (ctx.dialect === 'mongo') {
          const model = getMongoModel();
          await model.collection.updateOne(
            { _id: new Types.ObjectId(queuedIds[2]!) },
            {
              $set: {
                status: EvaluationStatusEnum.completed,
                score: 1,
                errorMessage: null
              }
            }
          );
          // 造一个无 score 的已完成项（应被排除）
          await model.collection.updateOne(
            { _id: new Types.ObjectId(queuedIds[3]!) },
            {
              $set: {
                status: EvaluationStatusEnum.completed
              },
              $unset: { claimExpiredAt: '' }
            }
          );
        } else {
          await getObExecutor()
            .updateTable(EvalItemTableName)
            .set({
              status: EvaluationStatusEnum.completed,
              score: 1,
              error_message: null
            })
            .where('_id', '=', queuedIds[2]!)
            .execute();
          await getObExecutor()
            .updateTable(EvalItemTableName)
            .set({
              status: EvaluationStatusEnum.completed,
              claim_expired_at: null
            })
            .where('_id', '=', queuedIds[3]!)
            .execute();
        }

        // 有效已完成项仅两项：score=0 与 score=1 -> 均值为 0.5（queuedIds[1] 含 errorMessage，queuedIds[3] 无 score）
        expect(await repo.getCompletedAverageScore({ evalId })).toBe(0.5);

        // 5. resetForRetry 必须使用 $unset 清除 errorMessage/score/response 等字段，禁止写 null
        expect(
          await repo.resetForRetry({
            id: queuedIds[1]!,
            question: 'Updated question',
            expectedResponse: 'Updated answer',
            globalVariables: { topic: 'dal' }
          })
        ).toBe(true);
        const resetDto = await repo.findById({ id: queuedIds[1]! });
        expect(resetDto).toMatchObject({
          _id: queuedIds[1]!,
          question: 'Updated question',
          expectedResponse: 'Updated answer',
          globalVariables: { topic: 'dal' },
          status: EvaluationStatusEnum.queuing,
          retry: DEFAULT_EVAL_ITEM_RETRY
        });
        expect(resetDto?.errorMessage).toBeUndefined();
        expect(resetDto?.score).toBeUndefined();

        if (ctx.dialect === 'mongo') {
          const resetRaw = await getMongoModel().collection.findOne({
            _id: new Types.ObjectId(queuedIds[1]!)
          });
          for (const clearedField of [
            'errorMessage',
            'response',
            'responseTime',
            'finishTime',
            'accuracy',
            'relevance',
            'semanticAccuracy',
            'score',
            'claimExpiredAt',
            'claimToken'
          ]) {
            expect(Object.hasOwn(resetRaw ?? {}, clearedField)).toBe(false);
          }
        } else {
          const resetRaw = await getObExecutor()
            .selectFrom(EvalItemTableName)
            .selectAll()
            .where('_id', '=', queuedIds[1]!)
            .executeTakeFirst();
          expect(resetRaw?.error_message).toBeNull();
          expect(resetRaw?.response).toBeNull();
          expect(resetRaw?.response_time).toBeNull();
          expect(resetRaw?.finish_time).toBeNull();
          expect(resetRaw?.accuracy).toBeNull();
          expect(resetRaw?.relevance).toBeNull();
          expect(resetRaw?.semantic_accuracy).toBeNull();
          expect(resetRaw?.score).toBeNull();
          expect(resetRaw?.claim_expired_at).toBeNull();
          expect(resetRaw?.claim_token).toBeNull();
        }

        // retry=0 再次调用 recordItemRetryError 时钳制为 0（不可变成负数）
        expect(
          await repo.recordItemRetryError({
            id: zeroRetryId,
            claimToken: 'zero-retry-token',
            errorMessage: 'already zero'
          })
        ).toBe(true);
        expect((await repo.findById({ id: zeroRetryId }))?.retry).toBe(0);
      });

      it('supports lease durations exceeding SeekDB INT32 microsecond interval on claim, legacy grace, and renew', async () => {
        const longLeaseMs = 3_600_000;
        const boundaryLeaseMs = 2_147_484;
        const skewToleranceMs = 60_000;

        const readRawLease = async (id: string) => {
          if (ctx.dialect === 'mongo') {
            const doc = await getMongoModel().collection.findOne({ _id: new Types.ObjectId(id) });
            return {
              claimExpiredAt: doc?.claimExpiredAt,
              claimToken: doc?.claimToken
            };
          }
          const row = await getObExecutor()
            .selectFrom(EvalItemTableName)
            .select(['claim_expired_at', 'claim_token'])
            .where('_id', '=', id)
            .executeTakeFirst();
          return {
            claimExpiredAt: row?.claim_expired_at,
            claimToken: row?.claim_token
          };
        };

        const expectLeaseAround = (
          claimExpiredAt: Date | null | undefined,
          { beforeMs, afterMs, leaseMs }: { beforeMs: number; afterMs: number; leaseMs: number }
        ) => {
          expect(claimExpiredAt).toBeInstanceOf(Date);
          if (!(claimExpiredAt instanceof Date)) {
            throw new Error('Expected claimExpiredAt to be a Date');
          }
          const expiryMs = claimExpiredAt.getTime();
          expect(expiryMs).toBeGreaterThanOrEqual(beforeMs + leaseMs - skewToleranceMs);
          expect(expiryMs).toBeLessThanOrEqual(afterMs + leaseMs + skewToleranceMs);
        };

        // 1. 常规抢占分支（1 小时 > 2_147_484 ms INT32 微秒溢出阈值）
        const claimEvalId = createEntityId();
        await repo.createMany({
          items: [{ evalId: claimEvalId, question: 'Long lease claim Q', expectedResponse: 'A' }]
        });
        const claimBefore = Date.now();
        const claimed = await repo.claimNextRunnableItem({
          evalId: claimEvalId,
          leaseMs: longLeaseMs
        });
        const claimAfter = Date.now();
        expect(claimed.status).toBe('claimed');
        if (claimed.status !== 'claimed') {
          throw new Error('Expected long-lease claimNextRunnableItem to succeed');
        }
        const claimedRaw = await readRawLease(claimed.item._id);
        expectLeaseAround(claimedRaw.claimExpiredAt, {
          beforeMs: claimBefore,
          afterMs: claimAfter,
          leaseMs: longLeaseMs
        });

        // 2. 遗留无 claimExpiredAt 的 evaluating 宽限期分支
        const graceEvalId = createEntityId();
        const graceItemId = createEntityId();
        await insertRawCompatRow({
          _id: graceItemId,
          evalId: graceEvalId,
          question: 'Long lease grace Q',
          expectedResponse: 'A',
          status: EvaluationStatusEnum.evaluating,
          retry: 2,
          claimExpiredAt: null,
          claimToken: null
        });
        const graceBefore = Date.now();
        const graceResult = await repo.claimNextRunnableItem({
          evalId: graceEvalId,
          leaseMs: longLeaseMs
        });
        const graceAfter = Date.now();
        expect(graceResult.status).toBe('leased');
        if (graceResult.status !== 'leased') {
          throw new Error('Expected long-lease legacy grace path to return leased');
        }
        expect(graceResult.retryAfterMs).toBeGreaterThanOrEqual(longLeaseMs - skewToleranceMs);
        const graceRaw = await readRawLease(graceItemId);
        expect(graceRaw.claimToken ?? null).toBeNull();
        expectLeaseAround(graceRaw.claimExpiredAt, {
          beforeMs: graceBefore,
          afterMs: graceAfter,
          leaseMs: longLeaseMs
        });

        // 3. renewItemLease 分支（先以短租约抢占，再续租至 1 小时及 INT32 溢出边界值）
        const renewEvalId = createEntityId();
        await repo.createMany({
          items: [{ evalId: renewEvalId, question: 'Long lease renew Q', expectedResponse: 'A' }]
        });
        const renewClaim = await repo.claimNextRunnableItem({
          evalId: renewEvalId,
          leaseMs: 60_000
        });
        expect(renewClaim.status).toBe('claimed');
        if (renewClaim.status !== 'claimed') {
          throw new Error('Expected short-lease claim before renew to succeed');
        }
        const renewBefore = Date.now();
        expect(
          await repo.renewItemLease({
            id: renewClaim.item._id,
            claimToken: renewClaim.claimToken,
            leaseMs: longLeaseMs
          })
        ).toBe(true);
        const renewAfter = Date.now();
        const renewedRaw = await readRawLease(renewClaim.item._id);
        expectLeaseAround(renewedRaw.claimExpiredAt, {
          beforeMs: renewBefore,
          afterMs: renewAfter,
          leaseMs: longLeaseMs
        });

        const boundaryBefore = Date.now();
        expect(
          await repo.renewItemLease({
            id: renewClaim.item._id,
            claimToken: renewClaim.claimToken,
            leaseMs: boundaryLeaseMs
          })
        ).toBe(true);
        const boundaryAfter = Date.now();
        const boundaryRaw = await readRawLease(renewClaim.item._id);
        expectLeaseAround(boundaryRaw.claimExpiredAt, {
          beforeMs: boundaryBefore,
          afterMs: boundaryAfter,
          leaseMs: boundaryLeaseMs
        });
      });

      it('normalizes legacy null/missing optional fields and skips corrupted rows in batch export', async () => {
        const evalId = createEntityId();
        const minimalId = createEntityId();
        const nullsId = createEntityId();
        const corruptedId = createEntityId();

        await insertRawCompatRow({
          _id: minimalId,
          evalId,
          question: 'Minimal Q',
          expectedResponse: 'Minimal A'
        });
        await insertRawCompatRow({
          _id: nullsId,
          evalId,
          question: 'Nulls Q',
          expectedResponse: 'Nulls A',
          history: null,
          globalVariables: null,
          response: null,
          responseTime: null,
          status: null,
          retry: null,
          finishTime: null,
          accuracy: null,
          relevance: null,
          semanticAccuracy: null,
          score: null,
          errorMessage: null
        });
        await insertRawCompatRow({
          _id: corruptedId,
          evalId,
          question: 123,
          expectedResponse: 'Corrupted'
        });

        expect(await repo.findById({ id: nullsId })).toEqual({
          _id: nullsId,
          evalId,
          question: 'Nulls Q',
          expectedResponse: 'Nulls A',
          status: EvaluationStatusEnum.queuing,
          retry: DEFAULT_EVAL_ITEM_RETRY
        });
        await expect(repo.findById({ id: corruptedId })).rejects.toBeInstanceOf(
          DbRecordCorruptedError
        );

        const exported = await repo.findExportBatchByEvalId({ evalId });
        expect(exported.items.map((item) => item._id).sort()).toEqual([minimalId, nullsId].sort());

        // 整页均为损坏记录时仍应基于原始末条 _id 推进 nextCursor，确保后续有效页不会提前中断
        const pagedEvalId = createEntityId();
        const pageBaseMs = Math.floor(Date.now() / 1000) * 1000 + 50_000;
        const badPageId1 = createEntityId(pageBaseMs + 1000);
        const badPageId2 = createEntityId(pageBaseMs + 2000);
        const validNextPageId = createEntityId(pageBaseMs + 3000);
        await insertRawCompatRow({
          _id: badPageId1,
          evalId: pagedEvalId,
          question: 101,
          expectedResponse: 'Bad 1'
        });
        await insertRawCompatRow({
          _id: badPageId2,
          evalId: pagedEvalId,
          question: 102,
          expectedResponse: 'Bad 2'
        });
        await insertRawCompatRow({
          _id: validNextPageId,
          evalId: pagedEvalId,
          question: 'Valid Q after corrupted page',
          expectedResponse: 'Valid A'
        });
        const batch1 = await repo.findExportBatchByEvalId({ evalId: pagedEvalId, limit: 2 });
        expect(batch1.items).toEqual([]);
        expect(batch1.nextCursor).toBe(badPageId2);
        const batch2 = await repo.findExportBatchByEvalId({
          evalId: pagedEvalId,
          cursor: batch1.nextCursor,
          limit: 2
        });
        expect(batch2.items.map((item) => item._id)).toEqual([validNextPageId]);
        expect(batch2.nextCursor).toBeUndefined();
      });

      it('commits with afterCommit, supports ordinary ClientSession, rolls back active tx writes, and rejects foreign-dialect/log DbSessions', async () => {
        const evalId = createEntityId();

        // 1. MongoDB 普通非事务 ClientSession 透传
        if (ctx.dialect === 'mongo') {
          const model = getMongoModel();
          const plainSession = await model.db.startSession();
          try {
            const { session: nonTxSession } = createManagedDbSession({
              dialect: 'mongo',
              datasource: 'main',
              nativeTx: plainSession
            });
            await repo.createMany({
              items: [{ evalId, question: 'Plain Q', expectedResponse: 'Plain A' }],
              tx: nonTxSession
            });
            expect((await repo.findPageByEvalId({ evalId, tx: nonTxSession })).total).toBe(1);
          } finally {
            await plainSession.endSession();
          }
        }

        // 2. 活跃事务提交与读己之写
        const committedId = createEntityId();
        const events: string[] = [];
        await runInTransaction(async (tx) => {
          await repo.createMany({
            items: [{ _id: committedId, evalId, question: 'Tx Q', expectedResponse: 'Tx A' }],
            tx
          });
          const claimed = await repo.claimNextRunnableItem({ evalId, tx });
          expect(claimed.status).toBe('claimed');
          const inTxPage = await repo.findPageByEvalId({
            evalId,
            tx,
            useReadReplica: true
          });
          expect(inTxPage.total).toBe(ctx.dialect === 'mongo' ? 2 : 1);
          tx.afterCommit(() => {
            events.push(`committed:${committedId}`);
          });
        });
        expect(events).toEqual([`committed:${committedId}`]);

        // 3. 活跃事务回滚：全部写/改/删撤销且 afterCommit 不触发
        const abortedHook = vi.fn<() => void>();
        await expect(
          runInTransaction(async (tx) => {
            await repo.completeItem({ id: committedId, claimToken: 'tx-token', score: 0.99, tx });
            await repo.deleteByEvalIds({ evalIds: [evalId], tx });
            tx.afterCommit(abortedHook);
            throw new Error('simulated evalItem tx rollback');
          })
        ).rejects.toThrow('simulated evalItem tx rollback');

        expect(abortedHook).not.toHaveBeenCalled();
        expect(
          (await repo.findById({ id: committedId, useReadReplica: true }))?.score
        ).toBeUndefined();
        expect((await repo.findPageByEvalId({ evalId, useReadReplica: true })).total).toBe(
          ctx.dialect === 'mongo' ? 2 : 1
        );

        // 4. Phase 1B 双引擎外方言及 log 数据源 DbSession fail-closed 拒绝
        const foreignManaged = createManagedDbSession({
          dialect: ctx.dialect === 'mongo' ? 'oceanbase' : 'mongo',
          datasource: 'main',
          nativeTx: { foreignDialect: true }
        });
        const logManaged = createManagedDbSession({
          dialect: ctx.dialect,
          datasource: 'log',
          nativeTx: { foreignDatasource: true }
        });
        try {
          const dummyId = createEntityId();
          for (const badTx of [foreignManaged.session, logManaged.session]) {
            const pattern =
              badTx === foreignManaged.session
                ? /DbSession dialect mismatch/i
                : /datasource mismatch/i;
            await expect(repo.createMany({ items: [], tx: badTx })).rejects.toThrow(pattern);
            await expect(
              repo.createMany({
                items: [{ evalId: 'bad-id', question: 'Q', expectedResponse: 'A' }],
                tx: badTx
              })
            ).rejects.toThrow(pattern);
            await expect(repo.findById({ id: 'bad-id', tx: badTx })).rejects.toThrow(pattern);
            await expect(repo.findEvalIdById({ id: 'bad-id', tx: badTx })).rejects.toThrow(pattern);
            await expect(repo.findPageByEvalId({ evalId: 'bad-id', tx: badTx })).rejects.toThrow(
              pattern
            );
            await expect(
              repo.findExportBatchByEvalId({ evalId: 'bad-id', tx: badTx })
            ).rejects.toThrow(pattern);
            if (ctx.dialect === 'mongo') {
              await expect(
                repo.findExportKeysByEvalId!({ evalId: 'bad-id', tx: badTx })
              ).rejects.toThrow(pattern);
            }
            await expect(repo.getStatsByEvalIds({ evalIds: [], tx: badTx })).rejects.toThrow(
              pattern
            );
            await expect(
              repo.getCompletedAverageScore({ evalId: 'bad-id', tx: badTx })
            ).rejects.toThrow(pattern);
            await expect(
              repo.claimNextRunnableItem({ evalId: 'bad-id', tx: badTx })
            ).rejects.toThrow(pattern);
            await expect(
              repo.renewItemLease({ id: dummyId, claimToken: 't', tx: badTx })
            ).rejects.toThrow(pattern);
            await expect(
              repo.saveItemResponse({ id: dummyId, claimToken: 't', response: 'r', tx: badTx })
            ).rejects.toThrow(pattern);
            await expect(
              repo.completeItem({ id: dummyId, claimToken: 't', score: 1, tx: badTx })
            ).rejects.toThrow(pattern);
            await expect(
              repo.recordItemRetryError({
                id: dummyId,
                claimToken: 't',
                errorMessage: 'e',
                tx: badTx
              })
            ).rejects.toThrow(pattern);
            await expect(
              repo.failItemPermanently({
                id: dummyId,
                claimToken: 't',
                errorMessage: 'e',
                tx: badTx
              })
            ).rejects.toThrow(pattern);
            await expect(repo.resetForRetry({ id: dummyId, tx: badTx })).rejects.toThrow(pattern);
            await expect(
              repo.deleteByIdAndEvalId({ id: 'bad-id', evalId, tx: badTx })
            ).rejects.toThrow(pattern);
            await expect(repo.deleteByEvalIds({ evalIds: [], tx: badTx })).rejects.toThrow(pattern);
          }
        } finally {
          await foreignManaged.dispose();
          await logManaged.dispose();
        }
      });

      it('returns corrupted claim result with claimToken on malformed claimed rows without masking findById fail-fast', async () => {
        const evalId = createEntityId();
        const baseMs = Math.floor(Date.now() / 1000) * 1000;
        const corruptedQueueId = createEntityId(baseMs + 1000);
        const corruptedExpiredId = createEntityId(baseMs + 2000);
        const validId = createEntityId(baseMs + 3000);

        await insertRawCompatRow({
          _id: corruptedQueueId,
          evalId,
          question: 123,
          expectedResponse: 'Corrupted queue item',
          status: EvaluationStatusEnum.queuing,
          retry: 2
        });
        await insertRawCompatRow({
          _id: corruptedExpiredId,
          evalId,
          question: 456,
          expectedResponse: 'Corrupted expired item',
          status: EvaluationStatusEnum.evaluating,
          retry: 2,
          claimExpiredAt: new Date(Date.now() - 10_000),
          claimToken: 'expired-corrupted-token'
        });
        await insertRawCompatRow({
          _id: validId,
          evalId,
          question: 'Valid Q',
          expectedResponse: 'Valid A',
          status: EvaluationStatusEnum.queuing,
          retry: 2
        });

        // findById 对坏记录仍保持 Fail-Fast 语义
        await expect(repo.findById({ id: corruptedQueueId })).rejects.toBeInstanceOf(
          DbRecordCorruptedError
        );

        // 1. 抢占待执行坏记录返回 corrupted + claimToken，并受凭据保护可永久终止
        const claim1 = await repo.claimNextRunnableItem({ evalId });
        expect(claim1.status).toBe('corrupted');
        if (claim1.status !== 'corrupted') {
          throw new Error('Expected first claim to return corrupted');
        }
        expect(claim1.itemId).toBe(corruptedQueueId);
        expect(claim1.errorMessage).toContain(corruptedQueueId);

        expect(
          await repo.failItemPermanently({
            id: claim1.itemId,
            claimToken: 'wrong-token',
            errorMessage: 'should reject'
          })
        ).toBe(false);
        expect(
          await repo.failItemPermanently({
            id: claim1.itemId,
            claimToken: claim1.claimToken,
            errorMessage: claim1.errorMessage
          })
        ).toBe(true);

        if (ctx.dialect === 'mongo') {
          const rawFailed1 = await getMongoModel().collection.findOne({
            _id: new Types.ObjectId(corruptedQueueId)
          });
          expect(rawFailed1).toMatchObject({
            status: EvaluationStatusEnum.completed,
            retry: 0,
            errorMessage: claim1.errorMessage
          });
          expect(rawFailed1?.finishTime).toBeInstanceOf(Date);
          expect(Object.hasOwn(rawFailed1 ?? {}, 'claimToken')).toBe(false);
          expect(Object.hasOwn(rawFailed1 ?? {}, 'claimExpiredAt')).toBe(false);
        } else {
          const rawFailed1 = await getObExecutor()
            .selectFrom(EvalItemTableName)
            .selectAll()
            .where('_id', '=', corruptedQueueId)
            .executeTakeFirst();
          expect(rawFailed1).toMatchObject({
            status: EvaluationStatusEnum.completed,
            retry: 0,
            error_message: claim1.errorMessage,
            claim_token: null,
            claim_expired_at: null
          });
          expect(rawFailed1?.finish_time).toBeInstanceOf(Date);
        }

        // 2. 抢占租约已过期的坏记录同样返回 corrupted，终结后不影响后续正常项领取与归空
        const claim2 = await repo.claimNextRunnableItem({ evalId });
        expect(claim2.status).toBe('corrupted');
        if (claim2.status !== 'corrupted') {
          throw new Error('Expected second claim to return corrupted');
        }
        expect(claim2.itemId).toBe(corruptedExpiredId);
        expect(
          await repo.failItemPermanently({
            id: claim2.itemId,
            claimToken: claim2.claimToken,
            errorMessage: claim2.errorMessage
          })
        ).toBe(true);

        const claim3 = await repo.claimNextRunnableItem({ evalId });
        expect(claim3.status).toBe('claimed');
        if (claim3.status !== 'claimed') {
          throw new Error('Expected third claim to return valid item');
        }
        expect(claim3.item._id).toBe(validId);
        expect(
          await repo.completeItem({
            id: claim3.item._id,
            claimToken: claim3.claimToken,
            score: 0.9
          })
        ).toBe(true);

        expect(await repo.claimNextRunnableItem({ evalId })).toEqual({ status: 'empty' });
      });

      it('normalizes unknown numeric statuses to undefined in findPageByEvalId without dropping rows while preserving legacy nullish queuing defaults', async () => {
        const evalId = createEntityId();
        const unknownStatusId = createEntityId();
        const legacyNullStatusId = createEntityId();

        await insertRawCompatRow({
          _id: unknownStatusId,
          evalId,
          question: 'Future status Q',
          expectedResponse: 'Future status A',
          status: 99,
          retry: 1
        });
        await insertRawCompatRow({
          _id: legacyNullStatusId,
          evalId,
          question: 'Legacy null status Q',
          expectedResponse: 'Legacy null status A',
          status: null,
          retry: 1
        });

        const page = await repo.findPageByEvalId({ evalId });
        expect(page.total).toBe(2);
        expect(page.list).toHaveLength(2);
        const byId = new Map(page.list.map((item) => [item._id, item]));
        expect(byId.get(unknownStatusId)?.status).toBeUndefined();
        expect(byId.get(legacyNullStatusId)?.status).toBe(EvaluationStatusEnum.queuing);

        // 导出读契约与列表保持一致：未知数字状态不丢行且归一为 undefined
        const exportBatch = await repo.findExportBatchByEvalId({ evalId });
        expect(exportBatch.items).toHaveLength(2);
        const exportById = new Map(exportBatch.items.map((item) => [item._id, item]));
        expect(exportById.get(unknownStatusId)?.status).toBeUndefined();
        expect(exportById.get(legacyNullStatusId)?.status).toBe(EvaluationStatusEnum.queuing);

        // 单行 findById 仍对未知状态 Fail-Fast，同时兼容历史 null 归约为 queuing
        await expect(repo.findById({ id: unknownStatusId })).rejects.toBeInstanceOf(
          DbRecordCorruptedError
        );
        expect((await repo.findById({ id: legacyNullStatusId }))?.status).toBe(
          EvaluationStatusEnum.queuing
        );
      });

      it('orders cross-page ties via sort_priority (matching Mongo $ifNull semantics) and uses indexed SeekDB plans', async () => {
        const evalId = createEntityId();
        const mkId = (suffix: string) => `000000000000000000000${suffix}`;
        const ids = {
          err1: mkId('a01'),
          err2: mkId('a02'),
          eval1: mkId('b01'),
          eval2: mkId('b02'),
          emptyErrQueue: mkId('c01'),
          queue2: mkId('c02'),
          done1: mkId('d01'),
          done2: mkId('d02'),
          other1: mkId('e01')
        };

        await insertRawCompatRow({
          _id: ids.err2,
          evalId,
          question: 'Q',
          expectedResponse: 'A',
          status: EvaluationStatusEnum.completed,
          errorMessage: 'boom-2'
        });
        await insertRawCompatRow({
          _id: ids.err1,
          evalId,
          question: 'Q',
          expectedResponse: 'A',
          status: EvaluationStatusEnum.queuing,
          errorMessage: 'boom-1'
        });
        await insertRawCompatRow({
          _id: ids.eval2,
          evalId,
          question: 'Q',
          expectedResponse: 'A',
          status: EvaluationStatusEnum.evaluating
        });
        await insertRawCompatRow({
          _id: ids.eval1,
          evalId,
          question: 'Q',
          expectedResponse: 'A',
          status: EvaluationStatusEnum.evaluating
        });
        await insertRawCompatRow({
          _id: ids.emptyErrQueue,
          evalId,
          question: 'Q',
          expectedResponse: 'A',
          status: EvaluationStatusEnum.queuing,
          errorMessage: ''
        });
        await insertRawCompatRow({
          _id: ids.queue2,
          evalId,
          question: 'Q',
          expectedResponse: 'A',
          status: EvaluationStatusEnum.queuing
        });
        await insertRawCompatRow({
          _id: ids.done2,
          evalId,
          question: 'Q',
          expectedResponse: 'A',
          status: EvaluationStatusEnum.completed
        });
        await insertRawCompatRow({
          _id: ids.done1,
          evalId,
          question: 'Q',
          expectedResponse: 'A',
          status: EvaluationStatusEnum.completed
        });
        await insertRawCompatRow({
          _id: ids.other1,
          evalId,
          question: 'Q',
          expectedResponse: 'A',
          status: 99
        });

        const expectedOrder = [
          ids.err1,
          ids.err2,
          ids.emptyErrQueue,
          ids.eval1,
          ids.eval2,
          ids.queue2,
          ids.done1,
          ids.done2,
          ids.other1
        ];
        const pagedIds: string[] = [];
        for (const offset of [0, 3, 6]) {
          const slice = await repo.findPageByEvalId({ evalId, offset, limit: 3 });
          expect(slice.total).toBe(expectedOrder.length);
          pagedIds.push(...slice.list.map((item) => item._id));
        }
        expect(pagedIds).toEqual(expectedOrder);

        if (backend.dialect === 'oceanbase') {
          const obDb = getObExecutor();
          const noiseRows = Array.from({ length: 120 }, (_, i) => ({
            _id: createEntityId(),
            eval_id: createEntityId(),
            question: `noise-${i}`,
            expected_response: 'A',
            status: i % 3,
            retry: 3
          }));
          await obDb.insertInto(EvalItemTableName).values(noiseRows).execute();
          await sql.raw(`ANALYZE TABLE \`${EvalItemTableName}\``).execute(obDb);

          const { plans: pagePlans } = await captureAndExplainOceanBaseQueries({
            db: obDb,
            run: () => repo.findPageByEvalId({ evalId, offset: 0, limit: 3 })
          });
          expect(pagePlans.some((p) => p.includes('fg_eval_item_eval_sort_id'))).toBe(true);
          expect(pagePlans.every((p) => !p.includes('TABLE FULL SCAN'))).toBe(true);

          const { plans: exportPlans } = await captureAndExplainOceanBaseQueries({
            db: obDb,
            run: () => repo.findExportBatchByEvalId({ evalId, limit: 5 })
          });
          expect(exportPlans.some((p) => p.includes('fg_eval_items_eval_id'))).toBe(true);
          expect(exportPlans.every((p) => !p.includes('TABLE FULL SCAN'))).toBe(true);

          let claimCapture: { queries: { sql: string }[]; plans: string[] } = {
            queries: [],
            plans: []
          };
          await runInTransaction(
            async (tx) => {
              const txDb = unwrapNativeDbSession<Kysely<EvalItemDatabase>>(tx);
              expect(txDb).toBeDefined();
              if (!txDb) return;
              claimCapture = await captureAndExplainOceanBaseQueries({
                db: txDb,
                explainDb: obDb,
                stripForUpdate: true,
                run: () => repo.claimNextRunnableItem({ evalId, tx })
              });
            },
            { dialect: 'oceanbase' }
          );
          const { queries: claimQueries, plans: claimPlans } = claimCapture;
          expect(claimPlans.length).toBeGreaterThan(0);
          // 候选窗口扫描（首条 SELECT）必须命中 eval_id 前缀二级索引，后续行锁与回读按主键执行。
          expect(claimPlans[0]).toMatch(/fg_eval_items_eval_id|fg_eval_items_eval_status_id/);
          expect(claimPlans.every((p) => !p.includes('TABLE FULL SCAN'))).toBe(true);
          // 锁读必须收窄为 _id / status / claim_expired_at，避免重复拉取大字段。
          const lockSql = claimQueries.find((q) => /for update\s+skip locked/i.test(q.sql))?.sql;
          expect(lockSql).toBeDefined();
          expect(lockSql).toContain('`_id`');
          expect(lockSql).toContain('`status`');
          expect(lockSql).toContain('`claim_expired_at`');
          expect(lockSql).not.toContain('`question`');
          expect(lockSql).not.toContain('`expected_response`');
          expect(lockSql).not.toContain('`history`');
          expect(lockSql).not.toContain('`global_variables`');
        }
      });
    });
  }
});

describe('EvalItemRepository MongoDB legacy upgrade, bidirectional compat & explain', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('pages only variable names in the same order as export rows', async () => {
    const harness = await createMongoTestHarness({ collections: [evalItemMongoCollection] });
    try {
      const repo = injectRepo(EvalItemRepoToken);
      const model = harness.getModel(evalItemMongoCollection);
      const evalId = createEntityId();
      const page = repo.findExportKeysByEvalId!;
      await expect(page({ evalId: '' })).rejects.toThrow('Invalid evaluation');
      await expect(page({ evalId, cursor: '' })).rejects.toThrow('Invalid keyset cursor id');
      expect(await page({ evalId })).toEqual({ items: [] });
      const items = Array.from(
        { length: DEFAULT_EVAL_ITEM_EXPORT_BATCH_LIMIT + 1 },
        (_, index) => ({
          _id: new Types.ObjectId(),
          evalId: new Types.ObjectId(evalId),
          question: 'Q',
          expectedResponse: 'A',
          globalVariables: index === 0 ? null : { ['field' + index]: 'value' }
        })
      );
      await model.collection.insertMany([
        items[0],
        { ...items[1], globalVariables: 'invalid' },
        { ...items[2], question: null },
        { ...items[3], score: 'invalid' },
        ...items.slice(4),
        { ...items[0], _id: new Types.ObjectId(), evalId: new Types.ObjectId() }
      ]);
      const first = await page({ evalId });
      expect(first.items).toHaveLength(DEFAULT_EVAL_ITEM_EXPORT_BATCH_LIMIT);
      expect(first.items.slice(0, 5).map((item) => item.keys)).toEqual([
        [],
        [],
        [],
        [],
        ['field4']
      ]);
      expect(first.nextCursor).toBe((await repo.findExportBatchByEvalId({ evalId })).nextCursor);
      expect(await page({ evalId, cursor: first.nextCursor })).toEqual({
        items: [{ keys: ['field' + DEFAULT_EVAL_ITEM_EXPORT_BATCH_LIMIT] }]
      });
      for (const cursor of [undefined, first.nextCursor]) {
        const { explain } = await captureAndExplainMongoQuery({
          model,
          method: 'find',
          run: () => page({ evalId, cursor })
        });
        expect(explain.usesIndex('fg_eval_items_eval_id')).toBe(true);
        expect(explain.hasSort).toBe(false);
      }
    } finally {
      await harness.close();
    }
  });

  it('upgrades legacy index in place with zero drift, supports bidirectional old/new reads, and uses indexes cleanly', async () => {
    const harness = await createMongoTestHarness({ collections: [] });

    try {
      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) {
        return;
      }

      // 1. 按 origin/main evalItemSchema.ts 精确构造旧版 Mongoose 模型并写入存量文档
      const LegacyEvalItemSchema = new Schema({
        evalId: { type: Schema.Types.ObjectId, required: true },
        question: { type: String, required: true },
        expectedResponse: { type: String, required: true },
        history: String,
        globalVariables: Object,
        response: String,
        responseTime: Date,
        status: { type: Number, default: EvaluationStatusEnum.queuing },
        retry: { type: Number, default: 3 },
        finishTime: Date,
        accuracy: Number,
        relevance: Number,
        semanticAccuracy: Number,
        score: Number,
        errorMessage: String
      });

      const legacyConnection = harness.client.connection.useDb(harness.client.connection.name, {
        noListener: true
      });
      const legacyModel = legacyConnection.model('eval_items', LegacyEvalItemSchema);
      expect(legacyModel.collection.name).toBe('eval_items');
      expect(legacyModel.collection.name).toBe(evalItemMongoCollection.name);

      const legacyEvalId = createEntityId();
      const legacyItemId = createEntityId();
      await legacyModel.create({
        _id: new Types.ObjectId(legacyItemId),
        evalId: new Types.ObjectId(legacyEvalId),
        question: 'Legacy Q',
        expectedResponse: 'Legacy A',
        globalVariables: { env: 'prod' },
        status: EvaluationStatusEnum.completed,
        score: 0.95
      });

      // 2. 原位只增索引升级：保留存量 `evalId_1_status_1`，补建 `fg_eval_items_eval_id`
      const { report: syncReport, liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: evalItemMongoCollection,
        legacyIndexes: [{ key: { evalId: 1, status: 1 } }],
        expectedCreatedIndexNames: ['fg_eval_items_eval_id']
      });
      expect(syncReport.skippedExisting.map((item) => item.matchedLiveName)).toEqual([
        'evalId_1_status_1'
      ]);

      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [evalItemMongoCollection]
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);
      expect(liveIndexes.some((idx) => idx.name === 'evalId_1_status_1')).toBe(true);

      // 3. 双向读写兼容
      const repo = injectRepo(EvalItemRepoToken);
      expect(await repo.findById({ id: legacyItemId })).toEqual({
        _id: legacyItemId,
        evalId: legacyEvalId,
        question: 'Legacy Q',
        expectedResponse: 'Legacy A',
        globalVariables: { env: 'prod' },
        status: EvaluationStatusEnum.completed,
        retry: 3,
        score: 0.95
      });

      const createdId = createEntityId();
      await repo.createMany({
        items: [
          {
            _id: createdId,
            evalId: legacyEvalId,
            question: 'New Q',
            expectedResponse: 'New A'
          }
        ]
      });
      const readByLegacy = await legacyModel.findById(new Types.ObjectId(createdId)).lean();
      expect(String(readByLegacy?._id)).toBe(createdId);
      expect(readByLegacy?.status).toBe(EvaluationStatusEnum.queuing);

      // 4. 样本数据 + explain 验证（零 COLLSCAN / 游标与抢占零内存 SORT）
      await db.collection(EvalItemCollectionName).insertMany(
        Array.from({ length: 30 }, (_, idx) => ({
          _id: new Types.ObjectId(),
          evalId: new Types.ObjectId(idx < 12 ? legacyEvalId : createEntityId()),
          question: `Sample Q ${idx}`,
          expectedResponse: `Sample A ${idx}`,
          status: idx % 2 === 0 ? EvaluationStatusEnum.queuing : EvaluationStatusEnum.completed,
          retry: 3,
          ...(idx % 2 === 1 ? { score: 0.8 } : {})
        }))
      );

      const model = getDbRuntime().bindMongoModel<EvalItemMongoDoc, Model<EvalItemMongoDoc>>(
        evalItemMongoCollection
      );

      const byIdPlan = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.findById({ id: createdId })
      });
      expect(byIdPlan.explain.hasCollscan).toBe(false);
      expect(byIdPlan.explain.usesIndex('_id_')).toBe(true);

      const exportPlan = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.findExportBatchByEvalId({ evalId: legacyEvalId, limit: 5 })
      });
      expect(exportPlan.explain.hasCollscan).toBe(false);
      expect(exportPlan.explain.hasSort).toBe(false);
      expect(exportPlan.explain.usesIndex('fg_eval_items_eval_id')).toBe(true);

      // findOneAndUpdate 抢占真实过滤器 + { _id: 1 } 排序计划验证
      const claimSpy = vi.spyOn(model, 'findOneAndUpdate');
      try {
        await repo.claimNextRunnableItem({ evalId: legacyEvalId });
        const claimFilter = claimSpy.mock.calls[0]?.[0];
        expect(claimFilter).toBeDefined();
        if (claimFilter !== undefined) {
          const claimExplain = inspectMongoExplainResult(
            await model
              .find(claimFilter, { _id: 1 }, { sort: { _id: 1 } })
              .explain('executionStats')
          );
          expect(claimExplain.hasCollscan).toBe(false);
          expect(claimExplain.hasSort).toBe(false);
          expect(claimExplain.usesIndex('fg_eval_items_eval_id')).toBe(true);
        }
      } finally {
        claimSpy.mockRestore();
      }

      // 聚合查询 explain 验证（先脱离 spy 再逐条 explain，避免循环内调用 model.aggregate 自追加死循环）
      const aggregateSpy = vi.spyOn(model, 'aggregate');
      let capturedPipelines: Parameters<typeof model.aggregate>[0][] = [];
      try {
        await repo.getStatsByEvalIds({ evalIds: [legacyEvalId] });
        await repo.getCompletedAverageScore({ evalId: legacyEvalId });
        await repo.findPageByEvalId({ evalId: legacyEvalId, offset: 0, limit: 10 });
        capturedPipelines = aggregateSpy.mock.calls.map((call) => call[0]);
      } finally {
        aggregateSpy.mockRestore();
      }
      for (const pipeline of capturedPipelines) {
        const aggExplain = inspectMongoExplainResult(
          await model.aggregate(pipeline).explain('executionStats')
        );
        expect(aggExplain.hasCollscan).toBe(false);
      }

      const deleteByEvalPlan = await captureAndExplainMongoQuery({
        model,
        method: 'deleteMany',
        run: () => repo.deleteByEvalIds({ evalIds: [legacyEvalId] })
      });
      expect(deleteByEvalPlan.explain.hasCollscan).toBe(false);
    } finally {
      await harness.close();
    }
  });
});
