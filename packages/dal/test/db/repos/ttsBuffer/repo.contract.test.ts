import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbRecordCorruptedError, DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  inspectMongoExplainResult,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createOceanBaseExplainCapture } from '../oceanbaseExplainTestHelpers';
import { getOceanBaseExecutor } from '@fastgpt/dal/db/oceanbase/base';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { TTSBufferRepoToken } from '@fastgpt/dal/db/repos/ttsBuffer/repo';
import {
  DEFAULT_TTS_BUFFER_DELETE_BATCH_LIMIT,
  TTS_BUFFER_TTL_SECONDS
} from '@fastgpt/dal/db/repos/ttsBuffer/repo.type';
import {
  TTSBufferCollectionName,
  ttsBufferMongoCollection
} from '../../../../db/repos/ttsBuffer/mongo/schema';
import {
  TTS_BUFFER_OCEANBASE_DDL,
  TTSBufferTableName,
  type TTSBufferDatabase
} from '../../../../db/repos/ttsBuffer/oceanbase/table';

describe('TTSBufferRepository OceanBase DDL & L0 SQL behavior', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('declares native OceanBase utf8mb4_bin DDL with SHA-256 generated columns and fg_ indexes', () => {
    expect(TTS_BUFFER_OCEANBASE_DDL).toContain('CREATE TABLE IF NOT EXISTS `buffer_tts`');
    expect(TTS_BUFFER_OCEANBASE_DDL).toContain('`buffer_id` MEDIUMBLOB NOT NULL');
    expect(TTS_BUFFER_OCEANBASE_DDL).toContain(
      '`buffer_id_hash` CHAR(64) GENERATED ALWAYS AS (SHA2(`buffer_id`, 256)) STORED NOT NULL'
    );
    expect(TTS_BUFFER_OCEANBASE_DDL).not.toContain('VARBINARY(');
    expect(TTS_BUFFER_OCEANBASE_DDL).toContain('`text` MEDIUMTEXT NOT NULL');
    expect(TTS_BUFFER_OCEANBASE_DDL).toContain(
      '`text_hash` CHAR(64) GENERATED ALWAYS AS (SHA2(`text`, 256)) STORED NOT NULL'
    );
    expect(TTS_BUFFER_OCEANBASE_DDL).toContain('`buffer` LONGBLOB NOT NULL');
    expect(TTS_BUFFER_OCEANBASE_DDL).toContain(
      'KEY `fg_buffer_tts_key_create_time` (`buffer_id_hash`, `text_hash`, `create_time`, `_id`)'
    );
    expect(TTS_BUFFER_OCEANBASE_DDL).toContain('KEY `fg_buffer_tts_create_time` (`create_time`)');
    expect(TTS_BUFFER_OCEANBASE_DDL).toContain('DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;');
  });

  it('compiles Kysely SQL queries, maps null createTime, rejects corrupted rows & duplicate _id', async () => {
    const id = createEntityId();
    const duplicateId = createEntityId();
    const badBinaryId = createEntityId();
    const audioBuf = Buffer.from([0x49, 0x44, 0x33, 0x01]);
    const readQueries: string[] = [];

    const { db, queries } = createMockOceanBaseKysely((q) => {
      if (q.sql.startsWith('insert into') && q.parameters[0] === duplicateId) {
        throw Object.assign(new Error("Duplicate entry 'dup' for key 'PRIMARY'"), {
          code: 'ER_DUP_ENTRY',
          errno: 1062
        });
      }
      if (q.sql.includes('where `_id` = ?')) {
        if (q.parameters[0] === badBinaryId) {
          return {
            rows: [
              {
                _id: badBinaryId,
                buffer_id: Buffer.from('tts-1', 'utf8'),
                text: 'hello',
                buffer: 'not-a-buffer',
                create_time: null
              }
            ]
          };
        }
        return {
          rows: [
            {
              _id: id,
              buffer_id: Buffer.from('tts-1', 'utf8'),
              text: 'hello',
              buffer: audioBuf,
              create_time: null
            }
          ]
        };
      }
      if (q.sql.includes('`text_hash` = ?')) {
        return {
          rows: [
            {
              _id: id,
              buffer: audioBuf,
              create_time: new Date('2026-06-01T00:00:00.000Z')
            }
          ]
        };
      }
      if (q.sql.startsWith('delete from')) {
        return { rows: [], numAffectedRows: 3n };
      }
      return { rows: [] };
    });

    const { db: readReplicaDb } = createMockOceanBaseKysely((q) => {
      readQueries.push(q.sql);
      return {
        rows: [
          {
            _id: id,
            buffer: audioBuf,
            create_time: null
          }
        ]
      };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: ({ useReadReplica }) => (useReadReplica ? readReplicaDb : db)
    });

    const repo = injectRepo(TTSBufferRepoToken);

    const created = await repo.create({
      data: {
        _id: id.toUpperCase(),
        bufferId: 'tts-1',
        text: 'hello',
        buffer: audioBuf
      }
    });
    expect(created._id).toBe(id);
    expect(queries[0].sql).toContain('insert into `buffer_tts`');

    const loaded = await repo.findById({ id: id.toUpperCase() });
    expect(loaded).toEqual({
      _id: id,
      bufferId: 'tts-1',
      text: 'hello',
      buffer: audioBuf,
      createTime: undefined
    });
    expect(await repo.findById({ id: 'invalid-id' })).toBeNull();
    await expect(repo.findById({ id: badBinaryId })).rejects.toBeInstanceOf(DbRecordCorruptedError);

    const cutoff = new Date('2026-05-01T00:00:00.000Z');
    const audio = await repo.findAudioByKey({
      bufferId: 'tts-1',
      text: 'hello',
      minCreateTime: cutoff,
      useReadReplica: true
    });
    expect(audio?.buffer.equals(audioBuf)).toBe(true);
    expect(readQueries).toHaveLength(1);
    expect(readQueries[0]).toContain('`buffer_id_hash` = ?');
    expect(readQueries[0]).toContain('`buffer_id` = ?');
    expect(readQueries[0]).toContain('`text_hash` = ?');
    expect(readQueries[0]).toContain('CAST(`text` AS BINARY) = CAST(? AS BINARY)');
    expect(readQueries[0]).toContain('`create_time` > ?');
    expect(readQueries[0]).toContain('order by `create_time` desc, `_id` desc limit ?');

    expect(await repo.deleteExpiredBefore({ before: cutoff, limit: 10 })).toBe(3);
    expect(await repo.deleteExpiredBefore({ before: cutoff, limit: 0 })).toBe(0);

    let duplicateErr: unknown;
    try {
      await repo.create({
        data: {
          _id: duplicateId,
          bufferId: 'tts-1',
          text: 'dup',
          buffer: audioBuf
        }
      });
    } catch (error) {
      duplicateErr = error;
    }
    expect(duplicateErr).toBeInstanceOf(DbUniqueConflictError);
    if (duplicateErr instanceof DbUniqueConflictError) {
      expect(duplicateErr.table).toBe(TTSBufferTableName);
    }
  });
});

