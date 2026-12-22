import type { Model } from 'mongoose';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as entityIdModule from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbRuntimeNotConfiguredError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { SystemMigrationFailedRecordRepoToken } from '@fastgpt/dal/db/repos/systemMigrationFailedRecord/repo';
import {
  SystemMigrationFailedRecordCollectionName,
  systemMigrationFailedRecordMongoCollection,
  type SystemMigrationFailedRecordMongoDoc
} from '../../../../db/repos/systemMigrationFailedRecord/mongo/schema';
import {
  SystemMigrationFailedRecordTableName,
  SYSTEM_MIGRATION_FAILED_RECORD_OCEANBASE_DDL,
  type SystemMigrationFailedRecordDatabase
} from '../../../../db/repos/systemMigrationFailedRecord/oceanbase/table';
import { getOceanBaseExecutor } from '../../../../db/oceanbase/base';
import { type SystemMigrationFailedRecord } from '@fastgpt/global/migration/schema';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  createOceanBaseExplainCapture,
  collectTestErrorCodes,
  inspectMongoExplainResult,
  type ContractBackendContext
} from '@fastgpt/dal/testing';

describe('SystemMigrationFailedRecordRepository runtime boundaries & OceanBase L0 contracts', () => {
  it('fails closed on closed runtime even for empty-array inputs', async () => {
    await closeDbRuntime();
    const repo = injectRepo(SystemMigrationFailedRecordRepoToken);

    expect(() => repo.countByMigrationIdsAndStage({ migrationIds: [] })).toThrow(
      DbRuntimeNotConfiguredError
    );
    expect(() => repo.findByMigrationId({ migrationId: 'mig-1' })).toThrow(
      DbRuntimeNotConfiguredError
    );
  });

  it('upgrades legacy { migrationId: 1, stageKey: 1 } index cleanly in place without rename/rebuild', async () => {
    const harness = await createMongoTestHarness({ collections: [] });
    try {
      const { liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: systemMigrationFailedRecordMongoCollection,
        legacyIndexes: [{ key: { migrationId: 1, stageKey: 1 } }],
        expectedCreatedIndexNames: []
      });
      expect(liveIndexes.some((idx) => idx.name === 'migrationId_1_stageKey_1')).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it('declares binary exact-width migration and stage key DDL', () => {
    expect(SYSTEM_MIGRATION_FAILED_RECORD_OCEANBASE_DDL).toContain(
      '`migration_id` VARBINARY(764) NOT NULL'
    );
    expect(SYSTEM_MIGRATION_FAILED_RECORD_OCEANBASE_DDL).toContain(
      '`stage_key` VARBINARY(764) NOT NULL'
    );
  });

  it('short-circuits empty inputs and rejects foreign tx under oceanbase dialect', async () => {
    const executedSql: string[] = [];
    const { db } = createMockOceanBaseKysely((compiled) => {
      executedSql.push(compiled.sql);
      return { rows: [] };
    });
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const foreignMongoTx = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    });
    try {
      const repo = injectRepo(SystemMigrationFailedRecordRepoToken);
      expect(await repo.countByMigrationIdsAndStage({ migrationIds: [] })).toEqual([]);
      expect(executedSql).toHaveLength(0);

      await expect(
        repo.findByMigrationId({ migrationId: 'mig-1', tx: foreignMongoTx.session })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.replaceByMigrationId({
          migrationId: 'mig-1',
          runId: 'run-1',
          failedRecords: [],
          tx: foreignMongoTx.session
        })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.deleteByMigrationId({ migrationId: 'mig-1', tx: foreignMongoTx.session })
      ).rejects.toThrow(DbConfigurationError);
    } finally {
      foreignMongoTx.dispose();
      await closeDbRuntime();
    }
  });
});

