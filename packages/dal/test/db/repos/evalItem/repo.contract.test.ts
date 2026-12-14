import { Schema, Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { EvaluationStatusEnum } from '@fastgpt/global/core/app/evaluation/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbRecordCorruptedError } from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { closeDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  assertPhase1APureOceanBaseFailClosed,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMongoTestHarness,
  inspectMongoExplainResult,
  runPhase1AHybridVerification,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { EvalItemRepoToken } from '@fastgpt/dal/db/repos/evalItem/repo';
import {
  CreateEvalItemWriteSchema,
  DEFAULT_EVAL_ITEM_RETRY,
  MAX_EVAL_ITEM_EXPORT_BATCH_LIMIT,
  MAX_EVAL_ITEM_PAGE_LIMIT
} from '@fastgpt/dal/db/repos/evalItem/repo.type';
import {
  EvalItemCollectionName,
  evalItemMongoCollection,
  type EvalItemMongoDoc
} from '../../../../db/repos/evalItem/mongo/schema';

describe('EvalItemRepository Phase 1A dialect, schema purity & contract guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('fails closed with DbConfigurationError under pure oceanbase dialect without fallbackMongo across all methods', async () => {
    const repo = injectRepo(EvalItemRepoToken);
    const id = createEntityId();

    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () =>
          repo.createMany({
            items: [{ evalId: id, question: 'q', expectedResponse: 'a' }]
          }),
        () => repo.findById({ id }),
        () => repo.findPageByEvalId({ evalId: id }),
        () => repo.findExportBatchByEvalId({ evalId: id }),
        () => repo.getStatsByEvalIds({ evalIds: [id] }),
        () => repo.getCompletedAverageScore({ evalId: id }),
        () => repo.claimNextRunnableItem({ evalId: id }),
        () => repo.renewItemLease({ id, claimToken: 't' }),
        () => repo.saveItemResponse({ id, claimToken: 't', response: 'ok' }),
        () => repo.completeItem({ id, claimToken: 't', score: 1 }),
        () => repo.recordItemRetryError({ id, claimToken: 't', errorMessage: 'timeout' }),
        () => repo.failItemPermanently({ id, claimToken: 't', errorMessage: 'unconfigured' }),
        () => repo.resetForRetry({ id }),
        () => repo.deleteByIdAndEvalId({ id, evalId: id }),
        () => repo.deleteByEvalIds({ evalIds: [id] })
      ],
      expectedMessagePattern: /EvalItemRepository/
    });
  });

  it('registers only mongo backend in Phase 1A even when FASTGPT_TEST_REQUIRED_OCEANBASE=1', () => {
    const backends = createContractBackends({
      mongoCollections: [evalItemMongoCollection],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo']);
  });
});

