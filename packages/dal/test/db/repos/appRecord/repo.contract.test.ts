import { Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbTransactionConflictError,
  DbUniqueConflictError,
  isDbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes, syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  MongoExplainStatsSchema,
  collectMongoWinningPlanStages,
  createContractBackends,
  createMongoTestHarness,
  isMongoIndexScanStage,
  runPhase1AHybridVerification,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { AppRecordRepoToken } from '@fastgpt/dal/db/repos/appRecord/repo';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '../../../../db/mongo/query';
import {
  DEFAULT_RECENT_APP_RECORD_LIMIT,
  MAX_RECENT_APP_RECORD_LIMIT
} from '@fastgpt/dal/db/repos/appRecord/repo.type';
import {
  AppRecordCollectionName,
  appRecordMongoCollection,
  type AppRecordMongoDoc
} from '../../../../db/repos/appRecord/mongo/schema';

describe('AppRecordRepository Phase 1A dialect, schema purity & contract backend guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('fails closed with DbConfigurationError under pure oceanbase dialect without fallbackMongo', () => {
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt'
    });

    const repo = injectRepo(AppRecordRepoToken);
    const id = createEntityId();

    expect(() =>
      repo.upsertUsage({
        data: { tmbId: id, teamId: id, appId: id }
      })
    ).toThrow(/AppRecordRepository/);
    expect(() => repo.findRecentByMember({ tmbId: id })).toThrow(DbConfigurationError);
    expect(() => repo.countByTeamAndAppIds({ teamId: id, appIds: [id] })).toThrow(
      DbConfigurationError
    );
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

        const model = getDbRuntime().bindMongoModel<AppRecordMongoDoc, Model<AppRecordMongoDoc>>(
          appRecordMongoCollection
        );

        await repo.upsertUsage({
          data: {
            tmbId: tmbId.toUpperCase(),
            teamId: teamId1.toUpperCase(),
            appId: appId1.toUpperCase(),
            lastUsedTime: t1
          }
        });

        const firstRaw = await model.collection.findOne({
          tmbId: new Types.ObjectId(tmbId),
          appId: new Types.ObjectId(appId1)
        });
        expect(firstRaw?._id).toBeInstanceOf(Types.ObjectId);
        expect(String(firstRaw?.teamId)).toBe(teamId1);
        expect(firstRaw?.lastUsedTime).toEqual(t1);

        // 幂等 upsert 更新 teamId 与 lastUsedTime，但绝不覆写既有 _id
        await repo.upsertUsage({
          data: {
            tmbId: tmbId.toUpperCase(),
            teamId: teamId2.toUpperCase(),
            appId: appId1.toUpperCase(),
            lastUsedTime: t3
          }
        });
        const secondRaw = await model.collection.findOne({
          tmbId: new Types.ObjectId(tmbId),
          appId: new Types.ObjectId(appId1)
        });
        expect(secondRaw?._id).toEqual(firstRaw?._id);
        expect(String(secondRaw?.teamId)).toBe(teamId2);
        expect(secondRaw?.lastUsedTime).toEqual(t3);

        // 省略 lastUsedTime 时自动填充有效 Date
        await repo.upsertUsage({
          data: {
            tmbId,
            teamId: teamId1,
            appId: appId2
          }
        });
        const otherDefaultRaw = await model.collection.findOne({
          tmbId: new Types.ObjectId(tmbId),
          appId: new Types.ObjectId(appId2)
        });
        expect(otherDefaultRaw?.lastUsedTime).toBeInstanceOf(Date);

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
        expect(recent).toEqual([{ appId: appId1 }, { appId: appId2 }]);
        for (const item of recent) {
          expect(Object.keys(item)).toEqual(['appId']);
        }
        expect(await repo.findRecentByMember({ tmbId: 'invalid-id' })).toEqual([]);
        expect(await repo.findRecentByMember({ tmbId, limit: 0 })).toHaveLength(1);
        expect(await repo.findRecentByMember({ tmbId, limit: -5 })).toHaveLength(1);
        expect(await repo.findRecentByMember({ tmbId, limit: 1.9 })).toHaveLength(1);

        // 超过默认上限(20)与最大上限(100)的裁剪校验
        await ctx.clearAll();
        const bulkMemberId = createEntityId();
        const bulkTeamId = createEntityId();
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

        // countByTeamAndAppIds 与 deleteByTeamAndAppIds 过滤口径一致（团队隔离 + ID 归一化去重）
        expect(await repo.countByTeamAndAppIds({ teamId: 'invalid', appIds: [delApp1] })).toBe(0);
        expect(await repo.countByTeamAndAppIds({ teamId: teamId1, appIds: [] })).toBe(0);
        expect(await repo.countByTeamAndAppIds({ teamId: teamId1, appIds: ['not-an-id'] })).toBe(0);
        expect(
          await repo.countByTeamAndAppIds({
            teamId: teamId1.toUpperCase(),
            appIds: [delApp1.toUpperCase(), delApp1.toLowerCase(), 'invalid-id', delApp2, keepApp]
          })
        ).toBe(3);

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
          (await repo.findRecentByMember({ tmbId: otherMemberId })).map((r) => r.appId)
        ).toEqual([delApp1]);
      });

      it('counts more than 500 unique appIds across Mongo query chunks without dropping tail matches', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const firstAppId = createEntityId();
        const lastAppId = createEntityId();
        const crossChunkAppIds = [
          firstAppId,
          ...Array.from({ length: DEFAULT_MONGO_INSERT_CHUNK_SIZE - 1 }, () => createEntityId()),
          lastAppId
        ];
        expect(crossChunkAppIds).toHaveLength(DEFAULT_MONGO_INSERT_CHUNK_SIZE + 1);

        await repo.upsertUsage({ data: { tmbId, teamId, appId: firstAppId } });
        await repo.upsertUsage({ data: { tmbId, teamId, appId: lastAppId } });

        expect(
          await repo.countByTeamAndAppIds({
            teamId,
            appIds: crossChunkAppIds.slice(0, DEFAULT_MONGO_INSERT_CHUNK_SIZE)
          })
        ).toBe(1);
        expect(await repo.countByTeamAndAppIds({ teamId, appIds: crossChunkAppIds })).toBe(2);
        expect(await repo.deleteByTeamAndAppIds({ teamId, appIds: crossChunkAppIds })).toBe(2);
        expect(await repo.countByTeamAndAppIds({ teamId, appIds: crossChunkAppIds })).toBe(0);
      });

      it('retries ordinary ClientSession E11000 once and maps active-tx E11000 without reusing aborted tx', async () => {
        const model = getDbRuntime().bindMongoModel<AppRecordMongoDoc, Model<AppRecordMongoDoc>>(
          appRecordMongoCollection
        );
        const tmbId = createEntityId();
        const teamId = createEntityId();
        const appId = createEntityId();

        // 1. 无事务并发首次 upsert 同一 (tmbId, appId)：均成功收敛为同一条记录（无 E11000 泄露）
        await Promise.all(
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
        const rawConcurrentRows = await model.collection
          .find({ tmbId: new Types.ObjectId(tmbId), appId: new Types.ObjectId(appId) })
          .toArray();
        expect(rawConcurrentRows).toHaveLength(1);

        // 从真实 Mongo 副本集唯一索引 (tmbId, appId) 捕获原生 E11000 异常对象
        let realCompositeDuplicateError: unknown;
        try {
          await ctx.insertRawRow({
            table: AppRecordCollectionName,
            row: {
              _id: new Types.ObjectId(),
              tmbId: new Types.ObjectId(tmbId),
              teamId: new Types.ObjectId(teamId),
              appId: new Types.ObjectId(appId),
              lastUsedTime: new Date()
            }
          });
        } catch (error) {
          realCompositeDuplicateError = error;
        }
        expect(isDbUniqueConflictError(realCompositeDuplicateError)).toBe(true);

        // 2. 普通非事务 ClientSession（inTransaction === false）：并发首次 upsert 及单次 E11000 重试均透传同一 session 成功
        const concurrentSessions = await Promise.all(
          Array.from({ length: 6 }, () => model.db.startSession())
        );
        const concurrentNonTxAppId = createEntityId();
        try {
          await Promise.all(
            concurrentSessions.map((nativeSession, index) =>
              repo.upsertUsage({
                data: {
                  tmbId,
                  teamId,
                  appId: concurrentNonTxAppId,
                  lastUsedTime: new Date(Date.UTC(2026, 11, 1, 10, 30, index))
                },
                tx: createManagedDbSession({
                  dialect: 'mongo',
                  datasource: 'main',
                  nativeTx: nativeSession
                }).session
              })
            )
          );
          const nonTxRows = await model.collection
            .find({
              tmbId: new Types.ObjectId(tmbId),
              appId: new Types.ObjectId(concurrentNonTxAppId)
            })
            .toArray();
          expect(nonTxRows).toHaveLength(1);
        } finally {
          await Promise.all(concurrentSessions.map((s) => s.endSession().catch(() => undefined)));
        }

        const retrySession = await model.db.startSession();
        const retryTmbId = createEntityId();
        const retryAppId = createEntityId();
        const retryTime = new Date('2026-12-01T11:00:00.000Z');
        const spyOnce = vi
          .spyOn(model.collection, 'updateOne')
          .mockRejectedValueOnce(realCompositeDuplicateError);
        try {
          await repo.upsertUsage({
            data: {
              tmbId: retryTmbId,
              teamId,
              appId: retryAppId,
              lastUsedTime: retryTime
            },
            tx: createManagedDbSession({
              dialect: 'mongo',
              datasource: 'main',
              nativeTx: retrySession
            }).session
          });
          const retriedRaw = await model.collection.findOne({
            tmbId: new Types.ObjectId(retryTmbId),
            appId: new Types.ObjectId(retryAppId)
          });
          expect(retriedRaw?.lastUsedTime).toEqual(retryTime);
          expect(spyOnce).toHaveBeenCalledTimes(2);
          expect(spyOnce.mock.calls[0]?.[2]?.session).toBe(retrySession);
          expect(spyOnce.mock.calls[1]?.[2]?.session).toBe(retrySession);
        } finally {
          spyOnce.mockRestore();
          await retrySession.endSession();
        }

        const spyTwice = vi
          .spyOn(model.collection, 'updateOne')
          .mockRejectedValueOnce(realCompositeDuplicateError)
          .mockRejectedValueOnce(realCompositeDuplicateError);
        try {
          let caught: unknown;
          try {
            await repo.upsertUsage({
              data: { tmbId: createEntityId(), teamId, appId: createEntityId() }
            });
          } catch (error) {
            caught = error;
          }
          expect(caught).toBeInstanceOf(DbTransactionConflictError);
          expect(spyTwice).toHaveBeenCalledTimes(2);
        } finally {
          spyTwice.mockRestore();
        }

        // 3a. 活跃事务内命中复合唯一键 E11000：不复用已中止会话重试（calls=1），直接映射为 DbTransactionConflictError
        const txSpyComposite = vi
          .spyOn(model.collection, 'updateOne')
          .mockRejectedValueOnce(realCompositeDuplicateError);
        let compositeCaught: unknown;
        let compositeCalls = 0;
        try {
          await runInTransaction(
            async (tx) =>
              repo.upsertUsage({
                data: { tmbId: createEntityId(), teamId, appId: createEntityId() },
                tx
              }),
            { maxConflictRetries: 0 }
          );
        } catch (error) {
          compositeCaught = error;
        } finally {
          compositeCalls = txSpyComposite.mock.calls.length;
          txSpyComposite.mockRestore();
        }
        expect(compositeCaught).toBeInstanceOf(DbTransactionConflictError);
        expect(compositeCalls).toBe(1);

        // 3b. 活跃事务内真实触发服务端 _id E11000（直接中止服务端事务）：
        //     绝不复用已中止会话重试（calls=1），直接映射抛 DbUniqueConflictError（绝不抛 251 NoSuchTransaction）
        const seededTmbId = createEntityId();
        const seededAppId = createEntityId();
        await repo.upsertUsage({
          data: {
            tmbId: seededTmbId,
            teamId,
            appId: seededAppId,
            lastUsedTime: new Date('2026-12-01T12:00:00.000Z')
          }
        });
        const seededRaw = await model.collection.findOne({
          tmbId: new Types.ObjectId(seededTmbId),
          appId: new Types.ObjectId(seededAppId)
        });
        expect(seededRaw?._id).toBeInstanceOf(Types.ObjectId);
        const txTmbId = createEntityId();
        const txAppId = createEntityId();
        const txSpy = vi
          .spyOn(model.collection, 'updateOne')
          .mockImplementationOnce(async (_filter, _update, options) => {
            await model.collection.insertOne(
              {
                _id: seededRaw!._id,
                tmbId: new Types.ObjectId(txTmbId),
                teamId: new Types.ObjectId(teamId),
                appId: new Types.ObjectId(txAppId),
                lastUsedTime: new Date()
              },
              { session: options?.session }
            );
            return {
              acknowledged: true,
              matchedCount: 0,
              modifiedCount: 0,
              upsertedCount: 0,
              upsertedId: null
            };
          });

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
          expect(await repo.findRecentByMember({ tmbId: txTmbId })).toEqual([]);
        } finally {
          txSpy.mockRestore();
        }
      });

      it('preserves legacy nullable or missing lastUsedTime while warning-and-skipping corrupted appId in findRecentByMember', async () => {
        const tmbId = createEntityId();
        const teamId = createEntityId();
        const validAppId = createEntityId();
        await repo.upsertUsage({
          data: {
            tmbId,
            teamId,
            appId: validAppId,
            lastUsedTime: new Date('2026-12-01T10:00:00.000Z')
          }
        });

        // 旧版 Schema 的 lastUsedTime 可空/可缺省，数据库侧排序后列表仅投影校验 appId，不丢失历史合法记录
        const legacyNullTimeAppId = createEntityId();
        await ctx.insertRawRow({
          table: AppRecordCollectionName,
          row: {
            _id: new Types.ObjectId(),
            tmbId: new Types.ObjectId(tmbId),
            teamId: new Types.ObjectId(teamId),
            appId: new Types.ObjectId(legacyNullTimeAppId),
            lastUsedTime: null
          }
        });
        const legacyMissingTimeAppId = createEntityId();
        await ctx.insertRawRow({
          table: AppRecordCollectionName,
          row: {
            _id: new Types.ObjectId(),
            tmbId: new Types.ObjectId(tmbId),
            teamId: new Types.ObjectId(teamId),
            appId: new Types.ObjectId(legacyMissingTimeAppId)
          }
        });
        await ctx.insertRawRow({
          table: AppRecordCollectionName,
          row: {
            _id: new Types.ObjectId(),
            tmbId: new Types.ObjectId(tmbId),
            teamId: new Types.ObjectId(teamId),
            appId: 'not-an-object-id',
            lastUsedTime: new Date('2026-12-01T08:00:00.000Z')
          }
        });

        const recent = await repo.findRecentByMember({ tmbId });
        expect(recent[0]).toEqual({ appId: validAppId });
        expect(recent).toHaveLength(3);
        expect(recent.map((row) => row.appId)).toEqual(
          expect.arrayContaining([validAppId, legacyNullTimeAppId, legacyMissingTimeAppId])
        );
      });

      it('commits with ordered afterCommit hooks, reads uncommitted writes inside tx, and rolls back on error', async () => {
        const events: string[] = [];
        const tmbId = createEntityId();
        const teamId = createEntityId();
        const committedAppId = createEntityId();

        await runInTransaction(async (tx) => {
          await repo.upsertUsage({
            data: {
              tmbId,
              teamId,
              appId: committedAppId,
              lastUsedTime: new Date('2026-12-01T10:00:00.000Z')
            },
            tx
          });

          expect(await repo.findRecentByMember({ tmbId, tx, useReadReplica: true })).toEqual([
            { appId: committedAppId }
          ]);

          tx.afterCommit(() => {
            events.push(`first:${tmbId}`);
          });
          tx.afterCommit(() => {
            events.push(`second:${committedAppId}`);
          });
        });

        expect(events).toEqual([`first:${tmbId}`, `second:${committedAppId}`]);
        expect((await repo.findRecentByMember({ tmbId })).map((r) => r.appId)).toEqual([
          committedAppId
        ]);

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
        expect((await repo.findRecentByMember({ tmbId })).map((r) => r.appId)).toEqual([
          committedAppId
        ]);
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
      expect(await repo.findRecentByMember({ tmbId: legacyTmbId })).toEqual([
        { appId: legacyAppId }
      ]);

      // 验证 upsertUsage（含新写旧读 BSON 形态校验）可无损更新含 __v: 0 的存量文档且不覆写 _id
      const updatedTime = new Date('2026-12-01T09:00:00.000Z');
      await repo.upsertUsage({
        data: {
          tmbId: legacyTmbId,
          teamId: legacyTeamId,
          appId: legacyAppId,
          lastUsedTime: updatedTime
        }
      });
      const rawInserted = await collection.findOne({ _id: new Types.ObjectId(legacyId) });
      expect(rawInserted?._id).toEqual(new Types.ObjectId(legacyId));
      expect(rawInserted?.tmbId).toBeInstanceOf(Types.ObjectId);
      expect(rawInserted?.teamId).toBeInstanceOf(Types.ObjectId);
      expect(rawInserted?.appId).toBeInstanceOf(Types.ObjectId);
      expect(rawInserted?.lastUsedTime).toEqual(updatedTime);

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
        _id: 0,
        appId: 1
      });

      const recentExplain = MongoExplainStatsSchema.parse(
        await capturedRecentQuery.clone().explain('executionStats')
      );
      const recentStages = collectMongoWinningPlanStages(recentExplain);
      expect(
        recentStages.some((stage) => stage.stage === 'SORT' || stage.stage === 'COLLSCAN')
      ).toBe(false);
      expect(
        recentStages.some((stage) => isMongoIndexScanStage(stage, 'tmbId_1_lastUsedTime_-1'))
      ).toBe(true);

      // 3b. deleteByMemberAndApp -> IXSCAN on tmbId_1_appId_1
      const deleteOneSpy = vi.spyOn(model, 'deleteOne');
      let capturedDeleteOneQuery: ReturnType<typeof model.deleteOne> | undefined;
      try {
        await repo.deleteByMemberAndApp({ tmbId: targetTmbId, appId: targetAppIds[0]! });
        const firstResult = deleteOneSpy.mock.results[0];
        if (firstResult?.type === 'return') {
          capturedDeleteOneQuery = firstResult.value;
        }
      } finally {
        deleteOneSpy.mockRestore();
      }
      expect(capturedDeleteOneQuery).toBeDefined();
      if (capturedDeleteOneQuery === undefined) {
        throw new Error('Expected model.deleteOne to return a Query');
      }

      const memberAppExplain = MongoExplainStatsSchema.parse(
        await capturedDeleteOneQuery.clone().explain('executionStats')
      );
      const memberAppStages = collectMongoWinningPlanStages(memberAppExplain);
      expect(memberAppStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(memberAppStages.some((stage) => isMongoIndexScanStage(stage, 'tmbId_1_appId_1'))).toBe(
        true
      );

      // 3c. deleteByTeamAndAppIds -> 捕获真实仓储 Query 验证 IXSCAN on teamId_1_appId_1
      const deleteManySpy = vi.spyOn(model, 'deleteMany');
      let capturedDeleteManyQuery: ReturnType<typeof model.deleteMany> | undefined;
      try {
        await repo.deleteByTeamAndAppIds({
          teamId: targetTeamId,
          appIds: targetAppIds
        });
        const firstResult = deleteManySpy.mock.results[0];
        if (firstResult?.type === 'return') {
          capturedDeleteManyQuery = firstResult.value;
        }
      } finally {
        deleteManySpy.mockRestore();
      }
      expect(capturedDeleteManyQuery).toBeDefined();
      if (capturedDeleteManyQuery === undefined) {
        throw new Error('Expected model.deleteMany to return a Query');
      }

      const deleteExplain = MongoExplainStatsSchema.parse(
        await capturedDeleteManyQuery.clone().explain('executionStats')
      );
      const deleteStages = collectMongoWinningPlanStages(deleteExplain);
      expect(deleteStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(deleteStages.some((stage) => isMongoIndexScanStage(stage, 'teamId_1_appId_1'))).toBe(
        true
      );
    } finally {
      await harness.close();
    }
  });

  it('routes to fallbackMongo in OceanBase hybrid mode, runs { dialect: "mongo" } transactions, and rejects OceanBase DbSession', async () => {
    const tmbId = createEntityId();
    const teamId = createEntityId();
    const committedAppId = createEntityId();
    const rolledBackAppId = createEntityId();

    const cachedRepo = await runPhase1AHybridVerification({
      collections: [appRecordMongoCollection],
      verify: async ({
        foreignOceanBaseSession,
        getOceanBaseTxCalls,
        assertRejectsOceanBaseTx
      }) => {
        const repo = injectRepo(AppRecordRepoToken);

        // 1. 混合模式下显式 { dialect: 'mongo' } 事务支持提交与回滚
        await runInTransaction(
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
        expect(getOceanBaseTxCalls()).toBe(0);
        expect(await repo.findRecentByMember({ tmbId })).toEqual([{ appId: committedAppId }]);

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
        expect((await repo.findRecentByMember({ tmbId })).map((r) => r.appId)).toEqual([
          committedAppId
        ]);

        // 2. 向 Mongo 专用仓储传入 OceanBase DbSession 必须 fail-closed 拒绝（含空列表短路路径）
        await assertRejectsOceanBaseTx((obTx) =>
          repo.upsertUsage({
            data: { tmbId, teamId, appId: committedAppId },
            tx: obTx
          })
        );
        await expect(
          repo.findRecentByMember({ tmbId, tx: foreignOceanBaseSession })
        ).rejects.toThrow(/DbSession dialect mismatch/);
        await expect(
          repo.countByTeamAndAppIds({ teamId, appIds: [], tx: foreignOceanBaseSession })
        ).rejects.toThrow(/DbSession dialect mismatch/);
        await expect(
          repo.deleteByMemberAndApp({ tmbId, appId: committedAppId, tx: foreignOceanBaseSession })
        ).rejects.toThrow(/DbSession dialect mismatch/);
        await expect(
          repo.deleteByTeamAndAppIds({ teamId, appIds: [], tx: foreignOceanBaseSession })
        ).rejects.toThrow(/DbSession dialect mismatch/);

        await expect(
          runInTransaction(
            (logSession) =>
              repo.upsertUsage({
                data: { tmbId, teamId, appId: committedAppId },
                tx: logSession
              }),
            { dialect: 'mongo', datasource: 'log' }
          )
        ).rejects.toThrow(/datasource mismatch/i);
        await expect(
          runInTransaction((logSession) => repo.findRecentByMember({ tmbId, tx: logSession }), {
            dialect: 'mongo',
            datasource: 'log'
          })
        ).rejects.toThrow(/datasource mismatch/i);
        await expect(
          runInTransaction(
            (logSession) => repo.countByTeamAndAppIds({ teamId, appIds: [], tx: logSession }),
            { dialect: 'mongo', datasource: 'log' }
          )
        ).rejects.toThrow(/datasource mismatch/i);
        await expect(
          runInTransaction(
            (logSession) =>
              repo.deleteByMemberAndApp({ tmbId, appId: committedAppId, tx: logSession }),
            { dialect: 'mongo', datasource: 'log' }
          )
        ).rejects.toThrow(/datasource mismatch/i);
        await expect(
          runInTransaction(
            (logSession) => repo.deleteByTeamAndAppIds({ teamId, appIds: [], tx: logSession }),
            { dialect: 'mongo', datasource: 'log' }
          )
        ).rejects.toThrow(/datasource mismatch/i);

        return AppRecordRepoToken.resolveFactory('mongo')(getDbRuntime('mongo'));
      }
    });

    // 3. 关闭态 DbRuntime 上已缓存仓储的 upsertUsage 必须 fail-closed（不得绕过 assertRuntimeOpen）
    await expect(
      cachedRepo.upsertUsage({
        data: { tmbId, teamId, appId: committedAppId }
      })
    ).rejects.toThrow(DbConfigurationError);
  });
});
