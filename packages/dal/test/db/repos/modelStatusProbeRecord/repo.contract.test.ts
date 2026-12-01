import fs from 'node:fs';
import path from 'node:path';
import { Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { ModelStatusProbeStatusEnum } from '@fastgpt/global/core/ai/model/status';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes, syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  MongoExplainStatsSchema,
  collectMongoWinningPlanStages,
  createContractBackends,
  createHybridOceanBaseMongoTestHarness,
  createMongoTestHarness,
  type ContractBackendContext
} from '@fastgpt/dal/db/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { ModelStatusProbeRecordRepoToken } from '@fastgpt/dal/db/repos/modelStatusProbeRecord/repo';
import {
  CreateModelStatusProbeRecordWriteSchema,
  DEFAULT_MODEL_STATUS_PROBE_RECORD_DELETE_BATCH_LIMIT,
  MODEL_STATUS_PROBE_RECORD_TTL_SECONDS,
  RequiredPersistedDateSchema
} from '@fastgpt/dal/db/repos/modelStatusProbeRecord/repo.type';
import {
  ModelStatusProbeRecordCollectionName,
  modelStatusProbeRecordMongoCollection
} from '../../../../db/repos/modelStatusProbeRecord/mongo/schema';

describe('ModelStatusProbeRecordRepository Phase 1A dialect, schema purity & contract backend guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('keeps repo.type.ts 100% database-driver independent', () => {
    const repoTypePath = path.resolve(
      import.meta.dirname,
      '../../../../db/repos/modelStatusProbeRecord/repo.type.ts'
    );
    const source = fs.readFileSync(repoTypePath, 'utf8');

    expect(source).not.toMatch(
      /\b(mongoose|mongodb|bson|kysely|mysql2|ObjectId|ClientSession|FilterQuery)\b/i
    );
  });

  it('validates RequiredPersistedDateSchema and strict WriteSchema constraints without default requestEndedAt', () => {
    const validDate = new Date('2026-11-30T10:00:00.000Z');
    expect(RequiredPersistedDateSchema.parse(validDate)).toEqual(validDate);

    for (const invalidDate of [
      null,
      undefined,
      '',
      '2026-11-30T10:00:00.000Z',
      Number.NaN,
      new Date(Number.NaN),
      0,
      1700000000000
    ]) {
      expect(RequiredPersistedDateSchema.safeParse(invalidDate).success).toBe(false);
    }

    // requestEndedAt 必须显式提供；modelId 允许非 24-hex 字符串（如系统模型测试 ID）
    const baseValid = {
      modelId: 'model-status-test-id',
      name: 'Test Model',
      model: 'gpt-5',
      provider: 'OpenAI',
      type: ModelTypeEnum.llm,
      status: ModelStatusProbeStatusEnum.green,
      latencyMs: 120,
      attempts: 1,
      requestStartedAt: validDate,
      requestEndedAt: new Date(validDate.getTime() + 120)
    };
    expect(CreateModelStatusProbeRecordWriteSchema.parse(baseValid).modelId).toBe(
      'model-status-test-id'
    );

    const { requestEndedAt: _omitted, ...missingEndedAt } = baseValid;
    expect(CreateModelStatusProbeRecordWriteSchema.safeParse(missingEndedAt).success).toBe(false);
    expect(
      CreateModelStatusProbeRecordWriteSchema.safeParse({ ...baseValid, attempts: 0 }).success
    ).toBe(false);
    expect(
      CreateModelStatusProbeRecordWriteSchema.safeParse({ ...baseValid, attempts: 5 }).success
    ).toBe(false);
    expect(
      CreateModelStatusProbeRecordWriteSchema.safeParse({ ...baseValid, latencyMs: -1 }).success
    ).toBe(false);
    expect(
      CreateModelStatusProbeRecordWriteSchema.safeParse({
        ...baseValid,
        latencyMs: Number.POSITIVE_INFINITY
      }).success
    ).toBe(false);
  });

  it('fails closed with DbConfigurationError under pure oceanbase dialect without fallbackMongo', async () => {
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt'
    });

    const repo = injectRepo(ModelStatusProbeRecordRepoToken);
    const now = new Date();

    expect(() => repo.findById({ id: createEntityId() })).toThrow(DbConfigurationError);
    expect(() =>
      repo.create({
        data: {
          modelId: 'model-status-test-id',
          name: 'Test Model',
          model: 'gpt-5',
          provider: 'OpenAI',
          type: ModelTypeEnum.llm,
          status: ModelStatusProbeStatusEnum.green,
          attempts: 1,
          requestStartedAt: now,
          requestEndedAt: now
        }
      })
    ).toThrow(/ModelStatusProbeRecordRepository/);
    expect(() => repo.findByModelIdsSince({ modelIds: ['m1'], since: now })).toThrow(
      DbConfigurationError
    );
    expect(() => repo.findLatestByModelId({ modelId: 'm1' })).toThrow(DbConfigurationError);
    expect(() => repo.countByModelIds()).toThrow(DbConfigurationError);
    expect(() => repo.deleteByModelIds({ modelIds: ['m1'] })).toThrow(DbConfigurationError);
    expect(() => repo.deleteExpiredBefore({ before: now })).toThrow(DbConfigurationError);
  });

  it('registers only mongo backend in Phase 1A even when FASTGPT_TEST_REQUIRED_OCEANBASE=1', () => {
    const backends = createContractBackends({
      mongoCollections: [modelStatusProbeRecordMongoCollection],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo']);
  });
});