describe('TTSBufferRepository dual-engine live contract (MongoDB + optional OceanBase/SeekDB)', () => {
  const backends = createContractBackends({
    mongoCollections: [ttsBufferMongoCollection],
    oceanBaseTables: [TTSBufferTableName],
    oceanBaseDdls: [TTS_BUFFER_OCEANBASE_DDL]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(TTSBufferRepoToken);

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
              repo.findAudioByKey({ bufferId: 'b', text: 't', tx }),
              label
            ).rejects.toThrow(pattern);
            await expect(
              repo.create({
                data: { bufferId: 'b', text: 't', buffer: Buffer.from('a') },
                tx
              }),
              label
            ).rejects.toThrow(pattern);
            await expect(
              repo.deleteExpiredBefore({ before: new Date(), limit: 0, tx }),
              label
            ).rejects.toThrow(pattern);
          }
        } finally {
          foreignTx.dispose('aborted');
          wrongDsTx.dispose('aborted');
        }
      });

      if (backend.dialect === 'oceanbase') {
        it('uses indexed EXPLAIN plans for OceanBase ttsBuffer lookup and cleanup queries', async () => {
          const obDb = getOceanBaseExecutor<TTSBufferDatabase>({ datasource: 'main' });
          const now = new Date();
          const noiseRows = Array.from({ length: 600 }, (_, i) => ({
            _id: createEntityId(),
            buffer_id: Buffer.from(`voice-${i % 10}`, 'utf8'),
            text: `sample text ${i}`,
            buffer: Buffer.from(`audio-${i}`),
            create_time: new Date(now.getTime() - (600 - i) * 1000)
          }));
          const targetId = createEntityId();
          noiseRows.push({
            _id: targetId,
            buffer_id: Buffer.from('target-voice', 'utf8'),
            text: 'target phrase',
            buffer: Buffer.from('target-audio'),
            create_time: now
          });
          await obDb.insertInto(TTSBufferTableName).values(noiseRows).execute();
          await sql.raw(`ANALYZE TABLE \`${TTSBufferTableName}\``).execute(obDb);

          const { captureNonTx, captureRolledBackTx, explainQueries } =
            createOceanBaseExplainCapture<TTSBufferDatabase>({
              executor: obDb,
              repoToken: TTSBufferRepoToken
            });

          const findByIdPlans = await explainQueries(
            await captureNonTx(async () => {
              expect((await repo.findById({ id: targetId }))?._id).toBe(targetId);
            })
          );
          expect(findByIdPlans).toHaveLength(1);
          expect(findByIdPlans[0]?.plan).toMatch(/TABLE GET\s*\|\s*buffer_tts/);
          expect(findByIdPlans[0]?.plan).toContain('range_key([buffer_tts._id])');
          expect(findByIdPlans[0]?.plan).not.toMatch(/TABLE FULL SCAN/i);

          const audioPlans = await explainQueries(
            await captureNonTx(async () => {
              expect(
                await repo.findAudioByKey({
                  bufferId: 'target-voice',
                  text: 'target phrase',
                  minCreateTime: new Date(now.getTime() - 60_000)
                })
              ).not.toBeNull();
            })
          );
          expect(audioPlans).toHaveLength(1);
          expect(audioPlans[0]?.plan).toContain('fg_buffer_tts_key_create_time');
          expect(audioPlans[0]?.plan).not.toMatch(/TABLE FULL SCAN/i);

          const txCleanupPlans = await explainQueries(
            await captureRolledBackTx(async (tx) => {
              expect(
                await repo.deleteExpiredBefore({
                  before: new Date(now.getTime() - 60_000),
                  limit: 10,
                  tx
                })
              ).toBe(10);
            })
          );
          expect(txCleanupPlans).toHaveLength(1);
          expect(txCleanupPlans[0]?.plan).toContain('fg_buffer_tts_create_time');
          expect(txCleanupPlans[0]?.plan).not.toMatch(/TABLE FULL SCAN/i);

          const cleanupPlans = await explainQueries(
            await captureNonTx(async () => {
              expect(
                await repo.deleteExpiredBefore({
                  before: new Date(now.getTime() - 60_000),
                  limit: 10
                })
              ).toBe(10);
            })
          );
          expect(cleanupPlans).toHaveLength(1);
          expect(cleanupPlans[0]?.plan).toContain('fg_buffer_tts_create_time');
          expect(cleanupPlans[0]?.plan).not.toMatch(/TABLE FULL SCAN/i);
        });

        it('round-trips backslash bufferId/text and exact SHA-256 text_hash under NO_BACKSLASH_ESCAPES', async () => {
          const specialBufferId = "tts\\voice'1";
          const specialText = '{"text":"a\\b\\\\c\\"d"}';
          const expectedHash = createHash('sha256').update(specialText, 'utf8').digest('hex');
          const audio = Buffer.from([0x49, 0x44, 0x33, 0x5c]);
          await runInTransaction(async (tx) => {
            const db = getOceanBaseExecutor<TTSBufferDatabase>({ datasource: 'main', tx });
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
              const created = await repo.create({
                data: {
                  bufferId: specialBufferId,
                  text: specialText,
                  buffer: audio
                },
                tx
              });
              expect(created.bufferId).toBe(specialBufferId);
              expect(created.text).toBe(specialText);

              const rawHashRow = await db
                .selectFrom(TTSBufferTableName)
                .select(['text_hash', 'text'])
                .where('_id', '=', created._id)
                .executeTakeFirstOrThrow();
              expect(rawHashRow.text).toBe(specialText);
              expect(rawHashRow.text_hash).toBe(expectedHash);

              const byId = await repo.findById({ id: created._id, tx });
              expect(byId?.bufferId).toBe(specialBufferId);
              expect(byId?.text).toBe(specialText);

              const hit = await repo.findAudioByKey({
                bufferId: specialBufferId,
                text: specialText,
                tx
              });
              expect(hit?._id).toBe(created._id);
              expect(hit?.buffer.equals(audio)).toBe(true);
            } finally {
              await sql`SET SESSION sql_mode = ${originalSqlMode}`.execute(db);
            }
          });
        });
      }

      it('normalizes IDs, binary subarrays (no slab leak), BSON Binary reads, and legacy null createTime', async () => {
        const id = createEntityId();
        const createTime = new Date(Date.now() - 10 * 60 * 1000);
        // 构造带有非零 byteOffset 的 Uint8Array 切片，验证序列化与回读严格保持精确字节边界。
        const outerSlab = new Uint8Array([0x00, 0x49, 0x44, 0x33, 0xff, 0xee]);
        const slicedPayload = outerSlab.subarray(1, 5);
        const expectedBuffer = Buffer.from([0x49, 0x44, 0x33, 0xff]);

        const created = await repo.create({
          data: {
            _id: id.toUpperCase(),
            bufferId: 'tts-1-alloy',
            text: '{"text":"hello","speed":1}',
            buffer: slicedPayload,
            createTime
          }
        });

        expect(created._id).toBe(id);
        expect(created.bufferId).toBe('tts-1-alloy');
        expect(created.text).toBe('{"text":"hello","speed":1}');
        expect(Buffer.isBuffer(created.buffer)).toBe(true);
        expect(Object.getPrototypeOf(created.buffer)).toBe(Buffer.prototype);
        expect(created.buffer.equals(expectedBuffer)).toBe(true);
        expect(created.buffer.byteLength).toBe(4);
        expect(created.createTime).toEqual(createTime);

        const loadedById = await repo.findById({ id: id.toUpperCase() });
        expect(loadedById).not.toBeNull();
        expect(loadedById?._id).toBe(id);
        expect(Buffer.isBuffer(loadedById?.buffer)).toBe(true);
        expect(Object.getPrototypeOf(loadedById?.buffer)).toBe(Buffer.prototype);
        expect(loadedById?.buffer.equals(expectedBuffer)).toBe(true);
        expect(loadedById?.createTime).toEqual(createTime);

        expect(await repo.findById({ id: 'invalid-id' })).toBeNull();
        expect(await repo.findById({ id: createEntityId() })).toBeNull();

        // 窄投影音频查询仅返回 _id / buffer / createTime
        const audio = await repo.findAudioByKey({
          bufferId: 'tts-1-alloy',
          text: '{"text":"hello","speed":1}'
        });
        expect(audio).not.toBeNull();
        if (audio !== null) {
          expect(Object.keys(audio).sort()).toEqual(['_id', 'buffer', 'createTime']);
          expect(audio.buffer.equals(expectedBuffer)).toBe(true);
        }

        // 历史缺失或 null createTime 在 findById 中安全归一为 undefined
        const legacyId = createEntityId();
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: TTSBufferCollectionName,
                row: {
                  _id: new Types.ObjectId(legacyId),
                  bufferId: 'tts-1-legacy',
                  text: '{"text":"old"}',
                  buffer: Buffer.from('legacy-audio'),
                  createTime: null
                }
              }
            : {
                table: TTSBufferTableName,
                row: {
                  _id: legacyId,
                  buffer_id: 'tts-1-legacy',
                  text: '{"text":"old"}',
                  buffer: Buffer.from('legacy-audio'),
                  create_time: null
                }
              }
        );

        const legacyRow = await repo.findById({ id: legacyId });
        expect(legacyRow).toEqual({
          _id: legacyId,
          bufferId: 'tts-1-legacy',
          text: '{"text":"old"}',
          buffer: Buffer.from('legacy-audio'),
          createTime: undefined
        });
      });

      it('enforces inline TTL expiration on reads and supports bounded expired cleanup', async () => {
        const nowMs = Date.now();
        // 使用相对当前时间的近邻样本与独立逻辑截止点，避免后台 24h TTL 线程在常驻副本集中提前清理夹具。
        const cutoff = new Date(nowMs - 60 * 60 * 1000);
        const olderExpired = new Date(cutoff.getTime() - 30 * 60 * 1000);
        const newerExpired = new Date(cutoff.getTime() - 1000);
        const freshOlder = new Date(cutoff.getTime() + 1);
        const freshLatest = new Date(nowMs - 5 * 60 * 1000);

        const expiredDoc1 = await repo.create({
          data: {
            bufferId: 'tts-ttl-voice',
            text: '{"text":"expired-only"}',
            buffer: Buffer.from('expired-1'),
            createTime: olderExpired
          }
        });
        const boundaryDoc = await repo.create({
          data: {
            bufferId: 'tts-ttl-voice',
            text: '{"text":"boundary"}',
            buffer: Buffer.from('boundary-audio'),
            createTime: cutoff
          }
        });
        const expiredDuplicate = await repo.create({
          data: {
            bufferId: 'tts-ttl-voice',
            text: '{"text":"shared-key"}',
            buffer: Buffer.from('stale-dup'),
            createTime: newerExpired
          }
        });
        const freshDoc1 = await repo.create({
          data: {
            bufferId: 'tts-ttl-voice',
            text: '{"text":"shared-key"}',
            buffer: Buffer.from('fresh-v1'),
            createTime: freshOlder
          }
        });
        const freshDoc2 = await repo.create({
          data: {
            bufferId: 'tts-ttl-voice',
            text: '{"text":"shared-key"}',
            buffer: Buffer.from('fresh-v2'),
            createTime: freshLatest
          }
        });

        // 无 createTime 的历史文档在启用内联 TTL 过滤时视为过期不命中
        const nullTimeId = createEntityId();
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: TTSBufferCollectionName,
                row: {
                  _id: new Types.ObjectId(nullTimeId),
                  bufferId: 'tts-ttl-voice',
                  text: '{"text":"null-time"}',
                  buffer: Buffer.from('null-time-audio'),
                  createTime: null
                }
              }
            : {
                table: TTSBufferTableName,
                row: {
                  _id: nullTimeId,
                  buffer_id: 'tts-ttl-voice',
                  text: '{"text":"null-time"}',
                  buffer: Buffer.from('null-time-audio'),
                  create_time: null
                }
              }
        );

        expect(
          await repo.findAudioByKey({
            bufferId: 'tts-ttl-voice',
            text: '{"text":"expired-only"}',
            minCreateTime: cutoff
          })
        ).toBeNull();
        expect(
          await repo.findAudioByKey({
            bufferId: 'tts-ttl-voice',
            text: '{"text":"boundary"}',
            minCreateTime: cutoff
          })
        ).toBeNull();
        expect(
          await repo.findAudioByKey({
            bufferId: 'tts-ttl-voice',
            text: '{"text":"null-time"}',
            minCreateTime: cutoff
          })
        ).toBeNull();

        // 同键多条未过期记录确定性返回最新一条
        const latestHit = await repo.findAudioByKey({
          bufferId: 'tts-ttl-voice',
          text: '{"text":"shared-key"}',
          minCreateTime: cutoff
        });
        expect(latestHit?._id).toBe(freshDoc2._id);
        expect(latestHit?.buffer.equals(Buffer.from('fresh-v2'))).toBe(true);

        // 分批清理按最旧优先删除 1 条，不触碰未过期记录
        expect(await repo.deleteExpiredBefore({ before: cutoff, limit: 0 })).toBe(0);
        expect(await repo.deleteExpiredBefore({ before: cutoff, limit: -1 })).toBe(0);
        expect(await repo.deleteExpiredBefore({ before: cutoff, limit: 1 })).toBe(1);
        expect(await repo.findById({ id: expiredDoc1._id })).toBeNull();
        expect(await repo.findById({ id: expiredDuplicate._id })).not.toBeNull();
        expect(await repo.findById({ id: boundaryDoc._id })).not.toBeNull();

        // 省略 limit 时同样走有界分批删除，清理剩余 <= cutoff 的过期与边界记录（expiredDuplicate + boundaryDoc），保留 fresh 记录
        expect(await repo.deleteExpiredBefore({ before: cutoff })).toBe(2);
        expect(await repo.findById({ id: expiredDuplicate._id })).toBeNull();
        expect(await repo.findById({ id: boundaryDoc._id })).toBeNull();
        expect(await repo.findById({ id: freshDoc1._id })).not.toBeNull();
        expect(await repo.findById({ id: freshDoc2._id })).not.toBeNull();
      });

      it('wraps duplicate _id conflict into DbUniqueConflictError', async () => {
        const duplicatedId = createEntityId();

        await repo.create({
          data: {
            _id: duplicatedId,
            bufferId: 'tts-dup-voice',
            text: '{"text":"first"}',
            buffer: Buffer.from('first-audio')
          }
        });

        let caught: unknown;
        try {
          await repo.create({
            data: {
              _id: duplicatedId,
              bufferId: 'tts-dup-voice',
              text: '{"text":"second"}',
              buffer: Buffer.from('second-audio')
            }
          });
        } catch (error) {
          caught = error;
        }

        expect(caught).toBeInstanceOf(DbUniqueConflictError);
        if (caught instanceof DbUniqueConflictError) {
          expect(caught.code).toBe('DB_UNIQUE_CONFLICT');
          expect(caught.table).toBe(TTSBufferCollectionName);
        }
      });

      it('fails fast on corrupted single rows', async () => {
        const valid = await repo.create({
          data: {
            bufferId: 'tts-corrupt-voice',
            text: '{"text":"valid"}',
            buffer: Buffer.from('valid-audio')
          }
        });
        expect((await repo.findById({ id: valid._id }))?._id).toBe(valid._id);

        // 1. Mongo 损坏二进制字段：单行读 Fail-Fast 抛 DbRecordCorruptedError（SQL LONGBLOB 原生约束字节序列，非二进制情况已在 L0 覆盖）
        if (ctx.dialect === 'mongo') {
          const badBinaryId = createEntityId();
          await ctx.insertRawRow({
            table: TTSBufferCollectionName,
            row: {
              _id: new Types.ObjectId(badBinaryId),
              bufferId: 'tts-corrupt-voice',
              text: '{"text":"bad-binary"}',
              buffer: 'not-a-binary-payload',
              createTime: new Date()
            }
          });

          await expect(repo.findById({ id: badBinaryId })).rejects.toBeInstanceOf(
            DbRecordCorruptedError
          );
          await expect(
            repo.findAudioByKey({
              bufferId: 'tts-corrupt-voice',
              text: '{"text":"bad-binary"}'
            })
          ).rejects.toBeInstanceOf(DbRecordCorruptedError);
        }

        // 2. 损坏文本/空键字段：单行读同样 Fail-Fast 抛 DbRecordCorruptedError
        const badMetaId = createEntityId();
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: TTSBufferCollectionName,
                row: {
                  _id: new Types.ObjectId(badMetaId),
                  bufferId: 'tts-corrupt-voice',
                  text: '',
                  buffer: Buffer.from('ignored-audio'),
                  createTime: new Date()
                }
              }
            : {
                table: TTSBufferTableName,
                row: {
                  _id: badMetaId,
                  buffer_id: 'tts-corrupt-voice',
                  text: '',
                  buffer: Buffer.from('ignored-audio'),
                  create_time: new Date()
                }
              }
        );

        await expect(repo.findById({ id: badMetaId })).rejects.toBeInstanceOf(
          DbRecordCorruptedError
        );
      });

      it('commits with ordered afterCommit hooks and rolls back cleanly on transaction error', async () => {
        const events: string[] = [];

        const committed = await runInTransaction(async (tx) => {
          const row = await repo.create({
            data: {
              bufferId: 'tts-tx-voice',
              text: '{"text":"committed"}',
              buffer: Buffer.from('tx-ok')
            },
            tx
          });
          tx.afterCommit(() => {
            events.push(`first:${row._id}`);
          });
          tx.afterCommit(() => {
            events.push(`second:${row.bufferId}`);
          });
          return row;
        });

        expect(events).toEqual([`first:${committed._id}`, 'second:tts-tx-voice']);
        expect(await repo.findById({ id: committed._id })).not.toBeNull();

        const abortedHook = vi.fn();
        await expect(
          runInTransaction(async (tx) => {
            await repo.create({
              data: {
                bufferId: 'tts-tx-voice',
                text: '{"text":"rolled-back"}',
                buffer: Buffer.from('tx-abort')
              },
              tx
            });
            tx.afterCommit(abortedHook);
            throw new Error('simulated tx failure');
          })
        ).rejects.toThrow('simulated tx failure');

        expect(abortedHook).not.toHaveBeenCalled();
        expect(
          await repo.findAudioByKey({
            bufferId: 'tts-tx-voice',
            text: '{"text":"rolled-back"}'
          })
        ).toBeNull();
      });

      it('round-trips unbounded bufferId (2049B and >4KB) identically across both engines', async () => {
        const samples = [`a${'😀'.repeat(512)}`, `voice\\id'"${'k'.repeat(4_097)} `];
        const audio = Buffer.from([0x49, 0x44, 0x33, 0x42]);
        const oldCreateTime = new Date(Date.now() - 60_000);
        for (const bufferId of samples) {
          const created = await repo.create({
            data: {
              bufferId,
              text: '{"text":"long-key"}',
              buffer: audio,
              createTime: oldCreateTime
            }
          });
          expect(created.bufferId).toBe(bufferId);
          expect((await repo.findById({ id: created._id }))?.bufferId).toBe(bufferId);
          expect((await repo.findAudioByKey({ bufferId, text: '{"text":"long-key"}' }))?._id).toBe(
            created._id
          );

          const spacedVariant = bufferId.endsWith(' ') ? bufferId.trimEnd() : `${bufferId} `;
          expect(
            await repo.findAudioByKey({ bufferId: spacedVariant, text: '{"text":"long-key"}' })
          ).toBeNull();
          expect(
            await repo.deleteExpiredBefore({ before: new Date(oldCreateTime.getTime() + 1_000) })
          ).toBe(1);
          expect(await repo.findById({ id: created._id })).toBeNull();
        }
      });

      it('enforces NO-PAD trailing-space distinction for bufferId and text lookups', async () => {
        const audio = Buffer.from([0x49, 0x44, 0x33, 0x09]);
        const created = await repo.create({
          data: { bufferId: 'tts-space', text: 'hello', buffer: audio }
        });
        expect(await repo.findAudioByKey({ bufferId: 'tts-space ', text: 'hello' })).toBeNull();
        expect(await repo.findAudioByKey({ bufferId: 'tts-space', text: 'hello ' })).toBeNull();
        expect((await repo.findAudioByKey({ bufferId: 'tts-space', text: 'hello' }))?._id).toBe(
          created._id
        );
      });
    });
  }
});

