import { sql } from 'kysely';
import { Mongoose, Schema, Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbRecordCorruptedError, DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes, syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { getOceanBaseExecutor } from '@fastgpt/dal/db/oceanbase/base';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  MongoExplainStatsSchema,
  collectMongoWinningPlanStages,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  createOceanBaseExplainCapture,
  getCurrentMongoServerTime,
  isMongoIndexScanStage,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { ImageRepoToken } from '@fastgpt/dal/db/repos/image/repo';
import { CreateImageWriteSchema } from '@fastgpt/dal/db/repos/image/repo.type';
import {
  ImageCollectionName,
  imageMongoCollection,
  type ImageMongoDoc
} from '../../../../db/repos/image/mongo/schema';
import {
  IMAGE_OCEANBASE_DDL,
  ImageTableName,
  type ImageDatabase
} from '../../../../db/repos/image/oceanbase/table';

const getBackendServerNow = async (ctx: ContractBackendContext): Promise<Date> => {
  if (ctx.dialect === 'mongo') {
    return getCurrentMongoServerTime(imageMongoCollection);
  }
  const db = getOceanBaseExecutor<ImageDatabase>({ datasource: 'main' });
  const res = await sql<{ now: Date }>`SELECT UTC_TIMESTAMP(3) AS now`.execute(db);
  return res.rows[0].now;
};

describe('ImageRepository OceanBase DDL & L0 SQL behavior', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('declares native OceanBase utf8mb4_bin DDL with related_id scalar column & fg_ indexes', () => {
    expect(IMAGE_OCEANBASE_DDL).toContain('CREATE TABLE IF NOT EXISTS `images`');
    expect(IMAGE_OCEANBASE_DDL).toContain('`related_id` VARBINARY(2048) NULL');
    expect(IMAGE_OCEANBASE_DDL).toContain('`binary` LONGBLOB NULL');
    expect(IMAGE_OCEANBASE_DDL).toContain('`metadata` JSON NULL');
    expect(IMAGE_OCEANBASE_DDL).toContain('KEY `fg_images_expired_time` (`expired_time`)');
    expect(IMAGE_OCEANBASE_DDL).toContain('KEY `fg_images_team_related` (`team_id`, `related_id`)');
    expect(IMAGE_OCEANBASE_DDL).not.toContain('fg_images_create_time');
    expect(IMAGE_OCEANBASE_DDL).toContain('DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;');
  });

  it('compiles Kysely queries, extracts related_id, enforces inline TTL & useReadReplica, and maps conflicts', async () => {
    const id = createEntityId();
    const expiredId = createEntityId();
    const corruptedId = createEntityId();
    const dupId = createEntityId();
    const teamId = createEntityId();
    const now = new Date('2026-06-01T12:00:00.000Z');
    const readQueries: string[] = [];

    const { db, queries } = createMockOceanBaseKysely((q) => {
      if (q.sql.startsWith('insert into `images`')) {
        if (q.parameters[0] === dupId) {
          throw Object.assign(new Error("Duplicate entry 'dup' for key 'PRIMARY'"), {
            code: 'ER_DUP_ENTRY',
            errno: 1062
          });
        }
        return { rows: [], numAffectedRows: 1n };
      }
      if (q.sql.startsWith('delete from `images`')) {
        return { rows: [], numAffectedRows: 2n };
      }
      return { rows: [] };
    });

    const { db: readDb } = createMockOceanBaseKysely((q) => {
      readQueries.push(q.sql);
      if (q.parameters[0] === expiredId) {
        // SQL WHERE 已下推过期过滤，模拟数据库过滤掉已过期且 binary 非空的记录
        return { rows: [] };
      }
      if (q.parameters[0] === corruptedId) {
        return {
          rows: [
            {
              _id: corruptedId,
              team_id: teamId,
              related_id: null,
              create_time: now,
              expired_time: new Date('2026-06-01T11:59:00.000Z'),
              binary: null,
              metadata: null,
              __db_now: now
            }
          ]
        };
      }
      return {
        rows: [
          {
            _id: id,
            team_id: teamId,
            related_id: Buffer.from('rel-1', 'utf8'),
            create_time: now,
            expired_time: new Date('2026-06-01T13:00:00.000Z'),
            binary: Buffer.from('ok'),
            metadata: JSON.stringify({ mime: null, relatedId: 'rel-1' }),
            metadata_is_null: 0,
            __db_now: now
          }
        ]
      };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: ({ useReadReplica }) => (useReadReplica ? readDb : db)
    });

    const repo = injectRepo(ImageRepoToken);

    const created = await repo.create({
      data: {
        _id: id.toUpperCase(),
        teamId: teamId.toUpperCase(),
        binary: Buffer.from('ok'),
        metadata: { mime: 'image/png', relatedId: 'rel-1' }
      }
    });
    expect(created._id).toBe(id);
    expect(created.teamId).toBe(teamId);
    expect(queries[0].sql).toContain('insert into `images`');
    expect(queries[0].sql).toContain('CAST(CONVERT(? USING utf8mb4) AS JSON)');
    expect(queries[0].parameters[2]).toEqual(Buffer.from('rel-1', 'utf8'));

    const loaded = await repo.findById({
      id: id.toUpperCase(),
      teamId: teamId.toUpperCase(),
      useReadReplica: true
    });
    expect(loaded?.metadata).toEqual({ mime: undefined, relatedId: 'rel-1' });
    expect(readQueries[0]).toContain('`expired_time` > UTC_TIMESTAMP(3)');
    expect(readQueries[0]).toContain('`expired_time` is null');
    expect(readQueries[0]).toContain('CAST(`metadata` AS CHAR)');
    expect(readQueries[0]).toContain('`__db_now`');
    expect(readQueries[0]).not.toContain('NOW(3)');

    expect(await repo.findById({ id: expiredId, teamId, useReadReplica: true })).toBeNull();
    await expect(
      repo.findById({ id: corruptedId, teamId, useReadReplica: true })
    ).rejects.toBeInstanceOf(DbRecordCorruptedError);

    expect(await repo.deleteByRelatedIds({ teamId, relatedIds: ['rel-1', 'rel-2'] })).toBe(2);
    const inDeleteQuery = queries.find((q) => q.sql.includes('`related_id` in ('));
    expect(inDeleteQuery?.sql).toContain('limit ?');
    expect(inDeleteQuery?.parameters).toEqual([
      teamId,
      Buffer.from('rel-1', 'utf8'),
      Buffer.from('rel-2', 'utf8'),
      500
    ]);

    let dupErr: unknown;
    try {
      await repo.create({
        data: { _id: dupId, teamId, binary: Buffer.from('dup') }
      });
    } catch (error) {
      dupErr = error;
    }
    expect(dupErr).toBeInstanceOf(DbUniqueConflictError);
    if (dupErr instanceof DbUniqueConflictError) {
      expect(dupErr.table).toBe(ImageTableName);
    }
  });
});

