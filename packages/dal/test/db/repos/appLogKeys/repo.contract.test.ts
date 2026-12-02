import fs from 'node:fs';
import path from 'node:path';
import { Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { AppLogKeysEnum } from '@fastgpt/global/core/app/logs/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbUniqueConflictError,
  isDbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes, syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  MongoExplainStatsSchema,
  collectMongoWinningPlanStages,
  createContractBackends,
  createHybridOceanBaseMongoTestHarness,
  createMongoTestHarness,
  isMongoIndexScanStage,
  type ContractBackendContext
} from '@fastgpt/dal/db/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { AppLogKeysRepoToken } from '@fastgpt/dal/db/repos/appLogKeys/repo';
import {
  AppLogKeysCollectionName,
  appLogKeysMongoCollection,
  type AppLogKeysMongoDoc
} from '../../../../db/repos/appLogKeys/mongo/schema';

describe('AppLogKeysRepository Phase 1A dialect, schema purity & contract backend guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('keeps repo.type.ts 100% database-driver independent', () => {
    const repoTypePath = path.resolve(
      import.meta.dirname,
      '../../../../db/repos/appLogKeys/repo.type.ts'
    );
    const source = fs.readFileSync(repoTypePath, 'utf8');

    expect(source).not.toMatch(
      /\b(mongoose|mongodb|bson|kysely|mysql2|ObjectId|ClientSession|FilterQuery)\b/i
    );
    expect(source).not.toMatch(/\$set|\$setOnInsert|\$in/);
  });

  it('fails closed with DbConfigurationError under pure oceanbase dialect without fallbackMongo', () => {
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt'
    });

    const repo = injectRepo(AppLogKeysRepoToken);
    const id = createEntityId();

    expect(() => repo.findByTeamAndApp({ teamId: id, appId: id })).toThrow(DbConfigurationError);
    expect(() => repo.findByTeamAndApp({ teamId: id, appId: id })).toThrow(/AppLogKeysRepository/);
    expect(() =>
      repo.upsert({
        data: {
          teamId: id,
          appId: id,
          logKeys: [{ key: AppLogKeysEnum.SOURCE, enable: true }]
        }
      })
    ).toThrow(DbConfigurationError);
    expect(() => repo.deleteByAppId({ appId: id })).toThrow(DbConfigurationError);
  });

  it('registers only mongo backend in Phase 1A even when FASTGPT_TEST_REQUIRED_OCEANBASE=1', () => {
    const backends = createContractBackends({
      mongoCollections: [appLogKeysMongoCollection],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo']);
  });
});