describe('EvalItemRepository live contract (Phase 1A MongoDB)', () => {
  const backends = createContractBackends({
    mongoCollections: [evalItemMongoCollection]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(EvalItemRepoToken);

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
        const model = getDbRuntime().bindMongoModel<EvalItemMongoDoc, Model<EvalItemMongoDoc>>(
          evalItemMongoCollection
        );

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

        const rawQueueDoc = await model.collection.findOne({ _id: new Types.ObjectId(idQueue) });
        expect(rawQueueDoc?._id).toBeInstanceOf(Types.ObjectId);
        expect(rawQueueDoc?.evalId).toBeInstanceOf(Types.ObjectId);
        expect(rawQueueDoc?.status).toBe(EvaluationStatusEnum.queuing);
        expect(rawQueueDoc?.retry).toBe(DEFAULT_EVAL_ITEM_RETRY);
        expect(Object.hasOwn(rawQueueDoc ?? {}, '__v')).toBe(false);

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
        await ctx.insertRawRow({
          table: EvalItemCollectionName,
          row: {
            _id: new Types.ObjectId(corruptedId),
            evalId: new Types.ObjectId(evalId2),
            question: 12345,
            expectedResponse: null
          }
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
      });

      it('claims runnable items atomically under Promise.all concurrency, recovers legacy evaluating items, and preserves $unset & average semantics', async () => {
        const evalId = createEntityId();
        const model = getDbRuntime().bindMongoModel<EvalItemMongoDoc, Model<EvalItemMongoDoc>>(
          evalItemMongoCollection
        );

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
        await model.collection.updateOne(
          { _id: new Types.ObjectId(expiredLeaseId) },
          { $set: { claimExpiredAt: new Date(Date.now() - 5000) } }
        );
        await model.collection.insertMany([
          {
            _id: new Types.ObjectId(legacyCrashId),
            evalId: new Types.ObjectId(evalId),
            question: 'Crashed legacy item',
            expectedResponse: 'Expected',
            status: EvaluationStatusEnum.evaluating,
            retry: 2
          },
          {
            _id: new Types.ObjectId(zeroRetryId),
            evalId: new Types.ObjectId(evalId),
            question: 'Exhausted item',
            expectedResponse: 'Expected',
            status: EvaluationStatusEnum.evaluating,
            retry: 0,
            claimToken: 'zero-retry-token',
            claimExpiredAt: new Date(Date.now() + 60_000)
          }
        ]);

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
        const legacyFilter = { _id: new Types.ObjectId(legacyCrashId) };
        const waiting = await Promise.all([
          repo.claimNextRunnableItem({ evalId }),
          repo.claimNextRunnableItem({ evalId })
        ]);
        expect(waiting.map((result) => result.status)).toEqual(['leased', 'leased']);
        const legacy = await model.collection.findOne(legacyFilter);
        expect(legacy?.claimToken).toBeUndefined();
        expect(legacy?.claimExpiredAt).toBeInstanceOf(Date);
        expect(legacy?.retry).toBe(2);
        await model.collection.updateOne(legacyFilter, {
          $set: { claimExpiredAt: new Date(0) }
        });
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

        const completedRaw = await model.collection.findOne({
          _id: new Types.ObjectId(retriedClaim.item._id)
        });
        expect(Object.hasOwn(completedRaw ?? {}, 'errorMessage')).toBe(false);
        expect(Object.hasOwn(completedRaw ?? {}, 'claimExpiredAt')).toBe(false);
        expect(Object.hasOwn(completedRaw ?? {}, 'claimToken')).toBe(false);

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

        const renewedClaim = await repo.claimNextRunnableItem({ evalId: leaseEvalId, leaseMs: 80 });
        expect(renewedClaim.status).toBe('claimed');
        if (renewedClaim.status !== 'claimed') {
          throw new Error('Expected renewedClaim to succeed');
        }
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(
          await repo.renewItemLease({
            id: renewedClaim.item._id,
            claimToken: renewedClaim.claimToken,
            leaseMs: 5000
          })
        ).toBe(true);
        await new Promise((resolve) => setTimeout(resolve, 80));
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

        const resetRaw = await model.collection.findOne({ _id: new Types.ObjectId(queuedIds[1]!) });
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

      it('normalizes legacy null/missing optional fields and skips corrupted rows in batch export', async () => {
        const evalId = createEntityId();
        const minimalId = createEntityId();
        const nullsId = createEntityId();
        const corruptedId = createEntityId();
        const model = getDbRuntime().bindMongoModel<EvalItemMongoDoc, Model<EvalItemMongoDoc>>(
          evalItemMongoCollection
        );

        await model.collection.insertMany([
          {
            _id: new Types.ObjectId(minimalId),
            evalId: new Types.ObjectId(evalId),
            question: 'Minimal Q',
            expectedResponse: 'Minimal A'
          },
          {
            _id: new Types.ObjectId(nullsId),
            evalId: new Types.ObjectId(evalId),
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
          },
          {
            _id: new Types.ObjectId(corruptedId),
            evalId: new Types.ObjectId(evalId),
            question: 123,
            expectedResponse: 'Corrupted'
          }
        ]);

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
        await model.collection.insertMany([
          {
            _id: new Types.ObjectId(badPageId1),
            evalId: new Types.ObjectId(pagedEvalId),
            question: 101,
            expectedResponse: 'Bad 1'
          },
          {
            _id: new Types.ObjectId(badPageId2),
            evalId: new Types.ObjectId(pagedEvalId),
            question: 102,
            expectedResponse: 'Bad 2'
          },
          {
            _id: new Types.ObjectId(validNextPageId),
            evalId: new Types.ObjectId(pagedEvalId),
            question: 'Valid Q after corrupted page',
            expectedResponse: 'Valid A'
          }
        ]);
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

      it('commits with afterCommit, supports ordinary ClientSession, and rolls back active tx writes', async () => {
        const evalId = createEntityId();
        const model = getDbRuntime().bindMongoModel<EvalItemMongoDoc, Model<EvalItemMongoDoc>>(
          evalItemMongoCollection
        );

        // 1. 普通非事务 ClientSession 透传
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
          expect(inTxPage.total).toBe(2);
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
        expect((await repo.findPageByEvalId({ evalId, useReadReplica: true })).total).toBe(2);
      });

      it('returns corrupted claim result with claimToken on malformed claimed rows without masking findById fail-fast', async () => {
        const evalId = createEntityId();
        const baseMs = Math.floor(Date.now() / 1000) * 1000;
        const corruptedQueueId = createEntityId(baseMs + 1000);
        const corruptedExpiredId = createEntityId(baseMs + 2000);
        const validId = createEntityId(baseMs + 3000);
        const model = getDbRuntime().bindMongoModel<EvalItemMongoDoc, Model<EvalItemMongoDoc>>(
          evalItemMongoCollection
        );

        await model.collection.insertMany([
          {
            _id: new Types.ObjectId(corruptedQueueId),
            evalId: new Types.ObjectId(evalId),
            question: 123,
            expectedResponse: 'Corrupted queue item',
            status: EvaluationStatusEnum.queuing,
            retry: 2
          },
          {
            _id: new Types.ObjectId(corruptedExpiredId),
            evalId: new Types.ObjectId(evalId),
            question: 456,
            expectedResponse: 'Corrupted expired item',
            status: EvaluationStatusEnum.evaluating,
            retry: 2,
            claimExpiredAt: new Date(Date.now() - 10_000),
            claimToken: 'expired-corrupted-token'
          },
          {
            _id: new Types.ObjectId(validId),
            evalId: new Types.ObjectId(evalId),
            question: 'Valid Q',
            expectedResponse: 'Valid A',
            status: EvaluationStatusEnum.queuing,
            retry: 2
          }
        ]);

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

        const rawFailed1 = await model.collection.findOne({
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

        await ctx.insertRawRow({
          table: EvalItemCollectionName,
          row: {
            _id: new Types.ObjectId(unknownStatusId),
            evalId: new Types.ObjectId(evalId),
            question: 'Future status Q',
            expectedResponse: 'Future status A',
            status: 99,
            retry: 1
          }
        });
        await ctx.insertRawRow({
          table: EvalItemCollectionName,
          row: {
            _id: new Types.ObjectId(legacyNullStatusId),
            evalId: new Types.ObjectId(evalId),
            question: 'Legacy null status Q',
            expectedResponse: 'Legacy null status A',
            status: null,
            retry: 1
          }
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
    });
  }
});

describe('EvalItemRepository MongoDB legacy upgrade, bidirectional compat, explain & hybrid mode', () => {
  afterEach(async () => {
    await closeDbRuntime();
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

  it('routes to fallbackMongo in OceanBase hybrid mode, derives mongo tx via repos, and rejects OceanBase/log DbSessions', async () => {
    await runPhase1AHybridVerification({
      collections: [evalItemMongoCollection],
      verify: async ({ getOceanBaseTxCalls, assertRejectsOceanBaseTx }) => {
        const repo = injectRepo(EvalItemRepoToken);
        const evalId = createEntityId();

        const countInTx = await runInTransaction(
          async (mongoTx) =>
            repo.createMany({
              items: [{ evalId, question: 'Hybrid Q', expectedResponse: 'Hybrid A' }],
              tx: mongoTx
            }),
          { repos: [EvalItemRepoToken] }
        );
        expect(countInTx).toBe(1);
        expect(getOceanBaseTxCalls()).toBe(0);

        await expect(
          runInTransaction(
            async (mongoTx) => {
              await repo.deleteByEvalIds({ evalIds: [evalId], tx: mongoTx });
              throw new Error('simulated hybrid rollback');
            },
            { repos: [EvalItemRepoToken] }
          )
        ).rejects.toThrow('simulated hybrid rollback');
        expect((await repo.findPageByEvalId({ evalId })).total).toBe(1);
        expect(getOceanBaseTxCalls()).toBe(0);

        const dummyId = createEntityId();
        await assertRejectsOceanBaseTx((obTx) => repo.createMany({ items: [], tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) => repo.findById({ id: 'bad-id', tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) =>
          repo.findPageByEvalId({ evalId: 'bad-id', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.findExportBatchByEvalId({ evalId: 'bad-id', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) => repo.getStatsByEvalIds({ evalIds: [], tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) =>
          repo.getCompletedAverageScore({ evalId: 'bad-id', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.claimNextRunnableItem({ evalId: 'bad-id', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.renewItemLease({ id: dummyId, claimToken: 't', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.saveItemResponse({ id: dummyId, claimToken: 't', response: 'r', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.completeItem({ id: dummyId, claimToken: 't', score: 1, tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.recordItemRetryError({ id: dummyId, claimToken: 't', errorMessage: 'e', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.failItemPermanently({ id: dummyId, claimToken: 't', errorMessage: 'e', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) => repo.resetForRetry({ id: dummyId, tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) =>
          repo.deleteByIdAndEvalId({ id: 'bad-id', evalId, tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) => repo.deleteByEvalIds({ evalIds: [], tx: obTx }));

        const expectRejectsLogTx = async (
          fn: (logTx: Parameters<Parameters<typeof runInTransaction>[0]>[0]) => Promise<unknown>
        ) => {
          await expect(
            runInTransaction(fn, { dialect: 'mongo', datasource: 'log' })
          ).rejects.toThrow(/datasource mismatch/i);
        };

        await expectRejectsLogTx((logTx) => repo.createMany({ items: [], tx: logTx }));
        await expectRejectsLogTx((logTx) => repo.findById({ id: 'bad-id', tx: logTx }));
        await expectRejectsLogTx((logTx) => repo.findPageByEvalId({ evalId: 'bad-id', tx: logTx }));
        await expectRejectsLogTx((logTx) =>
          repo.findExportBatchByEvalId({ evalId: 'bad-id', tx: logTx })
        );
        await expectRejectsLogTx((logTx) => repo.getStatsByEvalIds({ evalIds: [], tx: logTx }));
        await expectRejectsLogTx((logTx) =>
          repo.getCompletedAverageScore({ evalId: 'bad-id', tx: logTx })
        );
        await expectRejectsLogTx((logTx) =>
          repo.claimNextRunnableItem({ evalId: 'bad-id', tx: logTx })
        );
        await expectRejectsLogTx((logTx) =>
          repo.renewItemLease({ id: dummyId, claimToken: 't', tx: logTx })
        );
        await expectRejectsLogTx((logTx) =>
          repo.saveItemResponse({ id: dummyId, claimToken: 't', response: 'r', tx: logTx })
        );
        await expectRejectsLogTx((logTx) =>
          repo.completeItem({ id: dummyId, claimToken: 't', score: 1, tx: logTx })
        );
        await expectRejectsLogTx((logTx) =>
          repo.recordItemRetryError({ id: dummyId, claimToken: 't', errorMessage: 'e', tx: logTx })
        );
        await expectRejectsLogTx((logTx) =>
          repo.failItemPermanently({ id: dummyId, claimToken: 't', errorMessage: 'e', tx: logTx })
        );
        await expectRejectsLogTx((logTx) => repo.resetForRetry({ id: dummyId, tx: logTx }));
        await expectRejectsLogTx((logTx) =>
          repo.deleteByIdAndEvalId({ id: 'bad-id', evalId, tx: logTx })
        );
        await expectRejectsLogTx((logTx) => repo.deleteByEvalIds({ evalIds: [], tx: logTx }));
      }
    });
  });
});