describe('ImageRepository dual-engine live contract (MongoDB + optional OceanBase/SeekDB)', () => {
  const backends = createContractBackends({
    mongoCollections: [imageMongoCollection],
    oceanBaseTables: [ImageTableName],
    oceanBaseDdls: [IMAGE_OCEANBASE_DDL]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(ImageRepoToken);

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
            await expect(
              repo.create({
                data: { teamId: createEntityId(), binary: Buffer.from('x') },
                tx
              }),
              label
            ).rejects.toThrow(pattern);
            await expect(repo.deleteById({ id: 'invalid-id', tx }), label).rejects.toThrow(pattern);
            await expect(
              repo.deleteByRelatedIds({ teamId: createEntityId(), relatedIds: [], tx }),
              label
            ).rejects.toThrow(pattern);
            await expect(repo.deleteByTeam({ teamId: 'invalid-team', tx }), label).rejects.toThrow(
              pattern
            );
          }
        } finally {
          foreignTx.dispose('aborted');
          wrongDsTx.dispose('aborted');
        }
      });

      it('deletes 501 relatedIds across chunks without dropping records', async () => {
        const teamId = createEntityId();
        const total = 501;
        const relatedIds = Array.from({ length: total }, (_, i) => `chunk-img-rel-${i}`);
        const now = await getBackendServerNow(ctx);
        const keepId = createEntityId();

        if (ctx.dialect === 'mongo') {
          await Promise.all(
            relatedIds.map((relatedId) =>
              ctx.insertRawRow({
                table: ImageCollectionName,
                row: {
                  _id: new Types.ObjectId(),
                  teamId: new Types.ObjectId(teamId),
                  binary: Buffer.from('x'),
                  createTime: now,
                  metadata: { relatedId }
                }
              })
            )
          );
        } else {
          const obDb = getOceanBaseExecutor<ImageDatabase>({ datasource: 'main' });
          for (let offset = 0; offset < relatedIds.length; offset += 250) {
            await obDb
              .insertInto(ImageTableName)
              .values(
                relatedIds.slice(offset, offset + 250).map((relatedId) => ({
                  _id: createEntityId(),
                  team_id: teamId,
                  related_id: Buffer.from(relatedId, 'utf8'),
                  create_time: now,
                  expired_time: null,
                  binary: Buffer.from('x'),
                  metadata: JSON.stringify({ relatedId })
                }))
              )
              .execute();
          }
        }
        await repo.create({
          data: {
            _id: keepId,
            teamId,
            binary: Buffer.from('keep'),
            metadata: { relatedId: 'keep-rel' }
          }
        });

        expect(await repo.deleteByRelatedIds({ teamId, relatedIds })).toBe(total);
        expect((await repo.findById({ id: keepId, teamId }))?._id).toBe(keepId);
      });

      if (backend.dialect === 'oceanbase') {
        it('uses indexed EXPLAIN plans for OceanBase image lookup and deletion queries', async () => {
          const obDb = getOceanBaseExecutor<ImageDatabase>({ datasource: 'main' });
          const now = await getBackendServerNow(ctx);
          const targetTeamId = createEntityId();
          const targetId = createEntityId();
          const deleteByIdTargetId = createEntityId();
          const overflowRelatedId = `overflow\\${'x'.repeat(520)}`;
          const noiseRows: Array<{
            _id: string;
            team_id: string;
            related_id: Buffer | null;
            create_time: Date;
            expired_time: Date | null;
            binary: Buffer;
            metadata: string;
          }> = Array.from({ length: 600 }, (_, i) => ({
            _id: createEntityId(),
            team_id: i % 3 === 0 ? targetTeamId : createEntityId(),
            related_id: Buffer.from(`noise-rel-${i}`, 'utf8'),
            create_time: now,
            expired_time: null,
            binary: Buffer.from('img'),
            metadata: JSON.stringify({ relatedId: `noise-rel-${i}` })
          }));
          noiseRows.push(
            {
              _id: targetId,
              team_id: targetTeamId,
              related_id: Buffer.from('target-rel', 'utf8'),
              create_time: now,
              expired_time: new Date(now.getTime() + 60_000),
              binary: Buffer.from('target'),
              metadata: JSON.stringify({ relatedId: 'target-rel' })
            },
            {
              _id: deleteByIdTargetId,
              team_id: targetTeamId,
              related_id: Buffer.from('delete-by-id-rel', 'utf8'),
              create_time: now,
              expired_time: null,
              binary: Buffer.from('del-by-id'),
              metadata: JSON.stringify({ relatedId: 'delete-by-id-rel' })
            },
            {
              _id: createEntityId(),
              team_id: targetTeamId,
              related_id: null,
              create_time: now,
              expired_time: null,
              binary: Buffer.from('overflow'),
              metadata: JSON.stringify({ relatedId: overflowRelatedId })
            }
          );
          await obDb.insertInto(ImageTableName).values(noiseRows).execute();
          await sql.raw(`ANALYZE TABLE \`${ImageTableName}\``).execute(obDb);

          const { captureNonTx, explainQueries } = createOceanBaseExplainCapture<ImageDatabase>({
            executor: obDb,
            repoToken: ImageRepoToken
          });

          const findPlans = await explainQueries(
            await captureNonTx(async () => {
              expect((await repo.findById({ id: targetId, teamId: targetTeamId }))?._id).toBe(
                targetId
              );
            })
          );
          expect(findPlans).toHaveLength(1);
          expect(findPlans[0]?.plan).toMatch(/TABLE GET\s*\|\s*images/);
          expect(findPlans[0]?.plan).toContain('range_key([images._id])');
          expect(findPlans[0]?.plan).not.toMatch(/TABLE FULL SCAN/i);

          const delByIdPlans = await explainQueries(
            await captureNonTx(async () => {
              expect(await repo.deleteById({ id: deleteByIdTargetId })).toBe(1);
            })
          );
          expect(delByIdPlans).toHaveLength(1);
          expect(delByIdPlans[0]?.plan).toMatch(/TABLE GET\s*\|\s*images/);
          expect(delByIdPlans[0]?.plan).toContain('range_key([images._id])');
          expect(delByIdPlans[0]?.plan).not.toMatch(/TABLE FULL SCAN/i);

          const delRelatedPlans = await explainQueries(
            await captureNonTx(async () => {
              expect(
                await repo.deleteByRelatedIds({
                  teamId: targetTeamId,
                  relatedIds: ['target-rel', overflowRelatedId]
                })
              ).toBe(2);
            })
          );
          expect(delRelatedPlans).toHaveLength(2);
          for (const plan of delRelatedPlans) {
            expect(plan.plan).toContain('fg_images_team_related');
            expect(plan.plan).not.toMatch(/TABLE FULL SCAN/i);
          }

          const delTeamPlans = await explainQueries(
            await captureNonTx(async () => {
              expect(await repo.deleteByTeam({ teamId: targetTeamId })).toBeGreaterThan(0);
            })
          );
          expect(delTeamPlans).toHaveLength(1);
          expect(delTeamPlans[0]?.plan).toContain('fg_images_team_related');
          expect(delTeamPlans[0]?.plan).not.toMatch(/TABLE FULL SCAN/i);
        });

        it('uses fg_images_team_related without TABLE FULL SCAN and rolls back completely under external tx on skewed multi-tenant data', async () => {
          const obDb = getOceanBaseExecutor<ImageDatabase>({ datasource: 'main' });
          const targetTeamId = createEntityId();
          const targetRelatedId = 'skewed-rel-target';
          const secondaryRelatedId = 'skewed-rel-other';
          const overflowRelatedId = `overflow\\${'x'.repeat(520)}`;
          const now = new Date();
          const rows: Array<{
            _id: string;
            team_id: string;
            related_id: Buffer | null;
            create_time: Date;
            expired_time: Date | null;
            binary: Buffer;
            metadata: string | null;
          }> = [];

          // 构造 78 个团队、19,603 行、目标团队单键命中 1,201 行的倾斜分布，覆盖优化器易退化为全表扫描的中低选择性区间。
          for (let i = 0; i < 1201; i += 1) {
            rows.push({
              _id: createEntityId(),
              team_id: targetTeamId,
              related_id: Buffer.from(targetRelatedId, 'utf8'),
              create_time: now,
              expired_time: null,
              binary: Buffer.from('img'),
              metadata: null
            });
          }
          const noiseTeams = Array.from({ length: 77 }, () => createEntityId());
          const totalNoiseRows = 19_603 - 1201 - 2;
          for (let i = 0; i < totalNoiseRows; i += 1) {
            const teamId = noiseTeams[i % noiseTeams.length]!;
            rows.push({
              _id: createEntityId(),
              team_id: teamId,
              related_id: Buffer.from(`noise-${i % 7}`, 'utf8'),
              create_time: now,
              expired_time: null,
              binary: Buffer.from('img'),
              metadata: null
            });
          }
          rows.push(
            {
              _id: createEntityId(),
              team_id: targetTeamId,
              related_id: Buffer.from(secondaryRelatedId, 'utf8'),
              create_time: now,
              expired_time: null,
              binary: Buffer.from('img'),
              metadata: null
            },
            {
              _id: createEntityId(),
              team_id: targetTeamId,
              related_id: null,
              create_time: now,
              expired_time: null,
              binary: Buffer.from('overflow'),
              metadata: JSON.stringify({ relatedId: overflowRelatedId })
            }
          );

          for (let i = 0; i < rows.length; i += 500) {
            await obDb
              .insertInto(ImageTableName)
              .values(rows.slice(i, i + 500))
              .execute();
          }
          await sql.raw(`ANALYZE TABLE \`${ImageTableName}\``).execute(obDb);

          const { captureRolledBackTx, explainQueries } =
            createOceanBaseExplainCapture<ImageDatabase>({
              executor: obDb,
              repoToken: ImageRepoToken
            });
          const countTeamRows = async () => {
            const row = await obDb
              .selectFrom(ImageTableName)
              .select((eb) => eb.fn.countAll().as('cnt'))
              .where('team_id', '=', targetTeamId)
              .executeTakeFirstOrThrow();
            return Number(row.cnt);
          };
          const initialTeamCount = await countTeamRows();
          expect(initialTeamCount).toBe(1203);

          // 1. 外部 tx deleteByTeam（1,203 行 -> 500 + 500 + 203）
          const txTeamPlans = await explainQueries(
            await captureRolledBackTx(async (tx) => {
              expect(await repo.deleteByTeam({ teamId: targetTeamId, tx })).toBe(1203);
            })
          );
          expect(txTeamPlans).toHaveLength(3);
          for (const entry of txTeamPlans) {
            expect(entry.plan).toContain('fg_images_team_related');
            expect(entry.plan).not.toMatch(/TABLE FULL SCAN/i);
          }
          expect(await countTeamRows()).toBe(initialTeamCount);

          // 2. 外部 tx 单普通键 deleteByRelatedIds（1,201 行 -> 500 + 500 + 201）
          const txSingleRelatedPlans = await explainQueries(
            await captureRolledBackTx(async (tx) => {
              expect(
                await repo.deleteByRelatedIds({
                  teamId: targetTeamId,
                  relatedIds: [targetRelatedId],
                  tx
                })
              ).toBe(1201);
            })
          );
          expect(txSingleRelatedPlans).toHaveLength(3);
          for (const entry of txSingleRelatedPlans) {
            expect(entry.plan).toContain('fg_images_team_related');
            expect(entry.plan).not.toMatch(/TABLE FULL SCAN/i);
          }
          expect(await countTeamRows()).toBe(initialTeamCount);

          // 3. 外部 tx 多普通键 deleteByRelatedIds（1,202 行 -> 500 + 500 + 202）
          const txMultiRelatedPlans = await explainQueries(
            await captureRolledBackTx(async (tx) => {
              expect(
                await repo.deleteByRelatedIds({
                  teamId: targetTeamId,
                  relatedIds: [targetRelatedId, secondaryRelatedId],
                  tx
                })
              ).toBe(1202);
            })
          );
          expect(txMultiRelatedPlans).toHaveLength(3);
          for (const entry of txMultiRelatedPlans) {
            expect(entry.plan).toContain('fg_images_team_related');
            expect(entry.plan).not.toMatch(/TABLE FULL SCAN/i);
          }
          expect(await countTeamRows()).toBe(initialTeamCount);

          // 4. 外部 tx 溢出键 deleteByRelatedIds（1 行）
          const txOverflowPlans = await explainQueries(
            await captureRolledBackTx(async (tx) => {
              expect(
                await repo.deleteByRelatedIds({
                  teamId: targetTeamId,
                  relatedIds: [overflowRelatedId],
                  tx
                })
              ).toBe(1);
            })
          );
          expect(txOverflowPlans).toHaveLength(1);
          expect(txOverflowPlans[0]?.plan).toContain('fg_images_team_related');
          expect(txOverflowPlans[0]?.plan).not.toMatch(/TABLE FULL SCAN/i);
          expect(await countTeamRows()).toBe(initialTeamCount);
        }, 60_000);

        it('round-trips JSON quotes, backslashes, and relatedId under NO_BACKSLASH_ESCAPES', async () => {
          const teamId = createEntityId();
          const specialRelatedId = `rel\\path"'1`;
          const overflowRelatedId = `overflow\\"'${'z'.repeat(520)}`;
          await runInTransaction(async (tx) => {
            const db = getOceanBaseExecutor<ImageDatabase>({ datasource: 'main', tx });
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
              const indexed = await repo.create({
                data: {
                  teamId,
                  binary: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
                  metadata: {
                    mime: 'image/png',
                    relatedId: specialRelatedId,
                    note: 'quote "here" and slash \\here\\'
                  }
                },
                tx
              });
              const overflow = await repo.create({
                data: {
                  teamId,
                  binary: Buffer.from([0xff, 0xd8, 0xff]),
                  metadata: {
                    mime: 'image/jpeg',
                    relatedId: overflowRelatedId,
                    note: 'overflow \\"val\\"'
                  }
                },
                tx
              });

              const loadedIndexed = await repo.findById({ id: indexed._id, teamId, tx });
              expect(loadedIndexed?.metadata).toEqual({
                mime: 'image/png',
                relatedId: specialRelatedId,
                note: 'quote "here" and slash \\here\\'
              });
              const loadedOverflow = await repo.findById({ id: overflow._id, teamId, tx });
              expect(loadedOverflow?.metadata).toEqual({
                mime: 'image/jpeg',
                relatedId: overflowRelatedId,
                note: 'overflow \\"val\\"'
              });

              expect(
                await repo.deleteByRelatedIds({
                  teamId,
                  relatedIds: [specialRelatedId, overflowRelatedId],
                  tx
                })
              ).toBe(2);
              expect(await repo.findById({ id: indexed._id, teamId, tx })).toBeNull();
              expect(await repo.findById({ id: overflow._id, teamId, tx })).toBeNull();
            } finally {
              await sql`SET SESSION sql_mode = ${originalSqlMode}`.execute(db);
            }
          });
        });

        it('bounds non-tx deleteByTeam and deleteByRelatedIds to 500 rows per statement, resumes after mid-batch failure, and keeps external tx atomic', async () => {
          const obDb = getOceanBaseExecutor<ImageDatabase>({ datasource: 'main' });
          const now = await getBackendServerNow(ctx);
          const teamA = createEntityId();
          const teamB = createEntityId();
          const teamC = createEntityId();
          const heavyRelatedId = 'heavy-single-related-id';
          const overflowRelatedId = `heavy-overflow-${'o'.repeat(520)}`;

          const insertBatch = async (
            rows: Array<{
              _id: string;
              team_id: string;
              related_id: Buffer | null;
              create_time: Date;
              expired_time: Date | null;
              binary: Buffer;
              metadata: string;
            }>
          ) => {
            for (let offset = 0; offset < rows.length; offset += 250) {
              await obDb
                .insertInto(ImageTableName)
                .values(rows.slice(offset, offset + 250))
                .execute();
            }
          };

          const countTeamRows = async (teamId: string): Promise<number> => {
            const res = await sql<{
              cnt: string | number;
            }>`SELECT COUNT(*) AS cnt FROM \`images\` WHERE \`team_id\` = ${teamId}`.execute(obDb);
            return Number(res.rows[0]?.cnt ?? 0);
          };

          const makeRows = (teamId: string, count: number, relatedId: string, isOverflow = false) =>
            Array.from({ length: count }, () => ({
              _id: createEntityId(),
              team_id: teamId,
              related_id: isOverflow ? null : Buffer.from(relatedId, 'utf8'),
              create_time: now,
              expired_time: null,
              binary: Buffer.from('b'),
              metadata: JSON.stringify({ relatedId })
            }));

          const otherTeamKeep = makeRows(teamB, 3, heavyRelatedId);
          const siblingRelatedKeep = makeRows(teamA, 2, 'keep-rel-in-team-a');
          await insertBatch([
            ...makeRows(teamA, 1050, heavyRelatedId),
            ...otherTeamKeep,
            ...siblingRelatedKeep
          ]);

          const executor = obDb.getExecutor();
          const capturedLimits: Array<number | undefined> = [];
          const deleteCounts: number[] = [];
          const origExecuteQuery = executor.executeQuery.bind(executor);
          const spy = vi.spyOn(executor, 'executeQuery').mockImplementation(async (query, id) => {
            const result = await origExecuteQuery(query, id);
            if (query.sql.startsWith('delete from `images`')) {
              const limitMatch = query.sql.match(/limit \?$/i);
              capturedLimits.push(limitMatch ? Number(query.parameters.at(-1)) : undefined);
              deleteCounts.push(Number(result.numAffectedRows ?? 0n));
            }
            return result;
          });

          try {
            // 1. 单 relatedId 1,050 行：必须拆分为 3 条 <= 500 行的有界 DELETE，他队与同队其他 relatedId 不受影响
            expect(
              await repo.deleteByRelatedIds({ teamId: teamA, relatedIds: [heavyRelatedId] })
            ).toBe(1050);
            expect(capturedLimits).toEqual([500, 500, 500]);
            expect(deleteCounts).toEqual([500, 500, 50]);
            expect(await countTeamRows(teamA)).toBe(2);
            expect(await countTeamRows(teamB)).toBe(3);

            // 2. 单 overflow relatedId（>512 字符）550 行：同样分批删除
            await insertBatch(makeRows(teamA, 550, overflowRelatedId, true));
            capturedLimits.length = 0;
            deleteCounts.length = 0;
            expect(
              await repo.deleteByRelatedIds({ teamId: teamA, relatedIds: [overflowRelatedId] })
            ).toBe(550);
            expect(capturedLimits).toEqual([500, 500]);
            expect(deleteCounts).toEqual([500, 50]);
            expect(await countTeamRows(teamA)).toBe(2);
            expect(await countTeamRows(teamB)).toBe(3);

            // 3. 单 teamId 1,050 行：批 1 提交后注入失败，确认仅剩 550 行，重试后清零剩余且他队不受影响
            await insertBatch(makeRows(teamA, 1048, 'team-bulk'));
            expect(await countTeamRows(teamA)).toBe(1050);
            capturedLimits.length = 0;
            deleteCounts.length = 0;
            let deleteAttempts = 0;
            spy.mockImplementation(async (query, id) => {
              if (query.sql.startsWith('delete from `images`')) {
                deleteAttempts += 1;
                if (deleteAttempts === 2) {
                  throw new Error('injected mid-batch failure');
                }
              }
              const result = await origExecuteQuery(query, id);
              if (query.sql.startsWith('delete from `images`')) {
                const limitMatch = query.sql.match(/limit \?$/i);
                capturedLimits.push(limitMatch ? Number(query.parameters.at(-1)) : undefined);
                deleteCounts.push(Number(result.numAffectedRows ?? 0n));
              }
              return result;
            });

            await expect(repo.deleteByTeam({ teamId: teamA })).rejects.toThrow(
              'injected mid-batch failure'
            );
            expect(capturedLimits).toEqual([500]);
            expect(deleteCounts).toEqual([500]);
            expect(await countTeamRows(teamA)).toBe(550);
            expect(await countTeamRows(teamB)).toBe(3);

            capturedLimits.length = 0;
            deleteCounts.length = 0;
            spy.mockImplementation(async (query, id) => {
              const result = await origExecuteQuery(query, id);
              if (query.sql.startsWith('delete from `images`')) {
                const limitMatch = query.sql.match(/limit \?$/i);
                capturedLimits.push(limitMatch ? Number(query.parameters.at(-1)) : undefined);
                deleteCounts.push(Number(result.numAffectedRows ?? 0n));
              }
              return result;
            });
            expect(await repo.deleteByTeam({ teamId: teamA })).toBe(550);
            expect(capturedLimits).toEqual([500, 500]);
            expect(deleteCounts).toEqual([500, 50]);
            expect(await countTeamRows(teamA)).toBe(0);
            expect(await countTeamRows(teamB)).toBe(3);
          } finally {
            spy.mockRestore();
          }

          // 4. 外部事务内按 LIMIT 500 分批执行以防优化器退化，同时全部留在调用方事务内，抛错回滚后 550 行完整保留
          await insertBatch(makeRows(teamC, 550, 'tx-atomic-rel'));
          const txSqls: string[] = [];
          await expect(
            runInTransaction(
              async (tx) => {
                const txDb = getOceanBaseExecutor<ImageDatabase>({ datasource: 'main', tx });
                const txSpy = vi.spyOn(txDb.getExecutor(), 'executeQuery');
                try {
                  expect(await repo.deleteByTeam({ teamId: teamC, tx })).toBe(550);
                  for (const call of txSpy.mock.calls) {
                    if (call[0]?.sql.startsWith('delete from `images`')) {
                      txSqls.push(call[0].sql);
                    }
                  }
                } finally {
                  txSpy.mockRestore();
                }
                throw new Error('rollback team delete');
              },
              { repos: [ImageRepoToken] }
            )
          ).rejects.toThrow('rollback team delete');
          expect(txSqls).toHaveLength(2);
          for (const stmt of txSqls) {
            expect(stmt).toMatch(/limit \?/i);
          }
          expect(await countTeamRows(teamC)).toBe(550);

          txSqls.length = 0;
          await expect(
            runInTransaction(
              async (tx) => {
                const txDb = getOceanBaseExecutor<ImageDatabase>({ datasource: 'main', tx });
                const txSpy = vi.spyOn(txDb.getExecutor(), 'executeQuery');
                try {
                  expect(
                    await repo.deleteByRelatedIds({
                      teamId: teamC,
                      relatedIds: ['tx-atomic-rel'],
                      tx
                    })
                  ).toBe(550);
                  for (const call of txSpy.mock.calls) {
                    if (call[0]?.sql.startsWith('delete from `images`')) {
                      txSqls.push(call[0].sql);
                    }
                  }
                } finally {
                  txSpy.mockRestore();
                }
                throw new Error('rollback related delete');
              },
              { repos: [ImageRepoToken] }
            )
          ).rejects.toThrow('rollback related delete');
          expect(txSqls).toHaveLength(2);
          for (const stmt of txSqls) {
            expect(stmt).toMatch(/limit \?/i);
          }
          expect(await countTeamRows(teamC)).toBe(550);
        }, 60_000);
      }

      it('normalizes IDs, binary subarrays (no slab leak), BSON Binary reads, optional Dates, and legacy metadata nulls', async () => {
        const id = createEntityId();
        const teamId = createEntityId();
        const createTime = new Date(Date.now() - 10 * 60 * 1000);
        const expiredTime = new Date(Date.now() + 60 * 60 * 1000);
        // 构造带有非零 byteOffset 的 Uint8Array 切片，验证序列化与回读严格保持精确字节边界。
        const outerSlab = new Uint8Array([0x00, 0xff, 0xd8, 0xff, 0xe0, 0x99]);
        const slicedPayload = outerSlab.subarray(1, 5);
        const expectedBuffer = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);

        const created = await repo.create({
          data: {
            _id: id.toUpperCase(),
            teamId: teamId.toUpperCase(),
            binary: slicedPayload,
            createTime,
            expiredTime,
            metadata: {
              mime: 'image/jpeg',
              relatedId: 'rel-001',
              legacyExtra: 'preserved'
            }
          }
        });

        expect(created._id).toBe(id);
        expect(created.teamId).toBe(teamId);
        expect(Buffer.isBuffer(created.binary)).toBe(true);
        expect(Object.getPrototypeOf(created.binary)).toBe(Buffer.prototype);
        expect(created.binary.equals(expectedBuffer)).toBe(true);
        expect(created.binary.byteLength).toBe(4);
        expect(created.createTime).toEqual(createTime);
        expect(created.expiredTime).toEqual(expiredTime);
        expect(created.metadata).toEqual({
          mime: 'image/jpeg',
          relatedId: 'rel-001',
          legacyExtra: 'preserved'
        });

        // 大小写 EntityId 均可读出；附带 teamId 时隔离异团队访问
        const loaded = await repo.findById({ id: id.toUpperCase(), teamId: teamId.toUpperCase() });
        expect(loaded).not.toBeNull();
        expect(loaded?._id).toBe(id);
        expect(loaded?.teamId).toBe(teamId);
        expect(Buffer.isBuffer(loaded?.binary)).toBe(true);
        expect(Object.getPrototypeOf(loaded?.binary)).toBe(Buffer.prototype);
        expect(loaded?.binary.equals(expectedBuffer)).toBe(true);
        expect(loaded?.metadata).toEqual({
          mime: 'image/jpeg',
          relatedId: 'rel-001',
          legacyExtra: 'preserved'
        });

        expect(await repo.findById({ id, teamId: createEntityId() })).toBeNull();
        expect(await repo.findById({ id: 'invalid-id' })).toBeNull();
        expect(await repo.findById({ id, teamId: 'invalid-team' })).toBeNull();

        // 存量历史文档中缺失或为 null 的可选日期/metadata 字段需归一化为 undefined，且不丢失透传字段
        const legacyNullFieldsId = createEntityId();
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: ImageCollectionName,
                row: {
                  _id: new Types.ObjectId(legacyNullFieldsId),
                  teamId: new Types.ObjectId(teamId),
                  binary: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
                  createTime: null,
                  expiredTime: null,
                  metadata: {
                    mime: null,
                    relatedId: null,
                    legacyTag: 'v1'
                  }
                }
              }
            : {
                table: ImageTableName,
                row: {
                  _id: legacyNullFieldsId,
                  team_id: teamId,
                  related_id: null,
                  binary: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
                  create_time: null,
                  expired_time: null,
                  metadata: JSON.stringify({
                    mime: null,
                    relatedId: null,
                    legacyTag: 'v1'
                  })
                }
              }
        );
        const legacyNullRow = await repo.findById({ id: legacyNullFieldsId });
        expect(legacyNullRow).not.toBeNull();
        expect(legacyNullRow?.createTime).toBeUndefined();
        expect(legacyNullRow?.expiredTime).toBeUndefined();
        expect(legacyNullRow?.metadata).toEqual({
          mime: undefined,
          relatedId: null,
          legacyTag: 'v1'
        });

        const legacyNullMetaId = createEntityId();
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: ImageCollectionName,
                row: {
                  _id: new Types.ObjectId(legacyNullMetaId),
                  teamId: new Types.ObjectId(teamId),
                  binary: Buffer.from([0x47, 0x49, 0x46, 0x38]),
                  metadata: null
                }
              }
            : {
                table: ImageTableName,
                row: {
                  _id: legacyNullMetaId,
                  team_id: teamId,
                  related_id: null,
                  binary: Buffer.from([0x47, 0x49, 0x46, 0x38]),
                  metadata: null
                }
              }
        );
        const legacyNullMetaRow = await repo.findById({ id: legacyNullMetaId });
        expect(legacyNullMetaRow?.metadata).toBeUndefined();
      });

      it('wraps duplicate _id conflict into DbUniqueConflictError', async () => {
        const duplicatedId = createEntityId();
        const teamId = createEntityId();

        await repo.create({
          data: {
            _id: duplicatedId,
            teamId,
            binary: Buffer.from('first-image')
          }
        });

        let caught: unknown;
        try {
          await repo.create({
            data: {
              _id: duplicatedId,
              teamId,
              binary: Buffer.from('second-image')
            }
          });
        } catch (error) {
          caught = error;
        }

        expect(caught).toBeInstanceOf(DbUniqueConflictError);
        if (caught instanceof DbUniqueConflictError) {
          expect(caught.code).toBe('DB_UNIQUE_CONFLICT');
          expect(caught.table).toBe(ImageCollectionName);
        }
      });

      it('fails fast on corrupted single rows', async () => {
        const teamId = createEntityId();

        const badBinaryId = createEntityId();
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: ImageCollectionName,
                row: {
                  _id: new Types.ObjectId(badBinaryId),
                  teamId: new Types.ObjectId(teamId),
                  binary: 'not-a-buffer',
                  createTime: new Date()
                }
              }
            : {
                table: ImageTableName,
                row: {
                  _id: badBinaryId,
                  team_id: teamId,
                  binary: null,
                  create_time: new Date()
                }
              }
        );
        await expect(repo.findById({ id: badBinaryId })).rejects.toBeInstanceOf(
          DbRecordCorruptedError
        );

        const badMetaOrDateId = createEntityId();
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: ImageCollectionName,
                row: {
                  _id: new Types.ObjectId(badMetaOrDateId),
                  teamId: new Types.ObjectId(teamId),
                  binary: Buffer.from('ok'),
                  createTime: '2026-01-01T00:00:00.000Z'
                }
              }
            : {
                table: ImageTableName,
                row: {
                  _id: badMetaOrDateId,
                  team_id: teamId,
                  binary: Buffer.from('ok'),
                  create_time: new Date(),
                  metadata: JSON.stringify('corrupted-non-object-metadata')
                }
              }
        );
        await expect(repo.findById({ id: badMetaOrDateId })).rejects.toBeInstanceOf(
          DbRecordCorruptedError
        );
      });

      it('enforces required valid teamId on CreateImageWriteSchema and repo.create', async () => {
        const missingTeamId = CreateImageWriteSchema.safeParse({
          binary: Buffer.from('x')
        });
        expect(missingTeamId.success).toBe(false);
        if (!missingTeamId.success) {
          expect(missingTeamId.error.issues[0]?.path).toEqual(['teamId']);
          expect(missingTeamId.error.issues[0]?.code).toBe('invalid_type');
        }

        const nullTeamId = CreateImageWriteSchema.safeParse({
          teamId: null,
          binary: Buffer.from('x')
        });
        expect(nullTeamId.success).toBe(false);
        if (!nullTeamId.success) {
          expect(nullTeamId.error.issues[0]?.path).toEqual(['teamId']);
          expect(nullTeamId.error.issues[0]?.code).toBe('invalid_type');
        }

        let createErr: unknown;
        try {
          await repo.create({
            data: {
              teamId: 'not-a-valid-team-id',
              binary: Buffer.from('x')
            }
          });
        } catch (error) {
          createErr = error;
        }
        expect(createErr).toBeInstanceOf(ZodError);
        if (createErr instanceof ZodError) {
          expect(createErr.issues[0]?.path).toEqual(['teamId']);
          expect(createErr.issues[0]?.code).toBe('invalid_format');
        }
      });

      if (backend.dialect === 'mongo') {
        it('reads legacy Mongo docs with missing or null teamId while preserving tenant isolation and failing fast on malformed teamId', async () => {
          const teamId = createEntityId();
          const serverNow = await getBackendServerNow(ctx);
          const missingTeamImgId = createEntityId();
          const nullTeamImgId = createEntityId();
          const expiredMissingTeamImgId = createEntityId();
          const pngPayload = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
          const jpegPayload = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);

          await ctx.insertRawRow({
            table: ImageCollectionName,
            row: {
              _id: new Types.ObjectId(missingTeamImgId),
              userId: new Types.ObjectId(),
              binary: pngPayload,
              createTime: serverNow,
              metadata: { mime: 'image/png', relatedId: 'legacy-rel' }
            }
          });
          await ctx.insertRawRow({
            table: ImageCollectionName,
            row: {
              _id: new Types.ObjectId(nullTeamImgId),
              teamId: null,
              binary: jpegPayload,
              createTime: serverNow,
              metadata: { mime: 'image/jpeg' }
            }
          });
          await ctx.insertRawRow({
            table: ImageCollectionName,
            row: {
              _id: new Types.ObjectId(expiredMissingTeamImgId),
              binary: Buffer.from('expired-legacy'),
              createTime: new Date(serverNow.getTime() - 10_000),
              expiredTime: new Date(serverNow.getTime() - 1_500)
            }
          });

          // 1. 无 teamId 条件读取（含只读副本偏好）正常返回，teamId 归一为 undefined
          const missingTeamRow = await repo.findById({
            id: missingTeamImgId,
            useReadReplica: true
          });
          expect(missingTeamRow).not.toBeNull();
          expect(missingTeamRow?._id).toBe(missingTeamImgId);
          expect(missingTeamRow?.teamId).toBeUndefined();
          expect(missingTeamRow?.binary.equals(pngPayload)).toBe(true);
          expect(missingTeamRow?.metadata).toEqual({ mime: 'image/png', relatedId: 'legacy-rel' });

          const nullTeamRow = await repo.findById({ id: nullTeamImgId, useReadReplica: true });
          expect(nullTeamRow).not.toBeNull();
          expect(nullTeamRow?._id).toBe(nullTeamImgId);
          expect(nullTeamRow?.teamId).toBeUndefined();
          expect(nullTeamRow?.binary.equals(jpegPayload)).toBe(true);

          // 2. 已过期的无 teamId 历史文档仍被 $$NOW 过滤
          expect(await repo.findById({ id: expiredMissingTeamImgId })).toBeNull();

          // 3. 租户维度读写删仍严格隔离，不会命中或误删无 teamId 历史记录
          expect(await repo.findById({ id: missingTeamImgId, teamId })).toBeNull();
          expect(await repo.findById({ id: nullTeamImgId, teamId })).toBeNull();
          expect(await repo.deleteByRelatedIds({ teamId, relatedIds: ['legacy-rel'] })).toBe(0);
          expect(await repo.deleteByTeam({ teamId })).toBe(0);
          expect((await repo.findById({ id: missingTeamImgId }))?._id).toBe(missingTeamImgId);

          // 4. 非空非法 teamId 仍 fail-fast 抛出 DbRecordCorruptedError 并指向 teamId
          for (const malformedTeamId of ['not-an-object-id', '', 12345]) {
            const badTeamImgId = createEntityId();
            await ctx.insertRawRow({
              table: ImageCollectionName,
              row: {
                _id: new Types.ObjectId(badTeamImgId),
                teamId: malformedTeamId,
                binary: Buffer.from('bad-team'),
                createTime: serverNow
              }
            });

            let corruptedErr: unknown;
            try {
              await repo.findById({ id: badTeamImgId });
            } catch (error) {
              corruptedErr = error;
            }
            expect(corruptedErr).toBeInstanceOf(DbRecordCorruptedError);
            if (corruptedErr instanceof DbRecordCorruptedError) {
              expect(corruptedErr.cause).toBeInstanceOf(ZodError);
              if (corruptedErr.cause instanceof ZodError) {
                expect(
                  corruptedErr.cause.issues.some((issue) => issue.path.join('.') === 'teamId')
                ).toBe(true);
              }
            }
          }

          // 5. 按 _id 删除仍可清理无 teamId 历史文档
          expect(await repo.deleteById({ id: missingTeamImgId })).toBe(1);
          expect(await repo.findById({ id: missingTeamImgId })).toBeNull();
        });
      }

      it('deletes by id, relatedIds (tenant-scoped & deduplicated), and teamId', async () => {
        const teamA = createEntityId();
        const teamB = createEntityId();

        const imgA1 = await repo.create({
          data: { teamId: teamA, binary: Buffer.from('a1'), metadata: { relatedId: 'rel-1' } }
        });
        const imgA2 = await repo.create({
          data: { teamId: teamA, binary: Buffer.from('a2'), metadata: { relatedId: 'rel-1' } }
        });
        const imgA3 = await repo.create({
          data: { teamId: teamA, binary: Buffer.from('a3'), metadata: { relatedId: 'rel-2' } }
        });
        const longRelatedId = `https://example.com/assets/${'segment-'.repeat(80)}end`;
        const imgALongRel = await repo.create({
          data: {
            teamId: teamA,
            binary: Buffer.from('a-long'),
            metadata: { relatedId: longRelatedId }
          }
        });
        const imgAEmptyRel = await repo.create({
          data: { teamId: teamA, binary: Buffer.from('a-empty'), metadata: { relatedId: '' } }
        });
        const imgAStandalone = await repo.create({
          data: { teamId: teamA, binary: Buffer.from('a4'), metadata: { mime: 'image/png' } }
        });
        const imgB1 = await repo.create({
          data: { teamId: teamB, binary: Buffer.from('b1'), metadata: { relatedId: 'rel-1' } }
        });

        expect(await repo.deleteById({ id: 'not-an-id' })).toBe(0);
        expect(await repo.deleteByRelatedIds({ teamId: 'bad-team', relatedIds: ['rel-1'] })).toBe(
          0
        );
        expect(await repo.deleteByRelatedIds({ teamId: teamA, relatedIds: [] })).toBe(0);
        expect(await repo.deleteByTeam({ teamId: 'bad-team' })).toBe(0);

        // 按 relatedIds 删除需严格限定 teamId（支持空串与 >512 长 relatedId），并保留同团队无关记录及他团队同 relatedId 记录
        expect(
          await repo.deleteByRelatedIds({
            teamId: teamA,
            relatedIds: ['rel-1', 'rel-1', '', longRelatedId]
          })
        ).toBe(4);
        expect(await repo.findById({ id: imgA1._id })).toBeNull();
        expect(await repo.findById({ id: imgA2._id })).toBeNull();
        expect(await repo.findById({ id: imgALongRel._id })).toBeNull();
        expect(await repo.findById({ id: imgAEmptyRel._id })).toBeNull();
        expect(await repo.findById({ id: imgA3._id })).not.toBeNull();
        expect(await repo.findById({ id: imgAStandalone._id })).not.toBeNull();
        expect(await repo.findById({ id: imgB1._id })).not.toBeNull();

        // 单条 deleteById 幂等返回删除数
        expect(await repo.deleteById({ id: imgA3._id })).toBe(1);
        expect(await repo.deleteById({ id: imgA3._id })).toBe(0);

        // deleteByTeam 仅删除目标团队剩余图片
        expect(await repo.deleteByTeam({ teamId: teamA })).toBe(1);
        expect(await repo.findById({ id: imgAStandalone._id })).toBeNull();
        expect(await repo.findById({ id: imgB1._id })).not.toBeNull();

        // NO-PAD 尾空格区分：deleteByRelatedIds('rel-space ') 不得误删 'rel-space'
        const imgNoSpace = await repo.create({
          data: { teamId: teamA, binary: Buffer.from('ns'), metadata: { relatedId: 'rel-space' } }
        });
        expect(await repo.deleteByRelatedIds({ teamId: teamA, relatedIds: ['rel-space '] })).toBe(
          0
        );
        expect((await repo.findById({ id: imgNoSpace._id, teamId: teamA }))?._id).toBe(
          imgNoSpace._id
        );
        expect(await repo.deleteByRelatedIds({ teamId: teamA, relatedIds: ['rel-space'] })).toBe(1);
        expect(await repo.findById({ id: imgNoSpace._id, teamId: teamA })).toBeNull();

        // 超长 metadata.relatedId（2049B 4 字节 Emoji 与 >4KiB 含反斜杠/尾空格）须无 1406 并按精确字节删除
        for (const largeRelatedId of [`a${'😀'.repeat(512)}`, `img\\rel'"${'k'.repeat(4_097)} `]) {
          const createdLarge = await repo.create({
            data: {
              teamId: teamA,
              binary: Buffer.from('large'),
              metadata: { relatedId: largeRelatedId }
            }
          });
          expect((await repo.findById({ id: createdLarge._id, teamId: teamA }))?.metadata).toEqual({
            relatedId: largeRelatedId
          });
          const spacedLarge = largeRelatedId.endsWith(' ')
            ? largeRelatedId.trimEnd()
            : `${largeRelatedId} `;
          expect(await repo.deleteByRelatedIds({ teamId: teamA, relatedIds: [spacedLarge] })).toBe(
            0
          );
          expect(
            await repo.deleteByRelatedIds({ teamId: teamA, relatedIds: [largeRelatedId] })
          ).toBe(1);
          expect(await repo.findById({ id: createdLarge._id, teamId: teamA })).toBeNull();
        }
      });

      it('filters expired images inline via DB server clock while preserving permanent/legacy docs and failing fast on corrupted rows', async () => {
        const teamId = createEntityId();
        const serverNow = await getBackendServerNow(ctx);
        const expiredId = createEntityId();
        const expiredJsonNullMetaId = createEntityId();
        const expiredJsonStringNullMetaId = createEntityId();
        const expiredJsonStringObjMetaId = createEntityId();
        const expiredInvalidMimeMetaId = createEntityId();
        const activeJsonNullMetaId = createEntityId();
        const expiredBadMetaId = createEntityId();
        const permanentId = createEntityId();
        const activeId = createEntityId();
        const corruptedId = createEntityId();

        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: ImageCollectionName,
                row: {
                  _id: new Types.ObjectId(expiredId),
                  teamId: new Types.ObjectId(teamId),
                  binary: Buffer.from('expired-img'),
                  createTime: new Date(serverNow.getTime() - 10_000),
                  expiredTime: new Date(serverNow.getTime() - 1_500)
                }
              }
            : {
                table: ImageTableName,
                row: {
                  _id: expiredId,
                  team_id: teamId,
                  binary: Buffer.from('expired-img'),
                  create_time: new Date(serverNow.getTime() - 10_000),
                  expired_time: new Date(serverNow.getTime() - 1_500)
                }
              }
        );
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: ImageCollectionName,
                row: {
                  _id: new Types.ObjectId(permanentId),
                  teamId: new Types.ObjectId(teamId),
                  binary: Buffer.from('permanent-img'),
                  createTime: new Date(serverNow.getTime() - 10_000)
                }
              }
            : {
                table: ImageTableName,
                row: {
                  _id: permanentId,
                  team_id: teamId,
                  binary: Buffer.from('permanent-img'),
                  create_time: new Date(serverNow.getTime() - 10_000),
                  expired_time: null
                }
              }
        );
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: ImageCollectionName,
                row: {
                  _id: new Types.ObjectId(activeId),
                  teamId: new Types.ObjectId(teamId),
                  binary: Buffer.from('active-img'),
                  createTime: new Date(serverNow.getTime() - 10_000),
                  expiredTime: new Date(serverNow.getTime() + 60 * 60 * 1000)
                }
              }
            : {
                table: ImageTableName,
                row: {
                  _id: activeId,
                  team_id: teamId,
                  binary: Buffer.from('active-img'),
                  create_time: new Date(serverNow.getTime() - 10_000),
                  expired_time: new Date(serverNow.getTime() + 60 * 60 * 1000)
                }
              }
        );
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: ImageCollectionName,
                row: {
                  _id: new Types.ObjectId(corruptedId),
                  teamId: new Types.ObjectId(teamId),
                  binary: Buffer.from('bad-date-img'),
                  createTime: serverNow,
                  expiredTime: '2026-01-01T00:00:00.000Z'
                }
              }
            : {
                table: ImageTableName,
                row: {
                  _id: corruptedId,
                  team_id: teamId,
                  binary: null,
                  create_time: serverNow,
                  expired_time: new Date(serverNow.getTime() - 1_500)
                }
              }
        );
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: ImageCollectionName,
                row: {
                  _id: new Types.ObjectId(expiredJsonNullMetaId),
                  teamId: new Types.ObjectId(teamId),
                  binary: Buffer.from('expired-null-meta'),
                  createTime: new Date(serverNow.getTime() - 10_000),
                  expiredTime: new Date(serverNow.getTime() - 1_500),
                  metadata: null
                }
              }
            : {
                table: ImageTableName,
                row: {
                  _id: expiredJsonNullMetaId,
                  team_id: teamId,
                  binary: Buffer.from('expired-null-meta'),
                  create_time: new Date(serverNow.getTime() - 10_000),
                  expired_time: new Date(serverNow.getTime() - 1_500),
                  metadata: 'null'
                }
              }
        );
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: ImageCollectionName,
                row: {
                  _id: new Types.ObjectId(expiredBadMetaId),
                  teamId: new Types.ObjectId(teamId),
                  binary: Buffer.from('expired-bad-meta'),
                  createTime: new Date(serverNow.getTime() - 10_000),
                  expiredTime: new Date(serverNow.getTime() - 1_500),
                  metadata: 'bad-meta'
                }
              }
            : {
                table: ImageTableName,
                row: {
                  _id: expiredBadMetaId,
                  team_id: teamId,
                  binary: Buffer.from('expired-bad-meta'),
                  create_time: new Date(serverNow.getTime() - 10_000),
                  expired_time: new Date(serverNow.getTime() - 1_500),
                  metadata: JSON.stringify('bad-meta')
                }
              }
        );

        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: ImageCollectionName,
                row: {
                  _id: new Types.ObjectId(expiredJsonStringNullMetaId),
                  teamId: new Types.ObjectId(teamId),
                  binary: Buffer.from('expired-str-null-meta'),
                  createTime: new Date(serverNow.getTime() - 10_000),
                  expiredTime: new Date(serverNow.getTime() - 1_500),
                  metadata: 'null'
                }
              }
            : {
                table: ImageTableName,
                row: {
                  _id: expiredJsonStringNullMetaId,
                  team_id: teamId,
                  binary: Buffer.from('expired-str-null-meta'),
                  create_time: new Date(serverNow.getTime() - 10_000),
                  expired_time: new Date(serverNow.getTime() - 1_500),
                  metadata: JSON.stringify('null')
                }
              }
        );
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: ImageCollectionName,
                row: {
                  _id: new Types.ObjectId(expiredJsonStringObjMetaId),
                  teamId: new Types.ObjectId(teamId),
                  binary: Buffer.from('expired-str-obj-meta'),
                  createTime: new Date(serverNow.getTime() - 10_000),
                  expiredTime: new Date(serverNow.getTime() - 1_500),
                  metadata: '{}'
                }
              }
            : {
                table: ImageTableName,
                row: {
                  _id: expiredJsonStringObjMetaId,
                  team_id: teamId,
                  binary: Buffer.from('expired-str-obj-meta'),
                  create_time: new Date(serverNow.getTime() - 10_000),
                  expired_time: new Date(serverNow.getTime() - 1_500),
                  metadata: JSON.stringify('{}')
                }
              }
        );
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: ImageCollectionName,
                row: {
                  _id: new Types.ObjectId(expiredInvalidMimeMetaId),
                  teamId: new Types.ObjectId(teamId),
                  binary: Buffer.from('expired-bad-mime-meta'),
                  createTime: new Date(serverNow.getTime() - 10_000),
                  expiredTime: new Date(serverNow.getTime() - 1_500),
                  metadata: { mime: 123 }
                }
              }
            : {
                table: ImageTableName,
                row: {
                  _id: expiredInvalidMimeMetaId,
                  team_id: teamId,
                  binary: Buffer.from('expired-bad-mime-meta'),
                  create_time: new Date(serverNow.getTime() - 10_000),
                  expired_time: new Date(serverNow.getTime() - 1_500),
                  metadata: JSON.stringify({ mime: 123 })
                }
              }
        );
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: ImageCollectionName,
                row: {
                  _id: new Types.ObjectId(activeJsonNullMetaId),
                  teamId: new Types.ObjectId(teamId),
                  binary: Buffer.from('active-null-meta'),
                  createTime: new Date(serverNow.getTime() - 10_000),
                  expiredTime: new Date(serverNow.getTime() + 60 * 60 * 1000),
                  metadata: null
                }
              }
            : {
                table: ImageTableName,
                row: {
                  _id: activeJsonNullMetaId,
                  team_id: teamId,
                  binary: Buffer.from('active-null-meta'),
                  create_time: new Date(serverNow.getTime() - 10_000),
                  expired_time: new Date(serverNow.getTime() + 60 * 60 * 1000),
                  metadata: 'null'
                }
              }
        );

        expect(await repo.findById({ id: expiredId, teamId })).toBeNull();
        expect(await repo.findById({ id: expiredJsonNullMetaId, teamId })).toBeNull();
        const activeJsonNullRow = await repo.findById({ id: activeJsonNullMetaId, teamId });
        expect(activeJsonNullRow?._id).toBe(activeJsonNullMetaId);
        expect(activeJsonNullRow?.metadata).toBeUndefined();
        expect((await repo.findById({ id: permanentId, teamId }))?._id).toBe(permanentId);
        expect((await repo.findById({ id: activeId, teamId }))?._id).toBe(activeId);
        await expect(repo.findById({ id: corruptedId, teamId })).rejects.toBeInstanceOf(
          DbRecordCorruptedError
        );
        await expect(repo.findById({ id: expiredBadMetaId, teamId })).rejects.toBeInstanceOf(
          DbRecordCorruptedError
        );
        await expect(
          repo.findById({ id: expiredJsonStringNullMetaId, teamId })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);
        await expect(
          repo.findById({ id: expiredJsonStringObjMetaId, teamId })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);
        await expect(
          repo.findById({ id: expiredInvalidMimeMetaId, teamId })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);
      });

      it('commits with ordered afterCommit hooks and rolls back cleanly on transaction error', async () => {
        const teamId = createEntityId();
        const events: string[] = [];

        const committed = await runInTransaction(async (tx) => {
          const row = await repo.create({
            data: {
              teamId,
              binary: Buffer.from('tx-committed'),
              metadata: { mime: 'image/png', relatedId: 'tx-rel' }
            },
            tx
          });
          tx.afterCommit(() => {
            events.push(`created:${row._id}`);
          });
          return row;
        });

        expect(events).toEqual([`created:${committed._id}`]);
        expect((await repo.findById({ id: committed._id }))?._id).toBe(committed._id);

        const abortedHook = vi.fn();
        const rolledBackRelatedId = `tx-rollback-${createEntityId()}`;
        await expect(
          runInTransaction(async (tx) => {
            await repo.create({
              data: {
                teamId,
                binary: Buffer.from('tx-aborted'),
                metadata: { relatedId: rolledBackRelatedId }
              },
              tx
            });
            await repo.deleteById({ id: committed._id, tx });
            tx.afterCommit(abortedHook);
            throw new Error('simulated tx failure');
          })
        ).rejects.toThrow('simulated tx failure');

        expect(abortedHook).not.toHaveBeenCalled();
        expect((await repo.findById({ id: committed._id }))?._id).toBe(committed._id);
        expect(await repo.deleteByRelatedIds({ teamId, relatedIds: [rolledBackRelatedId] })).toBe(
          0
        );
      });
    });
  }
});