describe('AppLogKeysRepository live contract (Phase 1A MongoDB)', () => {
  const backends = createContractBackends({
    mongoCollections: [appLogKeysMongoCollection]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(AppLogKeysRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('supports CRUD, 24-hex EntityId normalization, idempotent upsert preserving _id, tenant isolation & invalid ID boundaries', async () => {
        const teamId1 = createEntityId();
        const teamId2 = createEntityId();
        const appId1 = createEntityId();
        const appId2 = createEntityId();

        const model = getDbRuntime().bindMongoModel<AppLogKeysMongoDoc, Model<AppLogKeysMongoDoc>>(
          appLogKeysMongoCollection
        );

        expect(await repo.findByTeamAndApp({ teamId: teamId1, appId: appId1 })).toBeNull();
        expect(await repo.findByTeamAndApp({ teamId: 'invalid-team', appId: appId1 })).toBeNull();
        expect(await repo.findByTeamAndApp({ teamId: teamId1, appId: 'invalid-app' })).toBeNull();
        expect(await repo.deleteByAppId({ appId: 'invalid-app' })).toBe(0);

        await repo.upsert({
          data: {
            teamId: teamId1.toUpperCase(),
            appId: appId1.toUpperCase(),
            logKeys: [
              { key: AppLogKeysEnum.USER, enable: true },
              { key: AppLogKeysEnum.TITLE, enable: false }
            ]
          }
        });

        const firstRaw = await model.collection.findOne({
          teamId: new Types.ObjectId(teamId1),
          appId: new Types.ObjectId(appId1)
        });
        expect(firstRaw?._id).toBeInstanceOf(Types.ObjectId);
        expect(firstRaw?.teamId).toBeInstanceOf(Types.ObjectId);
        expect(firstRaw?.appId).toBeInstanceOf(Types.ObjectId);
        expect(firstRaw?.logKeys).toEqual([
          { key: AppLogKeysEnum.USER, enable: true },
          { key: AppLogKeysEnum.TITLE, enable: false }
        ]);

        // 幂等 upsert 更新 logKeys，但绝不覆写既有 _id
        await repo.upsert({
          data: {
            teamId: teamId1,
            appId: appId1,
            logKeys: [{ key: AppLogKeysEnum.SOURCE, enable: true }]
          }
        });

        const secondRaw = await model.collection.findOne({
          teamId: new Types.ObjectId(teamId1),
          appId: new Types.ObjectId(appId1)
        });
        expect(secondRaw?._id).toEqual(firstRaw?._id);
        expect(secondRaw?.logKeys).toEqual([{ key: AppLogKeysEnum.SOURCE, enable: true }]);

        // 读接口返回归一化小写 EntityId 且支持 useReadReplica
        const found = await repo.findByTeamAndApp({
          teamId: teamId1.toUpperCase(),
          appId: appId1.toUpperCase(),
          useReadReplica: true
        });
        expect(found).toEqual({
          teamId: teamId1,
          appId: appId1,
          logKeys: [{ key: AppLogKeysEnum.SOURCE, enable: true }]
        });

        // 写契约拒绝非法实体 ID 或未知 key
        await expect(
          repo.upsert({
            data: { teamId: 'invalid-team', appId: appId1, logKeys: [] }
          })
        ).rejects.toThrow();
        await expect(
          repo.upsert({
            data: { teamId: teamId1, appId: 'invalid-app', logKeys: [] }
          })
        ).rejects.toThrow();
        await expect(
          repo.upsert({
            data: {
              teamId: teamId1,
              appId: appId1,
              logKeys: [{ key: 'unknownLegacyKey' as AppLogKeysEnum, enable: true }]
            }
          })
        ).rejects.toThrow();

        // 跨团队、跨应用按 appId 清理（覆盖同 (teamId, appId) 重复行及 root 跨团队配置），不误删其他应用配置
        await repo.upsert({
          data: {
            teamId: teamId2,
            appId: appId1,
            logKeys: [{ key: AppLogKeysEnum.USER, enable: false }]
          }
        });
        await repo.upsert({
          data: {
            teamId: teamId1,
            appId: appId2,
            logKeys: [{ key: AppLogKeysEnum.REGION, enable: true }]
          }
        });
        await ctx.insertRawRow({
          table: AppLogKeysCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(teamId1),
            appId: new Types.ObjectId(appId1),
            logKeys: [{ key: AppLogKeysEnum.FEEDBACK, enable: true }]
          }
        });

        expect(
          await repo.deleteByAppId({
            appId: appId1.toUpperCase()
          })
        ).toBe(3);
        expect(await repo.deleteByAppId({ appId: appId1 })).toBe(0);
        expect(await repo.findByTeamAndApp({ teamId: teamId1, appId: appId1 })).toBeNull();
        expect(await repo.findByTeamAndApp({ teamId: teamId2, appId: appId1 })).toBeNull();
        expect(await repo.findByTeamAndApp({ teamId: teamId1, appId: appId2 })).toEqual({
          teamId: teamId1,
          appId: appId2,
          logKeys: [{ key: AppLogKeysEnum.REGION, enable: true }]
        });
      });

      it('maps _id unique conflict (non-tx and active-tx) to DbUniqueConflictError without reusing aborted tx', async () => {
        const model = getDbRuntime().bindMongoModel<AppLogKeysMongoDoc, Model<AppLogKeysMongoDoc>>(
          appLogKeysMongoCollection
        );
        const teamId = createEntityId();
        const appId = createEntityId();

        await repo.upsert({
          data: {
            teamId,
            appId,
            logKeys: [{ key: AppLogKeysEnum.USER, enable: true }]
          }
        });
        const seededRaw = await model.collection.findOne({
          teamId: new Types.ObjectId(teamId),
          appId: new Types.ObjectId(appId)
        });
        expect(seededRaw?._id).toBeInstanceOf(Types.ObjectId);

        let realIdDuplicateError: unknown;
        try {
          await ctx.insertRawRow({
            table: AppLogKeysCollectionName,
            row: {
              _id: seededRaw!._id,
              teamId: new Types.ObjectId(teamId),
              appId: new Types.ObjectId(appId),
              logKeys: []
            }
          });
        } catch (error) {
          realIdDuplicateError = error;
        }
        expect(isDbUniqueConflictError(realIdDuplicateError)).toBe(true);

        // 1. 非事务路径命中 E11000 -> 映射为 DbUniqueConflictError
        const nonTxSpy = vi
          .spyOn(model.collection, 'updateOne')
          .mockRejectedValueOnce(realIdDuplicateError);
        try {
          await expect(
            repo.upsert({
              data: { teamId: createEntityId(), appId: createEntityId(), logKeys: [] }
            })
          ).rejects.toBeInstanceOf(DbUniqueConflictError);
          expect(nonTxSpy).toHaveBeenCalledTimes(1);
        } finally {
          nonTxSpy.mockRestore();
        }

        // 2. 活跃事务内真实触发服务端 _id E11000（直接中止服务端事务）：
        //    绝不复用已中止会话重试（calls=1），直接映射抛 DbUniqueConflictError（绝不抛 251 NoSuchTransaction）
        const txTeamId = createEntityId();
        const txAppId = createEntityId();
        const txSpy = vi
          .spyOn(model.collection, 'updateOne')
          .mockImplementationOnce(async (_filter, _update, options) => {
            await model.collection.insertOne(
              {
                _id: seededRaw!._id,
                teamId: new Types.ObjectId(txTeamId),
                appId: new Types.ObjectId(txAppId),
                logKeys: []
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
              await repo.upsert({
                data: {
                  teamId: txTeamId,
                  appId: txAppId,
                  logKeys: [{ key: AppLogKeysEnum.TITLE, enable: true }]
                },
                tx
              });
            });
          } catch (error) {
            txCaught = error;
          }

          expect(txCaught).toBeInstanceOf(DbUniqueConflictError);
          expect(txSpy).toHaveBeenCalledTimes(1);
          expect(await repo.findByTeamAndApp({ teamId: txTeamId, appId: txAppId })).toBeNull();
        } finally {
          txSpy.mockRestore();
        }
      });

      it('preserves legacy logKeys entries (unknown keys, non-boolean enable, null/missing logKeys) while failing fast on structural corruption', async () => {
        const teamId = createEntityId();

        // 1. 历史未知 key 与非布尔 enable 元素不触发 DbRecordCorruptedError，交给业务层 normalizeAppLogKeys 处理
        const appWithLegacyItems = createEntityId();
        await ctx.insertRawRow({
          table: AppLogKeysCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(teamId),
            appId: new Types.ObjectId(appWithLegacyItems),
            logKeys: [
              { key: 'legacyRemovedKey', enable: true },
              { key: AppLogKeysEnum.USER, enable: 'true' },
              'corrupted-element'
            ],
            __v: 0
          }
        });
        expect(await repo.findByTeamAndApp({ teamId, appId: appWithLegacyItems })).toEqual({
          teamId,
          appId: appWithLegacyItems,
          logKeys: [
            { key: 'legacyRemovedKey', enable: true },
            { key: AppLogKeysEnum.USER, enable: 'true' },
            'corrupted-element'
          ]
        });

        // 2. 缺失或 null 的 logKeys 归一为 []
        const appWithNull = createEntityId();
        await ctx.insertRawRow({
          table: AppLogKeysCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(teamId),
            appId: new Types.ObjectId(appWithNull),
            logKeys: null
          }
        });
        expect(await repo.findByTeamAndApp({ teamId, appId: appWithNull })).toEqual({
          teamId,
          appId: appWithNull,
          logKeys: []
        });

        const appWithMissing = createEntityId();
        await ctx.insertRawRow({
          table: AppLogKeysCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(teamId),
            appId: new Types.ObjectId(appWithMissing)
          }
        });
        expect(await repo.findByTeamAndApp({ teamId, appId: appWithMissing })).toEqual({
          teamId,
          appId: appWithMissing,
          logKeys: []
        });

        // 3. 非数组结构损坏的 logKeys 在单条读取边界 fail-fast
        const appWithBadType = createEntityId();
        await ctx.insertRawRow({
          table: AppLogKeysCollectionName,
          row: {
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(teamId),
            appId: new Types.ObjectId(appWithBadType),
            logKeys: 'not-an-array'
          }
        });
        await expect(repo.findByTeamAndApp({ teamId, appId: appWithBadType })).rejects.toThrow(
          /Corrupted database record/
        );
      });

      it('commits with ordered afterCommit hooks, reads uncommitted writes inside tx, supports ordinary ClientSession, and rolls back on error', async () => {
        const model = getDbRuntime().bindMongoModel<AppLogKeysMongoDoc, Model<AppLogKeysMongoDoc>>(
          appLogKeysMongoCollection
        );
        const events: string[] = [];
        const teamId = createEntityId();
        const committedAppId = createEntityId();

        // 普通非事务 ClientSession（inTransaction === false）透传写入与查询
        const plainSession = await model.db.startSession();
        try {
          await repo.upsert({
            data: {
              teamId,
              appId: committedAppId,
              logKeys: [{ key: AppLogKeysEnum.SOURCE, enable: false }]
            },
            tx: createManagedDbSession({
              dialect: 'mongo',
              datasource: 'main',
              nativeTx: plainSession
            }).session
          });
          expect(
            await repo.findByTeamAndApp({
              teamId,
              appId: committedAppId,
              tx: createManagedDbSession({
                dialect: 'mongo',
                datasource: 'main',
                nativeTx: plainSession
              }).session
            })
          ).toEqual({
            teamId,
            appId: committedAppId,
            logKeys: [{ key: AppLogKeysEnum.SOURCE, enable: false }]
          });
        } finally {
          await plainSession.endSession();
        }

        // 活跃事务提交与 afterCommit 顺序执行
        await runInTransaction(async (tx) => {
          await repo.upsert({
            data: {
              teamId,
              appId: committedAppId,
              logKeys: [{ key: AppLogKeysEnum.USER, enable: true }]
            },
            tx
          });

          expect(
            await repo.findByTeamAndApp({ teamId, appId: committedAppId, tx, useReadReplica: true })
          ).toEqual({
            teamId,
            appId: committedAppId,
            logKeys: [{ key: AppLogKeysEnum.USER, enable: true }]
          });

          tx.afterCommit(() => {
            events.push(`first:${teamId}`);
          });
          tx.afterCommit(() => {
            events.push(`second:${committedAppId}`);
          });
        });

        expect(events).toEqual([`first:${teamId}`, `second:${committedAppId}`]);
        expect(await repo.findByTeamAndApp({ teamId, appId: committedAppId })).toEqual({
          teamId,
          appId: committedAppId,
          logKeys: [{ key: AppLogKeysEnum.USER, enable: true }]
        });

        // 活跃事务异常回滚（不覆盖既有记录、不触发 afterCommit）
        const abortedHook = vi.fn();
        const rolledBackAppId = createEntityId();
        await expect(
          runInTransaction(async (tx) => {
            await repo.upsert({
              data: {
                teamId,
                appId: rolledBackAppId,
                logKeys: [{ key: AppLogKeysEnum.TITLE, enable: true }]
              },
              tx
            });
            await repo.deleteByAppId({ appId: committedAppId, tx });
            tx.afterCommit(abortedHook);
            throw new Error('simulated appLogKeys tx failure');
          })
        ).rejects.toThrow('simulated appLogKeys tx failure');

        expect(abortedHook).not.toHaveBeenCalled();
        expect(await repo.findByTeamAndApp({ teamId, appId: committedAppId })).toEqual({
          teamId,
          appId: committedAppId,
          logKeys: [{ key: AppLogKeysEnum.USER, enable: true }]
        });
        expect(await repo.findByTeamAndApp({ teamId, appId: rolledBackAppId })).toBeNull();
      });
    });
  }
});

