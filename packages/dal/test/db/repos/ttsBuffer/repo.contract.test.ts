import { Types } from 'mongoose';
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
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  createContractBackends,
  createMongoTestHarness,
  type ContractBackendContext
} from '@fastgpt/dal/db/testing';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { TTSBufferRepoToken } from '@fastgpt/dal/db/repos/ttsBuffer/repo';
import {
  DEFAULT_TTS_BUFFER_DELETE_BATCH_LIMIT,
  TTS_BUFFER_TTL_SECONDS
} from '@fastgpt/dal/db/repos/ttsBuffer/repo.type';
import {
  TTSBufferCollectionName,
  ttsBufferMongoCollection
} from '../../../../db/repos/ttsBuffer/mongo/schema';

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

        // 2. 损坏文本字段：单行读同样 Fail-Fast 抛 DbRecordCorruptedError
        const badMetaId = createEntityId();
        await ctx.insertRawRow({
          table: TTSBufferCollectionName,
          row: {
            _id: new Types.ObjectId(badMetaId),
            bufferId: 'tts-corrupt-voice',
            text: '',
            buffer: Buffer.from('ignored-audio'),
            createTime: new Date()
          }
        });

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
      const hitExplain = ExplainStatsSchema.parse(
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
      const hitStages = collectWinningPlanStages(hitExplain);
      expect(hitStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(
        hitStages.some(
          (stage) => stage.stage === 'IXSCAN' && stage.indexName === 'fg_buffer_tts_key_create_time'
        )
      ).toBe(true);
      expect(hitExplain.executionStats.nReturned).toBe(1);
      expect(hitExplain.executionStats.totalKeysExamined).toBe(1);
      expect(hitExplain.executionStats.totalDocsExamined).toBe(1);

      const audioHit = await repo.findAudioByKey({
        bufferId: 'tts-1-alloy',
        text: targetText,
        minCreateTime: cutoff
      });
      expect(audioHit?._id).toBe(latestCopy._id);
      expect(audioHit?.buffer.equals(Buffer.from('audio-0-latest'))).toBe(true);

      // 验证缓存未命中同样无 SORT、命中目标索引且零文档回表扫描。
      const missExplain = ExplainStatsSchema.parse(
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
      const missStages = collectWinningPlanStages(missExplain);
      expect(missStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(
        missStages.some(
          (stage) => stage.stage === 'IXSCAN' && stage.indexName === 'fg_buffer_tts_key_create_time'
        )
      ).toBe(true);
      expect(missExplain.executionStats.nReturned).toBe(0);
      expect(missExplain.executionStats.totalKeysExamined).toBe(0);
      expect(missExplain.executionStats.totalDocsExamined).toBe(0);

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

      const cleanupExplain = ExplainStatsSchema.parse(
        await collection
          .find({ createTime: { $lte: cutoff } }, { projection: { _id: 1 } })
          .sort({ createTime: 1 })
          .limit(DEFAULT_TTS_BUFFER_DELETE_BATCH_LIMIT)
          .explain('executionStats')
      );
      const cleanupStages = collectWinningPlanStages(cleanupExplain);
      expect(cleanupStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(
        cleanupStages.some(
          (stage) => stage.stage === 'IXSCAN' && stage.indexName === 'createTime_1'
        )
      ).toBe(true);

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

  it('extracts IXSCAN and SORT from both SBE winningPlan.queryPlan and classic winningPlan shapes', () => {
    const sbeNoSortExplain = ExplainStatsSchema.parse({
      queryPlanner: {
        winningPlan: {
          queryPlan: {
            stage: 'LIMIT',
            limitAmount: 1,
            inputStage: {
              stage: 'FETCH',
              inputStage: {
                stage: 'IXSCAN',
                indexName: 'fg_buffer_tts_key_create_time'
              }
            }
          },
          slotBasedPlan: {
            stages: '[2] ixseek s4 s5 none s1 none none [id] @"..."'
          }
        }
      },
      executionStats: {
        nReturned: 1,
        totalKeysExamined: 1,
        totalDocsExamined: 1,
        executionStages: {
          stage: 'limit',
          inputStage: {
            stage: 'ixseek',
            indexName: 'fg_buffer_tts_key_create_time'
          }
        }
      }
    });
    const sbeNoSortStages = collectWinningPlanStages(sbeNoSortExplain);
    expect(sbeNoSortStages.some((stage) => stage.stage === 'SORT')).toBe(false);
    expect(
      sbeNoSortStages.some(
        (stage) => stage.stage === 'IXSCAN' && stage.indexName === 'fg_buffer_tts_key_create_time'
      )
    ).toBe(true);
    expect(sbeNoSortExplain.executionStats).toEqual({
      nReturned: 1,
      totalKeysExamined: 1,
      totalDocsExamined: 1
    });

    const sbeWithSortExplain = ExplainStatsSchema.parse({
      queryPlanner: {
        winningPlan: {
          queryPlan: {
            stage: 'SORT',
            inputStage: {
              stage: 'IXSCAN',
              indexName: 'bufferId_1'
            }
          },
          slotBasedPlan: {
            stages: '[1] sort ...'
          }
        }
      },
      executionStats: {
        nReturned: 1,
        totalKeysExamined: 2000,
        totalDocsExamined: 2000
      }
    });
    const sbeWithSortStages = collectWinningPlanStages(sbeWithSortExplain);
    expect(sbeWithSortStages.some((stage) => stage.stage === 'SORT')).toBe(true);

    const classicExplain = ExplainStatsSchema.parse({
      queryPlanner: {
        winningPlan: {
          stage: 'LIMIT',
          limitAmount: 500,
          inputStage: {
            stage: 'FETCH',
            inputStage: {
              stage: 'IXSCAN',
              indexName: 'createTime_1'
            }
          }
        }
      },
      executionStats: {
        nReturned: 500,
        totalKeysExamined: 500,
        totalDocsExamined: 500,
        executionStages: {
          stage: 'LIMIT'
        }
      }
    });
    const classicStages = collectWinningPlanStages(classicExplain);
    expect(classicStages.some((stage) => stage.stage === 'SORT')).toBe(false);
    expect(
      classicStages.some((stage) => stage.stage === 'IXSCAN' && stage.indexName === 'createTime_1')
    ).toBe(true);
  });
});
