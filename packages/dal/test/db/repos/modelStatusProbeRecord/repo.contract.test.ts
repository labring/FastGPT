import { sql } from 'kysely';
import { Types, type Model } from 'mongoose';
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
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  MongoExplainStatsSchema,
  collectMongoWinningPlanStages,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  createOceanBaseExplainCapture,
  isMongoIndexScanStage,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { ModelStatusProbeRecordRepoToken } from '@fastgpt/dal/db/repos/modelStatusProbeRecord/repo';
import {
  CreateModelStatusProbeRecordWriteSchema,
  MODEL_STATUS_PROBE_RECORD_TTL_SECONDS
} from '@fastgpt/dal/db/repos/modelStatusProbeRecord/repo.type';
import {
  ModelStatusProbeRecordCollectionName,
  modelStatusProbeRecordMongoCollection,
  type ModelStatusProbeRecordMongoDoc
} from '../../../../db/repos/modelStatusProbeRecord/mongo/schema';
import {
  ModelStatusProbeRecordTableName,
  MODEL_STATUS_PROBE_RECORD_OCEANBASE_DDL,
  type ModelStatusProbeRecordDatabase
} from '../../../../db/repos/modelStatusProbeRecord/oceanbase/table';
import { getOceanBaseExecutor } from '../../../../db/oceanbase/base';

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

  it('compiles inline TTL queries, short-circuits empty inputs, and rejects foreign tx under oceanbase dialect', async () => {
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
    const logObTx = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'log',
      nativeTx: {}
    });

    try {
      const repo = injectRepo(ModelStatusProbeRecordRepoToken);
      const now = new Date();

      expect(await repo.findLatestStatusByModelId({ modelId: '' })).toBeNull();
      expect(await repo.findByModelIdsSince({ modelIds: [], since: now })).toEqual([]);
      expect(await repo.deleteByModelIds({ modelIds: [] })).toBe(0);
      expect(executedSql).toHaveLength(0);

      expect(await repo.findLatestStatusByModelId({ modelId: 'm1' })).toBeNull();
      expect(executedSql.some((s) => s.includes('UTC_TIMESTAMP(3)'))).toBe(true);

      await expect(
        repo.create({
          data: {
            modelId: 'm1',
            name: 'Test',
            model: 'gpt-5',
            provider: 'OpenAI',
            type: ModelTypeEnum.llm,
            status: ModelStatusProbeStatusEnum.green,
            attempts: 1,
            requestStartedAt: now,
            requestEndedAt: now
          },
          tx: foreignMongoTx.session
        })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.findLatestStatusByModelId({ modelId: '', tx: foreignMongoTx.session })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.findByModelIdsSince({ modelIds: [], since: now, tx: logObTx.session })
      ).rejects.toThrow(DbConfigurationError);
      await expect(repo.deleteByModelIds({ modelIds: [], tx: logObTx.session })).rejects.toThrow(
        DbConfigurationError
      );
    } finally {
      foreignMongoTx.dispose();
      logObTx.dispose();
    }
  });
});

