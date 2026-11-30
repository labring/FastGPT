import { Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  createContractBackends,
  createMongoTestHarness,
  type ContractBackendContext
} from '@fastgpt/dal/db/testing';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { TTSBufferRepoToken } from '@fastgpt/dal/db/repos/ttsBuffer/repo';
import { TTS_BUFFER_TTL_SECONDS } from '@fastgpt/dal/db/repos/ttsBuffer/repo.type';
import {
  TTSBufferCollectionName,
  ttsBufferMongoCollection
} from '../../../../db/repos/ttsBuffer/mongo/schema';

describe('TTSBufferRepository Phase 1A dialect & contract backend guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('fails closed with DbConfigurationError under pure oceanbase dialect without fallbackMongo', async () => {
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt'
    });

    const repo = injectRepo(TTSBufferRepoToken);

    expect(() => repo.findById({ id: createEntityId() })).toThrow(DbConfigurationError);
    expect(() =>
      repo.findAudioByKey({ bufferId: 'tts-1-alloy', text: '{"text":"hello"}' })
    ).toThrow(/TTSBufferRepository/);
    expect(() =>
      repo.create({
        data: {
          bufferId: 'tts-1-alloy',
          text: '{"text":"hello"}',
          buffer: Buffer.from('audio')
        }
      })
    ).toThrow(DbConfigurationError);
  });

  it('registers only mongo backend in Phase 1A even when FASTGPT_TEST_REQUIRED_OCEANBASE=1', () => {
    const backends = createContractBackends({
      mongoCollections: [ttsBufferMongoCollection],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo']);
  });
});

