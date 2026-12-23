import { sql, type CompiledQuery } from 'kysely';
import { Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { AppLogKeysEnum } from '@fastgpt/global/core/app/logs/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError,
  isDbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { getOceanBaseExecutor } from '@fastgpt/dal/db/oceanbase/base';
import { coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  MongoExplainStatsSchema,
  assertLegacyMongoIndexUpgradeInPlace,
  collectMongoWinningPlanStages,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  createOceanBaseExplainCapture,
  isMongoIndexScanStage,
  withOceanBaseQueryInterceptor,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { AppLogKeysRepoToken } from '@fastgpt/dal/db/repos/appLogKeys/repo';
import {
  AppLogKeysCollectionName,
  appLogKeysMongoCollection,
  type AppLogKeysMongoDoc
} from '../../../../db/repos/appLogKeys/mongo/schema';
import {
  APP_LOG_KEYS_OCEANBASE_DDL,
  AppLogKeysTableName
} from '../../../../db/repos/appLogKeys/oceanbase/table';

describe('AppLogKeysRepository OceanBase DDL & L0 SQL behavior', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('declares native OceanBase utf8mb4_bin DDL with unique (team_id, app_id) and registers dual backends', () => {
    expect(APP_LOG_KEYS_OCEANBASE_DDL).toContain('CREATE TABLE IF NOT EXISTS `app_log_keys`');
    expect(APP_LOG_KEYS_OCEANBASE_DDL).toContain(
      'UNIQUE KEY `fg_app_log_keys_team_app` (`team_id`, `app_id`)'
    );
    expect(APP_LOG_KEYS_OCEANBASE_DDL).toContain('KEY `fg_app_log_keys_app_id` (`app_id`)');
    expect(APP_LOG_KEYS_OCEANBASE_DDL).toContain('DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;');

    const backends = createContractBackends({
      mongoCollections: [appLogKeysMongoCollection],
      oceanBaseTables: [AppLogKeysTableName],
      oceanBaseDdls: coreOceanBaseDdls,
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });
    expect(backends.map((entry) => entry.name)).toEqual(['mongo', 'oceanbase']);
  });

  it('compiles OceanBase Kysely queries, normalizes mixed-case IDs & nulls, and isolates corrupted rows', async () => {
    const teamId = createEntityId();
    const appId = createEntityId();
    const badTeamId = createEntityId();

    const { db, queries } = createMockOceanBaseKysely((q) => {
      if (q.sql.startsWith('insert into')) {
        return { rows: [], numAffectedRows: 1n };
      }
      if (q.sql.startsWith('select')) {
        if (q.parameters[0] === badTeamId) {
          return {
            rows: [{ team_id: badTeamId, app_id: appId, log_keys: 'not-an-array' }]
          };
        }
        return {
          rows: [{ team_id: teamId, app_id: appId, log_keys: null }]
        };
      }
      if (q.sql.startsWith('delete from')) {
        return { rows: [], numAffectedRows: 2n };
      }
      return { rows: [] };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const repo = injectRepo(AppLogKeysRepoToken);
    await repo.upsert({
      data: {
        teamId: teamId.toUpperCase(),
        appId: appId.toUpperCase(),
        logKeys: [{ key: AppLogKeysEnum.SOURCE, enable: true }]
      }
    });
    expect(queries[0].sql).toContain('on duplicate key update');

    expect(
      await repo.findByTeamAndApp({
        teamId: teamId.toUpperCase(),
        appId: appId.toUpperCase()
      })
    ).toEqual({
      teamId,
      appId,
      logKeys: []
    });
    expect(await repo.findByTeamAndApp({ teamId: 'invalid', appId })).toBeNull();
    await expect(repo.findByTeamAndApp({ teamId: badTeamId, appId })).rejects.toBeInstanceOf(
      DbRecordCorruptedError
    );
    expect(await repo.deleteByAppId({ appId: appId.toUpperCase() })).toBe(2);
    expect(queries.find((q) => q.sql.startsWith('delete from'))?.sql.toLowerCase()).toContain(
      'limit ?'
    );
    expect(queries.find((q) => q.sql.startsWith('delete from'))?.parameters.at(-1)).toBe(500);
    expect(await repo.deleteByAppId({ appId: 'invalid' })).toBe(0);
  });
});

describe('AppLogKeysRepository dual-engine live contract (MongoDB + OceanBase/SeekDB)', () => {
  const backends = createContractBackends({
    mongoCollections: [appLogKeysMongoCollection],
    oceanBaseTables: [AppLogKeysTableName],
    oceanBaseDdls: [APP_LOG_KEYS_OCEANBASE_DDL]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(AppLogKeysRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      }, 120_000);

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      }, 60_000);

      it('supports CRUD, 24-hex EntityId normalization, idempotent upsert preserving _id, tenant isolation & invalid ID boundaries', async () => {
        const teamId1 = createEntityId();
        const teamId2 = createEntityId();
        const appId1 = createEntityId();
        const appId2 = createEntityId();

        const readRawRow = async (teamId: string, appId: string) => {
          if (ctx.dialect === 'mongo') {
            const model = getDbRuntime().bindMongoModel<
              AppLogKeysMongoDoc,
              Model<AppLogKeysMongoDoc>
            >(appLogKeysMongoCollection);
            const raw = await model.collection.findOne({
              teamId: new Types.ObjectId(teamId),
              appId: new Types.ObjectId(appId)
            });
            return raw === null ? null : { id: String(raw._id), logKeys: raw.logKeys };
          }
          const obExecutor = getOceanBaseExecutor({ runtime: getDbRuntime() });
          const res = await sql<{
            _id: string;
            log_keys: unknown;
          }>`SELECT _id, log_keys FROM \`app_log_keys\` WHERE \`team_id\` = ${teamId} AND \`app_id\` = ${appId} LIMIT 1`.execute(
            obExecutor
          );
          const row = res.rows[0];
          return row === undefined ? null : { id: row._id, logKeys: row.log_keys };
        };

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

        const firstRaw = await readRawRow(teamId1, appId1);
        expect(firstRaw).not.toBeNull();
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

        const secondRaw = await readRawRow(teamId1, appId1);
        expect(secondRaw?.id).toEqual(firstRaw?.id);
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
        if (ctx.dialect === 'mongo') {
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
        } else {
          // OceanBase DDL 声明 UNIQUE KEY fg_app_log_keys_team_app (team_id, app_id)，重复插入同一队+应用必报错
          let dupError: unknown;
          try {
            await ctx.insertRawRow({
              table: AppLogKeysTableName,
              row: {
                _id: createEntityId(),
                team_id: teamId1,
                app_id: appId1,
                log_keys: JSON.stringify([{ key: AppLogKeysEnum.FEEDBACK, enable: true }])
              }
            });
          } catch (error) {
            dupError = error;
          }
          expect(isDbUniqueConflictError(dupError)).toBe(true);
          expect(
            await repo.deleteByAppId({
              appId: appId1.toUpperCase()
            })
          ).toBe(2);
        }
        expect(await repo.deleteByAppId({ appId: appId1 })).toBe(0);
        expect(await repo.findByTeamAndApp({ teamId: teamId1, appId: appId1 })).toBeNull();
        expect(await repo.findByTeamAndApp({ teamId: teamId2, appId: appId1 })).toBeNull();
        expect(await repo.findByTeamAndApp({ teamId: teamId1, appId: appId2 })).toEqual({
          teamId: teamId1,
          appId: appId2,
          logKeys: [{ key: AppLogKeysEnum.REGION, enable: true }]
        });
      });

      it('maps unique conflicts cleanly (Mongo _id E11000 without tx retry, OceanBase unique team+app & _id)', async () => {
        if (ctx.dialect !== 'mongo') {
          const teamId = createEntityId();
          const appId = createEntityId();
          const existingId = createEntityId();
          await ctx.insertRawRow({
            table: AppLogKeysTableName,
            row: {
              _id: existingId,
              team_id: teamId,
              app_id: appId,
              log_keys: JSON.stringify([{ key: AppLogKeysEnum.USER, enable: true }])
            }
          });

          let pkDupError: unknown;
          try {
            await ctx.insertRawRow({
              table: AppLogKeysTableName,
              row: {
                _id: existingId,
                team_id: createEntityId(),
                app_id: createEntityId(),
                log_keys: JSON.stringify([])
              }
            });
          } catch (error) {
            pkDupError = error;
          }
          expect(isDbUniqueConflictError(pkDupError)).toBe(true);

          await repo.upsert({
            data: {
              teamId,
              appId,
              logKeys: [{ key: AppLogKeysEnum.TITLE, enable: true }]
            }
          });
          expect(await repo.findByTeamAndApp({ teamId, appId })).toEqual({
            teamId,
            appId,
            logKeys: [{ key: AppLogKeysEnum.TITLE, enable: true }]
          });
          return;
        }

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
        const legacyItems = [
          { key: 'legacyRemovedKey', enable: true },
          { key: AppLogKeysEnum.USER, enable: 'true' },
          'corrupted-element'
        ];
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: AppLogKeysCollectionName,
                row: {
                  _id: new Types.ObjectId(),
                  teamId: new Types.ObjectId(teamId),
                  appId: new Types.ObjectId(appWithLegacyItems),
                  logKeys: legacyItems,
                  __v: 0
                }
              }
            : {
                table: AppLogKeysTableName,
                row: {
                  _id: createEntityId(),
                  team_id: teamId,
                  app_id: appWithLegacyItems,
                  log_keys: JSON.stringify(legacyItems)
                }
              }
        );
        expect(await repo.findByTeamAndApp({ teamId, appId: appWithLegacyItems })).toEqual({
          teamId,
          appId: appWithLegacyItems,
          logKeys: legacyItems
        });

        // 2. 缺失或 null 的 logKeys 归一为 []
        const appWithNull = createEntityId();
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: AppLogKeysCollectionName,
                row: {
                  _id: new Types.ObjectId(),
                  teamId: new Types.ObjectId(teamId),
                  appId: new Types.ObjectId(appWithNull),
                  logKeys: null
                }
              }
            : {
                table: AppLogKeysTableName,
                row: {
                  _id: createEntityId(),
                  team_id: teamId,
                  app_id: appWithNull,
                  log_keys: null
                }
              }
        );
        expect(await repo.findByTeamAndApp({ teamId, appId: appWithNull })).toEqual({
          teamId,
          appId: appWithNull,
          logKeys: []
        });

        const appWithMissing = createEntityId();
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: AppLogKeysCollectionName,
                row: {
                  _id: new Types.ObjectId(),
                  teamId: new Types.ObjectId(teamId),
                  appId: new Types.ObjectId(appWithMissing)
                }
              }
            : {
                table: AppLogKeysTableName,
                row: {
                  _id: createEntityId(),
                  team_id: teamId,
                  app_id: appWithMissing,
                  log_keys: null
                }
              }
        );
        expect(await repo.findByTeamAndApp({ teamId, appId: appWithMissing })).toEqual({
          teamId,
          appId: appWithMissing,
          logKeys: []
        });

        // 3. 非数组结构损坏的 logKeys 在单条读取边界 fail-fast
        const appWithBadType = createEntityId();
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: AppLogKeysCollectionName,
                row: {
                  _id: new Types.ObjectId(),
                  teamId: new Types.ObjectId(teamId),
                  appId: new Types.ObjectId(appWithBadType),
                  logKeys: 'not-an-array'
                }
              }
            : {
                table: AppLogKeysTableName,
                row: {
                  _id: createEntityId(),
                  team_id: teamId,
                  app_id: appWithBadType,
                  log_keys: JSON.stringify('not-an-array')
                }
              }
        );
        await expect(repo.findByTeamAndApp({ teamId, appId: appWithBadType })).rejects.toThrow(
          /Corrupted database record/
        );
      });

      it('commits with ordered afterCommit hooks, reads uncommitted writes inside tx, and rolls back on error', async () => {
        const events: string[] = [];
        const teamId = createEntityId();
        const committedAppId = createEntityId();

        if (ctx.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<
            AppLogKeysMongoDoc,
            Model<AppLogKeysMongoDoc>
          >(appLogKeysMongoCollection);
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

      it('uses fg_app_log_keys indexes in live SeekDB EXPLAIN plans', async () => {
        if (ctx.dialect !== 'oceanbase') {
          return;
        }
        const obDb = getOceanBaseExecutor({ runtime: getDbRuntime() });
        const targetTeamId = createEntityId();
        const targetAppId = createEntityId();
        const noise = Array.from({ length: 220 }, (_, i) => ({
          _id: createEntityId(),
          team_id: i === 5 ? targetTeamId : createEntityId(),
          app_id: i === 5 ? targetAppId : createEntityId(),
          log_keys: '[]'
        }));
        await obDb.insertInto(AppLogKeysTableName).values(noise).execute();
        await sql.raw(`ANALYZE TABLE \`${AppLogKeysTableName}\``).execute(obDb);

        const { captureNonTx, captureRolledBackTx, explainQueries } = createOceanBaseExplainCapture(
          {
            executor: obDb,
            repoToken: AppLogKeysRepoToken
          }
        );

        const findExplain = await explainQueries(
          await captureNonTx(() =>
            repo.findByTeamAndApp({ teamId: targetTeamId, appId: targetAppId })
          )
        );
        expect(findExplain).toHaveLength(1);
        expect(findExplain[0]?.plan, findExplain[0]?.sql).toContain(
          'app_log_keys(fg_app_log_keys_team_app)'
        );
        expect(findExplain[0]?.plan, findExplain[0]?.sql).not.toMatch(/TABLE FULL SCAN/i);

        const deleteExplain = await explainQueries(
          await captureRolledBackTx((tx) => repo.deleteByAppId({ appId: targetAppId, tx }))
        );
        expect(deleteExplain).toHaveLength(1);
        expect(deleteExplain[0]?.plan, deleteExplain[0]?.sql).toContain(
          'app_log_keys(fg_app_log_keys_app_id)'
        );
        expect(deleteExplain[0]?.plan, deleteExplain[0]?.sql).not.toMatch(/TABLE FULL SCAN/i);
      });

      it('bounds hot single-app deleteByAppId with LIMIT 500 and preserves index scan for both tx and non-tx on OceanBase', async () => {
        if (ctx.dialect !== 'oceanbase') {
          return;
        }
        const obDb = getOceanBaseExecutor({ runtime: getDbRuntime() });
        const targetAppId = createEntityId();
        const siblingAppId = createEntityId();
        const siblingTeamId = createEntityId();
        const rows = [
          ...Array.from({ length: 1001 }, () => ({
            _id: createEntityId(),
            team_id: createEntityId(),
            app_id: targetAppId,
            log_keys: '[]'
          })),
          ...Array.from({ length: 10 }, (_, i) => ({
            _id: createEntityId(),
            team_id: i === 0 ? siblingTeamId : createEntityId(),
            app_id: siblingAppId,
            log_keys: '[]'
          })),
          ...Array.from({ length: 515 }, () => ({
            _id: createEntityId(),
            team_id: createEntityId(),
            app_id: createEntityId(),
            log_keys: '[]'
          }))
        ];
        for (let i = 0; i < rows.length; i += 250) {
          await obDb
            .insertInto(AppLogKeysTableName)
            .values(rows.slice(i, i + 250))
            .execute();
        }
        await sql.raw(`ANALYZE TABLE \`${AppLogKeysTableName}\``).execute(obDb);

        const { captureRolledBackTx, explainQueries } = createOceanBaseExplainCapture({
          executor: obDb,
          repoToken: AppLogKeysRepoToken
        });

        // 1. 显式 tx：回滚事务内执行 1001 条删除（500 / 500 / 1），回滚后对完整夹具 EXPLAIN。
        const txDeletes = await captureRolledBackTx(async (tx) => {
          expect(await repo.deleteByAppId({ appId: targetAppId, tx })).toBe(1001);
        });
        expect(txDeletes).toHaveLength(3);
        for (const query of txDeletes) {
          expect(query.sql.toLowerCase()).toContain('limit ?');
          expect(query.parameters.at(-1)).toBe(500);
        }
        const txExplain = await explainQueries(txDeletes);
        for (const entry of txExplain) {
          expect(entry.plan, entry.sql).toContain('app_log_keys(fg_app_log_keys_app_id)');
          expect(entry.plan, entry.sql).not.toMatch(/TABLE FULL SCAN/i);
        }

        // 2. 非 tx：在每批实际 DELETE 执行前捕获并 EXPLAIN，确保热门单应用在删前命中索引且无全表扫描。
        const nonTxDeletes: CompiledQuery[] = [];
        const preDeletePlans: Array<{ sql: string; plan: string }> = [];
        let deleted = 0;
        await withOceanBaseQueryInterceptor({
          runtime: getDbRuntime(),
          onQuery: async ({ query, execute }) => {
            if (query.sql.trimStart().toLowerCase().startsWith('delete from')) {
              nonTxDeletes.push(query);
              const [planEntry] = await explainQueries([query]);
              if (planEntry !== undefined) {
                preDeletePlans.push(planEntry);
              }
            }
            return execute();
          },
          run: async () => {
            deleted = await repo.deleteByAppId({ appId: targetAppId });
          }
        });

        expect(deleted).toBe(1001);
        expect(nonTxDeletes).toHaveLength(3);
        expect(preDeletePlans).toHaveLength(3);
        for (let i = 0; i < nonTxDeletes.length; i += 1) {
          expect(nonTxDeletes[i]?.sql.toLowerCase()).toContain('limit ?');
          expect(nonTxDeletes[i]?.parameters.at(-1)).toBe(500);
          expect(preDeletePlans[i]?.plan, preDeletePlans[i]?.sql).toContain(
            'app_log_keys(fg_app_log_keys_app_id)'
          );
          expect(preDeletePlans[i]?.plan, preDeletePlans[i]?.sql).not.toMatch(/TABLE FULL SCAN/i);
        }

        expect(await repo.findByTeamAndApp({ teamId: siblingTeamId, appId: siblingAppId })).toEqual(
          {
            teamId: siblingTeamId,
            appId: siblingAppId,
            logKeys: []
          }
        );
        const remainingTarget = await obDb
          .selectFrom(AppLogKeysTableName)
          .select((eb) => eb.fn.countAll<string>().as('cnt'))
          .where('app_id', '=', targetAppId)
          .executeTakeFirstOrThrow();
        expect(Number(remainingTarget.cnt)).toBe(0);

        const totalRemaining = await obDb
          .selectFrom(AppLogKeysTableName)
          .select((eb) => eb.fn.countAll<string>().as('cnt'))
          .executeTakeFirstOrThrow();
        expect(Number(totalRemaining.cnt)).toBe(525);
      });

      it('upserts non-empty logKeys JSON losslessly under SeekDB NO_BACKSLASH_ESCAPES enabled before writes', async () => {
        if (ctx.dialect !== 'oceanbase') {
          return;
        }
        const teamId = createEntityId();
        const normalAppId = createEntityId();
        const escapeAppId = createEntityId();
        const initialKeys = [
          { key: AppLogKeysEnum.USER, enable: true },
          { key: AppLogKeysEnum.TITLE, enable: false }
        ];
        const nextKeys = [{ key: AppLogKeysEnum.SOURCE, enable: true }];

        await repo.upsert({
          data: { teamId, appId: normalAppId, logKeys: initialKeys }
        });

        await runInTransaction(
          async (tx) => {
            const txExec = getOceanBaseExecutor({ tx });
            const origMode =
              (await sql<{ mode: string }>`SELECT @@SESSION.sql_mode AS mode`.execute(txExec))
                .rows[0]?.mode ?? '';
            await sql`SET SESSION sql_mode = ${origMode ? `${origMode},NO_BACKSLASH_ESCAPES` : 'NO_BACKSLASH_ESCAPES'}`.execute(
              txExec
            );
            try {
              await repo.upsert({
                data: { teamId, appId: escapeAppId, logKeys: initialKeys },
                tx
              });
              expect(
                (await repo.findByTeamAndApp({ teamId, appId: escapeAppId, tx }))?.logKeys
              ).toEqual(initialKeys);
              await repo.upsert({
                data: { teamId, appId: escapeAppId, logKeys: nextKeys },
                tx
              });
            } finally {
              await sql`SET SESSION sql_mode = ${origMode}`.execute(txExec);
            }
          },
          { repos: [AppLogKeysRepoToken] }
        );

        await repo.upsert({
          data: { teamId, appId: normalAppId, logKeys: nextKeys }
        });

        expect((await repo.findByTeamAndApp({ teamId, appId: escapeAppId }))?.logKeys).toEqual(
          (await repo.findByTeamAndApp({ teamId, appId: normalAppId }))?.logKeys
        );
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
      // 1. 模拟旧版 logkeysSchema.ts 预置存量文档（含 __v: 0 与历史未知 key）并验证存量索引原地只增升级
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

      const { report: syncReport, liveIndexes: afterIndexes } =
        await assertLegacyMongoIndexUpgradeInPlace({
          client: harness.client,
          collection: appLogKeysMongoCollection,
          legacyIndexes: [{ key: { teamId: 1, appId: 1 } }],
          expectedCreatedIndexNames: ['fg_app_log_keys_app_id']
        });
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

      expect(afterIndexes.length).toBe(3);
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

  it('rejects cross-dialect DbSession and log datasource DbSession under OceanBase runtime', async () => {
    const teamId = createEntityId();
    const appId = createEntityId();
    const foreignMongoSession = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    }).session;
    const logSession = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'log',
      nativeTx: {}
    }).session;

    const { db } = createMockOceanBaseKysely(() => ({ rows: [] }));
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });
    const repo = injectRepo(AppLogKeysRepoToken);

    await expect(
      repo.findByTeamAndApp({ teamId: 'invalid', appId, tx: foreignMongoSession })
    ).rejects.toThrow(/DbSession dialect mismatch/);
    await expect(
      repo.upsert({
        data: { teamId, appId, logKeys: [] },
        tx: foreignMongoSession
      })
    ).rejects.toThrow(/DbSession dialect mismatch/);
    await expect(repo.deleteByAppId({ appId: 'invalid', tx: foreignMongoSession })).rejects.toThrow(
      /DbSession dialect mismatch/
    );

    await expect(
      repo.findByTeamAndApp({ teamId: 'invalid', appId, tx: logSession })
    ).rejects.toThrow(/datasource mismatch/i);
    await expect(
      repo.upsert({
        data: { teamId, appId, logKeys: [] },
        tx: logSession
      })
    ).rejects.toThrow(/datasource mismatch/i);
    await expect(repo.deleteByAppId({ appId: 'invalid', tx: logSession })).rejects.toThrow(
      /datasource mismatch/i
    );

    const cachedRepo = AppLogKeysRepoToken.resolveFactory('oceanbase')(getDbRuntime('oceanbase'));
    await closeDbRuntime();
    await expect(cachedRepo.findByTeamAndApp({ teamId, appId })).rejects.toThrow(
      DbConfigurationError
    );
  });
});