describe('AppLogKeysRepository MongoDB legacy upgrade indexes, query plans & OceanBase mixed mode', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('upgrades legacy app_log_keys index in place without drift (non-unique), reads legacy __v docs, and hits IXSCAN', async () => {
    const harness = await createMongoTestHarness({ collections: [] });

    try {
      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) {
        return;
      }

      const collection = db.collection(AppLogKeysCollectionName);
      // 1. 模拟旧版 logkeysSchema.ts 预置存量非唯一索引与存量文档（含 __v: 0 与历史未知 key）
      await collection.createIndex({ teamId: 1, appId: 1 });

      const legacyId = createEntityId();
      const legacyTeamId = createEntityId();
      const legacyAppId = createEntityId();
      await collection.insertOne({
        _id: new Types.ObjectId(legacyId),
        teamId: new Types.ObjectId(legacyTeamId),
        appId: new Types.ObjectId(legacyAppId),
        logKeys: [{ key: 'legacyKey', enable: true }],
        __v: 0
      });

      const beforeIndexes = await collection.indexes();

      // 2. 执行只增同步与检查：原样保留存量非唯一索引 teamId_1_appId_1，并增量创建托管索引 fg_app_log_keys_app_id
      const syncReport = await syncMongoCollectionIndexes({
        client: harness.client,
        collections: [appLogKeysMongoCollection]
      });
      expect(syncReport.errors).toEqual([]);
      expect(syncReport.optionDriftWarnings).toEqual([]);
      expect(syncReport.created).toEqual([
        { collection: AppLogKeysCollectionName, indexName: 'fg_app_log_keys_app_id' }
      ]);
      expect(syncReport.skippedExisting.map((item) => item.matchedLiveName)).toEqual([
        'teamId_1_appId_1'
      ]);

      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [appLogKeysMongoCollection]
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);

      const afterIndexes = await collection.indexes();
      expect(afterIndexes.length).toBe(beforeIndexes.length + 1);
      const teamAppIndex = afterIndexes.find((index) => index.name === 'teamId_1_appId_1');
      expect(teamAppIndex?.unique).toBeUndefined();
      const appIdIndex = afterIndexes.find((index) => index.name === 'fg_app_log_keys_app_id');
      expect(appIdIndex?.key).toEqual({ appId: 1 });

      const repo = injectRepo(AppLogKeysRepoToken);
      expect(await repo.findByTeamAndApp({ teamId: legacyTeamId, appId: legacyAppId })).toEqual({
        teamId: legacyTeamId,
        appId: legacyAppId,
        logKeys: [{ key: 'legacyKey', enable: true }]
      });

      // 验证 upsert 无损更新含 __v: 0 的存量文档且不覆写 _id
      await repo.upsert({
        data: {
          teamId: legacyTeamId,
          appId: legacyAppId,
          logKeys: [{ key: AppLogKeysEnum.USER, enable: false }]
        }
      });
      const updatedRaw = await collection.findOne({ _id: new Types.ObjectId(legacyId) });
      expect(updatedRaw?._id).toEqual(new Types.ObjectId(legacyId));
      expect(updatedRaw?.teamId).toBeInstanceOf(Types.ObjectId);
      expect(updatedRaw?.appId).toBeInstanceOf(Types.ObjectId);
      expect(updatedRaw?.logKeys).toEqual([{ key: AppLogKeysEnum.USER, enable: false }]);

      // 3. 写入多组数据并捕获真实仓储 Query 验证 explain('executionStats') 命中 teamId_1_appId_1
      const targetTeamId = createEntityId();
      const targetAppId = createEntityId();
      const bulkDocs = Array.from({ length: 40 }, (_, index) => ({
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(index === 0 ? targetTeamId : createEntityId()),
        appId: new Types.ObjectId(index === 0 ? targetAppId : createEntityId()),
        logKeys: [{ key: AppLogKeysEnum.SOURCE, enable: true }]
      }));
      await collection.insertMany(bulkDocs);

      const model = harness.getModel(appLogKeysMongoCollection);

      // 3a. findByTeamAndApp -> IXSCAN on teamId_1_appId_1 + 显式投影
      const findOneSpy = vi.spyOn(model, 'findOne');
      let capturedFindOneQuery: ReturnType<typeof model.findOne> | undefined;
      try {
        await repo.findByTeamAndApp({ teamId: targetTeamId, appId: targetAppId });
        const firstResult = findOneSpy.mock.results[0];
        if (firstResult?.type === 'return') {
          capturedFindOneQuery = firstResult.value;
        }
      } finally {
        findOneSpy.mockRestore();
      }
      expect(capturedFindOneQuery).toBeDefined();
      if (capturedFindOneQuery === undefined) {
        throw new Error('Expected model.findOne to return a Query');
      }
      expect(capturedFindOneQuery.projection()).toEqual({
        _id: 0,
        teamId: 1,
        appId: 1,
        logKeys: 1
      });

      const findExplain = MongoExplainStatsSchema.parse(
        await capturedFindOneQuery.clone().explain('executionStats')
      );
      const findStages = collectMongoWinningPlanStages(findExplain);
      expect(findStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(findStages.some((stage) => isMongoIndexScanStage(stage, 'teamId_1_appId_1'))).toBe(
        true
      );

      // 3b. deleteByAppId 命中托管索引 fg_app_log_keys_app_id（零 COLLSCAN）并跨团队清理同 appId 文档
      const deleteExplain = MongoExplainStatsSchema.parse(
        await collection
          .find({ appId: new Types.ObjectId(targetAppId) }, { projection: { _id: 1 } })
          .explain('executionStats')
      );
      const deleteStages = collectMongoWinningPlanStages(deleteExplain);
      expect(deleteStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(
        deleteStages.some((stage) => isMongoIndexScanStage(stage, 'fg_app_log_keys_app_id'))
      ).toBe(true);

      const crossTeamId = createEntityId();
      await collection.insertOne({
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(crossTeamId),
        appId: new Types.ObjectId(targetAppId),
        logKeys: [{ key: AppLogKeysEnum.TITLE, enable: true }],
        __v: 0
      });
      expect(await repo.deleteByAppId({ appId: targetAppId })).toBe(2);
      expect(await repo.findByTeamAndApp({ teamId: targetTeamId, appId: targetAppId })).toBeNull();
      expect(await repo.findByTeamAndApp({ teamId: crossTeamId, appId: targetAppId })).toBeNull();
      expect(
        await repo.findByTeamAndApp({ teamId: legacyTeamId, appId: legacyAppId })
      ).not.toBeNull();
      expect(await collection.indexes()).toEqual(afterIndexes);
    } finally {
      await harness.close();
    }
  });

  it('routes to fallbackMongo in OceanBase hybrid mode, runs { dialect: "mongo" } transactions, and rejects OceanBase DbSession', async () => {
    const harness = await createHybridOceanBaseMongoTestHarness({
      collections: [appLogKeysMongoCollection]
    });

    try {
      const repo = injectRepo(AppLogKeysRepoToken);
      const teamId = createEntityId();
      const committedAppId = createEntityId();
      const rolledBackAppId = createEntityId();

      // 1. 默认主方言事务（oceanbase）在未配置执行器时保持 fail-closed
      await expect(runInTransaction(async () => 'noop')).rejects.toThrow(DbConfigurationError);

      // 2. 混合模式下显式 { dialect: 'mongo' } 事务支持提交与回滚
      await runInTransaction(
        async (mongoTx) =>
          repo.upsert({
            data: {
              teamId,
              appId: committedAppId,
              logKeys: [{ key: AppLogKeysEnum.USER, enable: true }]
            },
            tx: mongoTx
          }),
        { dialect: 'mongo' }
      );
      expect(await repo.findByTeamAndApp({ teamId, appId: committedAppId })).toEqual({
        teamId,
        appId: committedAppId,
        logKeys: [{ key: AppLogKeysEnum.USER, enable: true }]
      });

      await expect(
        runInTransaction(
          async (mongoTx) => {
            await repo.upsert({
              data: {
                teamId,
                appId: rolledBackAppId,
                logKeys: [{ key: AppLogKeysEnum.TITLE, enable: false }]
              },
              tx: mongoTx
            });
            throw new Error('simulated hybrid mongo tx failure');
          },
          { dialect: 'mongo' }
        )
      ).rejects.toThrow('simulated hybrid mongo tx failure');
      expect(await repo.findByTeamAndApp({ teamId, appId: rolledBackAppId })).toBeNull();

      // 3. 向 Mongo 专用仓储传入 OceanBase DbSession 或 log 数据源 DbSession 必须 fail-closed 拒绝（含非法 ID 短路路径）
      const { session: obSession } = createManagedDbSession({
        dialect: 'oceanbase',
        datasource: 'main',
        nativeTx: {}
      });
      await expect(
        repo.findByTeamAndApp({ teamId: 'invalid', appId: committedAppId, tx: obSession })
      ).rejects.toThrow(/DbSession dialect mismatch/);
      await expect(
        repo.upsert({
          data: { teamId, appId: committedAppId, logKeys: [] },
          tx: obSession
        })
      ).rejects.toThrow(/DbSession dialect mismatch/);
      await expect(repo.deleteByAppId({ appId: 'invalid', tx: obSession })).rejects.toThrow(
        /DbSession dialect mismatch/
      );

      const { session: logSession } = createManagedDbSession({
        dialect: 'mongo',
        datasource: 'log',
        nativeTx: {}
      });
      await expect(
        repo.findByTeamAndApp({ teamId: 'invalid', appId: committedAppId, tx: logSession })
      ).rejects.toThrow(/datasource mismatch/i);
      await expect(
        repo.upsert({
          data: { teamId, appId: committedAppId, logKeys: [] },
          tx: logSession
        })
      ).rejects.toThrow(/datasource mismatch/i);
      await expect(repo.deleteByAppId({ appId: 'invalid', tx: logSession })).rejects.toThrow(
        /datasource mismatch/i
      );
    } finally {
      await harness.close();
    }
  });
});
