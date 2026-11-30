import { Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import z from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { createMongoRuntimeDeps } from '@fastgpt/dal/db/mongo/runtime';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  createContractBackends,
  createMongoTestHarness,
  type ContractBackendContext
} from '@fastgpt/dal/db/testing';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { TimerLockRepoToken } from '@fastgpt/dal/db/repos/timerLock/repo';
import {
  DEFAULT_TIMER_LOCK_DELETE_BATCH_LIMIT,
  TIMER_LOCK_MONGO_TTL_EXPIRE_AFTER_SECONDS
} from '@fastgpt/dal/db/repos/timerLock/repo.type';
import {
  TimerLockCollectionName,
  timerLockMongoCollection
} from '../../../../db/repos/timerLock/mongo/schema';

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

/** 从获胜逻辑计划提取 stage 节点（兼容经典引擎 `winningPlan` 与 MongoDB 7/8 SBE `winningPlan.queryPlan`）。 */
const collectWinningPlanStages = (explain: z.infer<typeof ExplainStatsSchema>) =>
  collectExplainStages(
    explain.queryPlanner.winningPlan.queryPlan ?? explain.queryPlanner.winningPlan
  );

/**
 * 构造相对真实墙钟未来 2 小时的逻辑基准时间。
 * 避免 MongoDB 后台 5 秒 TTL 巡检线程在测试过程中误删夹具导致偶发抖动。
 */
const createLogicalNow = () => new Date(Date.now() + 2 * 60 * 60 * 1000);

describe('TimerLockRepository Phase 1A dialect & contract backend guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('fails closed with DbConfigurationError under pure oceanbase dialect without fallbackMongo', () => {
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt'
    });

    const repo = injectRepo(TimerLockRepoToken);
    const future = createLogicalNow();

    expect(() => repo.findById({ id: createEntityId() })).toThrow(DbConfigurationError);
    expect(() => repo.findByTimerId({ timerId: 'modelStatusProbe' })).toThrow(
      /TimerLockRepository/
    );
    expect(() =>
      repo.tryAcquire({
        data: {
          timerId: 'modelStatusProbe',
          expiredTime: new Date(future.getTime() + 60_000),
          now: future
        }
      })
    ).toThrow(DbConfigurationError);
    expect(() => repo.deleteByTimerId({ timerId: 'modelStatusProbe' })).toThrow(
      DbConfigurationError
    );
    expect(() => repo.deleteByTimerIdSuffix({ suffix: '--team1' })).toThrow(DbConfigurationError);
    expect(() => repo.deleteExpiredBefore({ before: future })).toThrow(DbConfigurationError);
  });

  it('registers only mongo backend in Phase 1A even when FASTGPT_TEST_REQUIRED_OCEANBASE=1', () => {
    const backends = createContractBackends({
      mongoCollections: [timerLockMongoCollection],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo']);
  });
});