describe('ModelStatusProbeRecordRepository live contract (Phase 1A MongoDB)', () => {
  // Phase 1A 显式省略 oceanBaseTables / oceanBaseDdls，避免 CI 开启 SeekDB 强门禁时误报。
  const backends = createContractBackends({
    mongoCollections: [modelStatusProbeRecordMongoCollection]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(ModelStatusProbeRecordRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('supports CRUD with non-ObjectId modelId, normalizes _id and optional nulls, and respects inline TTL filter', async () => {
        const nowMs = Date.now();
        const id = createEntityId();
        const requestStartedAt = new Date(nowMs - 5 * 60 * 1000);
        const requestEndedAt = new Date(nowMs - 5 * 60 * 1000 + 320);

        const created = await repo.create({
          data: {
            _id: id.toUpperCase(),
            modelId: 'model-status-test-id',
            name: 'GPT-5',
            model: 'gpt-5',
            provider: 'OpenAI',
            type: ModelTypeEnum.llm,
            status: ModelStatusProbeStatusEnum.green,
            latencyMs: 320,
            attempts: 1,
            requestStartedAt,
            requestEndedAt
          }
        });

        expect(created._id).toBe(id);
        expect(created.modelId).toBe('model-status-test-id');
        expect(created.startedAt).toBeInstanceOf(Date);
        expect(created.requestStartedAt).toEqual(requestStartedAt);
        expect(created.requestEndedAt).toEqual(requestEndedAt);
        expect(created.error).toBeUndefined();

        expect(await repo.findById({ id: id.toUpperCase(), useReadReplica: true })).toEqual(
          created
        );
        expect(await repo.findById({ id: 'invalid-id' })).toBeNull();
        expect(await repo.findById({ id: createEntityId() })).toBeNull();

        // 内联 TTL 过滤边界：minRequestEndedAt 使用严格 > 语义
        expect(
          await repo.findById({
            id,
            minRequestEndedAt: new Date(requestEndedAt.getTime() - 1)
          })
        ).toEqual(created);
        expect(
          await repo.findById({
            id,
            minRequestEndedAt: requestEndedAt
          })
        ).toBeNull();

        // 历史文档可选字段显式为 null 时安全归一为 undefined
        const legacyId = createEntityId();
        const legacyEndedAt = new Date(nowMs - 10 * 60 * 1000);
        await ctx.insertRawRow({
          table: ModelStatusProbeRecordCollectionName,
          row: {
            _id: new Types.ObjectId(legacyId),
            modelId: 'external-json-model',
            name: 'Embedding V3',
            model: 'text-embedding-3-small',
            provider: 'OpenAI',
            type: ModelTypeEnum.embedding,
            status: ModelStatusProbeStatusEnum.red,
            latencyMs: null,
            attempts: 4,
            error: null,
            startedAt: new Date(nowMs - 10 * 60 * 1000 - 1000),
            requestStartedAt: new Date(nowMs - 10 * 60 * 1000 - 500),
            requestEndedAt: legacyEndedAt
          }
        });

        const legacyRow = await repo.findById({ id: legacyId });
        expect(legacyRow).toEqual({
          _id: legacyId,
          modelId: 'external-json-model',
          name: 'Embedding V3',
          model: 'text-embedding-3-small',
          provider: 'OpenAI',
          type: ModelTypeEnum.embedding,
          status: ModelStatusProbeStatusEnum.red,
          latencyMs: undefined,
          attempts: 4,
          error: undefined,
          startedAt: new Date(nowMs - 10 * 60 * 1000 - 1000),
          requestStartedAt: new Date(nowMs - 10 * 60 * 1000 - 500),
          requestEndedAt: legacyEndedAt
        });
      });

      it('queries latest/since records, deduplicates modelIds, counts, and deletes by modelIds', async () => {
        const nowMs = Date.now();
        const t1 = new Date(nowMs - 40 * 60 * 1000);
        const t2 = new Date(nowMs - 20 * 60 * 1000);
        const t3 = new Date(nowMs - 10 * 60 * 1000);
        const t4 = new Date(nowMs - 5 * 60 * 1000);

        const r1 = await repo.create({
          data: {
            modelId: 'm1',
            name: 'Model 1',
            model: 'm-1',
            provider: 'OpenAI',
            type: ModelTypeEnum.llm,
            status: ModelStatusProbeStatusEnum.green,
            latencyMs: 100,
            attempts: 1,
            startedAt: t1,
            requestStartedAt: t1,
            requestEndedAt: t1
          }
        });
        const r2 = await repo.create({
          data: {
            modelId: 'm1',
            name: 'Model 1',
            model: 'm-1',
            provider: 'OpenAI',
            type: ModelTypeEnum.llm,
            status: ModelStatusProbeStatusEnum.yellow,
            latencyMs: 31000,
            attempts: 2,
            startedAt: t3,
            requestStartedAt: t3,
            requestEndedAt: t3
          }
        });
        const r3 = await repo.create({
          data: {
            modelId: 'm2',
            name: 'Model 2',
            model: 'm-2',
            provider: 'OpenAI',
            type: ModelTypeEnum.tts,
            status: ModelStatusProbeStatusEnum.red,
            attempts: 4,
            error: 'Model 2: timeout',
            startedAt: t2,
            requestStartedAt: t2,
            requestEndedAt: t2
          }
        });
        const r4 = await repo.create({
          data: {
            modelId: 'm3',
            name: 'Model 3',
            model: 'm-3',
            provider: 'OpenAI',
            type: ModelTypeEnum.rerank,
            status: ModelStatusProbeStatusEnum.green,
            latencyMs: 80,
            attempts: 1,
            startedAt: t4,
            requestStartedAt: t4,
            requestEndedAt: t4
          }
        });

        expect(await repo.findLatestByModelId({ modelId: '' })).toBeNull();
        expect(await repo.findLatestByModelId({ modelId: 'missing' })).toBeNull();
        expect(await repo.findLatestByModelId({ modelId: 'm1', useReadReplica: true })).toEqual(r2);
        expect(
          await repo.findLatestByModelId({
            modelId: 'm1',
            minRequestEndedAt: t3
          })
        ).toBeNull();
        expect(
          await repo.findLatestByModelId({
            modelId: 'm1',
            minRequestEndedAt: new Date(t3.getTime() - 1)
          })
        ).toEqual(r2);

        // findByModelIdsSince：空数组短路、去重、包含 since 边界并按 requestEndedAt 升序
        expect(await repo.findByModelIdsSince({ modelIds: [], since: t1 })).toEqual([]);
        expect(
          await repo.findByModelIdsSince({
            modelIds: ['m1', 'm1', 'm2', ''],
            since: t2,
            useReadReplica: true
          })
        ).toEqual([r3, r2]);
        expect(
          await repo.findByModelIdsSince({
            modelIds: ['m1', 'm2', 'm3'],
            since: t1
          })
        ).toEqual([r1, r3, r2, r4]);

        // countByModelIds & deleteByModelIds
        expect(await repo.countByModelIds()).toBe(4);
        expect(await repo.countByModelIds({ modelIds: [] })).toBe(0);
        expect(await repo.countByModelIds({ modelIds: ['m1', 'm1', 'm2'] })).toBe(3);

        expect(await repo.deleteByModelIds({ modelIds: [] })).toBe(0);
        expect(await repo.deleteByModelIds({ modelIds: ['m1', 'm1'] })).toBe(2);
        expect(await repo.countByModelIds({ modelIds: ['m1'] })).toBe(0);
        expect(await repo.countByModelIds()).toBe(2);
      });

      it('fails fast on corrupted single rows and warns-and-skips corrupted rows in findByModelIdsSince', async () => {
        const nowMs = Date.now();
        const tValid = new Date(nowMs - 5 * 60 * 1000);
        const valid = await repo.create({
          data: {
            modelId: 'corrupt-check-model',
            name: 'Valid',
            model: 'gpt-5',
            provider: 'OpenAI',
            type: ModelTypeEnum.llm,
            status: ModelStatusProbeStatusEnum.green,
            attempts: 1,
            startedAt: tValid,
            requestStartedAt: tValid,
            requestEndedAt: tValid
          }
        });

        const badRows = [
          {
            id: createEntityId(),
            row: {
              modelId: 'corrupt-check-model',
              name: 'Null EndedAt',
              model: 'gpt-5',
              provider: 'OpenAI',
              type: 'llm',
              status: 'green',
              attempts: 1,
              startedAt: tValid,
              requestStartedAt: tValid,
              requestEndedAt: null
            }
          },
          {
            id: createEntityId(),
            row: {
              modelId: 'corrupt-check-model',
              name: 'String EndedAt',
              model: 'gpt-5',
              provider: 'OpenAI',
              type: 'llm',
              status: 'green',
              attempts: 1,
              startedAt: tValid,
              requestStartedAt: tValid,
              requestEndedAt: '2026-11-30T10:00:00.000Z'
            }
          },
          {
            id: createEntityId(),
            row: {
              modelId: 'corrupt-check-model',
              name: 'Bad Attempts',
              model: 'gpt-5',
              provider: 'OpenAI',
              type: 'llm',
              status: 'green',
              attempts: 5,
              startedAt: tValid,
              requestStartedAt: tValid,
              requestEndedAt: new Date(tValid.getTime() - 1000)
            }
          },
          {
            id: createEntityId(),
            row: {
              modelId: 'corrupt-check-model',
              name: 'Bad Status',
              model: 'gpt-5',
              provider: 'OpenAI',
              type: 'llm',
              status: 'blue',
              attempts: 1,
              startedAt: tValid,
              requestStartedAt: tValid,
              requestEndedAt: new Date(tValid.getTime() - 2000)
            }
          },
          {
            id: createEntityId(),
            row: {
              modelId: 'corrupt-check-model',
              name: 'Bad Latency',
              model: 'gpt-5',
              provider: 'OpenAI',
              type: 'llm',
              status: 'green',
              latencyMs: -10,
              attempts: 1,
              startedAt: tValid,
              requestStartedAt: tValid,
              requestEndedAt: new Date(tValid.getTime() - 3000)
            }
          }
        ];

        for (const item of badRows) {
          await ctx.insertRawRow({
            table: ModelStatusProbeRecordCollectionName,
            row: {
              _id: new Types.ObjectId(item.id),
              ...item.row
            }
          });
          await expect(repo.findById({ id: item.id })).rejects.toBeInstanceOf(
            DbRecordCorruptedError
          );
        }

        // 若某模型最新记录损坏，findLatestByModelId 单行读 Fail-Fast 抛 DbRecordCorruptedError
        const latestCorruptModelId = 'latest-corrupt-only';
        await ctx.insertRawRow({
          table: ModelStatusProbeRecordCollectionName,
          row: {
            _id: new Types.ObjectId(),
            modelId: latestCorruptModelId,
            name: 'Corrupt Latest',
            model: 'gpt-5',
            provider: 'OpenAI',
            type: 'llm',
            status: 'unknown-status',
            attempts: 1,
            startedAt: tValid,
            requestStartedAt: tValid,
            requestEndedAt: tValid
          }
        });
        await expect(
          repo.findLatestByModelId({ modelId: latestCorruptModelId })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);

        // 列表查询走 Warn & Skip，仅返回有效行
        const rows = await repo.findByModelIdsSince({
          modelIds: ['corrupt-check-model'],
          since: new Date(tValid.getTime() - 60_000)
        });
        expect(rows).toEqual([valid]);
      });

      it('wraps duplicate _id conflict into DbUniqueConflictError', async () => {
        const duplicatedId = createEntityId();
        const now = new Date();

        await repo.create({
          data: {
            _id: duplicatedId,
            modelId: 'dup-model',
            name: 'Dup',
            model: 'gpt-5',
            provider: 'OpenAI',
            type: ModelTypeEnum.llm,
            status: ModelStatusProbeStatusEnum.green,
            attempts: 1,
            requestStartedAt: now,
            requestEndedAt: now
          }
        });

        let caught: unknown;
        try {
          await repo.create({
            data: {
              _id: duplicatedId,
              modelId: 'dup-model',
              name: 'Dup 2',
              model: 'gpt-5',
              provider: 'OpenAI',
              type: ModelTypeEnum.llm,
              status: ModelStatusProbeStatusEnum.red,
              attempts: 4,
              requestStartedAt: now,
              requestEndedAt: now
            }
          });
        } catch (error) {
          caught = error;
        }

        expect(caught).toBeInstanceOf(DbUniqueConflictError);
        if (caught instanceof DbUniqueConflictError) {
          expect(caught.code).toBe('DB_UNIQUE_CONFLICT');
          expect(caught.table).toBe(ModelStatusProbeRecordCollectionName);
        }
      });

      it('supports bounded deleteExpiredBefore and preserves newer records', async () => {
        const nowMs = Date.now();
        // 使用相对当前时间的近邻时间点，避免 MongoDB 30d TTL 后台线程提前回收夹具。
        const cutoff = new Date(nowMs - 60 * 60 * 1000);
        const oldest = new Date(cutoff.getTime() - 30 * 60 * 1000);
        const middle = new Date(cutoff.getTime() - 10 * 60 * 1000);
        const fresh = new Date(cutoff.getTime() + 60 * 1000);

        const expiredOldest = await repo.create({
          data: {
            modelId: 'ttl-model',
            name: 'TTL Model',
            model: 'gpt-5',
            provider: 'OpenAI',
            type: ModelTypeEnum.llm,
            status: ModelStatusProbeStatusEnum.green,
            attempts: 1,
            requestStartedAt: oldest,
            requestEndedAt: oldest
          }
        });
        const expiredMiddle = await repo.create({
          data: {
            modelId: 'ttl-model',
            name: 'TTL Model',
            model: 'gpt-5',
            provider: 'OpenAI',
            type: ModelTypeEnum.llm,
            status: ModelStatusProbeStatusEnum.green,
            attempts: 1,
            requestStartedAt: middle,
            requestEndedAt: middle
          }
        });
        const boundaryRecord = await repo.create({
          data: {
            modelId: 'ttl-model',
            name: 'TTL Model',
            model: 'gpt-5',
            provider: 'OpenAI',
            type: ModelTypeEnum.llm,
            status: ModelStatusProbeStatusEnum.yellow,
            latencyMs: 31000,
            attempts: 1,
            requestStartedAt: cutoff,
            requestEndedAt: cutoff
          }
        });
        const freshRecord = await repo.create({
          data: {
            modelId: 'ttl-model',
            name: 'TTL Model',
            model: 'gpt-5',
            provider: 'OpenAI',
            type: ModelTypeEnum.llm,
            status: ModelStatusProbeStatusEnum.green,
            attempts: 1,
            requestStartedAt: fresh,
            requestEndedAt: fresh
          }
        });

        expect(await repo.deleteExpiredBefore({ before: cutoff, limit: 0 })).toBe(0);
        expect(await repo.deleteExpiredBefore({ before: cutoff, limit: -5 })).toBe(0);

        // 先按 limit=1 删除最旧 1 条
        expect(await repo.deleteExpiredBefore({ before: cutoff, limit: 1 })).toBe(1);
        expect(await repo.findById({ id: expiredOldest._id })).toBeNull();
        expect(await repo.findById({ id: expiredMiddle._id })).not.toBeNull();
        expect(await repo.findById({ id: boundaryRecord._id })).not.toBeNull();

        // 其余 <= cutoff 的（middle + boundary）被删，fresh 保留
        expect(await repo.deleteExpiredBefore({ before: cutoff })).toBe(2);
        expect(await repo.findById({ id: expiredMiddle._id })).toBeNull();
        expect(await repo.findById({ id: boundaryRecord._id })).toBeNull();
        expect(await repo.findById({ id: freshRecord._id })).toEqual(freshRecord);
      });

      it('commits with afterCommit hooks and rolls back cleanly on runInTransaction errors', async () => {
        const events: string[] = [];
        const now = new Date();

        const committed = await runInTransaction(async (tx) => {
          const row = await repo.create({
            data: {
              modelId: 'tx-model',
              name: 'Tx Model',
              model: 'gpt-5',
              provider: 'OpenAI',
              type: ModelTypeEnum.llm,
              status: ModelStatusProbeStatusEnum.green,
              latencyMs: 120,
              attempts: 1,
              requestStartedAt: now,
              requestEndedAt: now
            },
            tx
          });

          expect(await repo.findById({ id: row._id, tx, useReadReplica: true })).toEqual(row);
          expect(
            await repo.findLatestByModelId({ modelId: 'tx-model', tx, useReadReplica: true })
          ).toEqual(row);
          expect(
            await repo.findByModelIdsSince({
              modelIds: ['tx-model'],
              since: now,
              tx,
              useReadReplica: true
            })
          ).toEqual([row]);
          expect(await repo.countByModelIds({ modelIds: ['tx-model'], tx })).toBe(1);

          tx.afterCommit(() => {
            events.push(`first:${row._id}`);
          });
          tx.afterCommit(() => {
            events.push(`second:${row.modelId}`);
          });
          return row;
        });

        expect(events).toEqual([`first:${committed._id}`, 'second:tx-model']);

        const abortedHook = vi.fn();
        await expect(
          runInTransaction(async (tx) => {
            await repo.deleteByModelIds({ modelIds: ['tx-model'], tx });
            await repo.create({
              data: {
                modelId: 'tx-rollback-model',
                name: 'Rollback',
                model: 'gpt-5',
                provider: 'OpenAI',
                type: ModelTypeEnum.llm,
                status: ModelStatusProbeStatusEnum.red,
                attempts: 4,
                requestStartedAt: now,
                requestEndedAt: now
              },
              tx
            });
            tx.afterCommit(abortedHook);
            throw new Error('simulated probe tx failure');
          })
        ).rejects.toThrow('simulated probe tx failure');

        expect(abortedHook).not.toHaveBeenCalled();
        expect(await repo.countByModelIds({ modelIds: ['tx-model'] })).toBe(1);
        expect(await repo.countByModelIds({ modelIds: ['tx-rollback-model'] })).toBe(0);
      });
    });
  }
});