describe('TTSBufferRepository MongoDB indexes, query plans & bounded default cleanup', () => {
  it('declares legacy + fg_buffer_tts_key_create_time indexes, avoids SORT across 2,000 shared-bufferId keys, and bounds default cleanup', async () => {
    const harness = await createMongoTestHarness({ collections: [ttsBufferMongoCollection] });
    try {
      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [ttsBufferMongoCollection]
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);

      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) {
        return;
      }

      const collection = db.collection(TTSBufferCollectionName);
      const liveIndexes = await collection.indexes();
      const bufferIdIdx = liveIndexes.find((idx) => idx.name === 'bufferId_1');
      const ttlIdx = liveIndexes.find((idx) => idx.name === 'createTime_1');
      const keyCreateTimeIdx = liveIndexes.find(
        (idx) => idx.name === 'fg_buffer_tts_key_create_time'
      );

      expect(bufferIdIdx?.key).toEqual({ bufferId: 1 });
      expect(ttlIdx?.key).toEqual({ createTime: 1 });
      expect(ttlIdx?.expireAfterSeconds).toBe(TTS_BUFFER_TTL_SECONDS);
      expect(keyCreateTimeIdx?.key).toEqual({
        bufferId: 1,
        text: 1,
        createTime: -1,
        _id: -1
      });

      const repo = injectRepo(TTSBufferRepoToken);
      const nowMs = Date.now();
      const cutoff = new Date(nowMs - 60 * 60 * 1000);

      // 1. 写入 2,000 条共用同一 bufferId 的不同 text 记录，并额外写入目标键的最新副本。
      const sharedDocs = Array.from({ length: 2000 }, (_, index) => ({
        _id: new Types.ObjectId(),
        bufferId: 'tts-1-alloy',
        text: JSON.stringify({ text: `item-${index}` }),
        buffer: Buffer.from(`audio-${index}`),
        createTime: new Date(nowMs - 10 * 60 * 1000)
      }));
      await collection.insertMany(sharedDocs);
      const targetText = JSON.stringify({ text: 'item-0' });
      const latestCopy = await repo.create({
        data: {
          bufferId: 'tts-1-alloy',
          text: targetText,
          buffer: Buffer.from('audio-0-latest'),
          createTime: new Date(nowMs - 5 * 60 * 1000)
        }
      });

      // 验证缓存命中查询走 fg_buffer_tts_key_create_time 覆盖排序与过滤，零 SORT 且仅扫描 1 条。
      const hitPlan = inspectMongoExplainResult(
        await collection
          .find(
            {
              bufferId: 'tts-1-alloy',
              text: targetText,
              createTime: { $gt: cutoff }
            },
            { projection: { _id: 1, buffer: 1, createTime: 1 } }
          )
          .sort({ createTime: -1, _id: -1 })
          .limit(1)
          .explain('executionStats')
      );
      expect(hitPlan.hasSort).toBe(false);
      expect(hitPlan.usesIndex('fg_buffer_tts_key_create_time')).toBe(true);
      expect(hitPlan.explain.executionStats.nReturned).toBe(1);
      expect(hitPlan.explain.executionStats.totalKeysExamined).toBe(1);
      expect(hitPlan.explain.executionStats.totalDocsExamined).toBe(1);

      const audioHit = await repo.findAudioByKey({
        bufferId: 'tts-1-alloy',
        text: targetText,
        minCreateTime: cutoff
      });
      expect(audioHit?._id).toBe(latestCopy._id);
      expect(audioHit?.buffer.equals(Buffer.from('audio-0-latest'))).toBe(true);

      // 验证缓存未命中同样无 SORT、命中目标索引且零文档回表扫描。
      const missPlan = inspectMongoExplainResult(
        await collection
          .find(
            {
              bufferId: 'tts-1-alloy',
              text: JSON.stringify({ text: 'missing-item' }),
              createTime: { $gt: cutoff }
            },
            { projection: { _id: 1, buffer: 1, createTime: 1 } }
          )
          .sort({ createTime: -1, _id: -1 })
          .limit(1)
          .explain('executionStats')
      );
      expect(missPlan.hasSort).toBe(false);
      expect(missPlan.usesIndex('fg_buffer_tts_key_create_time')).toBe(true);
      expect(missPlan.explain.executionStats.nReturned).toBe(0);
      expect(missPlan.explain.executionStats.totalKeysExamined).toBe(0);
      expect(missPlan.explain.executionStats.totalDocsExamined).toBe(0);

      // 2. 验证省略 limit 时 deleteExpiredBefore 仍按 DEFAULT_TTS_BUFFER_DELETE_BATCH_LIMIT 分批清理且无 SORT。
      await harness.clearAll();
      const totalExpired = DEFAULT_TTS_BUFFER_DELETE_BATCH_LIMIT + 2;
      const cleanupBaseMs = cutoff.getTime() - 20 * 60 * 1000;
      await collection.insertMany([
        ...Array.from({ length: totalExpired }, (_, index) => ({
          _id: new Types.ObjectId(),
          bufferId: 'tts-cleanup',
          text: JSON.stringify({ text: `expired-${index}` }),
          buffer: Buffer.from(`expired-${index}`),
          createTime: new Date(cleanupBaseMs + index)
        })),
        {
          _id: new Types.ObjectId(),
          bufferId: 'tts-cleanup',
          text: JSON.stringify({ text: 'fresh-keep' }),
          buffer: Buffer.from('fresh-keep'),
          createTime: new Date(nowMs - 5 * 60 * 1000)
        }
      ]);

      const cleanupPlan = inspectMongoExplainResult(
        await collection
          .find({ createTime: { $lte: cutoff } }, { projection: { _id: 1 } })
          .sort({ createTime: 1 })
          .limit(DEFAULT_TTS_BUFFER_DELETE_BATCH_LIMIT)
          .explain('executionStats')
      );
      expect(cleanupPlan.hasSort).toBe(false);
      expect(cleanupPlan.usesIndex('createTime_1')).toBe(true);

      expect(await repo.deleteExpiredBefore({ before: cutoff })).toBe(
        DEFAULT_TTS_BUFFER_DELETE_BATCH_LIMIT
      );
      expect(await repo.deleteExpiredBefore({ before: cutoff })).toBe(2);
      expect(await repo.deleteExpiredBefore({ before: cutoff })).toBe(0);
      expect(await collection.countDocuments({})).toBe(1);
      const kept = await repo.findAudioByKey({
        bufferId: 'tts-cleanup',
        text: JSON.stringify({ text: 'fresh-keep' }),
        minCreateTime: cutoff
      });
      expect(kept?.buffer.equals(Buffer.from('fresh-keep'))).toBe(true);
    } finally {
      await harness.close();
    }
  });
});