describe('TimerLockRepository live contract (Phase 1A MongoDB)', () => {
  // Phase 1A 显式省略 oceanBaseTables / oceanBaseDdls，避免 CI 开启 SeekDB 强门禁时误报。
  const backends = createContractBackends({
    mongoCollections: [timerLockMongoCollection]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(TimerLockRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('normalizes IDs, handles CRUD lookups, and fails fast on corrupted rows', async () => {
        const logicalNow = createLogicalNow();
        const lockId = createEntityId();
        const expiredTime = new Date(logicalNow.getTime() + 10 * 60 * 1000);

        const created = await repo.tryAcquire({
          data: {
            _id: lockId.toUpperCase(),
            timerId: 'cron--modelStatusProbe',
            expiredTime,
            now: logicalNow
          }
        });
        expect(created).toEqual({
          _id: lockId,
          timerId: 'cron--modelStatusProbe',
          expiredTime
        });

        expect(await repo.findById({ id: lockId.toUpperCase() })).toEqual(created);
        expect(await repo.findById({ id: 'not-an-object-id' })).toBeNull();
        expect(await repo.findById({ id: createEntityId() })).toBeNull();

        expect(await repo.findByTimerId({ timerId: 'cron--modelStatusProbe' })).toEqual(created);
        expect(await repo.findByTimerId({ timerId: 'missing-lock' })).toBeNull();
        expect(await repo.findByTimerId({ timerId: '' })).toBeNull();

        expect(await repo.deleteByTimerId({ timerId: '' })).toBe(0);
        expect(await repo.deleteByTimerId({ timerId: 'missing-lock' })).toBe(0);
        expect(await repo.deleteByTimerId({ timerId: 'cron--modelStatusProbe' })).toBe(1);
        expect(await repo.findById({ id: lockId })).toBeNull();

        // 写路径校验拒绝空 timerId 或 Invalid Date
        await expect(
          repo.tryAcquire({
            data: {
              timerId: '',
              expiredTime,
              now: logicalNow
            }
          })
        ).rejects.toThrow();
        await expect(
          repo.tryAcquire({
            data: {
              timerId: 'bad-date-lock',
              expiredTime: new Date('invalid-date'),
              now: logicalNow
            }
          })
        ).rejects.toThrow();

        // 读路径单行 Zod Fail-Fast：拒绝 null/空串/非法日期/空 timerId
        const corruptedRows: Array<{ timerId: string; raw: Record<string, unknown> }> = [
          {
            timerId: 'corrupt-null-date',
            raw: { timerId: 'corrupt-null-date', expiredTime: null }
          },
          {
            timerId: 'corrupt-empty-date',
            raw: { timerId: 'corrupt-empty-date', expiredTime: '' }
          },
          {
            timerId: 'corrupt-bad-date',
            raw: { timerId: 'corrupt-bad-date', expiredTime: 'not-a-date' }
          },
          {
            timerId: 'corrupt-empty-timer-id',
            raw: { timerId: '', expiredTime }
          }
        ];

        for (const item of corruptedRows) {
          const badId = createEntityId();
          await ctx.insertRawRow({
            table: TimerLockCollectionName,
            row: {
              _id: new Types.ObjectId(badId),
              ...item.raw
            }
          });

          await expect(repo.findById({ id: badId })).rejects.toBeInstanceOf(DbRecordCorruptedError);
          if (typeof item.raw.timerId === 'string' && item.raw.timerId.length > 0) {
            await expect(repo.findByTimerId({ timerId: item.raw.timerId })).rejects.toBeInstanceOf(
              DbRecordCorruptedError
            );
          }
        }
      });

      it('atomically preempts expired locks without overwriting _id and blocks active locks', async () => {
        const logicalNow = createLogicalNow();
        const originalId = createEntityId();
        const initialExpiry = new Date(logicalNow.getTime() + 60_000);

        const initial = await repo.tryAcquire({
          data: {
            _id: originalId,
            timerId: 'atomic-preempt-lock',
            expiredTime: initialExpiry,
            now: logicalNow
          }
        });
        expect(initial?._id).toBe(originalId);

        // 1. 活跃锁（expiredTime > now）竞争失败返回 null 且原行保持不变
        const contended = await repo.tryAcquire({
          data: {
            _id: createEntityId(),
            timerId: 'atomic-preempt-lock',
            expiredTime: new Date(logicalNow.getTime() + 120_000),
            now: logicalNow
          }
        });
        expect(contended).toBeNull();
        expect(await repo.findByTimerId({ timerId: 'atomic-preempt-lock' })).toEqual(initial);

        // 2. 边界等值过期（expiredTime === now）：原地覆盖 expiredTime 并保留原 _id（绝不覆盖 _id）
        const boundaryExpiry = new Date(initialExpiry.getTime() + 90_000);
        const boundaryPreempted = await repo.tryAcquire({
          data: {
            _id: createEntityId(),
            timerId: 'atomic-preempt-lock',
            expiredTime: boundaryExpiry,
            now: initialExpiry
          }
        });
        expect(boundaryPreempted).toEqual({
          _id: originalId,
          timerId: 'atomic-preempt-lock',
          expiredTime: boundaryExpiry
        });

        // 3. 严格过期（expiredTime < now）：同样原地覆盖并保留原 _id
        const laterNow = new Date(boundaryExpiry.getTime() + 1_000);
        const finalExpiry = new Date(laterNow.getTime() + 180_000);
        const strictlyPreempted = await repo.tryAcquire({
          data: {
            _id: createEntityId(),
            timerId: 'atomic-preempt-lock',
            expiredTime: finalExpiry,
            now: laterNow
          }
        });
        expect(strictlyPreempted).toEqual({
          _id: originalId,
          timerId: 'atomic-preempt-lock',
          expiredTime: finalExpiry
        });
        expect(await repo.findById({ id: originalId })).toEqual(strictlyPreempted);
      });

      it('allows only one winner under concurrent tryAcquire contention on empty and expired slots', async () => {
        const logicalNow = createLogicalNow();
        const emptySlotResults = await Promise.all(
          Array.from({ length: 20 }, (_, index) =>
            repo.tryAcquire({
              data: {
                timerId: 'concurrent-empty-slot',
                expiredTime: new Date(logicalNow.getTime() + (index + 1) * 60_000),
                now: logicalNow
              }
            })
          )
        );

        const emptyWinners = emptySlotResults.filter((item) => item !== null);
        expect(emptyWinners).toHaveLength(1);
        expect(emptySlotResults.filter((item) => item === null)).toHaveLength(19);
        expect(await repo.findByTimerId({ timerId: 'concurrent-empty-slot' })).toEqual(
          emptyWinners[0]
        );

        // 过期后再起 20 路并发抢占：恰好 1 路成功且保留原 _id
        const expiredId = createEntityId();
        const staleExpiry = new Date(logicalNow.getTime() + 30_000);
        await repo.tryAcquire({
          data: {
            _id: expiredId,
            timerId: 'concurrent-expired-slot',
            expiredTime: staleExpiry,
            now: logicalNow
          }
        });

        const preemptNow = new Date(staleExpiry.getTime() + 5_000);
        const preemptResults = await Promise.all(
          Array.from({ length: 20 }, (_, index) =>
            repo.tryAcquire({
              data: {
                _id: createEntityId(),
                timerId: 'concurrent-expired-slot',
                expiredTime: new Date(preemptNow.getTime() + (index + 1) * 60_000),
                now: preemptNow
              }
            })
          )
        );

        const preemptWinners = preemptResults.filter((item) => item !== null);
        expect(preemptWinners).toHaveLength(1);
        expect(preemptResults.filter((item) => item === null)).toHaveLength(19);
        expect(preemptWinners[0]?._id).toBe(expiredId);
        expect(await repo.findById({ id: expiredId })).toEqual(preemptWinners[0]);
      });

      it('surfaces duplicate _id conflict as DbUniqueConflictError outside and inside transactions', async () => {
        const logicalNow = createLogicalNow();
        const duplicatedId = createEntityId();

        await repo.tryAcquire({
          data: {
            _id: duplicatedId,
            timerId: 'existing-id-owner',
            expiredTime: new Date(logicalNow.getTime() + 60_000),
            now: logicalNow
          }
        });

        let nonTxError: unknown;
        try {
          await repo.tryAcquire({
            data: {
              _id: duplicatedId,
              timerId: 'different-timer-id-non-tx',
              expiredTime: new Date(logicalNow.getTime() + 60_000),
              now: logicalNow
            }
          });
        } catch (error) {
          nonTxError = error;
        }
        expect(nonTxError).toBeInstanceOf(DbUniqueConflictError);
        if (nonTxError instanceof DbUniqueConflictError) {
          expect(nonTxError.code).toBe('DB_UNIQUE_CONFLICT');
          expect(nonTxError.table).toBe(TimerLockCollectionName);
        }

        let txError: unknown;
        try {
          await runInTransaction(async (tx) =>
            repo.tryAcquire({
              data: {
                _id: duplicatedId,
                timerId: 'different-timer-id-in-tx',
                expiredTime: new Date(logicalNow.getTime() + 60_000),
                now: logicalNow
              },
              tx
            })
          );
        } catch (error) {
          txError = error;
        }
        expect(txError).toBeInstanceOf(DbUniqueConflictError);
        if (txError instanceof DbUniqueConflictError) {
          expect(txError.table).toBe(TimerLockCollectionName);
        }
      });

      it('deletes locks by escaped literal suffix without false-matching prefixes or regex metacharacters', async () => {
        const logicalNow = createLogicalNow();
        const expiredTime = new Date(logicalNow.getTime() + 60_000);
        const seedIds = [
          'inform--EXPIRE_SOON--teamA',
          'inform--FREE_CLEAN--teamA',
          'inform--EXPIRE_SOON--teamA1',
          'inform--teamA--other',
          'inform--CUSTOM--team.1+x',
          'inform--CUSTOM--teamX1x'
        ];

        for (const timerId of seedIds) {
          await repo.tryAcquire({
            data: { timerId, expiredTime, now: logicalNow }
          });
        }

        expect(await repo.deleteByTimerIdSuffix({ suffix: '' })).toBe(0);
        expect(await repo.deleteByTimerIdSuffix({ suffix: '--teamA' })).toBe(2);
        expect(await repo.findByTimerId({ timerId: 'inform--EXPIRE_SOON--teamA' })).toBeNull();
        expect(await repo.findByTimerId({ timerId: 'inform--FREE_CLEAN--teamA' })).toBeNull();
        expect(await repo.findByTimerId({ timerId: 'inform--EXPIRE_SOON--teamA1' })).not.toBeNull();
        expect(await repo.findByTimerId({ timerId: 'inform--teamA--other' })).not.toBeNull();

        // 正则元字符 . 与 + 必须按字面量转义，不得误删 teamX1x
        expect(await repo.deleteByTimerIdSuffix({ suffix: '--team.1+x' })).toBe(1);
        expect(await repo.findByTimerId({ timerId: 'inform--CUSTOM--team.1+x' })).toBeNull();
        expect(await repo.findByTimerId({ timerId: 'inform--CUSTOM--teamX1x' })).not.toBeNull();
      });

      it('supports transaction commit/rollback, afterCommit, active-lock non-poisoning, and concurrent tx retry', async () => {
        const logicalNow = createLogicalNow();
        const expiry = new Date(logicalNow.getTime() + 120_000);
        const events: string[] = [];

        // 1. 事务提交与 afterCommit
        const committed = await runInTransaction(async (tx) => {
          const row = await repo.tryAcquire({
            data: {
              timerId: 'tx-committed-lock',
              expiredTime: expiry,
              now: logicalNow
            },
            tx
          });
          tx.afterCommit(() => {
            events.push(`committed:${row?._id}`);
          });
          return row;
        });
        expect(committed).not.toBeNull();
        expect(events).toEqual([`committed:${committed?._id}`]);
        expect(await repo.findByTimerId({ timerId: 'tx-committed-lock' })).toEqual(committed);

        // 2. 活跃锁竞争不触发 E11000 中毒外层事务：同事务后续写操作与 afterCommit 正常提交
        const followUpEvents: string[] = [];
        const txContendedResult = await runInTransaction(async (tx) => {
          const lost = await repo.tryAcquire({
            data: {
              timerId: 'tx-committed-lock',
              expiredTime: new Date(expiry.getTime() + 30_000),
              now: logicalNow
            },
            tx
          });
          const won = await repo.tryAcquire({
            data: {
              timerId: 'tx-followup-lock',
              expiredTime: expiry,
              now: logicalNow
            },
            tx
          });
          tx.afterCommit(() => {
            followUpEvents.push(`followup:${won?.timerId}`);
          });
          return { lost, won };
        });
        expect(txContendedResult.lost).toBeNull();
        expect(txContendedResult.won?.timerId).toBe('tx-followup-lock');
        expect(followUpEvents).toEqual(['followup:tx-followup-lock']);
        expect(await repo.findByTimerId({ timerId: 'tx-followup-lock' })).not.toBeNull();

        // 3. 事务异常回滚：同时回滚新建锁与对已有过期锁的原地抢占，且不触发 afterCommit
        const staleExpiry = new Date(logicalNow.getTime() - 10_000);
        const preemptTarget = await repo.tryAcquire({
          data: {
            timerId: 'tx-rollback-preempt-target',
            expiredTime: staleExpiry,
            now: new Date(staleExpiry.getTime() - 1_000)
          }
        });
        const abortedHook = vi.fn();

        await expect(
          runInTransaction(async (tx) => {
            await repo.tryAcquire({
              data: {
                timerId: 'tx-rolled-back-new-lock',
                expiredTime: expiry,
                now: logicalNow
              },
              tx
            });
            await repo.tryAcquire({
              data: {
                timerId: 'tx-rollback-preempt-target',
                expiredTime: expiry,
                now: logicalNow
              },
              tx
            });
            tx.afterCommit(abortedHook);
            throw new Error('simulated tx abort');
          })
        ).rejects.toThrow('simulated tx abort');

        expect(abortedHook).not.toHaveBeenCalled();
        expect(await repo.findByTimerId({ timerId: 'tx-rolled-back-new-lock' })).toBeNull();
        expect(await repo.findByTimerId({ timerId: 'tx-rollback-preempt-target' })).toEqual(
          preemptTarget
        );

        // 4. 并发事务抢占同一空槽：自动经写冲突重试收敛，恰好 1 个事务获锁、另一个返回 null 且不抛未捕获 E11000
        const raceResults = await Promise.all([
          runInTransaction((tx) =>
            repo.tryAcquire({
              data: {
                timerId: 'tx-concurrent-race-lock',
                expiredTime: expiry,
                now: logicalNow
              },
              tx
            })
          ),
          runInTransaction((tx) =>
            repo.tryAcquire({
              data: {
                timerId: 'tx-concurrent-race-lock',
                expiredTime: expiry,
                now: logicalNow
              },
              tx
            })
          )
        ]);
        expect(raceResults.filter((item) => item !== null)).toHaveLength(1);
        expect(raceResults.filter((item) => item === null)).toHaveLength(1);
      });
    });
  }
});