describe('ImageRepository legacy upgrade, index zero-drift, query explain & hybrid mode', () => {
  it('upgrades legacy MongoDB image collection in-place with zero index drift and bidirectional read/write compatibility', async () => {
    const harness = await createMongoTestHarness({ collections: [] });
    try {
      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) {
        return;
      }

      // 模拟迁移前 packages/service/common/file/image/schema.ts 的 2 参数 Model 注册（自动复数化为 images）
      const legacySchema = new Schema(
        {
          teamId: { type: Schema.Types.ObjectId, ref: 'teams', required: true },
          createTime: { type: Date, default: () => new Date() },
          expiredTime: Date,
          binary: Buffer,
          metadata: Object
        },
        { autoIndex: false }
      );
      legacySchema.index({ expiredTime: 1 }, { expireAfterSeconds: 60 * 60 });
      legacySchema.index({ type: 1 });
      legacySchema.index({ teamId: 1, 'metadata.relatedId': 1 });
      legacySchema.index(
        { createTime: 1 },
        { partialFilterExpression: { 'metadata.relatedId': { $exists: true } } }
      );

      // 使用独立 Mongoose 实例验证 2 参数 Model 复数化结果与 ImageCollectionName 一致
      const probeClient = new Mongoose();
      const pluralProbeModel = probeClient.model('image', new Schema({}, { autoIndex: false }));
      expect(pluralProbeModel.collection.name).toBe(ImageCollectionName);

      const legacyModel = harness.client.model('legacy_image_probe', legacySchema, 'images');
      await legacyModel.createCollection();
      await legacyModel.createIndexes();

      const teamId = new Types.ObjectId();
      const legacyCreated = await legacyModel.create({
        teamId,
        binary: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
        metadata: { mime: 'image/jpeg', relatedId: 'legacy-rel' }
      });

      const collection = db.collection(ImageCollectionName);
      const indexesBefore = await collection.indexes();

      // 执行新 DAL 集合的只增索引同步与核对，验证零创建、零漂移、零冗余
      const syncReport = await syncMongoCollectionIndexes({
        client: harness.client,
        collections: [imageMongoCollection]
      });
      expect(syncReport.errors).toEqual([]);
      expect(syncReport.created).toEqual([]);
      expect(syncReport.ttlUpdated).toEqual([]);
      expect(syncReport.optionDriftWarnings).toEqual([]);

      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [imageMongoCollection]
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);

      const indexesAfter = await collection.indexes();
      expect(indexesAfter).toEqual(indexesBefore);

      // 绑定新 DAL 仓储验证双向读写兼容与物理 BSON 类型完全一致
      const repo = injectRepo(ImageRepoToken);
      const oldReadByNew = await repo.findById({
        id: String(legacyCreated._id),
        teamId: teamId.toHexString()
      });
      expect(oldReadByNew?._id).toBe(String(legacyCreated._id));
      expect(oldReadByNew?.binary.equals(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe(true);
      expect(oldReadByNew?.metadata).toEqual({ mime: 'image/jpeg', relatedId: 'legacy-rel' });

      const newCreated = await repo.create({
        data: {
          teamId: teamId.toHexString(),
          binary: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
          metadata: { mime: 'image/png', relatedId: undefined }
        }
      });

      const rawDoc = await collection.findOne({ _id: new Types.ObjectId(newCreated._id) });
      expect(rawDoc).not.toBeNull();
      expect(rawDoc?._id).toBeInstanceOf(Types.ObjectId);
      expect(rawDoc?.teamId).toBeInstanceOf(Types.ObjectId);
      expect(rawDoc?.createTime).toBeInstanceOf(Date);
      expect(rawDoc?.__v).toBeUndefined();
      // undefined 键在写入 Mixed metadata 时已被剔除，不落库 spurious null
      expect(rawDoc?.metadata).toEqual({ mime: 'image/png' });

      const newReadByOld = await legacyModel.findById(newCreated._id).lean();
      expect(newReadByOld).not.toBeNull();
      expect(String(newReadByOld?.teamId)).toBe(teamId.toHexString());

      // 旧写新读与原样复制回归：历史 Mixed metadata 允许非字符串 relatedId（如数字、ObjectId）
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const legacyNumericRelDoc = await legacyModel.create({
        teamId,
        binary: pngBytes,
        metadata: { mime: 'image/png', relatedId: 12345, extra: 'keep' }
      });
      const legacyOid = new Types.ObjectId();
      const legacyObjectIdRelDoc = await legacyModel.create({
        teamId,
        binary: pngBytes,
        metadata: { mime: 'image/png', relatedId: legacyOid }
      });

      const readNumeric = await repo.findById({
        id: String(legacyNumericRelDoc._id),
        teamId: teamId.toHexString()
      });
      expect(readNumeric?.metadata).toEqual({
        mime: 'image/png',
        relatedId: 12345,
        extra: 'keep'
      });
      const copiedNumeric = await repo.create({
        data: {
          teamId: teamId.toHexString(),
          binary: readNumeric!.binary,
          metadata: readNumeric!.metadata
        }
      });
      expect(copiedNumeric.metadata).toEqual({
        mime: 'image/png',
        relatedId: 12345,
        extra: 'keep'
      });
      const rawCopiedNumeric = await collection.findOne({
        _id: new Types.ObjectId(copiedNumeric._id)
      });
      expect(rawCopiedNumeric?.metadata).toEqual({
        mime: 'image/png',
        relatedId: 12345,
        extra: 'keep'
      });

      const readOid = await repo.findById({
        id: String(legacyObjectIdRelDoc._id),
        teamId: teamId.toHexString()
      });
      expect(readOid?.metadata?.relatedId).toEqual(legacyOid);
      const copiedOid = await repo.create({
        data: {
          teamId: teamId.toHexString(),
          binary: readOid!.binary,
          metadata: readOid!.metadata
        }
      });
      expect(copiedOid.metadata?.relatedId).toEqual(legacyOid);
    } finally {
      await harness.close();
    }
  });

  it('uses explicit projection, replica/primary read preference, and IXSCAN without COLLSCAN on real queries', async () => {
    const harness = await createMongoTestHarness({ collections: [imageMongoCollection] });
    try {
      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) {
        return;
      }

      const collection = db.collection(ImageCollectionName);
      const targetTeamId = createEntityId();
      const targetRelatedId = 'rel-explain-target';
      await collection.insertMany([
        ...Array.from({ length: 120 }, (_, index) => ({
          _id: new Types.ObjectId(),
          teamId: new Types.ObjectId(index % 4 === 0 ? targetTeamId : createEntityId()),
          binary: Buffer.from(`img-${index}`),
          createTime: new Date(),
          metadata: { mime: 'image/png', relatedId: `rel-${index}` }
        })),
        {
          _id: new Types.ObjectId(),
          teamId: new Types.ObjectId(targetTeamId),
          binary: Buffer.from('target-img'),
          createTime: new Date(),
          metadata: { mime: 'image/png', relatedId: targetRelatedId }
        }
      ]);

      const repo = injectRepo(ImageRepoToken);
      const createdTarget = await repo.create({
        data: {
          teamId: targetTeamId,
          binary: Buffer.from('point-lookup'),
          metadata: { mime: 'image/png', relatedId: targetRelatedId }
        }
      });

      const model = harness.getModel<ImageMongoDoc>(imageMongoCollection);

      // 1. findById（只读副本模式）：显式投影 + secondaryPreferred + 无 COLLSCAN
      const findOneSpy = vi.spyOn(model, 'findOne');
      let replicaQuery: ReturnType<typeof model.findOne> | undefined;
      try {
        await repo.findById({ id: createdTarget._id, useReadReplica: true });
        const result = findOneSpy.mock.results[0];
        if (result?.type === 'return') {
          replicaQuery = result.value;
        }
      } finally {
        findOneSpy.mockRestore();
      }
      expect(replicaQuery).toBeDefined();
      expect(replicaQuery?.projection()).toEqual({
        _id: 1,
        teamId: 1,
        binary: 1,
        createTime: 1,
        expiredTime: 1,
        metadata: 1,
        __dbNow: '$$NOW'
      });
      expect(replicaQuery?.getOptions().readPreference).toBe('secondaryPreferred');

      const replicaExplain = MongoExplainStatsSchema.parse(
        await replicaQuery!.clone().explain('executionStats')
      );
      const replicaStages = collectMongoWinningPlanStages(replicaExplain);
      expect(replicaStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(replicaStages.some((stage) => stage.stage === 'SORT')).toBe(false);

      // 2. findById（事务内即使传 useReadReplica: true 也必须强制走主库读取己之写）
      const txFindSpy = vi.spyOn(model, 'findOne');
      let txQuery: ReturnType<typeof model.findOne> | undefined;
      try {
        await runInTransaction(async (tx) => {
          const hit = await repo.findById({
            id: createdTarget._id,
            teamId: targetTeamId,
            tx,
            useReadReplica: true
          });
          expect(hit?._id).toBe(createdTarget._id);
        });
        const result = txFindSpy.mock.results[0];
        if (result?.type === 'return') {
          txQuery = result.value;
        }
      } finally {
        txFindSpy.mockRestore();
      }
      expect(txQuery?.getOptions().readPreference).toBeUndefined();

      // 3. deleteByRelatedIds / deleteByTeam 捕获真实 Query filter 并验证命中 teamId_1_metadata.relatedId_1 索引
      const deleteSpy = vi.spyOn(model, 'deleteMany');
      let relatedQuery: ReturnType<typeof model.deleteMany> | undefined;
      let teamQuery: ReturnType<typeof model.deleteMany> | undefined;
      try {
        expect(
          await repo.deleteByRelatedIds({ teamId: targetTeamId, relatedIds: [targetRelatedId] })
        ).toBe(2);
        const relatedResult = deleteSpy.mock.results[0];
        if (relatedResult?.type === 'return') {
          relatedQuery = relatedResult.value;
        }

        const teamProbeCount = await repo.deleteByTeam({ teamId: targetTeamId });
        expect(teamProbeCount).toBeGreaterThan(0);
        const teamResult = deleteSpy.mock.results[1];
        if (teamResult?.type === 'return') {
          teamQuery = teamResult.value;
        }
      } finally {
        deleteSpy.mockRestore();
      }

      expect(relatedQuery).toBeDefined();
      expect(teamQuery).toBeDefined();

      const relatedExplain = MongoExplainStatsSchema.parse(
        await relatedQuery!.clone().explain('executionStats')
      );
      const relatedStages = collectMongoWinningPlanStages(relatedExplain);
      expect(relatedStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(
        relatedStages.some((stage) => isMongoIndexScanStage(stage, 'teamId_1_metadata.relatedId_1'))
      ).toBe(true);

      const teamExplain = MongoExplainStatsSchema.parse(
        await teamQuery!.clone().explain('executionStats')
      );
      const teamStages = collectMongoWinningPlanStages(teamExplain);
      expect(teamStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(
        teamStages.some((stage) => isMongoIndexScanStage(stage, 'teamId_1_metadata.relatedId_1'))
      ).toBe(true);
    } finally {
      await harness.close();
    }
  });
});
