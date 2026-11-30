import fs from 'node:fs';
import path from 'node:path';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { Mongoose, Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import z from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  ModerationActionEnum,
  ModerationStageEnum
} from '@fastgpt/global/core/plugin/moderation/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { createMongoRuntimeDeps } from '@fastgpt/dal/db/mongo/runtime';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  createContractBackends,
  createMongoTestHarness,
  type ContractBackendContext
} from '@fastgpt/dal/db/testing';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { ModerationRecordRepoToken } from '@fastgpt/dal/db/repos/moderationRecord/repo';
import {
  DEFAULT_MODERATION_RECORD_PAGE_LIMIT,
  MAX_MODERATION_RECORD_PAGE_LIMIT,
  RequiredPersistedDateSchema
} from '@fastgpt/dal/db/repos/moderationRecord/repo.type';
import {
  ModerationRecordCollectionName,
  moderationRecordMongoCollection
} from '../../../../db/repos/moderationRecord/mongo/schema';

const ExplainStatsSchema = z.object({
  queryPlanner: z.object({
    winningPlan: z.looseObject({
      queryPlan: z.unknown().optional()
    })
  }),
  executionStats: z.object({
    nReturned: z.number(),
    totalKeysExamined: z.number(),
    totalDocsExamined: z.number()
  })
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const PLAN_CHILD_KEYS = [
  'queryPlan',
  'inputStage',
  'inputStages',
  'outerStage',
  'innerStage',
  'thenStage',
  'elseStage',
  'shards',
  'winningPlan'
];

const collectExplainStages = (node: unknown): Array<{ stage: string; indexName?: string }> => {
  if (Array.isArray(node)) {
    return node.flatMap(collectExplainStages);
  }
  if (!isRecord(node)) {
    return [];
  }
  const stages: Array<{ stage: string; indexName?: string }> = [];
  if (typeof node.stage === 'string') {
    const indexName = typeof node.indexName === 'string' ? node.indexName : undefined;
    stages.push({ stage: node.stage, indexName });
  }
  for (const key of PLAN_CHILD_KEYS) {
    if (key in node) {
      stages.push(...collectExplainStages(node[key]));
    }
  }
  return stages;
};

const collectWinningPlanStages = (explain: z.infer<typeof ExplainStatsSchema>) =>
  collectExplainStages(
    explain.queryPlanner.winningPlan.queryPlan ?? explain.queryPlanner.winningPlan
  );

describe('ModerationRecordRepository Phase 1A dialect, schema purity & contract backend guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('keeps repo.type.ts 100% database-driver independent', () => {
    const repoTypePath = path.resolve(
      import.meta.dirname,
      '../../../../db/repos/moderationRecord/repo.type.ts'
    );
    const source = fs.readFileSync(repoTypePath, 'utf8');

    expect(source).not.toMatch(/\b(mongoose|mongodb|bson|kysely|mysql2)\b/i);
  });

  it('validates RequiredPersistedDateSchema strictly without coercing string/null/empty/NaN', () => {
    const validDate = new Date('2026-11-30T10:00:00.000Z');
    expect(RequiredPersistedDateSchema.parse(validDate)).toEqual(validDate);

    for (const invalidValue of [
      null,
      undefined,
      '',
      '   ',
      '2026-11-30T10:00:00.000Z',
      Number.NaN,
      new Date(Number.NaN),
      'not-a-date',
      0,
      1700000000000
    ]) {
      expect(RequiredPersistedDateSchema.safeParse(invalidValue).success).toBe(false);
    }
  });

  it('fails closed with DbConfigurationError under pure oceanbase dialect without fallbackMongo', () => {
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt'
    });

    const repo = injectRepo(ModerationRecordRepoToken);

    expect(() => repo.findById({ id: createEntityId() })).toThrow(DbConfigurationError);
    expect(() =>
      repo.create({
        data: {
          stage: ModerationStageEnum.entry,
          content: 'test',
          verdict: 'pass',
          actionTaken: ModerationActionEnum.pass
        }
      })
    ).toThrow(/ModerationRecordRepository/);
    expect(() => repo.findPage({ filter: {} })).toThrow(DbConfigurationError);
  });

  it('registers only mongo backend in Phase 1A even when FASTGPT_TEST_REQUIRED_OCEANBASE=1', () => {
    const backends = createContractBackends({
      mongoCollections: [moderationRecordMongoCollection],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo']);
  });
});