describe('SystemMigrationFailedRecordRepository live contract (dual-engine MongoDB & OceanBase)', () => {
  const backends = createContractBackends({
    mongoCollections: [systemMigrationFailedRecordMongoCollection],
    oceanBaseTables: [SystemMigrationFailedRecordTableName],
    oceanBaseDdls: [SYSTEM_MIGRATION_FAILED_RECORD_OCEANBASE_DDL]
  });

  for (const backendEntry of backends) {
    describe(`[${backendEntry.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(SystemMigrationFailedRecordRepoToken);

      beforeAll(async () => {
        ctx = await backendEntry.setup();
      }, 90_000);

      afterAll(async () => {
        await backendEntry.teardown();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      it('hits composite index on find & aggregate queries', async () => {
        await runInTransaction(
          async (tx) => {
            await repo.replaceByMigrationId({
              migrationId: 'noise_mig',
              runId: 'r0',
              failedRecords: Array.from({ length: 30 }, (_, idx) => ({
                stageKey: 'scan',
                data: { row: idx },
                reason: { message: 'noise' }
              })),
              tx
            });
            await repo.replaceByMigrationId({
              migrationId: 'explain_mig',
              runId: 'r1',
              failedRecords: [{ stageKey: 'scan', data: { row: 1 }, reason: { message: 'bad' } }],
              tx
            });
          },
          { repos: [SystemMigrationFailedRecordRepoToken] }
        );

        if (ctx.dialect === 'mongo') {
          const collection = getDbRuntime('mongo').bindMongoModel<
            SystemMigrationFailedRecordMongoDoc,
            Model<SystemMigrationFailedRecordMongoDoc>
          >(systemMigrationFailedRecordMongoCollection).collection;
          const findExplain = inspectMongoExplainResult(
            await collection
              .find({ migrationId: 'explain_mig', stageKey: 'scan' })
              .sort({ _id: 1 })
              .explain('executionStats')
          );
          expect(findExplain.hasCollscan).toBe(false);
          expect(findExplain.usesIndex('migrationId_1_stageKey_1')).toBe(true);

          const aggExplain = inspectMongoExplainResult(
            await collection
              .aggregate([
                { $match: { migrationId: { $in: ['explain_mig'] } } },
                {
                  $group: {
                    _id: { migrationId: '$migrationId', stageKey: '$stageKey' },
                    count: { $sum: 1 }
                  }
                }
              ])
              .explain('executionStats')
          );
          expect(aggExplain.hasCollscan).toBe(false);
          expect(aggExplain.usesIndex('migrationId_1_stageKey_1')).toBe(true);
        } else {
          const obDb = getOceanBaseExecutor<SystemMigrationFailedRecordDatabase>();
          await sql`ANALYZE TABLE system_migration_failed_records`.execute(obDb);
          const capture = createOceanBaseExplainCapture({
            executor: obDb,
            repoToken: SystemMigrationFailedRecordRepoToken
          });
          const nonTxCaptured = await capture.captureNonTx(async () => {
            expect(await repo.findByMigrationId({ migrationId: 'explain_mig' })).toHaveLength(1);
            expect(
              await repo.findByMigrationId({ migrationId: 'explain_mig', stageKey: 'scan' })
            ).toHaveLength(1);
            expect(
              await repo.countByMigrationIdsAndStage({
                migrationIds: ['noise_mig', 'explain_mig']
              })
            ).toEqual(
              expect.arrayContaining([
                { migrationId: 'noise_mig', stageKey: 'scan', count: 30 },
                { migrationId: 'explain_mig', stageKey: 'scan', count: 1 }
              ])
            );
            expect(await repo.findByMigrationId({ migrationId: 'missing_mig' })).toEqual([]);
          });
          const txCaptured = await capture.captureRolledBackTx(async (tx) => {
            expect(await repo.deleteByMigrationId({ migrationId: 'explain_mig', tx })).toBe(1);
          });
          const plans = await capture.explainQueries([...nonTxCaptured, ...txCaptured]);
          expect(plans.length).toBeGreaterThanOrEqual(4);
          for (const { sql: querySql, plan } of plans) {
            expect(plan, querySql).not.toMatch(/TABLE FULL SCAN/i);
            expect(plan, querySql).toMatch(/fg_sys_mig_failed_mig_stage/i);
          }
        }
      });

      it('handles >500 (500 + 1) chunked replace, preserves insertion order on unbounded find, aggregates counts, and honors tx rollback', async () => {
        const records = Array.from({ length: 501 }, (_, index) => ({
          stageKey: index % 2 === 0 ? 'stage_even' : 'stage_odd',
          data: { index, label: `row-${index}` },
          reason: { message: `error-${index}` }
        }));

        await runInTransaction(
          async (tx) => {
            await repo.replaceByMigrationId({
              migrationId: 'batch_mig',
              runId: 'run-1',
              failedRecords: records,
              tx
            });
            await repo.replaceByMigrationId({
              migrationId: 'other_mig',
              runId: 'run-2',
              failedRecords: [
                { stageKey: 'stage_even', data: { index: 0 }, reason: { message: 'e' } }
              ],
              tx
            });
          },
          { repos: [SystemMigrationFailedRecordRepoToken] }
        );

        const all = await repo.findByMigrationId({ migrationId: 'batch_mig' });
        expect(all).toHaveLength(501);
        expect(all.map((r) => r.data.index)).toEqual(records.map((_, i) => i));

        const evenOnly = await repo.findByMigrationId({
          migrationId: 'batch_mig',
          stageKey: 'stage_even'
        });
        expect(evenOnly).toHaveLength(251);
        expect(evenOnly.every((r) => r.stageKey === 'stage_even')).toBe(true);

        const counts = await repo.countByMigrationIdsAndStage({
          migrationIds: ['batch_mig', '', 'batch_mig', 'other_mig']
        });
        expect(counts).toEqual(
          expect.arrayContaining([
            { migrationId: 'batch_mig', stageKey: 'stage_even', count: 251 },
            { migrationId: 'batch_mig', stageKey: 'stage_odd', count: 250 },
            { migrationId: 'other_mig', stageKey: 'stage_even', count: 1 }
          ])
        );
        expect(await repo.countByMigrationIdsAndStage({ migrationIds: [] })).toEqual([]);
        expect(await repo.countByMigrationIdsAndStage({ migrationIds: [''] })).toEqual([]);

        // 权威失败记录读取遇损坏文档必须 Fail-Fast 暴露而非静默跳过
        if (ctx.dialect === 'mongo') {
          await ctx.insertRawRow({
            table: SystemMigrationFailedRecordCollectionName,
            row: {
              migrationId: 'corrupt_failed_mig',
              runId: 'run-corrupt',
              stageKey: 123,
              data: { bad: true },
              reason: { message: 'missing-created-at-or-invalid-stage' }
            }
          });
        } else {
          await ctx.insertRawRow({
            table: SystemMigrationFailedRecordTableName,
            row: {
              _id: entityIdModule.createEntityId(),
              migration_id: 'corrupt_failed_mig',
              run_id: 'run-corrupt',
              stage_key: 'scan',
              data: JSON.stringify({ bad: true }),
              reason: JSON.stringify({ invalidReason: true })
            }
          });
        }
        await expect(repo.findByMigrationId({ migrationId: 'corrupt_failed_mig' })).rejects.toThrow(
          DbRecordCorruptedError
        );

        // 替换空数组清理原纪录，且事务失败完整回滚
        await expect(
          runInTransaction(
            async (tx) => {
              expect(await repo.deleteByMigrationId({ migrationId: 'batch_mig', tx })).toBe(501);
              throw new Error('abort delete');
            },
            { repos: [SystemMigrationFailedRecordRepoToken] }
          )
        ).rejects.toThrow('abort delete');
        expect(await repo.findByMigrationId({ migrationId: 'batch_mig' })).toHaveLength(501);

        expect(await repo.deleteByMigrationId({ migrationId: 'batch_mig' })).toBe(501);
        expect(await repo.findByMigrationId({ migrationId: 'batch_mig' })).toEqual([]);
      });

      it('matches trailing-space and backslash identifiers exactly under session NO_BACKSLASH_ESCAPES', async () => {
        const spacedMig = 'mig\\a"b ';
        const plainMig = 'mig\\a"b';
        const spacedStage = 'stage\\x ';
        const plainStage = 'stage\\x';

        const runFlow = async (tx: DbSession) => {
          await repo.replaceByMigrationId({
            migrationId: spacedMig,
            runId: 'run-spaced',
            failedRecords: [
              { stageKey: spacedStage, data: { kind: 'spaced' }, reason: { message: 'space' } }
            ],
            tx
          });
          await repo.replaceByMigrationId({
            migrationId: plainMig,
            runId: 'run-plain',
            failedRecords: [
              { stageKey: plainStage, data: { kind: 'plain' }, reason: { message: 'plain' } }
            ],
            tx
          });

          const spaced = await repo.findByMigrationId({ migrationId: spacedMig, tx });
          expect(spaced).toHaveLength(1);
          expect(spaced[0]).toMatchObject({ migrationId: spacedMig, stageKey: spacedStage });
          expect(
            await repo.findByMigrationId({ migrationId: spacedMig, stageKey: plainStage, tx })
          ).toEqual([]);
          expect(
            await repo.findByMigrationId({ migrationId: plainMig, stageKey: spacedStage, tx })
          ).toEqual([]);
          expect(await repo.countByMigrationIdsAndStage({ migrationIds: [spacedMig], tx })).toEqual(
            [{ migrationId: spacedMig, stageKey: spacedStage, count: 1 }]
          );
          expect(
            await repo.countByMigrationIdsAndStage({ migrationIds: [spacedMig, plainMig], tx })
          ).toEqual(
            expect.arrayContaining([
              { migrationId: spacedMig, stageKey: spacedStage, count: 1 },
              { migrationId: plainMig, stageKey: plainStage, count: 1 }
            ])
          );
          expect(await repo.deleteByMigrationId({ migrationId: plainMig, tx })).toBe(1);
          expect(await repo.findByMigrationId({ migrationId: spacedMig, tx })).toHaveLength(1);
          expect(await repo.findByMigrationId({ migrationId: plainMig, tx })).toEqual([]);
        };

        if (ctx.dialect === 'mongo') {
          await runInTransaction((tx) => runFlow(tx), {
            repos: [SystemMigrationFailedRecordRepoToken]
          });
        } else {
          await runInTransaction(
            async (tx) => {
              const obDb = getOceanBaseExecutor<SystemMigrationFailedRecordDatabase>({ tx });
              const modeRow = await sql<{
                mode: string;
              }>`SELECT @@SESSION.sql_mode AS mode`.execute(obDb);
              const originalMode = modeRow.rows[0]?.mode ?? '';
              const nextMode = originalMode
                ? `${originalMode},NO_BACKSLASH_ESCAPES`
                : 'NO_BACKSLASH_ESCAPES';
              await sql`SET SESSION sql_mode = ${nextMode}`.execute(obDb);
              try {
                await runFlow(tx);
              } finally {
                await sql`SET SESSION sql_mode = ${originalMode}`.execute(obDb);
              }
            },
            { repos: [SystemMigrationFailedRecordRepoToken] }
          );
        }

        const persisted = await repo.findByMigrationId({ migrationId: spacedMig });
        expect(persisted).toHaveLength(1);
        expect(persisted[0]).toMatchObject({ migrationId: spacedMig, stageKey: spacedStage });
        expect(await repo.findByMigrationId({ migrationId: plainMig })).toEqual([]);
      });

      it('groups and reads migration and stage keys that differ only by trailing spaces independently', async () => {
        const plainMig = 'mig-identity';
        const spacedMig = `${plainMig} `;
        const plainStage = 'scan';
        const spacedStage = `${plainStage} `;

        await runInTransaction(
          async (tx) => {
            await repo.replaceByMigrationId({
              migrationId: plainMig,
              runId: 'run-plain-mig',
              failedRecords: [
                {
                  stageKey: plainStage,
                  data: { variant: 'plain-plain' },
                  reason: { message: 'a' }
                },
                {
                  stageKey: spacedStage,
                  data: { variant: 'plain-spaced' },
                  reason: { message: 'b' }
                }
              ],
              tx
            });
            await repo.replaceByMigrationId({
              migrationId: spacedMig,
              runId: 'run-spaced-mig',
              failedRecords: [
                {
                  stageKey: plainStage,
                  data: { variant: 'spaced-plain' },
                  reason: { message: 'c' }
                },
                {
                  stageKey: spacedStage,
                  data: { variant: 'spaced-spaced' },
                  reason: { message: 'd' }
                }
              ],
              tx
            });
          },
          { repos: [SystemMigrationFailedRecordRepoToken] }
        );

        await expect(
          repo.findByMigrationId({ migrationId: plainMig, stageKey: plainStage })
        ).resolves.toMatchObject([
          { migrationId: plainMig, stageKey: plainStage, data: { variant: 'plain-plain' } }
        ]);
        await expect(
          repo.findByMigrationId({ migrationId: plainMig, stageKey: spacedStage })
        ).resolves.toMatchObject([
          { migrationId: plainMig, stageKey: spacedStage, data: { variant: 'plain-spaced' } }
        ]);
        await expect(
          repo.findByMigrationId({ migrationId: spacedMig, stageKey: plainStage })
        ).resolves.toMatchObject([
          { migrationId: spacedMig, stageKey: plainStage, data: { variant: 'spaced-plain' } }
        ]);
        await expect(
          repo.findByMigrationId({ migrationId: spacedMig, stageKey: spacedStage })
        ).resolves.toMatchObject([
          { migrationId: spacedMig, stageKey: spacedStage, data: { variant: 'spaced-spaced' } }
        ]);

        const counts = await repo.countByMigrationIdsAndStage({
          migrationIds: [plainMig, spacedMig]
        });
        expect(counts).toHaveLength(4);
        expect(counts).toEqual(
          expect.arrayContaining([
            { migrationId: plainMig, stageKey: plainStage, count: 1 },
            { migrationId: plainMig, stageKey: spacedStage, count: 1 },
            { migrationId: spacedMig, stageKey: plainStage, count: 1 },
            { migrationId: spacedMig, stageKey: spacedStage, count: 1 }
          ])
        );

        expect(await repo.deleteByMigrationId({ migrationId: plainMig })).toBe(2);
        await expect(repo.findByMigrationId({ migrationId: plainMig })).resolves.toEqual([]);
        await expect(repo.findByMigrationId({ migrationId: spacedMig })).resolves.toHaveLength(2);
      });

      it('requires an active transaction before deleting and rolls back entire snapshot when second insert batch fails', async () => {
        await runInTransaction(
          (tx) =>
            repo.replaceByMigrationId({
              migrationId: 'atomic_replace_mig',
              runId: 'run-old',
              failedRecords: [
                {
                  stageKey: 'old_stage',
                  data: { label: 'keep-me' },
                  reason: { message: 'legacy snapshot' }
                }
              ],
              tx
            }),
          { repos: [SystemMigrationFailedRecordRepoToken] }
        );

        const mongoModel =
          ctx.dialect === 'mongo'
            ? getDbRuntime('mongo').bindMongoModel<
                SystemMigrationFailedRecordMongoDoc,
                Model<SystemMigrationFailedRecordMongoDoc>
              >(systemMigrationFailedRecordMongoCollection)
            : undefined;
        const clientSession = mongoModel ? await mongoModel.db.startSession() : undefined;
        const inactiveTx = createManagedDbSession({
          dialect: ctx.dialect,
          datasource: 'main',
          nativeTx: clientSession ?? {}
        });
        if (ctx.dialect === 'oceanbase') {
          inactiveTx.dispose('aborted');
        }
        try {
          await expect(
            repo.replaceByMigrationId({
              migrationId: 'atomic_replace_mig',
              runId: 'run-inactive',
              failedRecords: [],
              tx: inactiveTx.session
            })
          ).rejects.toThrow(DbConfigurationError);
        } finally {
          inactiveTx.dispose();
          await clientSession?.endSession();
        }
        expect(await repo.findByMigrationId({ migrationId: 'atomic_replace_mig' })).toEqual([
          expect.objectContaining({
            stageKey: 'old_stage',
            data: { label: 'keep-me' },
            reason: { message: 'legacy snapshot' }
          })
        ]);

        if (mongoModel !== undefined) {
          // 模拟第 501 条（第二批）插入被 MongoDB 集合校验器拒绝：整批替换必须回滚，旧快照完整保留
          const db = mongoModel.db.db;
          expect(db).toBeDefined();
          await db!.command({
            collMod: SystemMigrationFailedRecordCollectionName,
            validator: { $nor: [{ 'data.poison': true }] }
          });
          try {
            const replacement: SystemMigrationFailedRecord[] = Array.from(
              { length: 501 },
              (_, index): SystemMigrationFailedRecord => ({
                stageKey: 'new_stage',
                data: index === 500 ? { index, poison: true } : { index },
                reason: { message: `new-${index}` }
              })
            );
            let thrown: unknown;
            try {
              await runInTransaction(
                (tx) =>
                  repo.replaceByMigrationId({
                    migrationId: 'atomic_replace_mig',
                    runId: 'run-new',
                    failedRecords: replacement,
                    tx
                  }),
                { repos: [SystemMigrationFailedRecordRepoToken] }
              );
            } catch (error) {
              thrown = error;
            }
            expect(thrown).toBeInstanceOf(Error);
            expect(collectTestErrorCodes(thrown)).toEqual(expect.arrayContaining([121]));
          } finally {
            await db!.command({
              collMod: SystemMigrationFailedRecordCollectionName,
              validator: {}
            });
          }
        } else {
          // OceanBase 下控制第 501 条（第二批）主键与已存在记录冲突，验证第二批失败且整批替换回滚
          const dupId = entityIdModule.createEntityId();
          await ctx.insertRawRow({
            table: SystemMigrationFailedRecordTableName,
            row: {
              _id: dupId,
              migration_id: 'dup_sentinel',
              run_id: 'run-sentinel',
              stage_key: 'sentinel',
              data: JSON.stringify({}),
              reason: JSON.stringify({ message: 'sentinel' })
            }
          });
          const replacement: SystemMigrationFailedRecord[] = Array.from(
            { length: 501 },
            (_, index): SystemMigrationFailedRecord => ({
              stageKey: 'new_stage',
              data: { index },
              reason: { message: `new-${index}` }
            })
          );
          const originalCreateEntityId = entityIdModule.createEntityId;
          let thrown: unknown;
          try {
            await runInTransaction(
              async (tx) => {
                let generated = 0;
                const idSpy = vi.spyOn(entityIdModule, 'createEntityId').mockImplementation(() => {
                  generated += 1;
                  return generated === 501 ? dupId : originalCreateEntityId();
                });
                try {
                  await repo.replaceByMigrationId({
                    migrationId: 'atomic_replace_mig',
                    runId: 'run-new',
                    failedRecords: replacement,
                    tx
                  });
                } finally {
                  idSpy.mockRestore();
                }
              },
              { repos: [SystemMigrationFailedRecordRepoToken] }
            );
          } catch (error) {
            thrown = error;
          }
          expect(thrown).toBeInstanceOf(DbUniqueConflictError);
          expect(thrown).toMatchObject({ constraint: 'PRIMARY' });
          expect(collectTestErrorCodes(thrown)).toEqual(
            expect.arrayContaining(['ER_DUP_ENTRY', 1062])
          );
        }

        expect(await repo.findByMigrationId({ migrationId: 'atomic_replace_mig' })).toEqual([
          expect.objectContaining({
            migrationId: 'atomic_replace_mig',
            runId: 'run-old',
            stageKey: 'old_stage',
            data: { label: 'keep-me' },
            reason: { message: 'legacy snapshot' }
          })
        ]);
      });
    });
  }
});