describe('ModelStatusProbeRecordRepository live contract (dual-engine MongoDB & OceanBase)', () => {
  const backends = createContractBackends({
    mongoCollections: [modelStatusProbeRecordMongoCollection],
    oceanBaseTables: [ModelStatusProbeRecordTableName],
    oceanBaseDdls: [MODEL_STATUS_PROBE_RECORD_OCEANBASE_DDL]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(ModelStatusProbeRecordRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      }, 90_000);

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      type RawProbeSeed = {
        _id: string;
        modelId: string;
        name: string;
        model: string;
        provider: string;
        type: string;
        status: string;
        attempts: number;
        startedAt: Date;
        requestStartedAt: Date;
        requestEndedAt: Date;
        latencyMs?: number | null;
        error?: string | null;
      };

      const seedProbeRows = async (rows: readonly RawProbeSeed[]) => {
        if (ctx.dialect === 'mongo') {
          const collection = getDbRuntime('mongo').bindMongoModel<
            ModelStatusProbeRecordMongoDoc,
            Model<ModelStatusProbeRecordMongoDoc>
          >(modelStatusProbeRecordMongoCollection).collection;
          await collection.insertMany(
            rows.map((row) => ({
              _id: new Types.ObjectId(row._id),
              modelId: row.modelId,
              name: row.name,
              model: row.model,
              provider: row.provider,
              type: row.type,
              status: row.status,
              latencyMs: row.latencyMs ?? null,
              attempts: row.attempts,
              error: row.error ?? null,
              startedAt: row.startedAt,
              requestStartedAt: row.requestStartedAt,
              requestEndedAt: row.requestEndedAt
            }))
          );
          return;
        }
        const obDb = getOceanBaseExecutor<ModelStatusProbeRecordDatabase>();
        for (let index = 0; index < rows.length; index += 50) {
          const chunk = rows.slice(index, index + 50);
          if (chunk.length === 0) continue;
          await obDb
            .insertInto(ModelStatusProbeRecordTableName)
            .values(
              chunk.map((row) => ({
                _id: row._id,
                model_id: row.modelId,
                name: row.name,
                model: row.model,
                provider: row.provider,
                type: row.type,
                status: row.status,
                latency_ms: row.latencyMs ?? null,
                attempts: row.attempts,
                error: row.error ?? null,
                started_at: row.startedAt,
                request_started_at: row.requestStartedAt,
                request_ended_at: row.requestEndedAt
              }))
            )
            .execute();
        }
      };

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
        const legacyStartedAt = new Date(nowMs - 10 * 60 * 1000 - 1000);
        const legacyReqStartedAt = new Date(nowMs - 10 * 60 * 1000 - 500);
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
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
                  startedAt: legacyStartedAt,
                  requestStartedAt: legacyReqStartedAt,
                  requestEndedAt: legacyEndedAt
                }
              }
            : {
                table: ModelStatusProbeRecordTableName,
                row: {
                  _id: legacyId,
                  model_id: 'external-json-model',
                  name: 'Embedding V3',
                  model: 'text-embedding-3-small',
                  provider: 'OpenAI',
                  type: ModelTypeEnum.embedding,
                  status: ModelStatusProbeStatusEnum.red,
                  latency_ms: null,
                  attempts: 4,
                  error: null,
                  started_at: legacyStartedAt,
                  request_started_at: legacyReqStartedAt,
                  request_ended_at: legacyEndedAt
                }
              }
        );

        // 超过 30 天 TTL 期限的记录应被内联 TTL 过滤排除（不依赖后台异步淘汰）
        const expiredEndedAt = new Date(
          nowMs - (MODEL_STATUS_PROBE_RECORD_TTL_SECONDS + 3600) * 1000
        );
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: ModelStatusProbeRecordCollectionName,
                row: {
                  _id: new Types.ObjectId(),
                  modelId: 'expired-ttl-model',
                  name: 'Expired Model',
                  model: 'gpt-5',
                  provider: 'OpenAI',
                  type: ModelTypeEnum.llm,
                  status: ModelStatusProbeStatusEnum.red,
                  attempts: 1,
                  startedAt: expiredEndedAt,
                  requestStartedAt: expiredEndedAt,
                  requestEndedAt: expiredEndedAt
                }
              }
            : {
                table: ModelStatusProbeRecordTableName,
                row: {
                  _id: createEntityId(),
                  model_id: 'expired-ttl-model',
                  name: 'Expired Model',
                  model: 'gpt-5',
                  provider: 'OpenAI',
                  type: ModelTypeEnum.llm,
                  status: ModelStatusProbeStatusEnum.red,
                  attempts: 1,
                  started_at: expiredEndedAt,
                  request_started_at: expiredEndedAt,
                  request_ended_at: expiredEndedAt
                }
              }
        );
        // OceanBase 缺乏后台异步 TTL 索引淘汰，需靠内联 TTL 过滤主动排除 30 天前过期记录；
        // MongoDB 在显式传入 minRequestEndedAt 截止线时等价过滤。
        const ttlCutoff = new Date(nowMs - MODEL_STATUS_PROBE_RECORD_TTL_SECONDS * 1000);
        expect(
          await repo.findLatestStatusByModelId({
            modelId: 'expired-ttl-model',
            minRequestEndedAt: ttlCutoff
          })
        ).toBeNull();
        if (ctx.dialect === 'oceanbase') {
          expect(await repo.findLatestStatusByModelId({ modelId: 'expired-ttl-model' })).toBeNull();
          expect(
            await repo.findByModelIdsSince({
              modelIds: ['expired-ttl-model'],
              since: new Date(expiredEndedAt.getTime() - 1000)
            })
          ).toEqual([]);
        }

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

        const insertRawProbe = async (
          rowId: string | Types.ObjectId,
          fields: {
            modelId: string;
            name?: string | null;
            model: string;
            provider: string;
            type: string;
            status: string;
            latencyMs?: number | null;
            attempts?: number | null;
            error?: string | null;
            startedAt?: Date | string | null;
            requestStartedAt?: Date | null;
            requestEndedAt?: Date | string | null;
          }
        ) => {
          await ctx.insertRawRow(
            ctx.dialect === 'mongo'
              ? {
                  table: ModelStatusProbeRecordCollectionName,
                  row: { _id: rowId, ...fields }
                }
              : {
                  table: ModelStatusProbeRecordTableName,
                  row: {
                    _id: rowId instanceof Types.ObjectId ? rowId.toHexString() : rowId,
                    model_id: fields.modelId,
                    name: fields.name ?? null,
                    model: fields.model,
                    provider: fields.provider,
                    type: fields.type,
                    status: fields.status,
                    latency_ms: fields.latencyMs ?? null,
                    attempts: fields.attempts ?? null,
                    error: fields.error ?? null,
                    started_at: fields.startedAt instanceof Date ? fields.startedAt : null,
                    request_started_at: fields.requestStartedAt ?? null,
                    request_ended_at:
                      fields.requestEndedAt instanceof Date ? fields.requestEndedAt : null
                  }
                }
          );
        };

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
            label: ctx.dialect === 'mongo' ? 'string-ended-at' : 'null-request-started-at',
            row: {
              modelId: 'corrupt-check-model',
              name: 'Corrupt Date Field',
              model: 'gpt-5',
              provider: 'OpenAI',
              type: 'llm',
              status: 'green',
              attempts: 1,
              startedAt: tValid,
              requestStartedAt: ctx.dialect === 'mongo' ? tValid : null,
              requestEndedAt:
                ctx.dialect === 'mongo'
                  ? '2026-11-30T10:00:00.000Z'
                  : new Date(tValid.getTime() - 4000)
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
        await insertRawProbe(new Types.ObjectId(futureStatusId), {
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
        });

        for (const item of badRows) {
          await insertRawProbe(new Types.ObjectId(), item.row);
        }

        // findLatestStatusByModelId 仅校验 _id 与 status：
        // 1) 跨版本未知 status（如 'blue'）统一降级为 'unknown'，避免阻断后续探活与告警判定
        const badStatusSingleId = 'corrupt-single-bad-status';
        const futureSingleRecordId = createEntityId();
        await insertRawProbe(new Types.ObjectId(futureSingleRecordId), {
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
        });
        expect(await repo.findLatestStatusByModelId({ modelId: badStatusSingleId })).toEqual({
          _id: futureSingleRecordId,
          status: UNKNOWN_ENUM_VALUE
        });

        // 2) _id 自身非法时仍 Fail-Fast 抛 DbRecordCorruptedError
        const badIdModel = 'corrupt-single-bad-id';
        await insertRawProbe('not-a-valid-object-id', {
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
        });
        await expect(
          repo.findLatestStatusByModelId({ modelId: badIdModel })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);

        // 3) 非状态字段（如历史 attempts: 1.5、负延迟、缺失 name 或缺失/非 Date startedAt）不阻断状态读取
        const legacyNonStatusDocId = createEntityId();
        await insertRawProbe(new Types.ObjectId(legacyNonStatusDocId), {
          modelId: 'corrupt-check-model',
          model: 'gpt-5',
          provider: 'OpenAI',
          type: 'llm',
          status: 'red',
          latencyMs: -5,
          attempts: 1.5,
          startedAt: ctx.dialect === 'mongo' ? 'not-a-date' : null,
          requestStartedAt: tValid,
          requestEndedAt: new Date(tValid.getTime() + 1000)
        });
        expect(await repo.findLatestStatusByModelId({ modelId: 'corrupt-check-model' })).toEqual({
          _id: legacyNonStatusDocId,
          status: ModelStatusProbeStatusEnum.red
        });

        // 列表查询走 Warn & Skip，坏结构行跳过，未知状态/未知模型类型行以 'unknown' 保留
        const futureTypeId = createEntityId();
        await insertRawProbe(new Types.ObjectId(futureTypeId), {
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

      it('orders 501-model chunks and same-millisecond samples deterministically across list, merge and latest status', async () => {
        const now = Date.now();
        const sharedEndedAt = new Date(now - 30 * 60 * 1000);
        const since = new Date(now - 60 * 60 * 1000);
        const recordIds = Array.from({ length: 501 }, () => createEntityId());
        const modelIds = recordIds.map((_, index) => `chunk-model-${index}`);
        const sameIds = Array.from({ length: 3 }, () => createEntityId());
        const statuses = [
          ModelStatusProbeStatusEnum.green,
          ModelStatusProbeStatusEnum.yellow,
          ModelStatusProbeStatusEnum.red
        ];
        const rows: RawProbeSeed[] = [
          ...recordIds.map((_id, index) => ({
            _id,
            modelId: modelIds[index]!,
            name: `Chunk ${index}`,
            model: 'gpt-5',
            provider: 'OpenAI',
            type: ModelTypeEnum.llm,
            status: ModelStatusProbeStatusEnum.green,
            attempts: 1,
            startedAt: sharedEndedAt,
            requestStartedAt: sharedEndedAt,
            requestEndedAt: sharedEndedAt
          })),
          ...sameIds.map((_id, index) => ({
            _id,
            modelId: 'same-ms-model',
            name: 'Same MS',
            model: 'gpt-5',
            provider: 'OpenAI',
            type: ModelTypeEnum.llm,
            status: statuses[index]!,
            attempts: 1,
            startedAt: sharedEndedAt,
            requestStartedAt: sharedEndedAt,
            requestEndedAt: sharedEndedAt
          }))
        ];
        await seedProbeRows(rows);

        const queryModelIds = [...modelIds.slice(1), modelIds[0]!];
        const listed = await repo.findByModelIdsSince({ modelIds: queryModelIds, since });
        expect(listed).toHaveLength(501);
        expect(new Set(listed.map((row) => row.modelId))).toEqual(new Set(modelIds));
        const sameList = await repo.findByModelIdsSince({
          modelIds: ['same-ms-model'],
          since
        });
        expect(sameList).toHaveLength(3);
        expect(new Set(sameList.map((row) => row.status))).toEqual(new Set(statuses));
        const latest = await repo.findLatestStatusByModelId({ modelId: 'same-ms-model' });
        expect(latest).not.toBeNull();

        if (ctx.dialect === 'oceanbase') {
          const expectedOrder = [...recordIds].sort();
          expect(listed.map((row) => row._id)).toEqual(expectedOrder);
          const sortedSameEntries = sameIds
            .map((id, index) => ({ id, status: statuses[index]! }))
            .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
          expect(sameList.map((row) => row._id)).toEqual(
            sortedSameEntries.map((entry) => entry.id)
          );
          expect(sameList.map((row) => row.status)).toEqual(
            sortedSameEntries.map((entry) => entry.status)
          );
          expect(latest).toEqual({
            _id: sortedSameEntries[sortedSameEntries.length - 1]!.id,
            status: sortedSameEntries[sortedSameEntries.length - 1]!.status
          });
        }

        expect(await repo.deleteByModelIds({ modelIds: queryModelIds })).toBe(501);
        expect(await repo.findByModelIdsSince({ modelIds: queryModelIds, since })).toEqual([]);
        expect(await repo.findByModelIdsSince({ modelIds: ['same-ms-model'], since })).toHaveLength(
          3
        );
      }, 120_000);

      it('round-trips boundary metadata, 70KB error text, and trailing-space/backslash modelId under NO_BACKSLASH_ESCAPES', async () => {
        const baseModelId = 'id\\"'.repeat(90);
        const spacedModelId = `${baseModelId} `;
        const provider = 'p'.repeat(129);
        const model = 'm'.repeat(256);
        const name = 'n'.repeat(256);
        const longError = 'e'.repeat(70_000);
        const now = Date.now();
        const endedAt = new Date(now - 5 * 60 * 1000);
        const since = new Date(now - 60 * 60 * 1000);
        let firstId = '';
        let secondId = '';

        const runFlow = async (tx: DbSession) => {
          const first = await repo.create({
            data: {
              modelId: baseModelId,
              name,
              model,
              provider,
              type: ModelTypeEnum.llm,
              status: ModelStatusProbeStatusEnum.green,
              attempts: 1,
              error: longError,
              requestStartedAt: endedAt,
              requestEndedAt: endedAt
            },
            tx
          });
          const second = await repo.create({
            data: {
              modelId: spacedModelId,
              name: 'Spaced Model',
              model: 'gpt-5',
              provider: 'OpenAI',
              type: ModelTypeEnum.llm,
              status: ModelStatusProbeStatusEnum.red,
              attempts: 1,
              requestStartedAt: endedAt,
              requestEndedAt: new Date(endedAt.getTime() + 1000)
            },
            tx
          });
          firstId = first._id;
          secondId = second._id;
          expect(first).toMatchObject({
            modelId: baseModelId,
            provider,
            model,
            name,
            error: longError
          });
          expect(await repo.findLatestStatusByModelId({ modelId: baseModelId, tx })).toEqual({
            _id: firstId,
            status: ModelStatusProbeStatusEnum.green
          });
          expect(await repo.findLatestStatusByModelId({ modelId: spacedModelId, tx })).toEqual({
            _id: secondId,
            status: ModelStatusProbeStatusEnum.red
          });
          const listed = await repo.findByModelIdsSince({
            modelIds: [baseModelId, spacedModelId],
            since,
            tx
          });
          expect(listed).toHaveLength(2);
          expect(new Set(listed.map((row) => row.modelId))).toEqual(
            new Set([baseModelId, spacedModelId])
          );
          expect(await repo.deleteByModelIds({ modelIds: [spacedModelId], tx })).toBe(1);
          expect(await repo.findLatestStatusByModelId({ modelId: spacedModelId, tx })).toBeNull();
          expect(await repo.findLatestStatusByModelId({ modelId: baseModelId, tx })).toEqual({
            _id: firstId,
            status: ModelStatusProbeStatusEnum.green
          });
        };

        if (ctx.dialect === 'mongo') {
          await runInTransaction((tx) => runFlow(tx), {
            repos: [ModelStatusProbeRecordRepoToken]
          });
        } else {
          await runInTransaction(
            async (tx) => {
              const obDb = getOceanBaseExecutor<ModelStatusProbeRecordDatabase>({ tx });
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
            { repos: [ModelStatusProbeRecordRepoToken] }
          );
        }

        const persisted = await repo.findByModelIdsSince({
          modelIds: [baseModelId],
          since
        });
        expect(persisted).toHaveLength(1);
        expect(persisted[0]).toMatchObject({
          _id: firstId,
          modelId: baseModelId,
          provider,
          model,
          name,
          error: longError
        });
        expect(await repo.findLatestStatusByModelId({ modelId: spacedModelId })).toBeNull();
      }, 120_000);

      it('uses probe indexes without TABLE FULL SCAN on read, latest, and delete paths', async () => {
        if (ctx.dialect !== 'oceanbase') return;
        const obDb = getOceanBaseExecutor<ModelStatusProbeRecordDatabase>();
        const now = Date.now();
        const baseEndedAt = new Date(now - 10 * 60 * 1000);
        const rows: RawProbeSeed[] = [];
        for (let index = 0; index < 80; index += 1) {
          rows.push({
            _id: createEntityId(),
            modelId: `explain-probe-model-${index % 20}`,
            name: `Explain ${index}`,
            model: 'gpt-5',
            provider: 'OpenAI',
            type: ModelTypeEnum.llm,
            status:
              index % 2 === 0 ? ModelStatusProbeStatusEnum.green : ModelStatusProbeStatusEnum.red,
            attempts: 1,
            startedAt: baseEndedAt,
            requestStartedAt: baseEndedAt,
            requestEndedAt: new Date(baseEndedAt.getTime() + index)
          });
        }
        await seedProbeRows(rows);
        await sql`ANALYZE TABLE model_status_probe_records`.execute(obDb);

        const capture = createOceanBaseExplainCapture({
          executor: obDb,
          repoToken: ModelStatusProbeRecordRepoToken
        });
        const nonTxCaptured = await capture.captureNonTx(async () => {
          expect(
            await repo.findByModelIdsSince({
              modelIds: ['explain-probe-model-0', 'explain-probe-model-1'],
              since: new Date(now - 30 * 60 * 1000)
            })
          ).toHaveLength(8);
          expect(
            await repo.findLatestStatusByModelId({ modelId: 'explain-probe-model-0' })
          ).not.toBeNull();
          expect(
            await repo.findLatestStatusByModelId({
              modelId: 'explain-probe-model-0',
              minRequestEndedAt: new Date(now - 30 * 60 * 1000)
            })
          ).not.toBeNull();
        });
        const txCaptured = await capture.captureRolledBackTx(async (tx) => {
          expect(await repo.deleteByModelIds({ modelIds: ['explain-probe-model-0'], tx })).toBe(4);
        });
        const plans = await capture.explainQueries([...nonTxCaptured, ...txCaptured]);
        expect(plans.length).toBeGreaterThanOrEqual(4);
        for (const { sql: querySql, plan } of plans) {
          expect(plan, querySql).not.toMatch(/TABLE FULL SCAN/i);
          expect(plan, querySql).toMatch(/fg_model_probe_model_ended|fg_model_probe_ended_at/i);
        }
        const latestPlans = plans.filter(({ sql: querySql }) =>
          /order by\s+`?request_ended_at`?\s+desc/i.test(querySql)
        );
        expect(latestPlans.length).toBeGreaterThanOrEqual(2);
        for (const { sql: querySql, plan } of latestPlans) {
          expect(plan, querySql).toMatch(/fg_model_probe_model_ended/i);
        }
      }, 120_000);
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
});