describe('TimerLockRepository MongoDB indexes, query plans, bounded cleanup & hybrid mode', () => {
  it('preserves legacy indexes, hits IXSCAN without SORT, and enforces bounded deleteExpiredBefore', async () => {
    const harness = await createMongoTestHarness({ collections: [timerLockMongoCollection] });
    try {
      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [timerLockMongoCollection]
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);

      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) {
        return;
      }

      const collection = db.collection(TimerLockCollectionName);
      const liveIndexes = await collection.indexes();
      const timerIdIdx = liveIndexes.find((idx) => idx.name === 'timerId_1');
      const ttlIdx = liveIndexes.find((idx) => idx.name === 'expiredTime_1');

      expect(timerIdIdx?.key).toEqual({ timerId: 1 });
      expect(timerIdIdx?.unique).toBe(true);
      expect(ttlIdx?.key).toEqual({ expiredTime: 1 });
      expect(ttlIdx?.expireAfterSeconds).toBe(TIMER_LOCK_MONGO_TTL_EXPIRE_AFTER_SECONDS);

      const repo = injectRepo(TimerLockRepoToken);
      const logicalNow = createLogicalNow();
      const cutoff = new Date(logicalNow.getTime() - 10 * 60 * 1000);
      const totalExpired = DEFAULT_TIMER_LOCK_DELETE_BATCH_LIMIT + 2;

      await collection.insertMany([
        ...Array.from({ length: totalExpired - 1 }, (_, index) => ({
          _id: new Types.ObjectId(),
          timerId: `expired-lock-${index}`,
          expiredTime: new Date(cutoff.getTime() - 5 * 60 * 1000 + index)
        })),
        {
          _id: new Types.ObjectId(),
          timerId: 'expired-lock-boundary',
          expiredTime: cutoff
        },
        {
          _id: new Types.ObjectId(),
          timerId: 'active-lock-keep',
          expiredTime: new Date(cutoff.getTime() + 1)
        }
      ]);

      // 1. 验证 findByTimerId 走 timerId_1 唯一索引且单键单文档
      const lookupExplain = ExplainStatsSchema.parse(
        await collection.find({ timerId: 'expired-lock-0' }).explain('executionStats')
      );
      const lookupStages = collectWinningPlanStages(lookupExplain);
      expect(lookupStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(
        lookupStages.some(
          (stage) =>
            (stage.stage === 'IXSCAN' || stage.stage === 'EXPRESS_IXSCAN') &&
            stage.indexName === 'timerId_1'
        ),
        `Unexpected winningPlan: ${JSON.stringify(lookupExplain.queryPlanner.winningPlan)}`
      ).toBe(true);
      expect(lookupExplain.executionStats.nReturned).toBe(1);
      expect(lookupExplain.executionStats.totalKeysExamined).toBeLessThanOrEqual(1);
      expect(lookupExplain.executionStats.totalDocsExamined).toBeLessThanOrEqual(1);

      // 2. 验证 deleteExpiredBefore 读批走 expiredTime_1 索引排序且无内存 SORT
      const cleanupExplain = ExplainStatsSchema.parse(
        await collection
          .find({ expiredTime: { $lte: cutoff } }, { projection: { _id: 1 } })
          .sort({ expiredTime: 1 })
          .limit(DEFAULT_TIMER_LOCK_DELETE_BATCH_LIMIT)
          .explain('executionStats')
      );
      const cleanupStages = collectWinningPlanStages(cleanupExplain);
      expect(cleanupStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(
        cleanupStages.some(
          (stage) => stage.stage === 'IXSCAN' && stage.indexName === 'expiredTime_1'
        )
      ).toBe(true);

      // 3. 边界与有界默认分批清理（忽略非正/非整数 limit，缺省分批 500 -> 2 -> 0）
      expect(await repo.deleteExpiredBefore({ before: cutoff, limit: 0 })).toBe(0);
      expect(await repo.deleteExpiredBefore({ before: cutoff, limit: -1 })).toBe(0);
      expect(await repo.deleteExpiredBefore({ before: cutoff, limit: 1.5 })).toBe(0);
      expect(await repo.deleteExpiredBefore({ before: cutoff, limit: Number.NaN })).toBe(0);

      expect(await repo.deleteExpiredBefore({ before: cutoff })).toBe(
        DEFAULT_TIMER_LOCK_DELETE_BATCH_LIMIT
      );
      expect(await repo.deleteExpiredBefore({ before: cutoff })).toBe(2);
      expect(await repo.deleteExpiredBefore({ before: cutoff })).toBe(0);
      expect(await collection.countDocuments({})).toBe(1);
      expect(await repo.findByTimerId({ timerId: 'expired-lock-boundary' })).toBeNull();
      expect(await repo.findByTimerId({ timerId: 'active-lock-keep' })).not.toBeNull();
    } finally {
      await harness.close();
    }
  });

  it('routes TimerLockRepoToken through companion fallbackMongo in hybrid mode and rejects oceanbase tx', async () => {
    const harness = await createMongoTestHarness({ collections: [timerLockMongoCollection] });
    try {
      const mongoDeps = createMongoRuntimeDeps({ getMainClient: () => harness.client });
      await closeDbRuntime();

      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        transactionRunner: async ({ execute }) => execute({ mockOceanBaseTx: true }),
        fallbackMongo: {
          mainWriteUrl: 'mongodb://127.0.0.1:27017/fastgpt',
          ...mongoDeps
        }
      });

      const repo = injectRepo(TimerLockRepoToken);
      const logicalNow = createLogicalNow();
      const expiry = new Date(logicalNow.getTime() + 60_000);

      const acquired = await runInTransaction(
        (tx) =>
          repo.tryAcquire({
            data: {
              timerId: 'hybrid-mongo-tx-lock',
              expiredTime: expiry,
              now: logicalNow
            },
            tx
          }),
        { dialect: 'mongo' }
      );
      expect(acquired?.timerId).toBe('hybrid-mongo-tx-lock');
      expect(await repo.findByTimerId({ timerId: 'hybrid-mongo-tx-lock' })).toEqual(acquired);

      // 混合模式下默认主事务为 oceanbase，传入 Mongo-only 仓储必须 fail-closed 报错
      await expect(
        runInTransaction((tx) =>
          repo.tryAcquire({
            data: {
              timerId: 'hybrid-ob-tx-mismatch',
              expiredTime: expiry,
              now: logicalNow
            },
            tx
          })
        )
      ).rejects.toThrow(DbConfigurationError);
    } finally {
      await harness.close();
    }
  });
});