describe('ModerationRecordRepository live contract (Phase 1A MongoDB)', () => {
  const backends = createContractBackends({
    mongoCollections: [moderationRecordMongoCollection]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(ModerationRecordRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('supports CRUD, normalizes IDs, defaults keywords/hits, and normalizes legacy nulls', async () => {
        const id = createEntityId();
        const createTime = new Date('2026-11-30T10:15:30.123Z');

        const created = await repo.create({
          data: {
            _id: id.toUpperCase(),
            teamId: 'team-alpha',
            tmbId: 'tmb-1',
            appId: 'app-alpha',
            chatId: 'chat-1',
            responseChatItemId: 'item-1',
            requestId: 'req-1',
            stage: ModerationStageEnum.modelInput,
            nodeId: 'node-1',
            nodeName: 'LLM Node',
            targetField: 'systemPrompt',
            content: 'suspicious prompt',
            pluginId: 'baidu-moderation',
            provider: 'baidu',
            verdict: 'suspected',
            keywords: ['flag1'],
            hits: [
              {
                label: 'politics',
                providerLabel: '涉政',
                score: 0.88,
                keywords: ['flag1']
              }
            ],
            errorMessage: undefined,
            actionTaken: ModerationActionEnum.replace,
            duration: 42,
            createTime
          }
        });

        expect(created).toEqual({
          _id: id,
          teamId: 'team-alpha',
          tmbId: 'tmb-1',
          appId: 'app-alpha',
          chatId: 'chat-1',
          responseChatItemId: 'item-1',
          requestId: 'req-1',
          stage: ModerationStageEnum.modelInput,
          nodeId: 'node-1',
          nodeName: 'LLM Node',
          targetField: 'systemPrompt',
          content: 'suspicious prompt',
          pluginId: 'baidu-moderation',
          provider: 'baidu',
          verdict: 'suspected',
          keywords: ['flag1'],
          hits: [
            {
              label: 'politics',
              providerLabel: '涉政',
              score: 0.88,
              keywords: ['flag1']
            }
          ],
          errorMessage: undefined,
          actionTaken: ModerationActionEnum.replace,
          duration: 42,
          createTime
        });

        expect(await repo.findById({ id: id.toUpperCase(), useReadReplica: true })).toEqual(
          created
        );
        expect(await repo.findById({ id: 'invalid-id' })).toBeNull();
        expect(await repo.findById({ id: createEntityId() })).toBeNull();

        const minimal = await repo.create({
          data: {
            stage: ModerationStageEnum.entry,
            content: 'minimal content',
            verdict: 'pass',
            actionTaken: ModerationActionEnum.pass
          }
        });
        expect(minimal._id).toMatch(/^[0-9a-f]{24}$/);
        expect(minimal.keywords).toEqual([]);
        expect(minimal.hits).toEqual([]);
        expect(minimal.createTime).toBeInstanceOf(Date);

        // 存量文档 null/缺失字段在 findById 与 findPage 中安全归一化
        const legacyNullId = createEntityId();
        const legacyOmittedId = createEntityId();
        await ctx.insertRawRow({
          table: ModerationRecordCollectionName,
          row: {
            _id: new Types.ObjectId(legacyNullId),
            teamId: null,
            tmbId: null,
            appId: null,
            chatId: null,
            responseChatItemId: null,
            requestId: null,
            stage: ModerationStageEnum.output,
            nodeId: null,
            nodeName: null,
            targetField: null,
            content: 'legacy null arrays',
            pluginId: null,
            provider: null,
            verdict: 'block',
            keywords: null,
            hits: null,
            errorMessage: null,
            actionTaken: ModerationActionEnum.block,
            duration: null,
            createTime: new Date('2026-11-30T09:00:00.000Z')
          }
        });
        await ctx.insertRawRow({
          table: ModerationRecordCollectionName,
          row: {
            _id: new Types.ObjectId(legacyOmittedId),
            stage: ModerationStageEnum.entry,
            content: 'legacy omitted arrays',
            verdict: 'pass',
            hits: [{ label: 'porn', providerLabel: null, score: null, keywords: null }],
            actionTaken: ModerationActionEnum.pass,
            createTime: new Date('2026-11-30T08:00:00.000Z')
          }
        });

        const loadedLegacyNull = await repo.findById({ id: legacyNullId });
        expect(loadedLegacyNull).toEqual({
          _id: legacyNullId,
          teamId: undefined,
          tmbId: undefined,
          appId: undefined,
          chatId: undefined,
          responseChatItemId: undefined,
          requestId: undefined,
          stage: ModerationStageEnum.output,
          nodeId: undefined,
          nodeName: undefined,
          targetField: undefined,
          content: 'legacy null arrays',
          pluginId: undefined,
          provider: undefined,
          verdict: 'block',
          keywords: [],
          hits: [],
          errorMessage: undefined,
          actionTaken: ModerationActionEnum.block,
          duration: undefined,
          createTime: new Date('2026-11-30T09:00:00.000Z')
        });

        const loadedLegacyOmitted = await repo.findById({ id: legacyOmittedId });
        expect(loadedLegacyOmitted?.keywords).toEqual([]);
        expect(loadedLegacyOmitted?.hits).toEqual([
          {
            label: 'porn',
            providerLabel: undefined,
            score: undefined,
            keywords: undefined
          }
        ]);
      });

      it('fails fast on corrupted single rows and warns-and-skips corrupted rows in findPage', async () => {
        const validRecord = await repo.create({
          data: {
            teamId: 'team-corrupt',
            stage: ModerationStageEnum.entry,
            content: 'valid record',
            verdict: 'pass',
            actionTaken: ModerationActionEnum.pass,
            createTime: new Date('2026-11-30T10:00:00.000Z')
          }
        });

        const badNullDateId = createEntityId();
        const badEmptyDateId = createEntityId();
        const badStringIsoDateId = createEntityId();
        const badVerdictId = createEntityId();
        const badChatIdRowId = createEntityId();

        await ctx.insertRawRow({
          table: ModerationRecordCollectionName,
          row: {
            _id: new Types.ObjectId(badNullDateId),
            teamId: 'team-corrupt',
            stage: ModerationStageEnum.entry,
            content: 'null date',
            verdict: 'pass',
            actionTaken: ModerationActionEnum.pass,
            createTime: null
          }
        });
        await ctx.insertRawRow({
          table: ModerationRecordCollectionName,
          row: {
            _id: new Types.ObjectId(badEmptyDateId),
            teamId: 'team-corrupt',
            stage: ModerationStageEnum.entry,
            content: 'empty date',
            verdict: 'pass',
            actionTaken: ModerationActionEnum.pass,
            createTime: ''
          }
        });
        await ctx.insertRawRow({
          table: ModerationRecordCollectionName,
          row: {
            _id: new Types.ObjectId(badStringIsoDateId),
            teamId: 'team-corrupt',
            stage: ModerationStageEnum.entry,
            content: 'string iso date',
            verdict: 'pass',
            actionTaken: ModerationActionEnum.pass,
            createTime: '2026-11-30T09:30:00.000Z'
          }
        });
        await ctx.insertRawRow({
          table: ModerationRecordCollectionName,
          row: {
            _id: new Types.ObjectId(badVerdictId),
            teamId: 'team-corrupt',
            stage: ModerationStageEnum.entry,
            content: 'invalid verdict',
            verdict: 'unknown-verdict',
            actionTaken: ModerationActionEnum.pass,
            createTime: new Date('2026-11-30T09:00:00.000Z')
          }
        });
        await ctx.insertRawRow({
          table: ModerationRecordCollectionName,
          row: {
            _id: new Types.ObjectId(badChatIdRowId),
            teamId: 'team-corrupt',
            chatId: 'c'.repeat(1025),
            stage: ModerationStageEnum.entry,
            content: 'oversized chatId',
            verdict: 'pass',
            actionTaken: ModerationActionEnum.pass,
            createTime: new Date('2026-11-30T08:00:00.000Z')
          }
        });

        for (const badId of [
          badNullDateId,
          badEmptyDateId,
          badStringIsoDateId,
          badVerdictId,
          badChatIdRowId
        ]) {
          await expect(repo.findById({ id: badId })).rejects.toBeInstanceOf(DbRecordCorruptedError);
        }

        const page = await repo.findPage({ filter: { teamId: 'team-corrupt' } });
        expect(page.total).toBe(6);
        expect(page.list).toEqual([validRecord]);

        // 混合场景：09:00 为 ISO 字符串日期，08:00 为 BSON Date，列表与单条读取保持同一口径且带 startTime 不漏有效 BSON Date 行
        await ctx.clearAll();
        const mixedStringId = createEntityId();
        const mixedEarlyBson = await repo.create({
          data: {
            teamId: 'team-mixed-dates',
            stage: ModerationStageEnum.entry,
            content: '08:00 bson',
            verdict: 'pass',
            actionTaken: ModerationActionEnum.pass,
            createTime: new Date('2026-11-30T08:00:00.000Z')
          }
        });
        await ctx.insertRawRow({
          table: ModerationRecordCollectionName,
          row: {
            _id: new Types.ObjectId(mixedStringId),
            teamId: 'team-mixed-dates',
            stage: ModerationStageEnum.entry,
            content: '09:00 iso string',
            verdict: 'pass',
            actionTaken: ModerationActionEnum.pass,
            createTime: '2026-11-30T09:00:00.000Z'
          }
        });
        await expect(repo.findById({ id: mixedStringId })).rejects.toBeInstanceOf(
          DbRecordCorruptedError
        );
        expect((await repo.findPage({ filter: { teamId: 'team-mixed-dates' } })).list).toEqual([
          mixedEarlyBson
        ]);
        expect(
          await repo.findPage({
            filter: {
              teamId: 'team-mixed-dates',
              startTime: new Date('2026-11-30T08:30:00.000Z')
            }
          })
        ).toEqual({ total: 0, list: [] });

        const mixedLateBson = await repo.create({
          data: {
            teamId: 'team-mixed-dates',
            stage: ModerationStageEnum.entry,
            content: '09:00 bson',
            verdict: 'pass',
            actionTaken: ModerationActionEnum.pass,
            createTime: new Date('2026-11-30T09:00:00.000Z')
          }
        });
        expect(
          await repo.findPage({
            filter: {
              teamId: 'team-mixed-dates',
              startTime: new Date('2026-11-30T08:30:00.000Z')
            }
          })
        ).toEqual({ total: 1, list: [mixedLateBson] });
        expect((await repo.findPage({ filter: { teamId: 'team-mixed-dates' } })).list).toEqual([
          mixedLateBson,
          mixedEarlyBson
        ]);
      });

      it('wraps duplicate _id conflict into DbUniqueConflictError', async () => {
        const duplicatedId = createEntityId();
        await repo.create({
          data: {
            _id: duplicatedId,
            stage: ModerationStageEnum.entry,
            content: 'first',
            verdict: 'pass',
            actionTaken: ModerationActionEnum.pass
          }
        });

        let caught: unknown;
        try {
          await repo.create({
            data: {
              _id: duplicatedId,
              stage: ModerationStageEnum.entry,
              content: 'second',
              verdict: 'pass',
              actionTaken: ModerationActionEnum.pass
            }
          });
        } catch (error) {
          caught = error;
        }

        expect(caught).toBeInstanceOf(DbUniqueConflictError);
        if (caught instanceof DbUniqueConflictError) {
          expect(caught.code).toBe('DB_UNIQUE_CONFLICT');
          expect(caught.table).toBe(ModerationRecordCollectionName);
        }
      });

      it('paginates deterministically, clamps bounds, and supports all filters including startTime/endTime', async () => {
        const t1 = new Date('2026-11-30T01:00:00.000Z');
        const t2 = new Date('2026-11-30T02:00:00.000Z');
        const t3 = new Date('2026-11-30T03:00:00.000Z');
        const t4 = new Date('2026-11-30T04:00:00.000Z');

        const r1 = await repo.create({
          data: {
            teamId: 'team-1',
            appId: 'app-1',
            stage: ModerationStageEnum.entry,
            content: 'r1',
            verdict: 'pass',
            actionTaken: ModerationActionEnum.pass,
            createTime: t1
          }
        });
        const r2 = await repo.create({
          data: {
            teamId: 'team-1',
            appId: 'app-2',
            stage: ModerationStageEnum.modelInput,
            content: 'r2',
            verdict: 'suspected',
            actionTaken: ModerationActionEnum.replace,
            createTime: t2
          }
        });
        const r3 = await repo.create({
          data: {
            teamId: 'team-2',
            appId: 'app-1',
            stage: ModerationStageEnum.output,
            content: 'r3',
            verdict: 'block',
            actionTaken: ModerationActionEnum.block,
            createTime: t3
          }
        });
        const r4 = await repo.create({
          data: {
            teamId: 'team-2',
            appId: 'app-2',
            stage: ModerationStageEnum.entry,
            content: 'r4',
            verdict: 'error',
            actionTaken: ModerationActionEnum.pass,
            createTime: t4
          }
        });

        expect((await repo.findPage({ filter: { teamId: 'team-1' } })).list).toEqual([r2, r1]);
        expect((await repo.findPage({ filter: { appId: 'app-1' } })).list).toEqual([r3, r1]);
        expect(
          (await repo.findPage({ filter: { stage: ModerationStageEnum.entry } })).list
        ).toEqual([r4, r1]);
        expect((await repo.findPage({ filter: { verdict: 'block' } })).list).toEqual([r3]);
        expect(
          (await repo.findPage({ filter: { actionTaken: ModerationActionEnum.replace } })).list
        ).toEqual([r2]);

        // 时间范围包含边界（$gte / $lte）
        const rangePage = await repo.findPage({
          filter: { startTime: t2, endTime: t3 },
          useReadReplica: true
        });
        expect(rangePage).toEqual({ total: 2, list: [r3, r2] });
        expect((await repo.findPage({ filter: { startTime: t4 } })).list).toEqual([r4]);
        expect((await repo.findPage({ filter: { endTime: t1 } })).list).toEqual([r1]);

        // 分页偏移与上下界归一化
        expect(await repo.findPage({ filter: {}, offset: -5, limit: 0 })).toEqual({
          total: 4,
          list: [r4]
        });
        expect(await repo.findPage({ filter: {}, offset: 1.9, limit: 2.9 })).toEqual({
          total: 4,
          list: [r3, r2]
        });

        // 超过默认页大小(20)与上限(100)时的截断行为
        await ctx.clearAll();
        const model = getDbRuntime().bindMongoModel(moderationRecordMongoCollection) as any;
        const baseMs = Date.UTC(2026, 10, 30, 0, 0, 0);
        await model.insertMany(
          Array.from({ length: MAX_MODERATION_RECORD_PAGE_LIMIT + 5 }, (_, index) => ({
            _id: new Types.ObjectId(),
            teamId: 'team-bulk',
            stage: ModerationStageEnum.entry,
            content: `bulk-${index}`,
            verdict: 'pass',
            actionTaken: ModerationActionEnum.pass,
            createTime: new Date(baseMs + index * 1000)
          }))
        );

        const defaultPage = await repo.findPage({ filter: { teamId: 'team-bulk' } });
        expect(defaultPage.total).toBe(MAX_MODERATION_RECORD_PAGE_LIMIT + 5);
        expect(defaultPage.list).toHaveLength(DEFAULT_MODERATION_RECORD_PAGE_LIMIT);

        const cappedPage = await repo.findPage({
          filter: { teamId: 'team-bulk' },
          offset: 0,
          limit: MAX_MODERATION_RECORD_PAGE_LIMIT + 50
        });
        expect(cappedPage.total).toBe(MAX_MODERATION_RECORD_PAGE_LIMIT + 5);
        expect(cappedPage.list).toHaveLength(MAX_MODERATION_RECORD_PAGE_LIMIT);

        // 同毫秒 createTime 50 条记录分 5 页读取（每页 10 条）：稳定排序副键 _id: -1 确保 50 条不重不漏
        await ctx.clearAll();
        const sameTimestamp = new Date('2026-11-30T12:00:00.000Z');
        const sameMsDocs = Array.from({ length: 50 }, (_, index) => ({
          _id: new Types.ObjectId(),
          teamId: 'team-same-ms',
          stage: ModerationStageEnum.entry,
          content: `same-ms-${index}`,
          verdict: 'pass',
          actionTaken: ModerationActionEnum.pass,
          createTime: sameTimestamp
        }));
        await model.insertMany(sameMsDocs);

        const seenIds: string[] = [];
        for (let pageIndex = 0; pageIndex < 5; pageIndex += 1) {
          const page = await repo.findPage({
            filter: { teamId: 'team-same-ms' },
            offset: pageIndex * 10,
            limit: 10
          });
          expect(page.total).toBe(50);
          expect(page.list).toHaveLength(10);
          seenIds.push(...page.list.map((item) => item._id));
        }
        expect(new Set(seenIds).size).toBe(50);
        const expectedDescendingIds = sameMsDocs
          .map((doc) => String(doc._id))
          .sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
        expect(seenIds).toEqual(expectedDescendingIds);
      });

      it('commits with afterCommit hooks, executes findPage sequentially inside active tx, and rolls back on error', async () => {
        const events: string[] = [];
        const model = getDbRuntime().bindMongoModel(moderationRecordMongoCollection) as any;

        const callSequence: string[] = [];
        const originalCountDocuments = model.countDocuments.bind(model);
        const originalFind = model.find.bind(model);

        const countSpy = vi
          .spyOn(model, 'countDocuments')
          .mockImplementation((...args: unknown[]) => {
            callSequence.push('count:start');
            const query = originalCountDocuments(...args);
            const originalThen = query.then.bind(query);
            query.then = (onFulfilled: any, onRejected: any) =>
              originalThen((res: unknown) => {
                callSequence.push('count:resolved');
                return onFulfilled ? onFulfilled(res) : res;
              }, onRejected);
            return query;
          });
        const findSpy = vi.spyOn(model, 'find').mockImplementation((...args: unknown[]) => {
          callSequence.push('find:start');
          return originalFind(...args);
        });

        try {
          const committed = await runInTransaction(async (tx) => {
            const created = await repo.create({
              data: {
                teamId: 'team-tx',
                stage: ModerationStageEnum.entry,
                content: 'tx committed content',
                verdict: 'pass',
                actionTaken: ModerationActionEnum.pass
              },
              tx
            });

            const inTxById = await repo.findById({
              id: created._id,
              tx,
              useReadReplica: true
            });
            expect(inTxById?._id).toBe(created._id);

            const inTxPage = await repo.findPage({
              filter: { teamId: 'team-tx' },
              tx,
              useReadReplica: true
            });
            expect(inTxPage.total).toBe(1);
            expect(inTxPage.list.map((item) => item._id)).toEqual([created._id]);

            tx.afterCommit(() => {
              events.push(`first:${created._id}`);
            });
            tx.afterCommit(() => {
              events.push(`second:${created.teamId}`);
            });
            return created;
          });

          expect(events).toEqual([`first:${committed._id}`, 'second:team-tx']);
          // 事务内 findPage 必须先等 countDocuments 完成再发起 find（严格串行，禁止同 session 并发）
          expect(callSequence).toEqual(['count:start', 'count:resolved', 'find:start']);
        } finally {
          countSpy.mockRestore();
          findSpy.mockRestore();
        }

        const abortedHook = vi.fn();
        await expect(
          runInTransaction(async (tx) => {
            await repo.create({
              data: {
                teamId: 'team-tx-rollback',
                stage: ModerationStageEnum.output,
                content: 'tx aborted content',
                verdict: 'block',
                actionTaken: ModerationActionEnum.block
              },
              tx
            });
            tx.afterCommit(abortedHook);
            throw new Error('simulated moderation tx failure');
          })
        ).rejects.toThrow('simulated moderation tx failure');

        expect(abortedHook).not.toHaveBeenCalled();
        expect(await repo.findPage({ filter: { teamId: 'team-tx-rollback' } })).toEqual({
          total: 0,
          list: []
        });
      });
    });
  }
});

