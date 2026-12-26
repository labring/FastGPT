import { CompiledQuery, sql } from 'kysely';
import { Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbRecordCorruptedError, DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { MAX_UTC_TIMESTAMP_OFFSET_MS } from '@fastgpt/dal/db/parse';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  MongoExplainStatsSchema,
  collectMongoWinningPlanStages,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  createOceanBaseExplainCapture,
  getCurrentMongoServerTime,
  getMongoServerTime,
  isMongoIndexScanStage,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { TimerLockRepoToken } from '@fastgpt/dal/db/repos/timerLock/repo';
import { DEFAULT_TIMER_LOCK_DELETE_BATCH_LIMIT } from '@fastgpt/dal/db/repos/timerLock/repo.type';
import {
  TimerLockCollectionName,
  timerLockMongoCollection,
  type TimerLockMongoDoc
} from '../../../../db/repos/timerLock/mongo/schema';
import { coreOceanBaseDdlMigrations } from '@fastgpt/dal/db/oceanbase/migrations/registry';
import { getOceanBaseExecutor } from '@fastgpt/dal/db/oceanbase/base';
import {
  TIMER_LOCK_OCEANBASE_DDL,
  TimerLockTableName,
  type TimerLockDatabase
} from '../../../../db/repos/timerLock/oceanbase/table';

/**
 * 构造相对真实墙钟未来 2 小时的逻辑基准时间。
 * 仅用于无 DB 守卫测试与 `deleteExpiredBefore` 大批量分批清理测试（避开 MongoDB 后台 5 秒 TTL 巡检干扰）。
 */
const createLogicalNow = () => new Date(Date.now() + 2 * 60 * 60 * 1000);

describe('TimerLockRepository OceanBase DDL & L0 SQL behavior', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('declares native OceanBase utf8mb4_bin DDL with fg_ unique and expiry indexes without timer_id_rev', () => {
    expect(TIMER_LOCK_OCEANBASE_DDL).toContain('CREATE TABLE IF NOT EXISTS `system_timer_locks`');
    expect(TIMER_LOCK_OCEANBASE_DDL).toContain('`timer_id` MEDIUMBLOB NOT NULL');
    expect(TIMER_LOCK_OCEANBASE_DDL).toContain(
      '`timer_id_hash` CHAR(64) GENERATED ALWAYS AS (SHA2(`timer_id`, 256)) STORED NOT NULL'
    );
    expect(TIMER_LOCK_OCEANBASE_DDL).not.toContain('`timer_id_rev`');
    expect(TIMER_LOCK_OCEANBASE_DDL).toContain('`expired_time` DATETIME(3) NULL');
    expect(TIMER_LOCK_OCEANBASE_DDL).toContain('`owner_token` MEDIUMBLOB NULL');
    expect(TIMER_LOCK_OCEANBASE_DDL).not.toContain('`timer_id_len`');
    expect(TIMER_LOCK_OCEANBASE_DDL).toContain(
      'UNIQUE KEY `fg_timer_locks_timer_id` (`timer_id_hash`)'
    );
    expect(TIMER_LOCK_OCEANBASE_DDL).not.toContain('`fg_timer_locks_timer_id_rev`');
    expect(TIMER_LOCK_OCEANBASE_DDL).toContain(
      'KEY `fg_timer_locks_expired_time` (`expired_time`)'
    );
    expect(TIMER_LOCK_OCEANBASE_DDL).toContain('DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;');

    const migration = coreOceanBaseDdlMigrations.find((m) => m.id === '20261215_0100_infra_locks');
    expect(migration?.up).toContain(TIMER_LOCK_OCEANBASE_DDL);
  });

  it('compiles UTC_TIMESTAMP(3) preemption, readback expiry guard, ESCAPE ! LIKE, and unique conflict mapping', async () => {
    const id = createEntityId();
    const dupId = createEntityId();
    const badRowId = createEntityId();
    const futureExpiry = createLogicalNow();
    let returnEmptyReadback = false;
    let preemptAffectedRows = 0n;

    const { db, queries } = createMockOceanBaseKysely((q) => {
      if (q.sql.startsWith('update `system_timer_locks`')) {
        return { rows: [], numAffectedRows: preemptAffectedRows };
      }
      if (q.sql.startsWith('insert into `system_timer_locks`')) {
        if (q.parameters[0] === dupId) {
          throw Object.assign(new Error("Duplicate entry 'dup' for key 'PRIMARY'"), {
            code: 'ER_DUP_ENTRY',
            errno: 1062
          });
        }
        if (
          Buffer.isBuffer(q.parameters[1]) &&
          q.parameters[1].equals(Buffer.from('contended-lock', 'utf8'))
        ) {
          throw Object.assign(
            new Error("Duplicate entry 'contended-lock' for key 'fg_timer_locks_timer_id'"),
            {
              code: 'ER_DUP_ENTRY',
              errno: 1062
            }
          );
        }
        return { rows: [], numAffectedRows: 1n };
      }
      if (q.sql.includes('where `_id` = ?')) {
        if (returnEmptyReadback) {
          return { rows: [] };
        }
        if (q.parameters[0] === badRowId) {
          return {
            rows: [
              {
                _id: badRowId,
                timer_id: Buffer.from('bad-row', 'utf8'),
                expired_time: '2026-06-01T00:00:00.000Z',
                owner_token: Buffer.from('tok', 'utf8')
              }
            ]
          };
        }
        return {
          rows: [
            {
              _id: id,
              timer_id: Buffer.from('created-lock', 'utf8'),
              expired_time: futureExpiry,
              owner_token: Buffer.from('tok-1', 'utf8')
            }
          ]
        };
      }
      if (q.sql.includes('where `timer_id_hash` = ?')) {
        if (returnEmptyReadback) {
          return { rows: [] };
        }
        return {
          rows: [
            {
              _id: id,
              timer_id: Buffer.from('legacy-lock', 'utf8'),
              expired_time: futureExpiry,
              owner_token: null
            }
          ]
        };
      }
      if (q.sql.startsWith('delete from `system_timer_locks`')) {
        return { rows: [], numAffectedRows: 2n };
      }
      return { rows: [] };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const repo = injectRepo(TimerLockRepoToken);

    const acquired = await repo.tryAcquire({
      data: {
        _id: id.toUpperCase(),
        timerId: 'created-lock',
        ttlMs: 5_000,
        ownerToken: 'tok-1'
      }
    });
    expect(acquired?._id).toBe(id);
    const updateQuery = queries.find((q) => q.sql.startsWith('update `system_timer_locks`'));
    expect(updateQuery?.sql).toContain('UTC_TIMESTAMP(3)');
    expect(updateQuery?.sql).not.toContain('NOW(3)');
    expect(updateQuery?.sql).toContain('`owner_token` is not null');
    expect(updateQuery?.sql).not.toContain('`owner_token` !=');

    const createdReadbackQuery = queries.find(
      (q) =>
        q.sql.includes('where `_id` = ?') &&
        q.sql.includes('`timer_id_hash` = ?') &&
        q.sql.includes('`timer_id` = ?') &&
        q.sql.includes('`owner_token` = ?')
    );
    expect(createdReadbackQuery).toBeDefined();
    expect(createdReadbackQuery?.sql).not.toContain('`expired_time` > UTC_TIMESTAMP(3)');

    // 写后回读若行已被并发删除或改写（0 行返回），返回 null 而非虚假成功
    returnEmptyReadback = true;
    expect(
      await repo.tryAcquire({
        data: { timerId: 'expired-on-create-readback', ttlMs: 5_000, ownerToken: 'tok-exp-1' }
      })
    ).toBeNull();

    preemptAffectedRows = 1n;
    expect(
      await repo.tryAcquire({
        data: { timerId: 'expired-on-preempt-readback', ttlMs: 5_000, ownerToken: 'tok-exp-2' }
      })
    ).toBeNull();
    const preemptReadbackQuery = queries.find(
      (q) =>
        q.sql.startsWith('select ') &&
        q.sql.includes('`timer_id_hash` = ?') &&
        q.sql.includes('`timer_id` = ?') &&
        q.sql.includes('`owner_token` = ?') &&
        !q.sql.includes('where `_id` = ?')
    );
    expect(preemptReadbackQuery).toBeDefined();
    expect(preemptReadbackQuery?.sql).not.toContain('`expired_time` > UTC_TIMESTAMP(3)');
    preemptAffectedRows = 0n;
    returnEmptyReadback = false;

    // 业务唯一键冲突映射为 null，主键冲突映射为 DbUniqueConflictError
    expect(
      await repo.tryAcquire({
        data: { timerId: 'contended-lock', ttlMs: 5_000 }
      })
    ).toBeNull();

    let pkError: unknown;
    try {
      await repo.tryAcquire({
        data: { _id: dupId, timerId: 'pk-conflict', ttlMs: 5_000 }
      });
    } catch (error) {
      pkError = error;
    }
    expect(pkError).toBeInstanceOf(DbUniqueConflictError);
    if (pkError instanceof DbUniqueConflictError) {
      expect(pkError.table).toBe(TimerLockTableName);
    }

    // 历史 null ownerToken 归一为 undefined；损坏日期行 Fail-Fast
    expect((await repo.findByTimerId({ timerId: 'legacy-lock' }))?.ownerToken).toBeUndefined();
    await expect(repo.findById({ id: badRowId })).rejects.toBeInstanceOf(DbRecordCorruptedError);

    // SQL LIKE 直接对原列 timer_id（MEDIUMBLOB）做 sqlBinaryLikeWithEscape 精确后缀字节匹配（直绑 Buffer + ESCAPE '!'）
    expect(await repo.deleteByTimerIdSuffix({ suffix: '--team_1%!\\a' })).toBe(2);
    const likeQuery = queries.find((q) => q.sql.includes("ESCAPE '!'"));
    expect(likeQuery?.sql).toContain("`timer_id` LIKE ? ESCAPE '!'");
    expect(likeQuery?.sql).not.toContain('timer_id_rev');
    expect(likeQuery?.sql).toContain('limit ?');
    expect(likeQuery?.sql).not.toContain('CONVERT(');
    expect(likeQuery?.parameters).toEqual([Buffer.from('%--team!_1!%!!\\a', 'utf8'), 500]);

    expect(await repo.deleteExpiredBefore()).toBe(2);
    const cleanupQuery = queries.find((q) =>
      q.sql.includes('order by `expired_time` asc, `_id` asc limit ?')
    );
    expect(cleanupQuery?.sql).toContain('UTC_TIMESTAMP(3)');
    expect(cleanupQuery?.parameters).toEqual([DEFAULT_TIMER_LOCK_DELETE_BATCH_LIMIT]);
  });
});

describe('TimerLockRepository dual-engine live contract (MongoDB + optional OceanBase/SeekDB)', () => {
  const backends = createContractBackends({
    mongoCollections: [timerLockMongoCollection],
    oceanBaseTables: [TimerLockTableName],
    oceanBaseDdls: [TIMER_LOCK_OCEANBASE_DDL]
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

      it('rejects foreign-dialect and wrong-datasource DbSession on line 1 before early returns', async () => {
        const foreignDialect = ctx.dialect === 'mongo' ? 'oceanbase' : 'mongo';
        const foreignTx = createManagedDbSession({
          dialect: foreignDialect,
          datasource: 'main',
          nativeTx: { engine: `${foreignDialect}-mock` }
        });
        const wrongDsTx = createManagedDbSession({
          dialect: ctx.dialect,
          datasource: 'log',
          nativeTx: { engine: 'wrong-ds' }
        });
        try {
          for (const [label, tx, pattern] of [
            ['foreign', foreignTx.session, /dialect mismatch/i],
            ['wrong-ds', wrongDsTx.session, /datasource mismatch/i]
          ] as const) {
            await expect(repo.findById({ id: 'invalid-id', tx }), label).rejects.toThrow(pattern);
            await expect(repo.findByTimerId({ timerId: '', tx }), label).rejects.toThrow(pattern);
            await expect(
              repo.tryAcquire({ data: { timerId: 'guard-lock', ttlMs: 5_000 }, tx }),
              label
            ).rejects.toThrow(pattern);
            await expect(
              repo.releaseByOwner({ timerId: '', ownerToken: '', tx }),
              label
            ).rejects.toThrow(pattern);
            await expect(repo.deleteByTimerId({ timerId: '', tx }), label).rejects.toThrow(pattern);
            await expect(repo.deleteByTimerIdSuffix({ suffix: '', tx }), label).rejects.toThrow(
              pattern
            );
            await expect(repo.deleteExpiredBefore({ limit: 0, tx }), label).rejects.toThrow(
              pattern
            );
          }
        } finally {
          foreignTx.dispose('aborted');
          wrongDsTx.dispose('aborted');
        }
      });

      it('preempts expired empty-string ownerToken locks while preserving expired null-token legacy locks', async () => {
        const serverNow =
          ctx.dialect === 'mongo'
            ? await getCurrentMongoServerTime(timerLockMongoCollection)
            : (
                await sql<{ now: Date }>`SELECT UTC_TIMESTAMP(3) AS now`.execute(
                  getOceanBaseExecutor<TimerLockDatabase>({ datasource: 'main' })
                )
              ).rows[0].now;
        const expiredAt = new Date(serverNow.getTime() - 1_500);
        const emptyTokenId = createEntityId();
        const nullTokenId = createEntityId();

        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: TimerLockCollectionName,
                row: {
                  _id: new Types.ObjectId(emptyTokenId),
                  timerId: 'expired-empty-token',
                  expiredTime: expiredAt,
                  ownerToken: ''
                }
              }
            : {
                table: TimerLockTableName,
                row: {
                  _id: emptyTokenId,
                  timer_id: 'expired-empty-token',
                  expired_time: expiredAt,
                  owner_token: ''
                }
              }
        );
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: TimerLockCollectionName,
                row: {
                  _id: new Types.ObjectId(nullTokenId),
                  timerId: 'expired-null-token',
                  expiredTime: expiredAt,
                  ownerToken: null
                }
              }
            : {
                table: TimerLockTableName,
                row: {
                  _id: nullTokenId,
                  timer_id: 'expired-null-token',
                  expired_time: expiredAt,
                  owner_token: null
                }
              }
        );

        // Empty-string ownerToken lock is expired and preemptable
        const taken = await repo.tryAcquire({
          data: { timerId: 'expired-empty-token', ttlMs: 60_000, ownerToken: 'new-owner' }
        });
        expect(taken?._id).toBe(emptyTokenId);
        expect(taken?.ownerToken).toBe('new-owner');

        // Null ownerToken legacy lock must NOT be preempted
        expect(
          await repo.tryAcquire({
            data: { timerId: 'expired-null-token', ttlMs: 60_000, ownerToken: 'new-owner-2' }
          })
        ).toBeNull();
      });

      if (backend.dialect === 'oceanbase') {
        it('bounds non-tx deleteByTimerIdSuffix to 500 rows per statement while keeping sibling suffixes intact', async () => {
          const obDb = getOceanBaseExecutor<TimerLockDatabase>({ datasource: 'main' });
          const futureExpireAt = new Date(Date.now() + 600_000);
          const suffix = '--bounded-suffix-team-a';
          const siblingSuffix = '--bounded-suffix-team-b';
          const rows = [
            ...Array.from({ length: 550 }, (_, i) => ({
              _id: createEntityId(),
              timer_id: Buffer.from(`lock-${i}${suffix}`, 'utf8'),
              expired_time: futureExpireAt,
              owner_token: Buffer.from(`tok-${i}`, 'utf8')
            })),
            ...Array.from({ length: 3 }, (_, i) => ({
              _id: createEntityId(),
              timer_id: Buffer.from(`lock-${i}${siblingSuffix}`, 'utf8'),
              expired_time: futureExpireAt,
              owner_token: Buffer.from(`tok-b-${i}`, 'utf8')
            }))
          ];
          for (let offset = 0; offset < rows.length; offset += 250) {
            await obDb
              .insertInto(TimerLockTableName)
              .values(rows.slice(offset, offset + 250))
              .execute();
          }

          const captured = await createOceanBaseExplainCapture<TimerLockDatabase>({
            executor: obDb,
            repoToken: TimerLockRepoToken
          }).captureNonTx(async () => {
            expect(await repo.deleteByTimerIdSuffix({ suffix })).toBe(550);
          });
          const deleteQueries = captured.filter((q) =>
            q.sql.startsWith(`delete from \`${TimerLockTableName}\``)
          );
          expect(deleteQueries).toHaveLength(2);
          for (const q of deleteQueries) {
            expect(q.sql).toMatch(/limit \?$/i);
            expect(q.parameters.at(-1)).toBe(500);
          }
          expect(await repo.findByTimerId({ timerId: `lock-0${siblingSuffix}` })).not.toBeNull();
          expect(await repo.findByTimerId({ timerId: `lock-0${suffix}` })).toBeNull();
        }, 60_000);

        it('executes bounded deleteExpiredBefore batching and indexed EXPLAIN plans on OceanBase/SeekDB', async () => {
          const obDb = getOceanBaseExecutor<TimerLockDatabase>({ datasource: 'main' });
          const base = createLogicalNow();
          const cutoff = new Date(base.getTime() + 10_000);
          const activeLockId = createEntityId();
          const rows = Array.from({ length: 120 }, (_, i) => ({
            _id: createEntityId(),
            timer_id: Buffer.from(`ob-batch-lock-${i}`, 'utf8'),
            expired_time: new Date(base.getTime() - (120 - i) * 100),
            owner_token: Buffer.from(`tok-${i}`, 'utf8')
          }));
          for (let i = 0; i < 480; i++) {
            rows.push({
              _id: createEntityId(),
              timer_id: Buffer.from(`ob-active-noise-${i}`, 'utf8'),
              expired_time: new Date(base.getTime() + 600_000),
              owner_token: Buffer.from(`tok-noise-${i}`, 'utf8')
            });
          }
          rows.push(
            {
              _id: activeLockId,
              timer_id: Buffer.from('ob-active-lock-keep', 'utf8'),
              expired_time: new Date(base.getTime() + 600_000),
              owner_token: Buffer.from('tok-active', 'utf8')
            },
            {
              _id: createEntityId(),
              timer_id: Buffer.from('ob-expired-preempt-target', 'utf8'),
              expired_time: new Date(Date.now() - 5_000),
              owner_token: Buffer.from('tok-expired-old', 'utf8')
            },
            {
              _id: createEntityId(),
              timer_id: Buffer.from('ob-sfx-a--team-explain', 'utf8'),
              expired_time: new Date(base.getTime() + 600_000),
              owner_token: Buffer.from('tok-sfx-a', 'utf8')
            },
            {
              _id: createEntityId(),
              timer_id: Buffer.from('ob-sfx-b--team-explain', 'utf8'),
              expired_time: new Date(base.getTime() + 600_000),
              owner_token: Buffer.from('tok-sfx-b', 'utf8')
            }
          );
          await obDb.insertInto(TimerLockTableName).values(rows).execute();
          await sql.raw(`ANALYZE TABLE \`${TimerLockTableName}\``).execute(obDb);

          const { captureNonTx, captureRolledBackTx, explainQueries } =
            createOceanBaseExplainCapture<TimerLockDatabase>({
              executor: obDb,
              repoToken: TimerLockRepoToken
            });

          const findByIdCaptured = await captureNonTx(async () => {
            expect((await repo.findById({ id: activeLockId }))?._id).toBe(activeLockId);
          });
          const findByIdPlans = await explainQueries(findByIdCaptured);
          expect(findByIdPlans).toHaveLength(1);
          expect(findByIdPlans[0]?.plan).toMatch(/TABLE GET\s*\|\s*system_timer_locks/);
          expect(findByIdPlans[0]?.plan).toContain('range_key([system_timer_locks._id])');
          expect(findByIdPlans[0]?.plan).not.toMatch(/TABLE FULL SCAN/i);

          const findCaptured = await captureNonTx(async () => {
            expect((await repo.findByTimerId({ timerId: 'ob-active-lock-keep' }))?.timerId).toBe(
              'ob-active-lock-keep'
            );
          });
          const findPlans = await explainQueries(findCaptured);
          expect(findPlans).toHaveLength(1);
          expect(findPlans[0]?.plan).toContain('fg_timer_locks_timer_id');
          expect(findPlans[0]?.plan).not.toMatch(/TABLE FULL SCAN/i);

          const acquireInsertCaptured = await captureNonTx(async () => {
            expect(
              await repo.tryAcquire({
                data: {
                  timerId: 'ob-explain-new-lock',
                  ttlMs: 60_000,
                  ownerToken: 'tok-explain-new'
                }
              })
            ).not.toBeNull();
          });
          const acquireInsertPlans = await explainQueries(acquireInsertCaptured);
          const acquireInsertUpdate = acquireInsertPlans.find((p) =>
            p.sql.toLowerCase().startsWith('update ')
          );
          const acquireInsertReadback = acquireInsertPlans.find((p) =>
            p.sql.toLowerCase().startsWith('select ')
          );
          expect(acquireInsertUpdate?.plan).toContain('fg_timer_locks_timer_id');
          expect(acquireInsertUpdate?.plan).not.toMatch(/TABLE FULL SCAN/i);
          expect(acquireInsertReadback?.plan).toMatch(/TABLE GET\s*\|\s*system_timer_locks/);
          expect(acquireInsertReadback?.plan).toContain('range_key([system_timer_locks._id])');
          expect(acquireInsertReadback?.plan).not.toMatch(/TABLE FULL SCAN/i);

          const acquirePreemptCaptured = await captureNonTx(async () => {
            expect(
              await repo.tryAcquire({
                data: {
                  timerId: 'ob-expired-preempt-target',
                  ttlMs: 60_000,
                  ownerToken: 'tok-explain-preempt'
                }
              })
            ).not.toBeNull();
          });
          const acquirePreemptPlans = await explainQueries(acquirePreemptCaptured);
          const acquirePreemptUpdate = acquirePreemptPlans.find((p) =>
            p.sql.toLowerCase().startsWith('update ')
          );
          const acquirePreemptReadback = acquirePreemptPlans.find((p) =>
            p.sql.toLowerCase().startsWith('select ')
          );
          expect(acquirePreemptUpdate?.plan).toContain('fg_timer_locks_timer_id');
          expect(acquirePreemptUpdate?.plan).not.toMatch(/TABLE FULL SCAN/i);
          expect(acquirePreemptReadback?.plan).toContain('fg_timer_locks_timer_id');
          expect(acquirePreemptReadback?.plan).not.toMatch(/TABLE FULL SCAN/i);

          const releaseCaptured = await captureNonTx(async () => {
            expect(
              await repo.releaseByOwner({
                timerId: 'ob-explain-new-lock',
                ownerToken: 'tok-explain-new'
              })
            ).toBe(1);
          });
          const releasePlans = await explainQueries(releaseCaptured);
          expect(releasePlans).toHaveLength(1);
          expect(releasePlans[0]?.plan).toContain('fg_timer_locks_timer_id');
          expect(releasePlans[0]?.plan).not.toMatch(/TABLE FULL SCAN/i);

          const deleteByTimerCaptured = await captureNonTx(async () => {
            expect(await repo.deleteByTimerId({ timerId: 'ob-expired-preempt-target' })).toBe(1);
          });
          const deleteByTimerPlans = await explainQueries(deleteByTimerCaptured);
          expect(deleteByTimerPlans).toHaveLength(1);
          expect(deleteByTimerPlans[0]?.plan).toContain('fg_timer_locks_timer_id');
          expect(deleteByTimerPlans[0]?.plan).not.toMatch(/TABLE FULL SCAN/i);

          // 锁表行数极少且按后缀清理低频，GA 前已移除 timer_id_rev 与 fg_timer_locks_timer_id_rev；
          // explainQueries 禁止未豁免 TABLE FULL SCAN，此处仅对 deleteByTimerIdSuffix 直跑 EXPLAIN 核对预期全表扫描与 LIMIT 500。
          const explainRawQuery = async (query: CompiledQuery) => {
            const explainRes = await obDb.executeQuery<Record<string, unknown>>(
              CompiledQuery.raw(`EXPLAIN ${query.sql}`, [...query.parameters])
            );
            return {
              sql: query.sql,
              plan: explainRes.rows.map((row) => String(row['Query Plan'] ?? '')).join('\n')
            };
          };
          const txDeleteBySuffixCaptured = await captureRolledBackTx(async (tx) => {
            expect(await repo.deleteByTimerIdSuffix({ suffix: '--team-explain', tx })).toBe(2);
          });
          expect(txDeleteBySuffixCaptured).toHaveLength(1);
          const txDeleteBySuffixPlan = await explainRawQuery(txDeleteBySuffixCaptured[0]);
          expect(txDeleteBySuffixPlan.sql).toContain("`timer_id` LIKE ? ESCAPE '!'");
          expect(txDeleteBySuffixPlan.sql).toMatch(/limit \?$/i);
          expect(txDeleteBySuffixPlan.sql).not.toContain('timer_id_rev');
          expect(txDeleteBySuffixPlan.plan).not.toContain('fg_timer_locks_timer_id_rev');
          expect(txDeleteBySuffixPlan.plan).toContain('T_OP_LIKE');
          expect(txDeleteBySuffixPlan.plan).toContain('system_timer_locks.timer_id');
          expect(txDeleteBySuffixPlan.plan).toContain('limit(500)');
          expect(txDeleteBySuffixPlan.plan).toMatch(/TABLE FULL SCAN\s*\|\s*system_timer_locks/i);

          const deleteBySuffixCaptured = await captureNonTx(async () => {
            expect(await repo.deleteByTimerIdSuffix({ suffix: '--team-explain' })).toBe(2);
          });
          expect(deleteBySuffixCaptured).toHaveLength(1);
          const deleteBySuffixPlan = await explainRawQuery(deleteBySuffixCaptured[0]);
          expect(deleteBySuffixPlan.sql).toContain("`timer_id` LIKE ? ESCAPE '!'");
          expect(deleteBySuffixPlan.sql).toMatch(/limit \?$/i);
          expect(deleteBySuffixPlan.sql).not.toContain('timer_id_rev');
          expect(deleteBySuffixPlan.plan).not.toContain('fg_timer_locks_timer_id_rev');
          expect(deleteBySuffixPlan.plan).toContain('T_OP_LIKE');
          expect(deleteBySuffixPlan.plan).toContain('system_timer_locks.timer_id');
          expect(deleteBySuffixPlan.plan).toContain('limit(500)');
          expect(deleteBySuffixPlan.plan).toMatch(/TABLE FULL SCAN\s*\|\s*system_timer_locks/i);

          const cleanupCaptured = await captureNonTx(async () => {
            expect(await repo.deleteExpiredBefore({ before: cutoff, limit: 50 })).toBe(50);
          });
          const cleanupPlans = await explainQueries(cleanupCaptured);
          expect(cleanupPlans).toHaveLength(1);
          expect(cleanupPlans[0]?.plan).toContain('fg_timer_locks_expired_time');
          expect(cleanupPlans[0]?.plan).not.toMatch(/TABLE FULL SCAN/i);

          expect(await repo.deleteExpiredBefore({ before: cutoff, limit: 50 })).toBe(50);
          expect(await repo.deleteExpiredBefore({ before: cutoff, limit: 50 })).toBe(20);
          expect(await repo.deleteExpiredBefore({ before: cutoff, limit: 50 })).toBe(0);
          expect((await repo.findByTimerId({ timerId: 'ob-active-lock-keep' }))?.timerId).toBe(
            'ob-active-lock-keep'
          );
        });

        it('returns acquired lock even if TTL elapses between write and post-write readback', async () => {
          const expireBeforeReadback = async (
            timerId: string,
            ownerToken: string,
            phase: 'preempt' | 'insert'
          ) => {
            await runInTransaction(async (tx) => {
              const db = getOceanBaseExecutor<TimerLockDatabase>({ datasource: 'main', tx });
              const executor = db.getExecutor();
              const originalDescriptor = Object.getOwnPropertyDescriptor(executor, 'executeQuery');
              const originalExecuteQuery = executor.executeQuery.bind(executor);
              let expiredInjected = false;
              let internalBypass = false;
              Object.defineProperty(executor, 'executeQuery', {
                value: async (...args: Parameters<typeof executor.executeQuery>) => {
                  const res = await originalExecuteQuery(...args);
                  const stmt = args[0]?.sql.toLowerCase() ?? '';
                  const matchedWrite =
                    phase === 'preempt' ? stmt.startsWith('update ') : stmt.startsWith('insert ');
                  if (!internalBypass && !expiredInjected && matchedWrite) {
                    expiredInjected = true;
                    internalBypass = true;
                    try {
                      await sql`UPDATE \`system_timer_locks\` SET \`expired_time\` = DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 5 SECOND) WHERE \`timer_id_hash\` = ${hashStr(timerId)} AND \`timer_id\` = ${Buffer.from(timerId, 'utf8')}`.execute(
                        db
                      );
                    } finally {
                      internalBypass = false;
                    }
                  }
                  return res;
                },
                configurable: true,
                writable: true
              });
              try {
                const acquired = await repo.tryAcquire({
                  data: { timerId, ttlMs: 60_000, ownerToken },
                  tx
                });
                expect(expiredInjected).toBe(true);
                expect(acquired).not.toBeNull();
                expect(acquired?.timerId).toBe(timerId);
                expect(acquired?.ownerToken).toBe(ownerToken);
              } finally {
                if (originalDescriptor !== undefined) {
                  Object.defineProperty(executor, 'executeQuery', originalDescriptor);
                } else {
                  Reflect.deleteProperty(executor, 'executeQuery');
                }
              }
            });
          };

          await expireBeforeReadback('readback-expired-insert', 'tok-insert', 'insert');

          const staleTimerId = 'readback-expired-preempt';
          const staleId = createEntityId();
          await ctx.insertRawRow({
            table: TimerLockTableName,
            row: {
              _id: staleId,
              timer_id: staleTimerId,
              expired_time: new Date(Date.now() - 5_000),
              owner_token: 'old-tok'
            }
          });
          await expireBeforeReadback(staleTimerId, 'tok-preempt', 'preempt');
          expect((await repo.findById({ id: staleId }))?.ownerToken).toBe('tok-preempt');
        });
      }

      it('enforces shared MAX_UTC_TIMESTAMP_OFFSET_MS TTL boundary identically across MongoDB and OceanBase', async () => {
        const maxTimerId = 'ttl-boundary-max-lock';
        const serverBefore =
          ctx.dialect === 'mongo'
            ? await getCurrentMongoServerTime(timerLockMongoCollection)
            : (
                await sql<{ now: Date }>`SELECT UTC_TIMESTAMP(3) AS now`.execute(
                  getOceanBaseExecutor<TimerLockDatabase>({ datasource: 'main' })
                )
              ).rows[0].now;
        const acquired = await repo.tryAcquire({
          data: { timerId: maxTimerId, ttlMs: MAX_UTC_TIMESTAMP_OFFSET_MS, ownerToken: 'tok-max' }
        });
        expect(acquired).not.toBeNull();
        expect(acquired?.expiredTime).toBeInstanceOf(Date);
        expect(acquired!.expiredTime.getTime()).toBeGreaterThanOrEqual(
          serverBefore.getTime() + MAX_UTC_TIMESTAMP_OFFSET_MS - 5_000
        );
        expect(await repo.findByTimerId({ timerId: maxTimerId })).toMatchObject({
          _id: acquired!._id,
          timerId: maxTimerId,
          ownerToken: 'tok-max'
        });
        expect(await repo.releaseByOwner({ timerId: maxTimerId, ownerToken: 'tok-max' })).toBe(1);

        const rejectedTimerId = 'ttl-overflow-lock';
        for (const invalidTtlMs of [MAX_UTC_TIMESTAMP_OFFSET_MS + 1, 1e15]) {
          await expect(
            repo.tryAcquire({
              data: { timerId: rejectedTimerId, ttlMs: invalidTtlMs, ownerToken: 'tok-overflow' }
            })
          ).rejects.toBeInstanceOf(RangeError);
        }

        expect(await repo.findByTimerId({ timerId: rejectedTimerId })).toBeNull();
        if (ctx.dialect === 'oceanbase') {
          const obDb = getOceanBaseExecutor<TimerLockDatabase>({ datasource: 'main' });
          const row = await obDb
            .selectFrom(TimerLockTableName)
            .select(['_id'])
            .where('timer_id', '=', Buffer.from(rejectedTimerId, 'utf8'))
            .executeTakeFirst();
          expect(row).toBeUndefined();
        } else {
          const boundModel = getDbRuntime().bindMongoModel<
            TimerLockMongoDoc,
            Model<TimerLockMongoDoc>
          >(timerLockMongoCollection);
          const doc = await boundModel.findOne({ timerId: rejectedTimerId }).lean();
          expect(doc).toBeNull();
        }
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

        // 兼容滚动升级前的存量文档（无 ownerToken 或 ownerToken: null），等待旧版本释放或 TTL 回收，避免旧回调误删新锁
        const legacyId = createEntityId();
        const legacyExpiry = new Date(Date.now() - 1_500);
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: TimerLockCollectionName,
                row: {
                  _id: new Types.ObjectId(legacyId),
                  timerId: 'legacy-no-token-lock',
                  expiredTime: legacyExpiry
                }
              }
            : {
                table: TimerLockTableName,
                row: {
                  _id: legacyId,
                  timer_id: 'legacy-no-token-lock',
                  expired_time: legacyExpiry,
                  owner_token: null
                }
              }
        );
        expect(await repo.findById({ id: legacyId })).toEqual({
          _id: legacyId,
          timerId: 'legacy-no-token-lock',
          expiredTime: legacyExpiry,
          ownerToken: undefined
        });

        const nullTokenId = createEntityId();
        const nullTokenExpiry = new Date(Date.now() + 60_000);
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: TimerLockCollectionName,
                row: {
                  _id: new Types.ObjectId(nullTokenId),
                  timerId: 'legacy-null-token-lock',
                  expiredTime: nullTokenExpiry,
                  ownerToken: null
                }
              }
            : {
                table: TimerLockTableName,
                row: {
                  _id: nullTokenId,
                  timer_id: 'legacy-null-token-lock',
                  expired_time: nullTokenExpiry,
                  owner_token: null
                }
              }
        );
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
        expect(preemptedLegacy).toBeNull();
        expect(await repo.deleteByTimerId({ timerId: 'legacy-no-token-lock' })).toBe(1);
        const acquiredAfterRelease = await repo.tryAcquire({
          data: { timerId: 'legacy-no-token-lock', ttlMs: 120_000 }
        });
        expect(acquiredAfterRelease?._id).not.toBe(legacyId);
        expect(acquiredAfterRelease?.ownerToken.length).toBeGreaterThan(0);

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

        // 读路径单行 Zod Fail-Fast：严格要求有效 Date，拒绝 null/空 timerId/空 ownerToken（及 Mongo BSON 非 Date 字符串/布尔）
        const futureExpiry = new Date(Date.now() + 60_000);
        const futureIsoExpiry = new Date(Date.now() + 5 * 60_000).toISOString();
        const corruptedRows: Array<{
          timerId: string;
          mongoRaw: Record<string, unknown>;
          oceanBaseRaw?: Record<string, unknown>;
          selfHealable?: boolean;
        }> = [
          {
            timerId: 'corrupt-iso-string-date',
            mongoRaw: { timerId: 'corrupt-iso-string-date', expiredTime: futureIsoExpiry },
            selfHealable: true
          },
          {
            timerId: 'corrupt-bool-date',
            mongoRaw: { timerId: 'corrupt-bool-date', expiredTime: true },
            selfHealable: true
          },
          {
            timerId: 'corrupt-null-date',
            mongoRaw: { timerId: 'corrupt-null-date', expiredTime: null },
            oceanBaseRaw: { timer_id: 'corrupt-null-date', expired_time: null, owner_token: null },
            selfHealable: true
          },
          {
            timerId: 'corrupt-empty-date',
            mongoRaw: { timerId: 'corrupt-empty-date', expiredTime: '' }
          },
          {
            timerId: 'corrupt-bad-date',
            mongoRaw: { timerId: 'corrupt-bad-date', expiredTime: 'not-a-date' }
          },
          {
            timerId: 'corrupt-empty-timer-id',
            mongoRaw: { timerId: '', expiredTime: futureExpiry },
            oceanBaseRaw: { timer_id: '', expired_time: futureExpiry, owner_token: null }
          },
          {
            timerId: 'corrupt-empty-owner-token',
            mongoRaw: {
              timerId: 'corrupt-empty-owner-token',
              expiredTime: futureExpiry,
              ownerToken: ''
            },
            oceanBaseRaw: {
              timer_id: 'corrupt-empty-owner-token',
              expired_time: futureExpiry,
              owner_token: ''
            }
          }
        ];

        for (const item of corruptedRows) {
          if (ctx.dialect === 'oceanbase' && item.oceanBaseRaw === undefined) {
            continue;
          }
          const badId = createEntityId();
          await ctx.insertRawRow(
            ctx.dialect === 'mongo'
              ? {
                  table: TimerLockCollectionName,
                  row: {
                    _id: new Types.ObjectId(badId),
                    ...item.mongoRaw
                  }
                }
              : {
                  table: TimerLockTableName,
                  row: {
                    _id: badId,
                    ...item.oceanBaseRaw
                  }
                }
          );

          await expect(repo.findById({ id: badId })).rejects.toBeInstanceOf(DbRecordCorruptedError);
          if (typeof item.mongoRaw.timerId === 'string' && item.mongoRaw.timerId.length > 0) {
            await expect(
              repo.findByTimerId({ timerId: item.mongoRaw.timerId })
            ).rejects.toBeInstanceOf(DbRecordCorruptedError);
          }

          // 损坏 expiredTime 无法被 TTL 清理；tryAcquire 原地自愈覆写为合法未来时间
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
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: TimerLockCollectionName,
                row: {
                  _id: new Types.ObjectId(staleId),
                  timerId: 'atomic-preempt-expired',
                  expiredTime: new Date(Date.now() - 1_500),
                  ownerToken: 'stale-owner'
                }
              }
            : {
                table: TimerLockTableName,
                row: {
                  _id: staleId,
                  timer_id: 'atomic-preempt-expired',
                  expired_time: new Date(Date.now() - 1_500),
                  owner_token: 'stale-owner'
                }
              }
        );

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
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: TimerLockCollectionName,
                row: {
                  _id: new Types.ObjectId(staleId),
                  timerId: 'fenced-cron-lock',
                  expiredTime: new Date(Date.now() - 1_500),
                  ownerToken: 'holder-a-token'
                }
              }
            : {
                table: TimerLockTableName,
                row: {
                  _id: staleId,
                  timer_id: 'fenced-cron-lock',
                  expired_time: new Date(Date.now() - 1_500),
                  owner_token: 'holder-a-token'
                }
              }
        );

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

      it('round-trips unbounded timerId (2049B, >4KB), long ownerToken (513B, >2KB), and long/emoji suffix deletes identically across engines', async () => {
        const samples = [
          {
            timerId: `a${'😀'.repeat(512)}`,
            ownerToken: 'o'.repeat(513)
          },
          {
            timerId: `lock\\id'"${'k'.repeat(4_097)} `,
            ownerToken: `t${'😀'.repeat(512)} `
          }
        ];
        for (const { timerId, ownerToken } of samples) {
          const acquired = await repo.tryAcquire({
            data: { timerId, ttlMs: 60_000, ownerToken }
          });
          expect(acquired).not.toBeNull();
          expect(acquired?.timerId).toBe(timerId);
          expect(acquired?.ownerToken).toBe(ownerToken);

          expect(await repo.findByTimerId({ timerId })).toEqual(acquired);
          if (
            ctx.dialect === 'oceanbase' ||
            timerId.length === Buffer.byteLength(timerId, 'utf8')
          ) {
            // MongoDB 服务端在 E11000 dup key 错误消息中按字节截断超长 4 字节 Emoji 会产生非法 UTF-8 触发 bson BSONError（存量 Mongo 行为，不在 OB 适配 PR 改动）；
            // OceanBase 全量样本与 MongoDB ASCII >4KiB 样本均完整验证活跃锁竞争返回 null。
            expect(
              await repo.tryAcquire({
                data: { timerId, ttlMs: 60_000, ownerToken: 'other-owner' }
              })
            ).toBeNull();
          }

          const spacedToken = ownerToken.endsWith(' ') ? ownerToken.trimEnd() : `${ownerToken} `;
          expect(await repo.releaseByOwner({ timerId, ownerToken: spacedToken })).toBe(0);
          expect(await repo.releaseByOwner({ timerId, ownerToken })).toBe(1);
          expect(await repo.findByTimerId({ timerId })).toBeNull();
        }

        // Suffix > 191B sharing the last 200 bytes + emoji/LIKE metacharacter suffix
        const sharedTail = `--tail_${'z'.repeat(195)}%😀!\\end`;
        const idA = `prefix-A${sharedTail}`;
        const idB = `prefix-B${sharedTail}`;
        await repo.tryAcquire({ data: { timerId: idA, ttlMs: 60_000, ownerToken: 'tok-a' } });
        await repo.tryAcquire({ data: { timerId: idB, ttlMs: 60_000, ownerToken: 'tok-b' } });
        expect(await repo.deleteByTimerIdSuffix({ suffix: idA })).toBe(1);
        expect(await repo.findByTimerId({ timerId: idA })).toBeNull();
        expect(await repo.findByTimerId({ timerId: idB })).not.toBeNull();
        expect(await repo.deleteByTimerIdSuffix({ suffix: sharedTail })).toBe(1);
        expect(await repo.findByTimerId({ timerId: idB })).toBeNull();
      });

      it('enforces NO-PAD byte-exact matching for ownerToken and timerId trailing spaces (and backslash under NO_BACKSLASH_ESCAPES)', async () => {
        const acquired = await repo.tryAcquire({
          data: { timerId: 'exact-lock', ttlMs: 60_000, ownerToken: 'abc' }
        });
        expect(acquired?.ownerToken).toBe('abc');

        // 尾空格不同的 ownerToken 或 timerId 均不得误释放、误查或误删
        expect(await repo.releaseByOwner({ timerId: 'exact-lock', ownerToken: 'abc ' })).toBe(0);
        expect(await repo.releaseByOwner({ timerId: 'exact-lock ', ownerToken: 'abc' })).toBe(0);
        expect(await repo.findByTimerId({ timerId: 'exact-lock ' })).toBeNull();
        expect(await repo.deleteByTimerId({ timerId: 'exact-lock ' })).toBe(0);
        expect((await repo.findByTimerId({ timerId: 'exact-lock' }))?._id).toBe(acquired?._id);

        // 正确持有者仍可正常释放
        expect(await repo.releaseByOwner({ timerId: 'exact-lock', ownerToken: 'abc' })).toBe(1);
        expect(await repo.findByTimerId({ timerId: 'exact-lock' })).toBeNull();

        // 已过期锁不被带尾空格的 timerId 抢占覆盖
        const expiredId = createEntityId();
        const serverNow =
          ctx.dialect === 'mongo'
            ? await getCurrentMongoServerTime(timerLockMongoCollection)
            : (
                await sql<{ now: Date }>`SELECT UTC_TIMESTAMP(3) AS now`.execute(
                  getOceanBaseExecutor<TimerLockDatabase>({ datasource: 'main' })
                )
              ).rows[0].now;
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: TimerLockCollectionName,
                row: {
                  _id: new Types.ObjectId(expiredId),
                  timerId: 'exp-exact',
                  expiredTime: new Date(serverNow.getTime() - 1_500),
                  ownerToken: 'old'
                }
              }
            : {
                table: TimerLockTableName,
                row: {
                  _id: expiredId,
                  timer_id: 'exp-exact',
                  expired_time: new Date(serverNow.getTime() - 1_500),
                  owner_token: 'old'
                }
              }
        );
        // 双引擎一致：唯一键按字节长度区分尾空格，'exp-exact' 与 'exp-exact ' 可共存且互不覆写，完全重复仍返回 null
        const spacedLock = await repo.tryAcquire({
          data: { timerId: 'exp-exact ', ttlMs: 60_000, ownerToken: 'other' }
        });
        expect(spacedLock).not.toBeNull();
        expect(spacedLock?.timerId).toBe('exp-exact ');
        expect(spacedLock?._id).not.toBe(expiredId);
        expect(
          await repo.tryAcquire({
            data: { timerId: 'exp-exact ', ttlMs: 60_000, ownerToken: 'dup' }
          })
        ).toBeNull();
        expect((await repo.findById({ id: expiredId }))?.ownerToken).toBe('old');
        expect((await repo.findByTimerId({ timerId: 'exp-exact ' }))?._id).toBe(spacedLock?._id);

        if (ctx.dialect === 'oceanbase') {
          // 同连接开启 NO_BACKSLASH_ESCAPES 后，验证含单反斜杠与引号的 timerId / ownerToken 全链路写入/读取/抢占/释放，并在归还连接池前恢复原 sql_mode
          await runInTransaction(async (tx) => {
            const db = getOceanBaseExecutor<TimerLockDatabase>({ datasource: 'main', tx });
            const modeResult = await sql<{
              sqlMode: string;
            }>`SELECT @@SESSION.sql_mode AS sqlMode`.execute(db);
            const originalSqlMode = modeResult.rows[0]?.sqlMode ?? '';
            const noBackslashMode = originalSqlMode
              ? originalSqlMode.includes('NO_BACKSLASH_ESCAPES')
                ? originalSqlMode
                : `${originalSqlMode},NO_BACKSLASH_ESCAPES`
              : 'NO_BACKSLASH_ESCAPES';
            try {
              await sql`SET SESSION sql_mode = ${noBackslashMode}`.execute(db);
              const bsLock = await repo.tryAcquire({
                data: { timerId: "bs\\lock'1", ttlMs: 60_000, ownerToken: "tok\\1'a" },
                tx
              });
              expect(bsLock?.timerId).toBe("bs\\lock'1");
              expect(bsLock?.ownerToken).toBe("tok\\1'a");
              expect((await repo.findByTimerId({ timerId: "bs\\lock'1", tx }))?._id).toBe(
                bsLock?._id
              );

              await sql`UPDATE \`system_timer_locks\` SET \`expired_time\` = DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 5 SECOND) WHERE \`_id\` = ${bsLock!._id}`.execute(
                db
              );
              const preempted = await repo.tryAcquire({
                data: { timerId: "bs\\lock'1", ttlMs: 60_000, ownerToken: "tok\\2'b" },
                tx
              });
              expect(preempted?._id).toBe(bsLock?._id);
              expect(preempted?.ownerToken).toBe("tok\\2'b");

              expect(
                await repo.releaseByOwner({ timerId: "bs\\lock'1", ownerToken: "tok\\2'b ", tx })
              ).toBe(0);
              expect(
                await repo.releaseByOwner({ timerId: "bs\\lock'1", ownerToken: "tok\\2'b", tx })
              ).toBe(1);
              expect(await repo.findByTimerId({ timerId: "bs\\lock'1", tx })).toBeNull();

              // NO_BACKSLASH_ESCAPES 下验证原列 timer_id（MEDIUMBLOB）精确后缀字节匹配与尾空格隔离
              await repo.tryAcquire({
                data: { timerId: "a--bs\\sfx!%_'", ttlMs: 60_000, ownerToken: 'tok-bs-sfx' },
                tx
              });
              await repo.tryAcquire({
                data: { timerId: "a--bs\\sfx!%_' ", ttlMs: 60_000, ownerToken: 'tok-bs-sfx-sp' },
                tx
              });
              expect(await repo.deleteByTimerIdSuffix({ suffix: "--bs\\sfx!%_'", tx })).toBe(1);
              expect(await repo.findByTimerId({ timerId: "a--bs\\sfx!%_'", tx })).toBeNull();
              expect(await repo.findByTimerId({ timerId: "a--bs\\sfx!%_' ", tx })).not.toBeNull();
              expect(await repo.deleteByTimerIdSuffix({ suffix: "--bs\\sfx!%_' ", tx })).toBe(1);
              expect(await repo.findByTimerId({ timerId: "a--bs\\sfx!%_' ", tx })).toBeNull();
            } finally {
              await sql`SET SESSION sql_mode = ${originalSqlMode}`.execute(db);
            }
          });
        }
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
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: TimerLockCollectionName,
                row: {
                  _id: new Types.ObjectId(expiredId),
                  timerId: 'concurrent-expired-slot',
                  expiredTime: new Date(Date.now() - 1_500),
                  ownerToken: 'pre-race-stale-owner'
                }
              }
            : {
                table: TimerLockTableName,
                row: {
                  _id: expiredId,
                  timer_id: 'concurrent-expired-slot',
                  expired_time: new Date(Date.now() - 1_500),
                  owner_token: 'pre-race-stale-owner'
                }
              }
        );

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
          'inform--SPACE--teamA ',
          'inform--teamA--other',
          'inform--CUSTOM--team.1+x',
          'inform--CUSTOM--teamX1x',
          'inform--LIKE--team_1%\\end',
          'inform--LIKE--teamX1abc\\end'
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
        expect(await repo.findByTimerId({ timerId: 'inform--SPACE--teamA ' })).not.toBeNull();
        expect(await repo.findByTimerId({ timerId: 'inform--teamA--other' })).not.toBeNull();
        expect(await repo.deleteByTimerIdSuffix({ suffix: '--teamA ' })).toBe(1);
        expect(await repo.findByTimerId({ timerId: 'inform--SPACE--teamA ' })).toBeNull();

        // 正则/SQL LIKE 元字符 . + _ % \ 必须按字面量转义，不得误删相邻模式
        expect(await repo.deleteByTimerIdSuffix({ suffix: '--team.1+x' })).toBe(1);
        expect(await repo.findByTimerId({ timerId: 'inform--CUSTOM--team.1+x' })).toBeNull();
        expect(await repo.findByTimerId({ timerId: 'inform--CUSTOM--teamX1x' })).not.toBeNull();

        expect(await repo.deleteByTimerIdSuffix({ suffix: '--team_1%\\end' })).toBe(1);
        expect(await repo.findByTimerId({ timerId: 'inform--LIKE--team_1%\\end' })).toBeNull();
        expect(
          await repo.findByTimerId({ timerId: 'inform--LIKE--teamX1abc\\end' })
        ).not.toBeNull();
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
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: TimerLockCollectionName,
                row: {
                  _id: new Types.ObjectId(preemptTargetId),
                  timerId: 'tx-rollback-preempt-target',
                  expiredTime: staleExpiry,
                  ownerToken: 'preempt-original-owner'
                }
              }
            : {
                table: TimerLockTableName,
                row: {
                  _id: preemptTargetId,
                  timer_id: 'tx-rollback-preempt-target',
                  expired_time: staleExpiry,
                  owner_token: 'preempt-original-owner'
                }
              }
        );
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
      const lookupExplain = MongoExplainStatsSchema.parse(
        await collection.find({ timerId: 'expired-lock-0' }).explain('executionStats')
      );
      const lookupStages = collectMongoWinningPlanStages(lookupExplain);
      expect(lookupStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(
        lookupStages.some((stage) => isMongoIndexScanStage(stage, 'timerId_1')),
        `Unexpected winningPlan: ${JSON.stringify(lookupExplain.queryPlanner.winningPlan)}`
      ).toBe(true);
      expect(lookupExplain.executionStats.nReturned).toBe(1);
      expect(lookupExplain.executionStats.totalKeysExamined).toBeLessThanOrEqual(1);
      expect(lookupExplain.executionStats.totalDocsExamined).toBeLessThanOrEqual(1);

      // 2. 验证 tryAcquire Step 1 带 $expr 的真实抢占谓词走 timerId_1 索引（IXSCAN，无 COLLSCAN/SORT 且单键单文档）
      const preemptExplain = MongoExplainStatsSchema.parse(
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
      const preemptStages = collectMongoWinningPlanStages(preemptExplain);
      expect(preemptStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(preemptStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(
        preemptStages.some((stage) => isMongoIndexScanStage(stage, 'timerId_1')),
        `Unexpected winningPlan: ${JSON.stringify(preemptExplain.queryPlanner.winningPlan)}`
      ).toBe(true);
      expect(preemptExplain.executionStats.nReturned).toBe(0);
      expect(preemptExplain.executionStats.totalKeysExamined).toBeLessThanOrEqual(1);
      expect(preemptExplain.executionStats.totalDocsExamined).toBeLessThanOrEqual(1);

      // 3. 验证 deleteExpiredBefore 读批走 expiredTime_1 索引排序且无内存 SORT
      const cleanupExplain = MongoExplainStatsSchema.parse(
        await collection
          .find({ expiredTime: { $lte: cutoff } }, { projection: { _id: 1 } })
          .sort({ expiredTime: 1 })
          .limit(DEFAULT_TIMER_LOCK_DELETE_BATCH_LIMIT)
          .explain('executionStats')
      );
      const cleanupStages = collectMongoWinningPlanStages(cleanupExplain);
      expect(cleanupStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(cleanupStages.some((stage) => isMongoIndexScanStage(stage, 'expiredTime_1'))).toBe(
        true
      );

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
});
