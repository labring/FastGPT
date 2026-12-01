import fs from 'node:fs';
import path from 'node:path';
import { Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes, syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  MongoExplainStatsSchema,
  collectMongoWinningPlanStages,
  createContractBackends,
  createHybridOceanBaseMongoTestHarness,
  createMongoTestHarness,
  type ContractBackendContext
} from '@fastgpt/dal/db/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { AppRecordRepoToken } from '@fastgpt/dal/db/repos/appRecord/repo';
import {
  DEFAULT_RECENT_APP_RECORD_LIMIT,
  MAX_RECENT_APP_RECORD_LIMIT,
  RequiredPersistedDateSchema
} from '@fastgpt/dal/db/repos/appRecord/repo.type';
import {
  AppRecordCollectionName,
  appRecordMongoCollection,
  type AppRecordMongoDoc
} from '../../../../db/repos/appRecord/mongo/schema';

const createDuplicateKeyMongoError = (keyPattern: Record<string, 1>) =>
  Object.assign(new Error('E11000 duplicate key error collection'), {
    code: 11000,
    keyPattern
  });

describe('AppRecordRepository Phase 1A dialect, schema purity & contract backend guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('keeps repo.type.ts 100% database-driver independent', () => {
    const repoTypePath = path.resolve(
      import.meta.dirname,
      '../../../../db/repos/appRecord/repo.type.ts'
    );
    const source = fs.readFileSync(repoTypePath, 'utf8');

    expect(source).not.toMatch(
      /\b(mongoose|mongodb|bson|kysely|mysql2|ObjectId|ClientSession|FilterQuery)\b/i
    );
    expect(source).not.toMatch(/\$set|\$setOnInsert|\$in/);
  });

  it('validates RequiredPersistedDateSchema strictly without coercing string/null/empty/NaN', () => {
    const validDate = new Date('2026-12-01T10:00:00.000Z');
    expect(RequiredPersistedDateSchema.parse(validDate)).toEqual(validDate);

    for (const invalidValue of [
      null,
      undefined,
      '',
      '   ',
      '2026-12-01T10:00:00.000Z',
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

    const repo = injectRepo(AppRecordRepoToken);
    const id = createEntityId();

    expect(() => repo.findById({ id })).toThrow(DbConfigurationError);
    expect(() => repo.findByMemberAndApp({ tmbId: id, appId: id })).toThrow(/AppRecordRepository/);
    expect(() =>
      repo.upsertUsage({
        data: { tmbId: id, teamId: id, appId: id }
      })
    ).toThrow(DbConfigurationError);
    expect(() => repo.findRecentByMember({ tmbId: id })).toThrow(DbConfigurationError);
    expect(() => repo.deleteByMemberAndApp({ tmbId: id, appId: id })).toThrow(DbConfigurationError);
    expect(() => repo.deleteByTeamAndAppIds({ teamId: id, appIds: [id] })).toThrow(
      DbConfigurationError
    );
  });

  it('registers only mongo backend in Phase 1A even when FASTGPT_TEST_REQUIRED_OCEANBASE=1', () => {
    const backends = createContractBackends({
      mongoCollections: [appRecordMongoCollection],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo']);
  });
});

describe('AppRecordRepository live contract (Phase 1A MongoDB)', () => {
  const backends = createContractBackends({
    mongoCollections: [appRecordMongoCollection]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(AppRecordRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('supports CRUD, 24-hex EntityId normalization, idempotent upsert preserving _id, and bounded recent queries', async () => {
        const tmbId = createEntityId();
        const teamId1 = createEntityId();
        const teamId2 = createEntityId();
        const appId1 = createEntityId();
        const appId2 = createEntityId();
        const t1 = new Date('2026-12-01T08:00:00.000Z');
        const t2 = new Date('2026-12-01T09:00:00.000Z');
        const t3 = new Date('2026-12-01T10:00:00.000Z');

        const first = await repo.upsertUsage({
          data: {
            tmbId: tmbId.toUpperCase(),
            teamId: teamId1.toUpperCase(),
            appId: appId1.toUpperCase(),
            lastUsedTime: t1
          }
        });

        expect(first).toEqual({
          _id: expect.stringMatching(/^[0-9a-f]{24}$/),
          tmbId,
          teamId: teamId1,
          appId: appId1,
          lastUsedTime: t1
        });

        // 幂等 upsert 更新 teamId 与 lastUsedTime，但绝不覆写既有 _id
        const second = await repo.upsertUsage({
          data: {
            tmbId: tmbId.toUpperCase(),
            teamId: teamId2.toUpperCase(),
            appId: appId1.toUpperCase(),
            lastUsedTime: t3
          }
        });
        expect(second).toEqual({
          _id: first._id,
          tmbId,
          teamId: teamId2,
          appId: appId1,
          lastUsedTime: t3
        });

        // 省略 lastUsedTime 时自动填充有效 Date
        const otherDefaultTime = await repo.upsertUsage({
          data: {
            tmbId,
            teamId: teamId1,
            appId: appId2
          }
        });
        expect(otherDefaultTime.lastUsedTime).toBeInstanceOf(Date);

        // findById & findByMemberAndApp 支持大写 hex 归一化与 readReplica
        expect(await repo.findById({ id: first._id.toUpperCase(), useReadReplica: true })).toEqual(
          second
        );
        expect(
          await repo.findByMemberAndApp({
            tmbId: tmbId.toUpperCase(),
            appId: appId1.toUpperCase(),
            useReadReplica: true
          })
        ).toEqual(second);
        expect(await repo.findById({ id: 'invalid-id' })).toBeNull();
        expect(await repo.findById({ id: createEntityId() })).toBeNull();
        expect(await repo.findByMemberAndApp({ tmbId: 'invalid-id', appId: appId1 })).toBeNull();
        expect(await repo.findByMemberAndApp({ tmbId, appId: 'invalid-id' })).toBeNull();

        // 写契约拒绝非法实体 ID 或无效日期
        await expect(
          repo.upsertUsage({
            data: { tmbId: 'invalid-tmb', teamId: teamId1, appId: appId1 }
          })
        ).rejects.toThrow();
        await expect(
          repo.upsertUsage({
            data: { tmbId, teamId: teamId1, appId: appId1, lastUsedTime: new Date(Number.NaN) }
          })
        ).rejects.toThrow();

        // 更新 appId2 为固定时间 t2，验证窄投影及最近使用倒序
        await repo.upsertUsage({
          data: {
            tmbId,
            teamId: teamId1,
            appId: appId2,
            lastUsedTime: t2
          }
        });

        const recent = await repo.findRecentByMember({
          tmbId: tmbId.toUpperCase(),
          useReadReplica: true
        });
        expect(recent).toEqual([
          { _id: first._id, appId: appId1, lastUsedTime: t3 },
          { _id: otherDefaultTime._id, appId: appId2, lastUsedTime: t2 }
        ]);
        for (const item of recent) {
          expect(Object.keys(item).sort()).toEqual(['_id', 'appId', 'lastUsedTime']);
        }
        expect(await repo.findRecentByMember({ tmbId: 'invalid-id' })).toEqual([]);
        expect(await repo.findRecentByMember({ tmbId, limit: 0 })).toHaveLength(1);
        expect(await repo.findRecentByMember({ tmbId, limit: -5 })).toHaveLength(1);
        expect(await repo.findRecentByMember({ tmbId, limit: 1.9 })).toHaveLength(1);

        // 超过默认上限(20)与最大上限(100)的裁剪校验
        await ctx.clearAll();
        const bulkMemberId = createEntityId();
        const bulkTeamId = createEntityId();
        const model = getDbRuntime().bindMongoModel<AppRecordMongoDoc, Model<AppRecordMongoDoc>>(
          appRecordMongoCollection
        );
        const baseMs = Date.UTC(2026, 11, 1, 0, 0, 0);
        await model.insertMany(
          Array.from({ length: MAX_RECENT_APP_RECORD_LIMIT + 5 }, (_, index) => ({
            _id: new Types.ObjectId(),
            tmbId: new Types.ObjectId(bulkMemberId),
            teamId: new Types.ObjectId(bulkTeamId),
            appId: new Types.ObjectId(),
            lastUsedTime: new Date(baseMs + index * 1000)
          }))
        );

        expect(await repo.findRecentByMember({ tmbId: bulkMemberId })).toHaveLength(
          DEFAULT_RECENT_APP_RECORD_LIMIT
        );
        expect(
          await repo.findRecentByMember({
            tmbId: bulkMemberId,
            limit: MAX_RECENT_APP_RECORD_LIMIT + 50
          })
        ).toHaveLength(MAX_RECENT_APP_RECORD_LIMIT);

        // 删除校验：单条 deleteByMemberAndApp 与批量去重 deleteByTeamAndAppIds（隔离其他团队）
        await ctx.clearAll();
        const otherTeamId = createEntityId();
        const otherMemberId = createEntityId();
        const delApp1 = createEntityId();
        const delApp2 = createEntityId();
        const keepApp = createEntityId();

        await repo.upsertUsage({ data: { tmbId, teamId: teamId1, appId: delApp1 } });
        await repo.upsertUsage({ data: { tmbId, teamId: teamId1, appId: delApp2 } });
        await repo.upsertUsage({ data: { tmbId, teamId: teamId1, appId: keepApp } });
        await repo.upsertUsage({
          data: { tmbId: otherMemberId, teamId: otherTeamId, appId: delApp1 }
        });

        expect(await repo.deleteByMemberAndApp({ tmbId: 'invalid', appId: delApp1 })).toBe(0);
        expect(await repo.deleteByMemberAndApp({ tmbId, appId: 'invalid' })).toBe(0);
        expect(await repo.deleteByMemberAndApp({ tmbId, appId: keepApp })).toBe(1);
        expect(await repo.deleteByMemberAndApp({ tmbId, appId: keepApp })).toBe(0);

        expect(await repo.deleteByTeamAndAppIds({ teamId: 'invalid', appIds: [delApp1] })).toBe(0);
        expect(await repo.deleteByTeamAndAppIds({ teamId: teamId1, appIds: [] })).toBe(0);
        expect(
          await repo.deleteByTeamAndAppIds({
            teamId: teamId1,
            appIds: ['not-an-id', 'also-bad']
          })
        ).toBe(0);

        expect(
          await repo.deleteByTeamAndAppIds({
            teamId: teamId1.toUpperCase(),
            appIds: [delApp1.toUpperCase(), delApp1.toLowerCase(), 'invalid-id', delApp2]
          })
        ).toBe(2);

        expect(await repo.findRecentByMember({ tmbId })).toEqual([]);
        expect(
          await repo.findByMemberAndApp({ tmbId: otherMemberId, appId: delApp1 })
        ).not.toBeNull();
      });

      it('handles non-tx concurrent E11000 retry once and fails fast without reusing aborted tx on in-transaction E11000', async () => {
        const model = getDbRuntime().bindMongoModel<AppRecordMongoDoc, Model<AppRecordMongoDoc>>(
          appRecordMongoCollection
        );
        const tmbId = createEntityId();
        const teamId = createEntityId();
        const appId = createEntityId();

        // 1. 无事务并发首次 upsert 同一 (tmbId, appId)：均成功收敛为同一条记录（无 E11000 泄露）
        const concurrentResults = await Promise.all(
          Array.from({ length: 8 }, (_, index) =>
            repo.upsertUsage({
              data: {
                tmbId,
                teamId,
                appId,
                lastUsedTime: new Date(Date.UTC(2026, 11, 1, 10, 0, index))
              }
            })
          )
        );
        const uniqueIds = new Set(concurrentResults.map((row) => row._id));
        expect(uniqueIds.size).toBe(1);

        // 2. 普通非事务会话命中一次 E11000 后自动重试一次成功；若重试仍冲突则抛 DbUniqueConflictError
        const retryTmbId = createEntityId();
        const retryAppId = createEntityId();
        const originalFindOneAndUpdate = model.findOneAndUpdate.bind(model);
        let failFirstOnly = true;
        const spyOnce = vi.spyOn(model, 'findOneAndUpdate').mockImplementation((...args) => {
          if (failFirstOnly) {
            failFirstOnly = false;
            return {
              lean: async () => {
                throw createDuplicateKeyMongoError({ tmbId: 1, appId: 1 });
              }
            } as unknown as ReturnType<typeof model.findOneAndUpdate>;
          }
          return originalFindOneAndUpdate(...args);
        });

        try {
          const retried = await repo.upsertUsage({
            data: {
              tmbId: retryTmbId,
              teamId,
              appId: retryAppId,
              lastUsedTime: new Date('2026-12-01T11:00:00.000Z')
            }
          });
          expect(retried.tmbId).toBe(retryTmbId);
          expect(retried.appId).toBe(retryAppId);
          expect(spyOnce).toHaveBeenCalledTimes(2);
        } finally {
          spyOnce.mockRestore();
        }

        const spyTwice = vi.spyOn(model, 'findOneAndUpdate').mockImplementation(
          () =>
            ({
              lean: async () => {
                throw createDuplicateKeyMongoError({ tmbId: 1, appId: 1 });
              }
            }) as unknown as ReturnType<typeof model.findOneAndUpdate>
        );
        try {
          let caught: unknown;
          try {
            await repo.upsertUsage({
              data: { tmbId: createEntityId(), teamId, appId: createEntityId() }
            });
          } catch (error) {
            caught = error;
          }
          expect(caught).toBeInstanceOf(DbUniqueConflictError);
          if (caught instanceof DbUniqueConflictError) {
            expect(caught.code).toBe('DB_UNIQUE_CONFLICT');
            expect(caught.table).toBe(AppRecordCollectionName);
          }
          expect(spyTwice).toHaveBeenCalledTimes(2);
        } finally {
          spyTwice.mockRestore();
        }

        // 3. 活跃事务内发生真实 E11000（同事务插入冲突 _id 触发服务端中止事务）：
        //    绝不复用已中止会话重试（findOneAndUpdate 仅调用 1 次），直接映射抛 DbUniqueConflictError（非 251 NoSuchTransaction）
        const seeded = await repo.upsertUsage({
          data: {
            tmbId: createEntityId(),
            teamId,
            appId: createEntityId(),
            lastUsedTime: new Date('2026-12-01T12:00:00.000Z')
          }
        });
        const txTmbId = createEntityId();
        const txAppId = createEntityId();
        const txSpy = vi.spyOn(model, 'findOneAndUpdate').mockImplementation(
          (_filter, _update, options) =>
            ({
              lean: async () => {
                await model.collection.insertOne(
                  {
                    _id: new Types.ObjectId(seeded._id),
                    tmbId: new Types.ObjectId(txTmbId),
                    teamId: new Types.ObjectId(teamId),
                    appId: new Types.ObjectId(txAppId),
                    lastUsedTime: new Date()
                  },
                  { session: options?.session }
                );
                return null;
              }
            }) as unknown as ReturnType<typeof model.findOneAndUpdate>
        );

        try {
          let txCaught: unknown;
          try {
            await runInTransaction(async (tx) => {
              await repo.upsertUsage({
                data: { tmbId: txTmbId, teamId, appId: txAppId },
                tx
              });
            });
          } catch (error) {
            txCaught = error;
          }

          expect(txCaught).toBeInstanceOf(DbUniqueConflictError);
          expect(txSpy).toHaveBeenCalledTimes(1);
          expect(await repo.findByMemberAndApp({ tmbId: txTmbId, appId: txAppId })).toBeNull();
        } finally {
          txSpy.mockRestore();
        }
      });

      it('fails fast on corrupted single rows and warns-and-skips corrupted rows in findRecentByMember', async () => {
        const tmbId = createEntityId();
        const teamId = createEntityId();
        const valid = await repo.upsertUsage({
          data: {
            tmbId,
            teamId,
            appId: createEntityId(),
            lastUsedTime: new Date('2026-12-01T10:00:00.000Z')
          }
        });

        const badNullDateId = createEntityId();
        const badNullDateAppId = createEntityId();
        const badEmptyDateId = createEntityId();
        const badIsoDateId = createEntityId();
        const badAppIdRowId = createEntityId();

        await ctx.insertRawRow({
          table: AppRecordCollectionName,
          row: {
            _id: new Types.ObjectId(badNullDateId),
            tmbId: new Types.ObjectId(tmbId),
            teamId: new Types.ObjectId(teamId),
            appId: new Types.ObjectId(badNullDateAppId),
            lastUsedTime: null
          }
        });
        await ctx.insertRawRow({
          table: AppRecordCollectionName,
          row: {
            _id: new Types.ObjectId(badEmptyDateId),
            tmbId: new Types.ObjectId(tmbId),
            teamId: new Types.ObjectId(teamId),
            appId: new Types.ObjectId(),
            lastUsedTime: ''
          }
        });
        await ctx.insertRawRow({
          table: AppRecordCollectionName,
          row: {
            _id: new Types.ObjectId(badIsoDateId),
            tmbId: new Types.ObjectId(tmbId),
            teamId: new Types.ObjectId(teamId),
            appId: new Types.ObjectId(),
            lastUsedTime: '2026-12-01T09:00:00.000Z'
          }
        });
        await ctx.insertRawRow({
          table: AppRecordCollectionName,
          row: {
            _id: new Types.ObjectId(badAppIdRowId),
            tmbId: new Types.ObjectId(tmbId),
            teamId: new Types.ObjectId(teamId),
            appId: 'not-an-object-id',
            lastUsedTime: new Date('2026-12-01T08:00:00.000Z')
          }
        });

        for (const badId of [badNullDateId, badEmptyDateId, badIsoDateId, badAppIdRowId]) {
          await expect(repo.findById({ id: badId })).rejects.toBeInstanceOf(DbRecordCorruptedError);
        }
        await expect(
          repo.findByMemberAndApp({ tmbId, appId: badNullDateAppId })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);

        const recent = await repo.findRecentByMember({ tmbId });
        expect(recent).toEqual([
          {
            _id: valid._id,
            appId: valid.appId,
            lastUsedTime: valid.lastUsedTime
          }
        ]);
      });

      it('commits with ordered afterCommit hooks, reads uncommitted writes inside tx, and rolls back on error', async () => {
        const events: string[] = [];
        const tmbId = createEntityId();
        const teamId = createEntityId();
        const committedAppId = createEntityId();

        const committed = await runInTransaction(async (tx) => {
          const upserted = await repo.upsertUsage({
            data: {
              tmbId,
              teamId,
              appId: committedAppId,
              lastUsedTime: new Date('2026-12-01T10:00:00.000Z')
            },
            tx
          });

          expect(await repo.findById({ id: upserted._id, tx, useReadReplica: true })).toEqual(
            upserted
          );
          expect(
            await repo.findByMemberAndApp({
              tmbId,
              appId: committedAppId,
              tx,
              useReadReplica: true
            })
          ).toEqual(upserted);
          expect(await repo.findRecentByMember({ tmbId, tx, useReadReplica: true })).toEqual([
            {
              _id: upserted._id,
              appId: committedAppId,
              lastUsedTime: upserted.lastUsedTime
            }
          ]);

          tx.afterCommit(() => {
            events.push(`first:${upserted._id}`);
          });
          tx.afterCommit(() => {
            events.push(`second:${upserted.appId}`);
          });
          return upserted;
        });

        expect(events).toEqual([`first:${committed._id}`, `second:${committedAppId}`]);
        expect(await repo.findById({ id: committed._id })).toEqual(committed);

        const abortedHook = vi.fn();
        const rolledBackAppId = createEntityId();
        await expect(
          runInTransaction(async (tx) => {
            await repo.upsertUsage({
              data: { tmbId, teamId, appId: rolledBackAppId },
              tx
            });
            await repo.deleteByMemberAndApp({ tmbId, appId: committedAppId, tx });
            tx.afterCommit(abortedHook);
            throw new Error('simulated appRecord tx failure');
          })
        ).rejects.toThrow('simulated appRecord tx failure');

        expect(abortedHook).not.toHaveBeenCalled();
        expect(await repo.findByMemberAndApp({ tmbId, appId: rolledBackAppId })).toBeNull();
        expect(await repo.findByMemberAndApp({ tmbId, appId: committedAppId })).toEqual(committed);
      });
    });
  }
});

describe('AppRecordRepository MongoDB legacy upgrade indexes, query plans & OceanBase mixed mode', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('upgrades legacy app_records indexes in place without drift, reads legacy __v docs, and hits IXSCAN with zero SORT', async () => {
    const harness = await createMongoTestHarness({ collections: [] });

    try {
      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) {
        return;
      }

      const collection = db.collection(AppRecordCollectionName);
      // 1. 模拟旧版 schema.ts 预置全部 3 条存量索引与存量文档（含 __v: 0）
      await collection.createIndex({ tmbId: 1, lastUsedTime: -1 });
      await collection.createIndex({ tmbId: 1, appId: 1 }, { unique: true });
      await collection.createIndex({ teamId: 1, appId: 1 });

      const legacyId = createEntityId();
      const legacyTmbId = createEntityId();
      const legacyTeamId = createEntityId();
      const legacyAppId = createEntityId();
      const legacyTime = new Date('2026-11-29T08:00:00.000Z');
      await collection.insertOne({
        _id: new Types.ObjectId(legacyId),
        tmbId: new Types.ObjectId(legacyTmbId),
        teamId: new Types.ObjectId(legacyTeamId),
        appId: new Types.ObjectId(legacyAppId),
        lastUsedTime: legacyTime,
        __v: 0
      });

      const beforeIndexes = await collection.indexes();

      // 2. 使用新版 appRecordMongoCollection 执行只增同步与检查：零错误、零漂移、零新建、原索引完全冻结不变
      const syncReport = await syncMongoCollectionIndexes({
        client: harness.client,
        collections: [appRecordMongoCollection]
      });
      expect(syncReport.errors).toEqual([]);
      expect(syncReport.optionDriftWarnings).toEqual([]);
      expect(syncReport.created).toEqual([]);
      expect(syncReport.skippedExisting.map((item) => item.matchedLiveName).sort()).toEqual([
        'teamId_1_appId_1',
        'tmbId_1_appId_1',
        'tmbId_1_lastUsedTime_-1'
      ]);

      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [appRecordMongoCollection]
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);

      const afterIndexes = await collection.indexes();
      expect(afterIndexes).toEqual(beforeIndexes);

      const repo = injectRepo(AppRecordRepoToken);
      expect(await repo.findById({ id: legacyId })).toEqual({
        _id: legacyId,
        tmbId: legacyTmbId,
        teamId: legacyTeamId,
        appId: legacyAppId,
        lastUsedTime: legacyTime
      });

      // 3. 写入多成员/多团队样本，捕获真实 Query 执行 explain('executionStats') 确认全部走索引且零内存 SORT
      const baseMs = Date.UTC(2026, 11, 1, 0, 0, 0);
      const targetTmbId = createEntityId();
      const targetTeamId = createEntityId();
      const targetAppIds: string[] = [];

      const bulkDocs = [];
      for (let i = 0; i < 60; i += 1) {
        const appId = createEntityId();
        if (i < 5) {
          targetAppIds.push(appId);
        }
        bulkDocs.push({
          _id: new Types.ObjectId(),
          tmbId: new Types.ObjectId(i < 25 ? targetTmbId : createEntityId()),
          teamId: new Types.ObjectId(i < 15 ? targetTeamId : createEntityId()),
          appId: new Types.ObjectId(appId),
          lastUsedTime: new Date(baseMs + i * 1000)
        });
      }
      await collection.insertMany(bulkDocs);

      const model = harness.getModel(appRecordMongoCollection);

      // 3a. findRecentByMember -> IXSCAN on tmbId_1_lastUsedTime_-1, zero SORT
      const findSpy = vi.spyOn(model, 'find');
      let capturedRecentQuery: ReturnType<typeof model.find> | undefined;
      try {
        await repo.findRecentByMember({ tmbId: targetTmbId, limit: 10 });
        const firstResult = findSpy.mock.results[0];
        if (firstResult?.type === 'return') {
          capturedRecentQuery = firstResult.value;
        }
      } finally {
        findSpy.mockRestore();
      }
      expect(capturedRecentQuery).toBeDefined();
      if (capturedRecentQuery === undefined) {
        throw new Error('Expected model.find to return a Query');
      }
      expect(capturedRecentQuery.getOptions().sort).toEqual({ lastUsedTime: -1 });
      expect(capturedRecentQuery.projection()).toEqual({
        _id: 1,
        appId: 1,
        lastUsedTime: 1
      });

      const recentExplain = MongoExplainStatsSchema.parse(
        await capturedRecentQuery.clone().explain('executionStats')
      );
      const recentStages = collectMongoWinningPlanStages(recentExplain);
      expect(
        recentStages.some((stage) => stage.stage === 'SORT' || stage.stage === 'COLLSCAN')
      ).toBe(false);
      expect(
        recentStages.some(
          (stage) => stage.stage === 'IXSCAN' && stage.indexName === 'tmbId_1_lastUsedTime_-1'
        )
      ).toBe(true);

      // 3b. findByMemberAndApp -> IXSCAN / EXPRESS_IXSCAN on tmbId_1_appId_1
      const findOneSpy = vi.spyOn(model, 'findOne');
      let capturedMemberAppQuery: ReturnType<typeof model.findOne> | undefined;
      try {
        await repo.findByMemberAndApp({ tmbId: targetTmbId, appId: targetAppIds[0]! });
        const firstResult = findOneSpy.mock.results[0];
        if (firstResult?.type === 'return') {
          capturedMemberAppQuery = firstResult.value;
        }
      } finally {
        findOneSpy.mockRestore();
      }
      expect(capturedMemberAppQuery).toBeDefined();
      if (capturedMemberAppQuery === undefined) {
        throw new Error('Expected model.findOne to return a Query');
      }

      const memberAppExplain = MongoExplainStatsSchema.parse(
        await capturedMemberAppQuery.clone().explain('executionStats')
      );
      const memberAppStages = collectMongoWinningPlanStages(memberAppExplain);
      expect(memberAppStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(
        memberAppStages.some(
          (stage) =>
            (stage.stage === 'IXSCAN' || stage.stage === 'EXPRESS_IXSCAN') &&
            stage.indexName === 'tmbId_1_appId_1'
        )
      ).toBe(true);

      // 3c. deleteByTeamAndAppIds -> IXSCAN on teamId_1_appId_1
      const deleteExplain = MongoExplainStatsSchema.parse(
        await model
          .deleteMany({
            teamId: new Types.ObjectId(targetTeamId),
            appId: { $in: targetAppIds.map((id) => new Types.ObjectId(id)) }
          })
          .explain('executionStats')
      );
      const deleteStages = collectMongoWinningPlanStages(deleteExplain);
      expect(deleteStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(
        deleteStages.some(
          (stage) => stage.stage === 'IXSCAN' && stage.indexName === 'teamId_1_appId_1'
        )
      ).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it('routes to fallbackMongo in OceanBase hybrid mode, runs { dialect: "mongo" } transactions, and rejects OceanBase DbSession', async () => {
    const harness = await createHybridOceanBaseMongoTestHarness({
      collections: [appRecordMongoCollection]
    });

    try {
      const repo = injectRepo(AppRecordRepoToken);
      const tmbId = createEntityId();
      const teamId = createEntityId();
      const committedAppId = createEntityId();
      const rolledBackAppId = createEntityId();

      // 1. 默认主方言事务（oceanbase）在未配置执行器时保持 fail-closed
      await expect(runInTransaction(async () => 'noop')).rejects.toThrow(DbConfigurationError);

      // 2. 混合模式下显式 { dialect: 'mongo' } 事务支持提交与回滚
      const committed = await runInTransaction(
        async (mongoTx) =>
          repo.upsertUsage({
            data: {
              tmbId,
              teamId,
              appId: committedAppId,
              lastUsedTime: new Date('2026-12-01T10:00:00.000Z')
            },
            tx: mongoTx
          }),
        { dialect: 'mongo' }
      );
      expect(await repo.findById({ id: committed._id })).toEqual(committed);

      await expect(
        runInTransaction(
          async (mongoTx) => {
            await repo.upsertUsage({
              data: { tmbId, teamId, appId: rolledBackAppId },
              tx: mongoTx
            });
            throw new Error('simulated hybrid mongo tx failure');
          },
          { dialect: 'mongo' }
        )
      ).rejects.toThrow('simulated hybrid mongo tx failure');
      expect(await repo.findByMemberAndApp({ tmbId, appId: rolledBackAppId })).toBeNull();

      // 3. 向 Mongo 专用仓储传入 OceanBase DbSession 必须 fail-closed 拒绝（含空列表短路路径）
      const { session: obSession } = createManagedDbSession({
        dialect: 'oceanbase',
        datasource: 'main',
        nativeTx: {}
      });
      await expect(repo.findById({ id: committed._id, tx: obSession })).rejects.toThrow(
        /DbSession dialect mismatch/
      );
      await expect(
        repo.findByMemberAndApp({ tmbId, appId: committedAppId, tx: obSession })
      ).rejects.toThrow(/DbSession dialect mismatch/);
      await expect(
        repo.upsertUsage({
          data: { tmbId, teamId, appId: committedAppId },
          tx: obSession
        })
      ).rejects.toThrow(/DbSession dialect mismatch/);
      await expect(repo.findRecentByMember({ tmbId, tx: obSession })).rejects.toThrow(
        /DbSession dialect mismatch/
      );
      await expect(
        repo.deleteByMemberAndApp({ tmbId, appId: committedAppId, tx: obSession })
      ).rejects.toThrow(/DbSession dialect mismatch/);
      await expect(
        repo.deleteByTeamAndAppIds({ teamId, appIds: [], tx: obSession })
      ).rejects.toThrow(/DbSession dialect mismatch/);
    } finally {
      await harness.close();
    }
  });
});