describe('ModerationRecordRepository MongoDB indexes, query plans & OceanBase mixed mode', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('preserves all 5 managed compound indexes, verifies same-ms unindexed pagination, and executes IXSCAN with zero SORT using actual findPage args', async () => {
    const harness = await createMongoTestHarness({
      collections: [moderationRecordMongoCollection]
    });

    try {
      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [moderationRecordMongoCollection]
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);

      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) {
        return;
      }

      const collection = db.collection(ModerationRecordCollectionName);
      const liveIndexes = await collection.indexes();
      const indexByName = new Map(liveIndexes.map((idx) => [idx.name, idx]));

      expect(indexByName.get('fg_mod_rec_ctime_id')?.key).toEqual({ createTime: -1, _id: -1 });
      expect(indexByName.get('fg_mod_rec_team_ctime_id')?.key).toEqual({
        teamId: 1,
        createTime: -1,
        _id: -1
      });
      expect(indexByName.get('fg_mod_rec_verdict_ctime_id')?.key).toEqual({
        verdict: 1,
        createTime: -1,
        _id: -1
      });
      expect(indexByName.get('fg_mod_rec_stage_ctime_id')?.key).toEqual({
        stage: 1,
        createTime: -1,
        _id: -1
      });
      expect(indexByName.get('fg_mod_rec_app_ctime_id')?.key).toEqual({
        appId: 1,
        createTime: -1,
        _id: -1
      });

      const baseMs = Date.UTC(2026, 10, 30, 0, 0, 0);
      const verdicts = ['pass', 'suspected', 'block', 'error'] as const;
      const stages = [
        ModerationStageEnum.entry,
        ModerationStageEnum.modelInput,
        ModerationStageEnum.output
      ] as const;

      await collection.insertMany(
        Array.from({ length: 240 }, (_, index) => ({
          _id: new Types.ObjectId(),
          teamId: `team-${index % 8}`,
          appId: `app-${index % 10}`,
          stage: stages[index % stages.length],
          content: `sample-${index}`,
          verdict: verdicts[index % verdicts.length],
          keywords: [],
          hits: [],
          actionTaken: ModerationActionEnum.pass,
          createTime: new Date(baseMs + index * 1000)
        }))
      );

      // 捕获仓储实际发出的 filter、projection、sort/skip/limit，直接拿该真实查询参数检查执行计划
      const repo = injectRepo(ModerationRecordRepoToken);
      const model = harness.getModel(moderationRecordMongoCollection);
      const originalFind = model.find.bind(model);
      const expectedPlans = [
        { filter: {}, expectedIndex: 'fg_mod_rec_ctime_id' },
        { filter: { teamId: 'team-3' }, expectedIndex: 'fg_mod_rec_team_ctime_id' },
        { filter: { verdict: 'block' }, expectedIndex: 'fg_mod_rec_verdict_ctime_id' },
        {
          filter: { stage: ModerationStageEnum.output },
          expectedIndex: 'fg_mod_rec_stage_ctime_id'
        },
        { filter: { appId: 'app-7' }, expectedIndex: 'fg_mod_rec_app_ctime_id' }
      ] as const;

      for (const { filter, expectedIndex } of expectedPlans) {
        let capturedQuery:
          | {
              match: Record<string, unknown>;
              projection: Record<string, unknown>;
              options: Record<string, unknown>;
            }
          | undefined;
        const findSpy = vi.spyOn(model, 'find').mockImplementation((...args: unknown[]) => {
          capturedQuery = {
            match: (args[0] ?? {}) as Record<string, unknown>,
            projection: (args[1] ?? {}) as Record<string, unknown>,
            options: (args[2] ?? {}) as Record<string, unknown>
          };
          return originalFind(...(args as Parameters<typeof originalFind>));
        });

        try {
          await repo.findPage({ filter, offset: 0, limit: 20 });
        } finally {
          findSpy.mockRestore();
        }

        expect(capturedQuery).toBeDefined();
        expect(capturedQuery?.options.sort).toEqual({ createTime: -1, _id: -1 });
        expect(capturedQuery?.projection).toMatchObject({
          _id: 1,
          content: 1,
          hits: 1,
          createTime: 1
        });

        const explain = ExplainStatsSchema.parse(
          await collection
            .find(capturedQuery!.match, { projection: capturedQuery!.projection })
            .sort(capturedQuery!.options.sort as Record<string, 1 | -1>)
            .skip(Number(capturedQuery!.options.skip ?? 0))
            .limit(Number(capturedQuery!.options.limit ?? 20))
            .explain('executionStats')
        );
        const stagesUsed = collectWinningPlanStages(explain);
        expect(stagesUsed.some((stage) => stage.stage === 'SORT')).toBe(false);
        expect(
          stagesUsed.some((stage) => stage.stage === 'IXSCAN' && stage.indexName === expectedIndex),
          `Expected IXSCAN with ${expectedIndex} for filter ${JSON.stringify(filter)}, got ${JSON.stringify(stagesUsed)}`
        ).toBe(true);
      }

      // 模拟索引尚未就绪（删掉除 _id_ 外索引）时，50 条同毫秒 createTime 连续翻 5 页仍返回 50 个不重复 ID
      await collection.dropIndexes();
      await harness.clearAll();
      const sameMs = new Date('2026-11-30T15:00:00.000Z');
      await collection.insertMany(
        Array.from({ length: 50 }, (_, index) => ({
          _id: new Types.ObjectId(),
          teamId: 'team-unindexed-same-ms',
          stage: ModerationStageEnum.entry,
          content: `unindexed-${index}`,
          verdict: 'pass',
          keywords: [],
          hits: [],
          actionTaken: ModerationActionEnum.pass,
          createTime: sameMs
        }))
      );
      const unindexedPageIds = new Set<string>();
      for (let pageIndex = 0; pageIndex < 5; pageIndex += 1) {
        const page = await repo.findPage({
          filter: { teamId: 'team-unindexed-same-ms' },
          offset: pageIndex * 10,
          limit: 10
        });
        expect(page.total).toBe(50);
        expect(page.list).toHaveLength(10);
        for (const item of page.list) {
          unindexedPageIds.add(item._id);
        }
      }
      expect(unindexedPageIds.size).toBe(50);
    } finally {
      await harness.close();
    }
  });

  it('routes to fallbackMongo in OceanBase hybrid mode and rejects OceanBase transactions', async () => {
    const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    const mongoClient = new Mongoose();
    mongoClient.set('strictQuery', 'throw');
    mongoClient.set('autoIndex', false);

    try {
      const mongoUri = replSet.getUri();
      await mongoClient.connect(mongoUri, { dbName: 'fg_hybrid_moderation' });

      const mongoDeps = createMongoRuntimeDeps({
        getMainClient: () => mongoClient
      });
      const obTxRunner = vi.fn(async ({ execute }) => execute({ engine: 'oceanbase-mock' }));

      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        transactionRunner: obTxRunner,
        fallbackMongo: {
          mainWriteUrl: mongoUri,
          ...mongoDeps
        }
      });

      const fallbackRuntime = getDbRuntime('mongo');
      const boundModel = fallbackRuntime.bindMongoModel<any, any>(moderationRecordMongoCollection);
      await boundModel.createCollection().catch(() => undefined);
      await boundModel.createIndexes().catch(() => undefined);

      const repo = injectRepo(ModerationRecordRepoToken);

      const committed = await runInTransaction(
        async (mongoTx) =>
          repo.create({
            data: {
              teamId: 'team-hybrid',
              stage: ModerationStageEnum.entry,
              content: 'hybrid mongo tx content',
              verdict: 'pass',
              actionTaken: ModerationActionEnum.pass
            },
            tx: mongoTx
          }),
        { dialect: 'mongo' }
      );

      expect(obTxRunner).not.toHaveBeenCalled();
      expect(await repo.findById({ id: committed._id })).toEqual(committed);
      expect((await repo.findPage({ filter: { teamId: 'team-hybrid' } })).total).toBe(1);

      await expect(
        runInTransaction(async (obTx) =>
          repo.create({
            data: {
              teamId: 'team-hybrid-wrong-tx',
              stage: ModerationStageEnum.entry,
              content: 'should reject oceanbase tx',
              verdict: 'pass',
              actionTaken: ModerationActionEnum.pass
            },
            tx: obTx
          })
        )
      ).rejects.toThrow(DbConfigurationError);

      await expect(
        runInTransaction(async (obTx) => repo.findById({ id: committed._id, tx: obTx }))
      ).rejects.toThrow(/dialect mismatch/i);

      await expect(
        runInTransaction(async (obTx) => repo.findPage({ filter: {}, tx: obTx }))
      ).rejects.toThrow(/dialect mismatch/i);
      expect(obTxRunner).toHaveBeenCalledTimes(3);
    } finally {
      await closeDbRuntime().catch(() => undefined);
      await mongoClient.disconnect().catch(() => undefined);
      await replSet.stop().catch(() => undefined);
    }
  });
});