describe('ModelStatusProbeRecordRepository MongoDB upgrade sync, explain plans, session bridge & hybrid mode', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('preserves frozen indexes during legacy upgrade sync and hits indexes without COLLSCAN across actual repo queries', async () => {
    const harness = await createMongoTestHarness({ collections: [] });

    try {
      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) {
        return;
      }

      // 1. 模拟已发布旧版集群的物理集合、存量索引（完全同名同 options）与历史文档
      const collection = db.collection(ModelStatusProbeRecordCollectionName);
      await collection.createIndex(
        { modelId: 1, requestEndedAt: -1 },
        { name: 'modelId_1_requestEndedAt_-1' }
      );
      await collection.createIndex(
        { requestEndedAt: 1 },
        { name: 'requestEndedAt_1', expireAfterSeconds: MODEL_STATUS_PROBE_RECORD_TTL_SECONDS }
      );
      await collection.insertOne({
        _id: new Types.ObjectId(),
        modelId: 'legacy-model',
        name: 'Legacy Model',
        model: 'gpt-4o',
        provider: 'OpenAI',
        type: 'llm',
        status: 'green',
        latencyMs: null,
        attempts: 1,
        error: null,
        startedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
        requestStartedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
        requestEndedAt: new Date(Date.now() - 2 * 60 * 60 * 1000)
      });

      const upgradeSyncReport = await syncMongoCollectionIndexes({
        client: harness.client,
        collections: [modelStatusProbeRecordMongoCollection]
      });
      expect(upgradeSyncReport.errors).toEqual([]);
      expect(upgradeSyncReport.optionDriftWarnings).toEqual([]);
      expect(upgradeSyncReport.created).toEqual([]);
      expect(upgradeSyncReport.skippedExisting).toHaveLength(2);

      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [modelStatusProbeRecordMongoCollection]
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);

      const liveIndexes = await collection.indexes();
      const indexByName = new Map(liveIndexes.map((idx) => [idx.name, idx]));
      expect(indexByName.get('modelId_1_requestEndedAt_-1')?.key).toEqual({
        modelId: 1,
        requestEndedAt: -1
      });
      expect(indexByName.get('requestEndedAt_1')?.key).toEqual({ requestEndedAt: 1 });
      expect(indexByName.get('requestEndedAt_1')?.expireAfterSeconds).toBe(
        MODEL_STATUS_PROBE_RECORD_TTL_SECONDS
      );

      // 2. 写入 25 天内多个模型的样本记录，使用真实仓储方法捕获 Query 验证 explain
      const nowMs = Date.now();
      const sampleDocs: Array<Record<string, unknown>> = [];
      for (let dayOffset = 0; dayOffset < 25; dayOffset += 1) {
        for (let modelIdx = 0; modelIdx < 10; modelIdx += 1) {
          for (let check = 0; check < 4; check += 1) {
            const endedAt = new Date(
              nowMs - dayOffset * 24 * 60 * 60 * 1000 - check * 30 * 60 * 1000 - modelIdx * 1000
            );
            sampleDocs.push({
              _id: new Types.ObjectId(),
              modelId: `model-${modelIdx}`,
              name: `Model ${modelIdx}`,
              model: `m-${modelIdx}`,
              provider: 'OpenAI',
              type: 'llm',
              status: 'green',
              latencyMs: 120 + check,
              attempts: 1,
              startedAt: endedAt,
              requestStartedAt: endedAt,
              requestEndedAt: endedAt
            });
          }
        }
      }
      await collection.insertMany(sampleDocs);

      const repo = injectRepo(ModelStatusProbeRecordRepoToken);
      const model = harness.getModel(modelStatusProbeRecordMongoCollection);
      const recent48hCutoff = new Date(nowMs - 48 * 60 * 60 * 1000);
      const ttlCutoff = new Date(nowMs - 20 * 24 * 60 * 60 * 1000);

      // 2a. findLatestByModelId 命中 modelId_1_requestEndedAt_-1 且零 SORT
      const findOneSpy = vi.spyOn(model, 'findOne');
      let capturedLatestQuery: ReturnType<typeof model.findOne> | undefined;
      try {
        await repo.findLatestByModelId({
          modelId: 'model-3',
          minRequestEndedAt: ttlCutoff
        });
        const result = findOneSpy.mock.results[0];
        if (result?.type === 'return') {
          capturedLatestQuery = result.value;
        }
      } finally {
        findOneSpy.mockRestore();
      }
      expect(capturedLatestQuery).toBeDefined();
      const latestExplain = MongoExplainStatsSchema.parse(
        await capturedLatestQuery!.clone().explain('executionStats')
      );
      const latestStages = collectMongoWinningPlanStages(latestExplain);
      expect(latestStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(latestStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(
        latestStages.some(
          (stage) => stage.stage === 'IXSCAN' && stage.indexName === 'modelId_1_requestEndedAt_-1'
        )
      ).toBe(true);
      expect(latestExplain.executionStats.nReturned).toBe(1);
      expect(latestExplain.executionStats.totalKeysExamined).toBe(1);

      // 2b. findByModelIdsSince（单模型）走 modelId_1_requestEndedAt_-1 反向扫描，无 COLLSCAN / SORT
      const captureFindQuery = async (action: () => Promise<unknown>) => {
        const findSpy = vi.spyOn(model, 'find');
        let captured: ReturnType<typeof model.find> | undefined;
        try {
          await action();
          const result = findSpy.mock.results[0];
          if (result?.type === 'return') {
            captured = result.value;
          }
        } finally {
          findSpy.mockRestore();
        }
        expect(captured).toBeDefined();
        // Mongoose Query 是 thenable；用普通对象包裹避免 async 返回时再次触发 .then() 报错
        return { query: captured! };
      };

      const { query: singleSinceQuery } = await captureFindQuery(() =>
        repo.findByModelIdsSince({ modelIds: ['model-3'], since: recent48hCutoff })
      );
      expect(singleSinceQuery.getOptions().sort).toEqual({ requestEndedAt: 1 });
      const singleSinceExplain = MongoExplainStatsSchema.parse(
        await singleSinceQuery.clone().explain('executionStats')
      );
      const singleSinceStages = collectMongoWinningPlanStages(singleSinceExplain);
      expect(singleSinceStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(singleSinceStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(singleSinceStages.some((stage) => stage.stage === 'IXSCAN')).toBe(true);

      // 2c. findByModelIdsSince（多模型近期窗口）命中索引无 COLLSCAN（走 requestEndedAt_1 零 SORT 或 modelId_1_requestEndedAt_-1 IXSCAN）
      const { query: multiSinceQuery } = await captureFindQuery(() =>
        repo.findByModelIdsSince({
          modelIds: ['model-0', 'model-1', 'model-2', 'model-3', 'model-4'],
          since: recent48hCutoff
        })
      );
      expect(multiSinceQuery.getOptions().sort).toEqual({ requestEndedAt: 1 });
      const multiSinceExplain = MongoExplainStatsSchema.parse(
        await multiSinceQuery.clone().explain('executionStats')
      );
      const multiSinceStages = collectMongoWinningPlanStages(multiSinceExplain);
      expect(multiSinceStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(multiSinceStages.some((stage) => stage.stage === 'IXSCAN')).toBe(true);

      // 2d. deleteExpiredBefore 分批拉取沿 requestEndedAt_1 有序扫描且零 SORT
      const { query: cleanupBatchQuery } = await captureFindQuery(() =>
        repo.deleteExpiredBefore({
          before: ttlCutoff,
          limit: DEFAULT_MODEL_STATUS_PROBE_RECORD_DELETE_BATCH_LIMIT
        })
      );
      const cleanupExplain = MongoExplainStatsSchema.parse(
        await cleanupBatchQuery.clone().explain('executionStats')
      );
      const cleanupStages = collectMongoWinningPlanStages(cleanupExplain);
      expect(cleanupStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(cleanupStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(
        cleanupStages.some(
          (stage) => stage.stage === 'IXSCAN' && stage.indexName === 'requestEndedAt_1'
        )
      ).toBe(true);

      // 3. 验证通过原生 ClientSession 包装 DbSession（等价于 bridgeClientSessionToDbSession）的事务提交与回滚
      const nativeSession = await harness.client.startSession();
      try {
        await nativeSession.withTransaction(async () => {
          const { session: bridgedTx } = createManagedDbSession({
            dialect: 'mongo',
            datasource: 'main',
            nativeTx: nativeSession
          });
          await repo.deleteByModelIds({ modelIds: ['model-9'], tx: bridgedTx });
        });
        expect(await repo.countByModelIds({ modelIds: ['model-9'] })).toBe(0);

        await expect(
          nativeSession.withTransaction(async () => {
            const { session: bridgedTx } = createManagedDbSession({
              dialect: 'mongo',
              datasource: 'main',
              nativeTx: nativeSession
            });
            await repo.deleteByModelIds({ modelIds: ['model-8'], tx: bridgedTx });
            throw new Error('abort native session tx');
          })
        ).rejects.toThrow('abort native session tx');
        expect(await repo.countByModelIds({ modelIds: ['model-8'] })).toBeGreaterThan(0);
      } finally {
        await nativeSession.endSession();
      }
    } finally {
      await harness.close();
    }
  });

  it('bounds default batch cleanup to 500 records per call', async () => {
    const harness = await createMongoTestHarness({
      collections: [modelStatusProbeRecordMongoCollection]
    });

    try {
      const collection = harness.client.connection.db!.collection(
        ModelStatusProbeRecordCollectionName
      );
      const nowMs = Date.now();
      const cutoff = new Date(nowMs - 60 * 60 * 1000);
      const baseMs = cutoff.getTime() - 20 * 60 * 1000;
      const totalExpired = DEFAULT_MODEL_STATUS_PROBE_RECORD_DELETE_BATCH_LIMIT + 3;

      await collection.insertMany([
        ...Array.from({ length: totalExpired }, (_, index) => {
          const ts = new Date(baseMs + index);
          return {
            _id: new Types.ObjectId(),
            modelId: 'batch-ttl-model',
            name: 'Batch TTL',
            model: 'gpt-5',
            provider: 'OpenAI',
            type: 'llm',
            status: 'green',
            attempts: 1,
            startedAt: ts,
            requestStartedAt: ts,
            requestEndedAt: ts
          };
        }),
        {
          _id: new Types.ObjectId(),
          modelId: 'batch-ttl-model',
          name: 'Fresh',
          model: 'gpt-5',
          provider: 'OpenAI',
          type: 'llm',
          status: 'green',
          attempts: 1,
          startedAt: new Date(nowMs - 60_000),
          requestStartedAt: new Date(nowMs - 60_000),
          requestEndedAt: new Date(nowMs - 60_000)
        }
      ]);

      const repo = injectRepo(ModelStatusProbeRecordRepoToken);
      expect(await repo.deleteExpiredBefore({ before: cutoff })).toBe(
        DEFAULT_MODEL_STATUS_PROBE_RECORD_DELETE_BATCH_LIMIT
      );
      expect(await repo.deleteExpiredBefore({ before: cutoff })).toBe(3);
      expect(await repo.deleteExpiredBefore({ before: cutoff })).toBe(0);
      expect(await repo.countByModelIds({ modelIds: ['batch-ttl-model'] })).toBe(1);
    } finally {
      await harness.close();
    }
  });

  it('routes to fallbackMongo in OceanBase hybrid mode and rejects OceanBase transactions', async () => {
    const harness = await createHybridOceanBaseMongoTestHarness({
      collections: [modelStatusProbeRecordMongoCollection]
    });

    try {
      const repo = injectRepo(ModelStatusProbeRecordRepoToken);
      const now = new Date();

      const committed = await runInTransaction(
        async (mongoTx) =>
          repo.create({
            data: {
              modelId: 'hybrid-model',
              name: 'Hybrid Model',
              model: 'gpt-5',
              provider: 'OpenAI',
              type: ModelTypeEnum.llm,
              status: ModelStatusProbeStatusEnum.green,
              latencyMs: 88,
              attempts: 1,
              requestStartedAt: now,
              requestEndedAt: now
            },
            tx: mongoTx
          }),
        { dialect: 'mongo' }
      );

      expect(await repo.findById({ id: committed._id })).toEqual(committed);
      expect(await repo.findLatestByModelId({ modelId: 'hybrid-model' })).toEqual(committed);

      // 混合模式下默认事务为 oceanbase 方言：传入仓储必须 fail-closed 抛 DbConfigurationError
      await expect(
        runInTransaction(async (obTx) => repo.findById({ id: committed._id, tx: obTx }))
      ).rejects.toThrow(DbConfigurationError);

      // 显式构造 oceanbase DbSession 验证所有方法均校验方言一致性
      const { session: obSession } = createManagedDbSession({
        dialect: 'oceanbase',
        datasource: 'main',
        nativeTx: {}
      });
      await expect(repo.findById({ id: committed._id, tx: obSession })).rejects.toThrow(
        /dialect mismatch/i
      );
      await expect(
        repo.findLatestByModelId({ modelId: 'hybrid-model', tx: obSession })
      ).rejects.toThrow(/dialect mismatch/i);
      await expect(
        repo.findByModelIdsSince({ modelIds: ['hybrid-model'], since: now, tx: obSession })
      ).rejects.toThrow(/dialect mismatch/i);
      await expect(
        repo.countByModelIds({ modelIds: ['hybrid-model'], tx: obSession })
      ).rejects.toThrow(/dialect mismatch/i);
      await expect(
        repo.deleteByModelIds({ modelIds: ['hybrid-model'], tx: obSession })
      ).rejects.toThrow(/dialect mismatch/i);
      await expect(repo.deleteExpiredBefore({ before: now, tx: obSession })).rejects.toThrow(
        /dialect mismatch/i
      );

      // 混合模式 { dialect: 'mongo' } 回滚同样完整生效
      await expect(
        runInTransaction(
          async (mongoTx) => {
            await repo.deleteByModelIds({ modelIds: ['hybrid-model'], tx: mongoTx });
            throw new Error('abort hybrid mongo tx');
          },
          { dialect: 'mongo' }
        )
      ).rejects.toThrow('abort hybrid mongo tx');
      expect(await repo.countByModelIds({ modelIds: ['hybrid-model'] })).toBe(1);
    } finally {
      await harness.close();
    }
  });
});