describe('TTSBufferRepository live contract (Phase 1A MongoDB)', () => {
  // Phase 1A 显式省略 oceanBaseTables / oceanBaseDdls，避免 CI 开启 SeekDB 强门禁时误报。
  const backends = createContractBackends({
    mongoCollections: [ttsBufferMongoCollection]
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

      it('normalizes IDs, binary subarrays (no slab leak), BSON Binary reads, and legacy null createTime', async () => {
        const id = createEntityId();
        const createTime = new Date('2026-11-30T10:00:00.123Z');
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
        await ctx.insertRawRow({
          table: TTSBufferCollectionName,
          row: {
            _id: new Types.ObjectId(legacyId),
            bufferId: 'tts-1-legacy',
            text: '{"text":"old"}',
            buffer: Buffer.from('legacy-audio'),
            createTime: null
          }
        });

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
        const cutoff = new Date('2026-11-30T10:00:00.000Z');
        const olderExpired = new Date('2026-11-29T08:00:00.000Z');
        const newerExpired = new Date('2026-11-30T09:59:59.000Z');
        const freshOlder = new Date('2026-11-30T10:00:00.001Z');
        const freshLatest = new Date('2026-11-30T11:00:00.000Z');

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
        await ctx.insertRawRow({
          table: TTSBufferCollectionName,
          row: {
            _id: new Types.ObjectId(nullTimeId),
            bufferId: 'tts-ttl-voice',
            text: '{"text":"null-time"}',
            buffer: Buffer.from('null-time-audio'),
            createTime: null
          }
        });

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

        // 列表同样执行内联 TTL 过滤，仅返回 freshDoc1 / freshDoc2
        const freshMeta = await repo.listMetaByBufferId({
          bufferId: 'tts-ttl-voice',
          minCreateTime: cutoff
        });
        expect(freshMeta.map((row) => row._id)).toEqual([freshDoc2._id, freshDoc1._id]);

        // 分批清理按最旧优先删除 1 条，不触碰未过期记录
        expect(await repo.deleteExpiredBefore({ before: cutoff, limit: 0 })).toBe(0);
        expect(await repo.deleteExpiredBefore({ before: cutoff, limit: -1 })).toBe(0);
        expect(await repo.deleteExpiredBefore({ before: cutoff, limit: 1 })).toBe(1);
        expect(await repo.findById({ id: expiredDoc1._id })).toBeNull();
        expect(await repo.findById({ id: expiredDuplicate._id })).not.toBeNull();
        expect(await repo.findById({ id: boundaryDoc._id })).not.toBeNull();

        // 全量清理剩余 <= cutoff 的过期与边界记录（expiredDuplicate + boundaryDoc），保留 fresh 记录
        expect(await repo.deleteExpiredBefore({ before: cutoff })).toBe(2);
        expect(await repo.findById({ id: expiredDuplicate._id })).toBeNull();
        expect(await repo.findById({ id: boundaryDoc._id })).toBeNull();
        expect(await repo.findById({ id: freshDoc1._id })).not.toBeNull();
        expect(await repo.findById({ id: freshDoc2._id })).not.toBeNull();
      });

      it('paginates metadata deterministically by _id cursor without loading binary buffer payloads', async () => {
        const createdIds: string[] = [];
        for (let index = 0; index < 5; index += 1) {
          const row = await repo.create({
            data: {
              bufferId: 'tts-page-a',
              text: JSON.stringify({ text: `item-${index}` }),
              buffer: Buffer.from(`audio-${index}`)
            }
          });
          createdIds.push(row._id);
        }
        await repo.create({
          data: {
            bufferId: 'tts-page-b',
            text: '{"text":"other"}',
            buffer: Buffer.from('other-audio')
          }
        });

        const page1 = await repo.listMetaByBufferId({ bufferId: 'tts-page-a', limit: 2 });
        expect(page1).toHaveLength(2);
        expect(page1.map((item) => item._id)).toEqual([createdIds[4], createdIds[3]]);
        for (const item of page1) {
          expect('buffer' in item).toBe(false);
        }

        const page2 = await repo.listMetaByBufferId({
          bufferId: 'tts-page-a',
          cursorId: page1[1]._id,
          limit: 2
        });
        expect(page2.map((item) => item._id)).toEqual([createdIds[2], createdIds[1]]);

        const page3 = await repo.listMetaByBufferId({
          bufferId: 'tts-page-a',
          cursorId: page2[1]._id,
          limit: 2
        });
        expect(page3.map((item) => item._id)).toEqual([createdIds[0]]);

        expect(
          await repo.listMetaByBufferId({ bufferId: 'tts-page-a', cursorId: 'invalid-cursor' })
        ).toEqual([]);
        expect(await repo.listMetaByBufferId({ bufferId: 'tts-page-a', limit: 0 })).toEqual([]);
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

      it('fails fast on corrupted single rows and warns-and-skips corrupted metadata rows in lists', async () => {
        const valid = await repo.create({
          data: {
            bufferId: 'tts-corrupt-voice',
            text: '{"text":"valid"}',
            buffer: Buffer.from('valid-audio')
          }
        });

        // 1. 损坏二进制字段：单行读 Fail-Fast 抛 DbRecordCorruptedError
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

        // 2. 损坏元信息字段（空 text）：列表 Warn & Skip 跳过坏行，不阻断合法记录返回
        const badMetaId = createEntityId();
        await ctx.insertRawRow({
          table: TTSBufferCollectionName,
          row: {
            _id: new Types.ObjectId(badMetaId),
            bufferId: 'tts-corrupt-voice',
            text: '',
            buffer: Buffer.from('ignored-in-meta'),
            createTime: new Date()
          }
        });

        const listed = await repo.listMetaByBufferId({ bufferId: 'tts-corrupt-voice' });
        expect(listed.map((row) => row._id)).toEqual([badBinaryId, valid._id]);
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
    });
  }
});

describe('TTSBufferRepository MongoDB index declaration', () => {
  it('preserves legacy bufferId_1 and createTime_1 (24h TTL) indexes with zero drift', async () => {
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
      if (db !== undefined) {
        const liveIndexes = await db.collection(TTSBufferCollectionName).indexes();
        const bufferIdIdx = liveIndexes.find((idx) => idx.name === 'bufferId_1');
        const ttlIdx = liveIndexes.find((idx) => idx.name === 'createTime_1');

        expect(bufferIdIdx?.key).toEqual({ bufferId: 1 });
        expect(ttlIdx?.key).toEqual({ createTime: 1 });
        expect(ttlIdx?.expireAfterSeconds).toBe(TTS_BUFFER_TTL_SECONDS);
      }
    } finally {
      await harness.close();
    }
  });
});
