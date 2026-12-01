import { Types, type Mongoose } from 'mongoose';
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
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { TimerLockRepoToken } from '@fastgpt/dal/db/repos/timerLock/repo';
import { DEFAULT_TIMER_LOCK_DELETE_BATCH_LIMIT } from '@fastgpt/dal/db/repos/timerLock/repo.type';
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
 * 仅用于无 DB 守卫测试与 `deleteExpiredBefore` 大批量分批清理测试（避开 MongoDB 后台 5 秒 TTL 巡检干扰）。
 */
const createLogicalNow = () => new Date(Date.now() + 2 * 60 * 60 * 1000);

const getMongoServerTime = async (client: Mongoose): Promise<Date> => {
  const database = client.connection.db;
  if (database === undefined) {
    throw new Error('MongoDB is not connected');
  }
  const { localTime } = await database.command({ hello: 1 });
  if (!(localTime instanceof Date)) {
    throw new Error('MongoDB hello response does not contain localTime');
  }
  return localTime;
};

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
          ttlMs: 60_000
        }
      })
    ).toThrow(DbConfigurationError);
    expect(() =>
      repo.releaseByOwner({ timerId: 'modelStatusProbe', ownerToken: 'token-1' })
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

      it('normalizes IDs, handles CRUD lookups, reads legacy rows without ownerToken, and fails fast on corrupted rows', async () => {
        const lockId = createEntityId();
        const created = await repo.tryAcquire({
          data: {
            _id: lockId.toUpperCase(),
            timerId: 'cron--modelStatusProbe',
            ttlMs: 10 * 60 * 1000
          }
        });
        expect(created).not.toBeNull();
        expect(created?._id).toBe(lockId);
        expect(created?.timerId).toBe('cron--modelStatusProbe');
        expect(created?.expiredTime).toBeInstanceOf(Date);
        expect(created?.ownerToken.length).toBeGreaterThan(0);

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

        // 兼容滚动升级前的存量文档（无 ownerToken 或 ownerToken: null），并支持到期后原地接管补齐 ownerToken
        const legacyId = createEntityId();
        const legacyExpiry = new Date(Date.now() - 1_500);
        await ctx.insertRawRow({
          table: TimerLockCollectionName,
          row: {
            _id: new Types.ObjectId(legacyId),
            timerId: 'legacy-no-token-lock',
            expiredTime: legacyExpiry
          }
        });
        expect(await repo.findById({ id: legacyId })).toEqual({
          _id: legacyId,
          timerId: 'legacy-no-token-lock',
          expiredTime: legacyExpiry,
          ownerToken: undefined
        });

        const nullTokenId = createEntityId();
        const nullTokenExpiry = new Date(Date.now() + 60_000);
        await ctx.insertRawRow({
          table: TimerLockCollectionName,
          row: {
            _id: new Types.ObjectId(nullTokenId),
            timerId: 'legacy-null-token-lock',
            expiredTime: nullTokenExpiry,
            ownerToken: null
          }
        });
        expect(await repo.findById({ id: nullTokenId })).toEqual({
          _id: nullTokenId,
          timerId: 'legacy-null-token-lock',
          expiredTime: nullTokenExpiry,
          ownerToken: undefined
        });

        const preemptedLegacy = await repo.tryAcquire({
          data: {
            timerId: 'legacy-no-token-lock',
            ttlMs: 120_000
          }
        });
        expect(preemptedLegacy?._id).toBe(legacyId);
        expect(preemptedLegacy?.ownerToken.length).toBeGreaterThan(0);

        // 写路径校验拒绝空 timerId、非正整数 ttlMs 或空 ownerToken
        await expect(
          repo.tryAcquire({
            data: { timerId: '', ttlMs: 60_000 }
          })
        ).rejects.toThrow();
        for (const badTtl of [0, -1_000, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
          await expect(
            repo.tryAcquire({
              data: { timerId: 'bad-ttl-lock', ttlMs: badTtl }
            })
          ).rejects.toThrow();
        }
        await expect(
          repo.tryAcquire({
            data: { timerId: 'empty-token-lock', ttlMs: 60_000, ownerToken: '' }
          })
        ).rejects.toThrow();

        // 读路径单行 Zod Fail-Fast：严格要求 BSON Date，拒绝 ISO 字符串/bool/null/空串/非法日期/空 timerId/空 ownerToken
        const futureExpiry = new Date(Date.now() + 60_000);
        const futureIsoExpiry = new Date(Date.now() + 5 * 60_000).toISOString();
        const corruptedRows: Array<{
          timerId: string;
          raw: Record<string, unknown>;
          selfHealable?: boolean;
        }> = [
          {
            timerId: 'corrupt-iso-string-date',
            raw: { timerId: 'corrupt-iso-string-date', expiredTime: futureIsoExpiry },
            selfHealable: true
          },
          {
            timerId: 'corrupt-bool-date',
            raw: { timerId: 'corrupt-bool-date', expiredTime: true },
            selfHealable: true
          },
          {
            timerId: 'corrupt-null-date',
            raw: { timerId: 'corrupt-null-date', expiredTime: null },
            selfHealable: true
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
            raw: { timerId: '', expiredTime: futureExpiry }
          },
          {
            timerId: 'corrupt-empty-owner-token',
            raw: { timerId: 'corrupt-empty-owner-token', expiredTime: futureExpiry, ownerToken: '' }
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

          // 非 BSON Date 损坏行无法被 TTL 清理；tryAcquire 显式按 $type !== 'date' 原地自愈覆写为合法 BSON Date
          if (item.selfHealable) {
            const healed = await repo.tryAcquire({
              data: {
                timerId: item.timerId,
                ttlMs: 120_000
              }
            });
            expect(healed?._id).toBe(badId);
            expect(healed?.expiredTime).toBeInstanceOf(Date);
            expect(await repo.findByTimerId({ timerId: item.timerId })).toEqual(healed);
            expect(
              await repo.tryAcquire({
                data: { timerId: item.timerId, ttlMs: 120_000 }
              })
            ).toBeNull();
          }
        }
      });

      it('atomically preempts expired locks without overwriting _id, rotates ownerToken, and blocks active locks', async () => {
        const activeId = createEntityId();
        const initial = await repo.tryAcquire({
          data: {
            _id: activeId,
            timerId: 'atomic-preempt-active',
            ttlMs: 60_000,
            ownerToken: 'owner-initial'
          }
        });
        expect(initial?._id).toBe(activeId);
        expect(initial?.ownerToken).toBe('owner-initial');

        // 1. 活跃锁（expiredTime > $$NOW）竞争失败返回 null 且原行与 ownerToken 保持不变
        const contended = await repo.tryAcquire({
          data: {
            _id: createEntityId(),
            timerId: 'atomic-preempt-active',
            ttlMs: 120_000,
            ownerToken: 'owner-contender'
          }
        });
        expect(contended).toBeNull();
        expect(await repo.findByTimerId({ timerId: 'atomic-preempt-active' })).toEqual(initial);

        // 2. 过期锁（expiredTime <= $$NOW，距 5s TTL 仍有余裕）原地接管：保留原 _id，替换 ownerToken
        const staleId = createEntityId();
        await ctx.insertRawRow({
          table: TimerLockCollectionName,
          row: {
            _id: new Types.ObjectId(staleId),
            timerId: 'atomic-preempt-expired',
            expiredTime: new Date(Date.now() - 1_500),
            ownerToken: 'stale-owner'
          }
        });

        const preempted = await repo.tryAcquire({
          data: {
            _id: createEntityId(),
            timerId: 'atomic-preempt-expired',
            ttlMs: 180_000
          }
        });
        expect(preempted?._id).toBe(staleId);
        expect(preempted?.timerId).toBe('atomic-preempt-expired');
        expect(preempted?.ownerToken).not.toBe('stale-owner');
        expect(await repo.findById({ id: staleId })).toEqual(preempted);
      });

      it('enforces fencing releaseByOwner so a stale holder cannot delete a taken-over lock', async () => {
        const staleId = createEntityId();
        await ctx.insertRawRow({
          table: TimerLockCollectionName,
          row: {
            _id: new Types.ObjectId(staleId),
            timerId: 'fenced-cron-lock',
            expiredTime: new Date(Date.now() - 1_500),
            ownerToken: 'holder-a-token'
          }
        });

        // B 接管已过期锁，_id 保留但 ownerToken 已轮换
        const holderB = await repo.tryAcquire({
          data: {
            timerId: 'fenced-cron-lock',
            ttlMs: 120_000
          }
        });
        expect(holderB?._id).toBe(staleId);
        expect(holderB?.ownerToken).not.toBe('holder-a-token');

        // 第三个实例 C 此时应当被拒
        expect(
          await repo.tryAcquire({
            data: { timerId: 'fenced-cron-lock', ttlMs: 120_000 }
          })
        ).toBeNull();

        // A 执行 finally 释放时携带旧凭据，原子删除命中 0 行；B 仍持有且 C 仍被拒
        expect(
          await repo.releaseByOwner({
            timerId: 'fenced-cron-lock',
            ownerToken: 'holder-a-token'
          })
        ).toBe(0);
        expect(
          await repo.releaseByOwner({
            timerId: 'fenced-cron-lock',
            ownerToken: ''
          })
        ).toBe(0);
        expect(await repo.findByTimerId({ timerId: 'fenced-cron-lock' })).toEqual(holderB);
        expect(
          await repo.tryAcquire({
            data: { timerId: 'fenced-cron-lock', ttlMs: 120_000 }
          })
        ).toBeNull();

        // B 携带正确凭据释放后，C 才可重新获锁
        expect(
          await repo.releaseByOwner({
            timerId: 'fenced-cron-lock',
            ownerToken: holderB!.ownerToken
          })
        ).toBe(1);
        expect(await repo.findByTimerId({ timerId: 'fenced-cron-lock' })).toBeNull();
        expect(
          await repo.tryAcquire({
            data: { timerId: 'fenced-cron-lock', ttlMs: 120_000 }
          })
        ).not.toBeNull();
      });

      it('allows only one winner under concurrent tryAcquire contention on empty and expired slots', async () => {
        const emptySlotResults = await Promise.all(
          Array.from({ length: 20 }, (_, index) =>
            repo.tryAcquire({
              data: {
                timerId: 'concurrent-empty-slot',
                ttlMs: (index + 1) * 60_000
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

        // 过期后再起 20 路并发抢占：恰好 1 路成功、保留原 _id 且轮换 ownerToken
        const expiredId = createEntityId();
        await ctx.insertRawRow({
          table: TimerLockCollectionName,
          row: {
            _id: new Types.ObjectId(expiredId),
            timerId: 'concurrent-expired-slot',
            expiredTime: new Date(Date.now() - 1_500),
            ownerToken: 'pre-race-stale-owner'
          }
        });

        const preemptResults = await Promise.all(
          Array.from({ length: 20 }, (_, index) =>
            repo.tryAcquire({
              data: {
                _id: createEntityId(),
                timerId: 'concurrent-expired-slot',
                ttlMs: (index + 1) * 60_000
              }
            })
          )
        );

        const preemptWinners = preemptResults.filter((item) => item !== null);
        expect(preemptWinners).toHaveLength(1);
        expect(preemptResults.filter((item) => item === null)).toHaveLength(19);
        expect(preemptWinners[0]?._id).toBe(expiredId);
        expect(preemptWinners[0]?.ownerToken).not.toBe('pre-race-stale-owner');
        expect(await repo.findById({ id: expiredId })).toEqual(preemptWinners[0]);
      });

      it('surfaces duplicate _id conflict as DbUniqueConflictError outside and inside transactions', async () => {
        const duplicatedId = createEntityId();

        await repo.tryAcquire({
          data: {
            _id: duplicatedId,
            timerId: 'existing-id-owner',
            ttlMs: 60_000
          }
        });

        let nonTxError: unknown;
        try {
          await repo.tryAcquire({
            data: {
              _id: duplicatedId,
              timerId: 'different-timer-id-non-tx',
              ttlMs: 60_000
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
                ttlMs: 60_000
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
            data: { timerId, ttlMs: 60_000 }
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
        const events: string[] = [];

        // 1. 事务提交与 afterCommit
        const committed = await runInTransaction(async (tx) => {
          const row = await repo.tryAcquire({
            data: {
              timerId: 'tx-committed-lock',
              ttlMs: 120_000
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
              ttlMs: 150_000
            },
            tx
          });
          const won = await repo.tryAcquire({
            data: {
              timerId: 'tx-followup-lock',
              ttlMs: 120_000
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
        const staleExpiry = new Date(Date.now() - 1_500);
        const preemptTargetId = createEntityId();
        await ctx.insertRawRow({
          table: TimerLockCollectionName,
          row: {
            _id: new Types.ObjectId(preemptTargetId),
            timerId: 'tx-rollback-preempt-target',
            expiredTime: staleExpiry,
            ownerToken: 'preempt-original-owner'
          }
        });
        const preemptTarget = await repo.findById({ id: preemptTargetId });
        const abortedHook = vi.fn();

        await expect(
          runInTransaction(async (tx) => {
            await repo.tryAcquire({
              data: {
                timerId: 'tx-rolled-back-new-lock',
                ttlMs: 120_000
              },
              tx
            });
            await repo.tryAcquire({
              data: {
                timerId: 'tx-rollback-preempt-target',
                ttlMs: 120_000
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
                ttlMs: 120_000
              },
              tx
            })
          ),
          runInTransaction((tx) =>
            repo.tryAcquire({
              data: {
                timerId: 'tx-concurrent-race-lock',
                ttlMs: 120_000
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
      expect(ttlIdx?.expireAfterSeconds).toBe(5);

      const repo = injectRepo(TimerLockRepoToken);
      const logicalNow = createLogicalNow();
      const cutoff = new Date(logicalNow.getTime() - 10 * 60 * 1000);
      const totalExpired = DEFAULT_TIMER_LOCK_DELETE_BATCH_LIMIT + 2;

      await collection.insertMany([
        ...Array.from({ length: totalExpired - 1 }, (_, index) => ({
          _id: new Types.ObjectId(),
          timerId: `expired-lock-${index}`,
          expiredTime: new Date(cutoff.getTime() - 5 * 60 * 1000 + index),
          ownerToken: `tok-${index}`
        })),
        {
          _id: new Types.ObjectId(),
          timerId: 'expired-lock-boundary',
          expiredTime: cutoff,
          ownerToken: 'tok-boundary'
        },
        {
          _id: new Types.ObjectId(),
          timerId: 'active-lock-keep',
          expiredTime: new Date(cutoff.getTime() + 1),
          ownerToken: 'tok-active'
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

      // 2. 验证 tryAcquire Step 1 带 $expr 的真实抢占谓词走 timerId_1 索引（IXSCAN，无 COLLSCAN/SORT 且单键单文档）
      const preemptExplain = ExplainStatsSchema.parse(
        await collection
          .find({
            timerId: 'expired-lock-0',
            $expr: {
              $or: [
                { $ne: [{ $type: '$expiredTime' }, 'date'] },
                { $lte: ['$expiredTime', '$$NOW'] }
              ]
            }
          })
          .explain('executionStats')
      );
      const preemptStages = collectWinningPlanStages(preemptExplain);
      expect(preemptStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(preemptStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(
        preemptStages.some(
          (stage) =>
            (stage.stage === 'IXSCAN' || stage.stage === 'EXPRESS_IXSCAN') &&
            stage.indexName === 'timerId_1'
        ),
        `Unexpected winningPlan: ${JSON.stringify(preemptExplain.queryPlanner.winningPlan)}`
      ).toBe(true);
      expect(preemptExplain.executionStats.nReturned).toBe(0);
      expect(preemptExplain.executionStats.totalKeysExamined).toBeLessThanOrEqual(1);
      expect(preemptExplain.executionStats.totalDocsExamined).toBeLessThanOrEqual(1);

      // 3. 验证 deleteExpiredBefore 读批走 expiredTime_1 索引排序且无内存 SORT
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

      // 4. 边界与有界默认分批清理（忽略非正/非整数 limit，缺省分批 500 -> 2 -> 0）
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

      // 5. 省略 before 时使用数据库服务端时钟清理刚刚过期锁
      const serverNow = await getMongoServerTime(harness.client);
      await collection.insertOne({
        _id: new Types.ObjectId(),
        timerId: 'server-clock-just-expired',
        expiredTime: new Date(serverNow.getTime() - 1_000),
        ownerToken: 'tok-expired-now'
      });
      expect(await repo.deleteExpiredBefore()).toBe(1);
      expect(await repo.findByTimerId({ timerId: 'server-clock-just-expired' })).toBeNull();
      expect(await repo.findByTimerId({ timerId: 'active-lock-keep' })).not.toBeNull();
    } finally {
      await harness.close();
    }
  });

  it('uses MongoDB server clock $$NOW in both non-tx and tx paths and handles 20 concurrent ordinary sessions', async () => {
    const harness = await createMongoTestHarness({ collections: [timerLockMongoCollection] });
    try {
      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) {
        return;
      }

      const collection = db.collection(TimerLockCollectionName);
      const repo = injectRepo(TimerLockRepoToken);
      const ttlMs = 60_000;

      // 1. 验证非事务与事务路径均按 MongoDB 服务端 $$NOW 计算期限与判定抢占（不受调用方时钟偏差影响）
      for (const mode of ['non-tx', 'tx'] as const) {
        const timerId = `server-clock-${mode}`;
        const serverBefore = await getMongoServerTime(harness.client);
        const acquired =
          mode === 'tx'
            ? await runInTransaction((tx) => repo.tryAcquire({ data: { timerId, ttlMs }, tx }))
            : await repo.tryAcquire({ data: { timerId, ttlMs } });
        const serverAfter = await getMongoServerTime(harness.client);

        expect(acquired).not.toBeNull();
        expect(acquired!.expiredTime.getTime()).toBeGreaterThanOrEqual(
          serverBefore.getTime() + ttlMs - 1_000
        );
        expect(acquired!.expiredTime.getTime()).toBeLessThanOrEqual(
          serverAfter.getTime() + ttlMs + 1_000
        );

        // 将库内到期时间设在数据库当前时间 +4s（仍未过期）：外部无时钟参数可提前抢占
        const currentServerNow = await getMongoServerTime(harness.client);
        await collection.updateOne(
          { timerId },
          { $set: { expiredTime: new Date(currentServerNow.getTime() + 4_000) } }
        );
        const blocked =
          mode === 'tx'
            ? await runInTransaction((tx) => repo.tryAcquire({ data: { timerId, ttlMs }, tx }))
            : await repo.tryAcquire({ data: { timerId, ttlMs } });
        expect(blocked).toBeNull();

        // 将库内到期时间设在数据库当前时间 -1s（已到期）：原地抢占成功，保留 _id 并轮换 ownerToken
        const expireServerNow = await getMongoServerTime(harness.client);
        await collection.updateOne(
          { timerId },
          { $set: { expiredTime: new Date(expireServerNow.getTime() - 1_000) } }
        );
        const preempted =
          mode === 'tx'
            ? await runInTransaction((tx) => repo.tryAcquire({ data: { timerId, ttlMs }, tx }))
            : await repo.tryAcquire({ data: { timerId, ttlMs } });
        expect(preempted?._id).toBe(acquired?._id);
        expect(preempted?.ownerToken).not.toBe(acquired?.ownerToken);
      }

      // 2. 20 个普通非事务 ClientSession（inTransaction() === false）并发竞争同一空槽：1 胜出、19 null、0 DbTransactionConflictError
      const sessions = await Promise.all(
        Array.from({ length: 20 }, () => harness.client.startSession())
      );
      try {
        expect(sessions.every((session) => session.inTransaction() === false)).toBe(true);

        const raceResults = await Promise.all(
          sessions.map((session) => {
            const tx = createManagedDbSession({
              dialect: 'mongo',
              datasource: 'main',
              nativeTx: session
            }).session;
            return repo.tryAcquire({
              data: {
                timerId: 'ordinary-session-concurrent-slot',
                ttlMs: 60_000
              },
              tx
            });
          })
        );

        expect(raceResults.filter((row) => row !== null)).toHaveLength(1);
        expect(raceResults.filter((row) => row === null)).toHaveLength(19);
      } finally {
        await Promise.all(sessions.map((session) => session.endSession()));
      }

      // 3. 验证以 `$` 开头的 timerId 与 ownerToken 在插入、过期接管和 releaseByOwner 中严格按字面值保存
      const literalCases = [
        {
          timerId: '$expiredTime',
          initialToken: '$timerId',
          takeoverToken: '$nonexistent'
        },
        {
          timerId: '$missingField',
          initialToken: '$expiredTime',
          takeoverToken: '$$NOW'
        },
        {
          timerId: '$$NOW',
          initialToken: '$$ROOT',
          takeoverToken: '$anotherMissingField'
        }
      ] as const;

      for (const item of literalCases) {
        const initial = await repo.tryAcquire({
          data: {
            timerId: item.timerId,
            ttlMs: 60_000,
            ownerToken: item.initialToken
          }
        });
        expect(initial).not.toBeNull();
        expect(initial?.timerId).toBe(item.timerId);
        expect(initial?.ownerToken).toBe(item.initialToken);
        expect(await repo.findByTimerId({ timerId: item.timerId })).toEqual(initial);

        const expireNow = await getMongoServerTime(harness.client);
        await collection.updateOne(
          { timerId: item.timerId },
          { $set: { expiredTime: new Date(expireNow.getTime() - 1_000) } }
        );

        const takenOver = await repo.tryAcquire({
          data: {
            timerId: item.timerId,
            ttlMs: 60_000,
            ownerToken: item.takeoverToken
          }
        });
        expect(takenOver?._id).toBe(initial?._id);
        expect(takenOver?.timerId).toBe(item.timerId);
        expect(takenOver?.ownerToken).toBe(item.takeoverToken);
        expect(await repo.findByTimerId({ timerId: item.timerId })).toEqual(takenOver);

        expect(
          await repo.releaseByOwner({
            timerId: item.timerId,
            ownerToken: item.initialToken
          })
        ).toBe(0);
        expect(
          await repo.releaseByOwner({
            timerId: item.timerId,
            ownerToken: item.takeoverToken
          })
        ).toBe(1);
        expect(await repo.findByTimerId({ timerId: item.timerId })).toBeNull();
      }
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

      const acquired = await runInTransaction(
        (tx) =>
          repo.tryAcquire({
            data: {
              timerId: 'hybrid-mongo-tx-lock',
              ttlMs: 60_000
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
              ttlMs: 60_000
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
