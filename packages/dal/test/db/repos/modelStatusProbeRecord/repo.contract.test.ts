import { Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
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
  createMongoTestHarness,
  isMongoIndexScanStage,
  runPhase1AHybridVerification,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { ModelStatusProbeRecordRepoToken } from '@fastgpt/dal/db/repos/modelStatusProbeRecord/repo';
import {
  CreateModelStatusProbeRecordWriteSchema,
  MODEL_STATUS_PROBE_RECORD_TTL_SECONDS
} from '@fastgpt/dal/db/repos/modelStatusProbeRecord/repo.type';
import {
  ModelStatusProbeRecordCollectionName,
  modelStatusProbeRecordMongoCollection
} from '../../../../db/repos/modelStatusProbeRecord/mongo/schema';

describe('ModelStatusProbeRecordRepository Phase 1A dialect, schema purity & contract backend guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('enforces strict WriteSchema constraints without default requestEndedAt and uses shared PersistedDateSchema', () => {
    const validDate = new Date('2026-11-30T10:00:00.000Z');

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
      CreateModelStatusProbeRecordWriteSchema.safeParse({
        ...baseValid,
        requestEndedAt: '2026-11-30T10:00:00.120Z'
      }).success
    ).toBe(false);
    expect(
      CreateModelStatusProbeRecordWriteSchema.safeParse({
        ...baseValid,
        requestEndedAt: new Date(Number.NaN)
      }).success
    ).toBe(false);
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
    expect(
      CreateModelStatusProbeRecordWriteSchema.safeParse({
        ...baseValid,
        status: 'blue'
      }).success
    ).toBe(false);
    expect(
      CreateModelStatusProbeRecordWriteSchema.safeParse({
        ...baseValid,
        status: UNKNOWN_ENUM_VALUE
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

    const createWithObRuntime = () =>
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
      });
    expect(createWithObRuntime).toThrow(DbConfigurationError);
    expect(createWithObRuntime).toThrow(/ModelStatusProbeRecordRepository/);
    expect(() => repo.findByModelIdsSince({ modelIds: ['m1'], since: now })).toThrow(
      DbConfigurationError
    );
    expect(() => repo.findLatestStatusByModelId({ modelId: 'm1' })).toThrow(DbConfigurationError);
    expect(() => repo.deleteByModelIds({ modelIds: ['m1'] })).toThrow(DbConfigurationError);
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

      it('supports create/read with non-ObjectId modelId, normalizes _id and optional nulls, and respects inline TTL filter', async () => {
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

        expect(
          await repo.findLatestStatusByModelId({
            modelId: 'model-status-test-id',
            useReadReplica: true
          })
        ).toEqual({
          _id: created._id,
          status: created.status
        });

        // 内联 TTL 过滤边界：minRequestEndedAt 使用严格 > 语义
        expect(
          await repo.findLatestStatusByModelId({
            modelId: 'model-status-test-id',
            minRequestEndedAt: new Date(requestEndedAt.getTime() - 1)
          })
        ).toEqual({
          _id: created._id,
          status: created.status
        });
        expect(
          await repo.findLatestStatusByModelId({
            modelId: 'model-status-test-id',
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

        const expectedLegacy = {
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
        };
        expect(await repo.findLatestStatusByModelId({ modelId: 'external-json-model' })).toEqual({
          _id: legacyId,
          status: ModelStatusProbeStatusEnum.red
        });
        expect(
          await repo.findByModelIdsSince({
            modelIds: ['external-json-model'],
            since: new Date(legacyEndedAt.getTime() - 1000)
          })
        ).toEqual([expectedLegacy]);
      });

      it('queries latest/since records, deduplicates modelIds, and deletes by modelIds', async () => {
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

        expect(await repo.findLatestStatusByModelId({ modelId: '' })).toBeNull();
        expect(await repo.findLatestStatusByModelId({ modelId: 'missing' })).toBeNull();
        expect(
          await repo.findLatestStatusByModelId({ modelId: 'm1', useReadReplica: true })
        ).toEqual({
          _id: r2._id,
          status: r2.status
        });
        expect(
          await repo.findLatestStatusByModelId({
            modelId: 'm1',
            minRequestEndedAt: t3
          })
        ).toBeNull();
        expect(
          await repo.findLatestStatusByModelId({
            modelId: 'm1',
            minRequestEndedAt: new Date(t3.getTime() - 1)
          })
        ).toEqual({
          _id: r2._id,
          status: r2.status
        });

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

        // deleteByModelIds
        expect(await repo.deleteByModelIds({ modelIds: [] })).toBe(0);
        expect(await repo.deleteByModelIds({ modelIds: ['m1', 'm1'] })).toBe(2);
        expect(await repo.findLatestStatusByModelId({ modelId: 'm1' })).toBeNull();
        expect(await repo.findByModelIdsSince({ modelIds: ['m1', 'm2', 'm3'], since: t1 })).toEqual(
          [r3, r4]
        );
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
            label: 'null-ended-at',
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
            label: 'string-ended-at',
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
            label: 'bad-attempts',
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
            label: 'bad-latency',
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

        const futureStatusId = createEntityId();
        await ctx.insertRawRow({
          table: ModelStatusProbeRecordCollectionName,
          row: {
            _id: new Types.ObjectId(futureStatusId),
            modelId: 'corrupt-check-model',
            name: 'Future Status',
            model: 'gpt-5',
            provider: 'OpenAI',
            type: 'llm',
            status: 'blue',
            attempts: 1,
            startedAt: tValid,
            requestStartedAt: tValid,
            requestEndedAt: new Date(tValid.getTime() - 2000)
          }
        });

        for (const item of badRows) {
          await ctx.insertRawRow({
            table: ModelStatusProbeRecordCollectionName,
            row: {
              _id: new Types.ObjectId(),
              ...item.row
            }
          });
        }

        // findLatestStatusByModelId 仅校验 _id 与 status：
        // 1) 跨版本未知 status（如 'blue'）统一降级为 'unknown'，避免阻断后续探活与告警判定
        const badStatusSingleId = 'corrupt-single-bad-status';
        const futureSingleRecordId = createEntityId();
        await ctx.insertRawRow({
          table: ModelStatusProbeRecordCollectionName,
          row: {
            _id: new Types.ObjectId(futureSingleRecordId),
            modelId: badStatusSingleId,
            name: 'Future Status',
            model: 'gpt-5',
            provider: 'OpenAI',
            type: 'llm',
            status: 'blue',
            attempts: 1,
            startedAt: tValid,
            requestStartedAt: tValid,
            requestEndedAt: tValid
          }
        });
        expect(await repo.findLatestStatusByModelId({ modelId: badStatusSingleId })).toEqual({
          _id: futureSingleRecordId,
          status: UNKNOWN_ENUM_VALUE
        });

        // 2) _id 自身非法时仍 Fail-Fast 抛 DbRecordCorruptedError
        const badIdModel = 'corrupt-single-bad-id';
        await ctx.insertRawRow({
          table: ModelStatusProbeRecordCollectionName,
          row: {
            _id: 'not-a-valid-object-id',
            modelId: badIdModel,
            name: 'Bad Id',
            model: 'gpt-5',
            provider: 'OpenAI',
            type: 'llm',
            status: 'green',
            attempts: 1,
            startedAt: tValid,
            requestStartedAt: tValid,
            requestEndedAt: tValid
          }
        });
        await expect(
          repo.findLatestStatusByModelId({ modelId: badIdModel })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);

        // 3) 非状态字段（如历史 attempts: 1.5、负延迟、缺失 name 或非 Date startedAt）不阻断状态读取
        const legacyNonStatusDocId = createEntityId();
        await ctx.insertRawRow({
          table: ModelStatusProbeRecordCollectionName,
          row: {
            _id: new Types.ObjectId(legacyNonStatusDocId),
            modelId: 'corrupt-check-model',
            model: 'gpt-5',
            provider: 'OpenAI',
            type: 'llm',
            status: 'red',
            latencyMs: -5,
            attempts: 1.5,
            startedAt: 'not-a-date',
            requestStartedAt: tValid,
            requestEndedAt: new Date(tValid.getTime() + 1000)
          }
        });
        expect(await repo.findLatestStatusByModelId({ modelId: 'corrupt-check-model' })).toEqual({
          _id: legacyNonStatusDocId,
          status: ModelStatusProbeStatusEnum.red
        });

        // 列表查询走 Warn & Skip，坏结构行跳过，未知状态/未知模型类型行以 'unknown' 保留
        const futureTypeId = createEntityId();
        await ctx.insertRawRow({
          table: ModelStatusProbeRecordCollectionName,
          row: {
            _id: new Types.ObjectId(futureTypeId),
            modelId: 'corrupt-check-model',
            name: 'Future Model Type',
            model: 'video-v2',
            provider: 'OpenAI',
            type: 'video_v2',
            status: 'green',
            attempts: 1,
            startedAt: new Date(tValid.getTime() - 2000),
            requestStartedAt: new Date(tValid.getTime() - 2000),
            requestEndedAt: new Date(tValid.getTime() - 2000)
          }
        });
        const rows = await repo.findByModelIdsSince({
          modelIds: ['corrupt-check-model'],
          since: new Date(tValid.getTime() - 60_000)
        });
        expect(rows).toHaveLength(3);
        expect(rows.find((row) => row._id === futureTypeId)).toMatchObject({
          _id: futureTypeId,
          type: UNKNOWN_ENUM_VALUE,
          status: ModelStatusProbeStatusEnum.green
        });
        expect(rows.find((row) => row._id === futureStatusId)).toMatchObject({
          _id: futureStatusId,
          status: UNKNOWN_ENUM_VALUE
        });
        expect(rows.find((row) => row._id === valid._id)).toEqual(valid);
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

          expect(
            await repo.findLatestStatusByModelId({
              modelId: 'tx-model',
              tx,
              useReadReplica: true
            })
          ).toEqual({
            _id: row._id,
            status: row.status
          });
          expect(
            await repo.findByModelIdsSince({
              modelIds: ['tx-model'],
              since: now,
              tx,
              useReadReplica: true
            })
          ).toEqual([row]);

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
        expect(await repo.findByModelIdsSince({ modelIds: ['tx-model'], since: now })).toEqual([
          committed
        ]);
        expect(await repo.findLatestStatusByModelId({ modelId: 'tx-rollback-model' })).toBeNull();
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

      const expectedProjectionKeys = [
        '_id',
        'attempts',
        'error',
        'latencyMs',
        'model',
        'modelId',
        'name',
        'provider',
        'requestEndedAt',
        'requestStartedAt',
        'startedAt',
        'status',
        'type'
      ];

      // 2a. findLatestStatusByModelId 命中 modelId_1_requestEndedAt_-1 且零 SORT、仅投影 {_id, status}
      const findOneSpy = vi.spyOn(model, 'findOne');
      let capturedLatestQuery: ReturnType<typeof model.findOne> | undefined;
      try {
        await repo.findLatestStatusByModelId({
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
      expect(Object.keys(capturedLatestQuery!.projection() ?? {}).sort()).toEqual([
        '_id',
        'status'
      ]);
      const latestExplain = MongoExplainStatsSchema.parse(
        await capturedLatestQuery!.clone().explain('executionStats')
      );
      const latestStages = collectMongoWinningPlanStages(latestExplain);
      expect(latestStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(latestStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(
        latestStages.some((stage) => isMongoIndexScanStage(stage, 'modelId_1_requestEndedAt_-1'))
      ).toBe(true);
      expect(latestExplain.executionStats.nReturned).toBe(1);
      expect(latestExplain.executionStats.totalKeysExamined).toBe(1);

      // 2b. findByModelIdsSince（单模型）走 modelId_1_requestEndedAt_-1 反向扫描，无 COLLSCAN / SORT、显式投影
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
      expect(Object.keys(singleSinceQuery.projection() ?? {}).sort()).toEqual(
        expectedProjectionKeys
      );
      expect(singleSinceQuery.getOptions().sort).toEqual({ requestEndedAt: 1 });
      const singleSinceExplain = MongoExplainStatsSchema.parse(
        await singleSinceQuery.clone().explain('executionStats')
      );
      const singleSinceStages = collectMongoWinningPlanStages(singleSinceExplain);
      expect(singleSinceStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(singleSinceStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(
        singleSinceStages.some((stage) =>
          isMongoIndexScanStage(stage, 'modelId_1_requestEndedAt_-1')
        )
      ).toBe(true);

      // 2c. findByModelIdsSince（多模型近期窗口）命中索引无 COLLSCAN，且显式投影
      const { query: multiSinceQuery } = await captureFindQuery(() =>
        repo.findByModelIdsSince({
          modelIds: ['model-0', 'model-1', 'model-2', 'model-3', 'model-4'],
          since: recent48hCutoff
        })
      );
      expect(Object.keys(multiSinceQuery.projection() ?? {}).sort()).toEqual(
        expectedProjectionKeys
      );
      expect(multiSinceQuery.getOptions().sort).toEqual({ requestEndedAt: 1 });
      const multiSinceExplain = MongoExplainStatsSchema.parse(
        await multiSinceQuery.clone().explain('executionStats')
      );
      const multiSinceStages = collectMongoWinningPlanStages(multiSinceExplain);
      expect(multiSinceStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(
        multiSinceStages.some(
          (stage) =>
            isMongoIndexScanStage(stage, 'modelId_1_requestEndedAt_-1') ||
            isMongoIndexScanStage(stage, 'requestEndedAt_1')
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
        expect(await collection.countDocuments({ modelId: 'model-9' })).toBe(0);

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
        expect(await collection.countDocuments({ modelId: 'model-8' })).toBeGreaterThan(0);
      } finally {
        await nativeSession.endSession();
      }
    } finally {
      await harness.close();
    }
  });

  it('routes to fallbackMongo in OceanBase hybrid mode and rejects OceanBase or log-datasource transactions', async () => {
    await runPhase1AHybridVerification({
      collections: [modelStatusProbeRecordMongoCollection],
      verify: async ({ getOceanBaseTxCalls, assertRejectsOceanBaseTx }) => {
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

        expect(getOceanBaseTxCalls()).toBe(0);
        expect(await repo.findLatestStatusByModelId({ modelId: 'hybrid-model' })).toEqual({
          _id: committed._id,
          status: committed.status
        });

        // 混合模式下默认事务为 oceanbase 方言：全部 4 个方法（含空输入早退分支）在真实 runInTransaction 下必须 fail-closed 拒绝
        await assertRejectsOceanBaseTx((obTx) =>
          repo.create({
            data: {
              modelId: 'ob-mismatch',
              name: 'OB Mismatch',
              model: 'gpt-5',
              provider: 'OpenAI',
              type: ModelTypeEnum.llm,
              status: ModelStatusProbeStatusEnum.green,
              attempts: 1,
              requestStartedAt: now,
              requestEndedAt: now
            },
            tx: obTx
          })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.findLatestStatusByModelId({ modelId: 'hybrid-model', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.findLatestStatusByModelId({ modelId: '', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.findByModelIdsSince({ modelIds: ['hybrid-model'], since: now, tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.findByModelIdsSince({ modelIds: [], since: now, tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.deleteByModelIds({ modelIds: ['hybrid-model'], tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) => repo.deleteByModelIds({ modelIds: [], tx: obTx }));

        // 真实 log 数据源事务（shared 模式下绑定真实 ClientSession 且逻辑数据源为 'log'）传入主库仓储同样必须 fail-closed
        const expectRejectsLogTx = async (
          fn: (logTx: Parameters<Parameters<typeof runInTransaction>[0]>[0]) => Promise<unknown>
        ) => {
          await expect(
            runInTransaction(fn, { dialect: 'mongo', datasource: 'log' })
          ).rejects.toThrow(/datasource mismatch/i);
        };

        await expectRejectsLogTx((logTx) =>
          repo.create({
            data: {
              modelId: 'log-mismatch',
              name: 'Log Mismatch',
              model: 'gpt-5',
              provider: 'OpenAI',
              type: ModelTypeEnum.llm,
              status: ModelStatusProbeStatusEnum.green,
              attempts: 1,
              requestStartedAt: now,
              requestEndedAt: now
            },
            tx: logTx
          })
        );
        await expectRejectsLogTx((logTx) =>
          repo.findLatestStatusByModelId({ modelId: '', tx: logTx })
        );
        await expectRejectsLogTx((logTx) =>
          repo.findByModelIdsSince({ modelIds: [], since: now, tx: logTx })
        );
        await expectRejectsLogTx((logTx) => repo.deleteByModelIds({ modelIds: [], tx: logTx }));

        // 混合模式 { dialect: 'mongo' } 回滚同样完整生效，且不会触发 OceanBase runner
        await expect(
          runInTransaction(
            async (mongoTx) => {
              await repo.deleteByModelIds({ modelIds: ['hybrid-model'], tx: mongoTx });
              throw new Error('abort hybrid mongo tx');
            },
            { dialect: 'mongo' }
          )
        ).rejects.toThrow('abort hybrid mongo tx');
        expect(await repo.findLatestStatusByModelId({ modelId: 'hybrid-model' })).toEqual({
          _id: committed._id,
          status: committed.status
        });
      }
    });
  });
});
