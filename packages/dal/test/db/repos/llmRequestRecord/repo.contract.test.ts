import { sql } from 'kysely';
import { Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbRecordCorruptedError, DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes, syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { getOceanBaseExecutor } from '@fastgpt/dal/db/oceanbase/base';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  MongoExplainStatsSchema,
  collectMongoWinningPlanStages,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  createOceanBaseTestHarness,
  getMongoServerTime,
  isMongoIndexScanStage,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { LLMRequestRecordRepoToken } from '@fastgpt/dal/db/repos/llmRequestRecord/repo';
import { LLMRequestRecordReadSchema } from '@fastgpt/dal/db/repos/llmRequestRecord/repo.type';
import {
  LLMRequestRecordCollectionName,
  LLMRequestRecordExpiredTimeIndexName,
  llmRequestRecordMongoCollection,
  type LLMRequestRecordMongoDoc
} from '../../../../db/repos/llmRequestRecord/mongo/schema';
import {
  LLM_REQUEST_RECORD_OCEANBASE_DDL,
  LLMRequestRecordTableName,
  LLMRequestRecordTeamRequestUniqueKeyName,
  type LLMRequestRecordsDatabase
} from '../../../../db/repos/llmRequestRecord/oceanbase/table';
import { getDbServerNow } from '../contractHelpers';
import { createOceanBaseExplainCapture } from '../oceanbaseExplainTestHelpers';

const createFutureExpiredTime = (baseTime: Date = new Date(), offsetHours = 24): Date =>
  new Date(baseTime.getTime() + offsetHours * 3600_000);

describe('LLMRequestRecordRepository Phase 1B dialect, schema purity & contract backend guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('routes to OceanBase under oceanbase dialect and rejects foreign mongo DbSessions', async () => {
    const { db, queries } = createMockOceanBaseKysely(async () => ({
      rows: [],
      numAffectedRows: BigInt(1)
    }));
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const repo = injectRepo(LLMRequestRecordRepoToken);
    const teamId = createEntityId();

    await repo.create({
      data: {
        teamId,
        requestId: 'req_ob_mock',
        body: { model: 'gpt-5' },
        response: { answerText: 'ok' },
        expiredTime: createFutureExpiredTime()
      }
    });
    expect(queries.some((query) => query.sql.includes('`llm_request_records`'))).toBe(true);

    const foreignMongoSession = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'log',
      nativeTx: { engine: 'mongo-mock' }
    }).session;
    await expect(
      repo.findByTeamAndRequestId({ teamId, requestId: 'req_ob_mock', tx: foreignMongoSession })
    ).rejects.toThrow(/dialect mismatch/i);
    await expect(
      repo.findByTeamAndRequestIds({ teamId, requestIds: [], tx: foreignMongoSession })
    ).rejects.toThrow(/dialect mismatch/i);
  });

  it('registers both mongo and oceanbase backends when OceanBase DDL config is supplied', () => {
    const backends = createContractBackends({
      mongoCollections: [llmRequestRecordMongoCollection],
      oceanBaseTables: [LLMRequestRecordTableName],
      oceanBaseDdls: [LLM_REQUEST_RECORD_OCEANBASE_DDL],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo', 'oceanbase']);
  });

  it('bounds expired unique-key retry and preserves PRIMARY conflict attribution without deleting rows', async () => {
    let inserts = 0;
    let deletes = 0;
    const { db: primaryDb } = createMockOceanBaseKysely(async (compiled) => {
      if (compiled.sql.startsWith('insert into `llm_request_records`')) {
        inserts += 1;
        throw Object.assign(
          new Error("Duplicate entry 'dup-id' for key 'llm_request_records.PRIMARY'"),
          {
            errno: 1062,
            code: 'ER_DUP_ENTRY',
            sqlMessage: "Duplicate entry 'dup-id' for key 'llm_request_records.PRIMARY'"
          }
        );
      }
      if (compiled.sql.startsWith('delete from `llm_request_records`')) {
        deletes += 1;
        return { rows: [], numAffectedRows: BigInt(1) };
      }
      return { rows: [] };
    });
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => primaryDb
    });
    const repo = injectRepo(LLMRequestRecordRepoToken);
    const teamId = createEntityId();
    const expiredTime = createFutureExpiredTime();

    const primaryErr = await repo
      .create({
        data: { teamId, requestId: 'req_primary_dup', body: {}, response: {}, expiredTime }
      })
      .catch((error) => error);
    expect(primaryErr).toBeInstanceOf(DbUniqueConflictError);
    expect(primaryErr).toMatchObject({
      table: LLMRequestRecordTableName,
      constraint: 'PRIMARY'
    });
    expect(inserts).toBe(1);
    expect(deletes).toBe(0);

    // 连续命中 fg_llm_req_team_req 冲突且每次均删除了过期行时，最多重试 3 次后抛出唯一冲突。
    await closeDbRuntime();
    let boundedInserts = 0;
    let boundedDeletes = 0;
    const { db: boundedDb } = createMockOceanBaseKysely(async (compiled) => {
      if (compiled.sql.startsWith('insert into `llm_request_records`')) {
        boundedInserts += 1;
        throw Object.assign(
          new Error(
            `Duplicate entry 'k' for key '${LLMRequestRecordTableName}.${LLMRequestRecordTeamRequestUniqueKeyName}'`
          ),
          {
            errno: 1062,
            code: 'ER_DUP_ENTRY',
            sqlMessage: `Duplicate entry 'k' for key '${LLMRequestRecordTableName}.${LLMRequestRecordTeamRequestUniqueKeyName}'`
          }
        );
      }
      if (compiled.sql.startsWith('delete from `llm_request_records`')) {
        boundedDeletes += 1;
        return { rows: [], numAffectedRows: BigInt(1) };
      }
      return { rows: [] };
    });
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => boundedDb
    });
    const boundedRepo = injectRepo(LLMRequestRecordRepoToken);
    const boundedErr = await boundedRepo
      .create({
        data: { teamId, requestId: 'req_bounded_retry', body: {}, response: {}, expiredTime }
      })
      .catch((error) => error);
    expect(boundedErr).toBeInstanceOf(DbUniqueConflictError);
    expect(boundedErr).toMatchObject({
      table: LLMRequestRecordTableName,
      constraint: LLMRequestRecordTeamRequestUniqueKeyName
    });
    expect(boundedInserts).toBe(3);
    expect(boundedDeletes).toBe(2);
  });
});

describe('LLMRequestRecordRepository live contract (MongoDB + OceanBase shared mode)', () => {
  const backends = createContractBackends({
    mongoCollections: [llmRequestRecordMongoCollection],
    oceanBaseTables: [LLMRequestRecordTableName],
    oceanBaseDdls: [LLM_REQUEST_RECORD_OCEANBASE_DDL]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(LLMRequestRecordRepoToken);

      const getObLogDb = () =>
        getOceanBaseExecutor<LLMRequestRecordsDatabase>({
          runtime: getDbRuntime('oceanbase'),
          datasource: 'log'
        });

      const fetchDbServerNow = () =>
        getDbServerNow({
          dialect: backend.dialect,
          mongoCollection: llmRequestRecordMongoCollection,
          getObDb: getObLogDb
        });

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('creates records without createdAt, enforces (teamId, requestId) uniqueness, isolates teams, and validates inputs', async () => {
        const teamId1 = createEntityId();
        const teamId2 = createEntityId();
        const expiredAt = createFutureExpiredTime();

        await repo.create({
          data: {
            teamId: teamId1.toUpperCase(),
            requestId: 'req_alpha',
            body: { model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] },
            response: { answerText: 'hello', finish_reason: 'stop' },
            expiredTime: expiredAt
          }
        });

        let persistedId!: string;
        if (backend.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<
            LLMRequestRecordMongoDoc,
            Model<LLMRequestRecordMongoDoc>
          >(llmRequestRecordMongoCollection);
          const rawDoc = await model.collection.findOne({
            teamId: new Types.ObjectId(teamId1),
            requestId: 'req_alpha'
          });
          expect(rawDoc).not.toBeNull();
          expect(rawDoc?._id).toBeInstanceOf(Types.ObjectId);
          expect(rawDoc?.teamId).toBeInstanceOf(Types.ObjectId);
          expect(Object.hasOwn(rawDoc!, 'createdAt')).toBe(false);
          expect(Object.hasOwn(rawDoc!, '__v')).toBe(false);
          expect(rawDoc?.expiredTime).toEqual(expiredAt);
          persistedId = String(rawDoc?._id);
        } else {
          const rawRow = await getObLogDb()
            .selectFrom(LLMRequestRecordTableName)
            .selectAll()
            .where('team_id', '=', teamId1)
            .where('request_id', '=', Buffer.from('req_alpha', 'utf8'))
            .executeTakeFirst();
          expect(rawRow).toBeDefined();
          expect(rawRow?.created_at).toBeNull();
          expect(rawRow?.expired_time).toEqual(expiredAt);
          persistedId = rawRow!._id;
        }

        // 同一团队内重复 (teamId, requestId) 映射为 DbUniqueConflictError；跨团队允许同名 requestId
        await expect(
          repo.create({
            data: {
              teamId: teamId1,
              requestId: 'req_alpha',
              body: { duplicate: true },
              response: { ok: false },
              expiredTime: expiredAt
            }
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        await repo.create({
          data: {
            teamId: teamId2,
            requestId: 'req_alpha',
            body: { team: 2 },
            response: { answerText: 'team2' },
            expiredTime: expiredAt
          }
        });
        await repo.create({
          data: {
            teamId: teamId1,
            requestId: 'req_beta',
            body: { model: 'gpt-5' },
            response: { answerText: 'beta' },
            expiredTime: expiredAt
          }
        });

        // 保持历史空对象落库，读侧归一化为 {}
        await repo.create({
          data: {
            teamId: teamId1,
            requestId: 'req_empty_payload',
            body: {},
            response: {},
            expiredTime: expiredAt
          }
        });
        if (backend.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<
            LLMRequestRecordMongoDoc,
            Model<LLMRequestRecordMongoDoc>
          >(llmRequestRecordMongoCollection);
          const emptyRaw = await model.collection.findOne({
            teamId: new Types.ObjectId(teamId1),
            requestId: 'req_empty_payload'
          });
          expect(emptyRaw).not.toHaveProperty('body');
          expect(emptyRaw).not.toHaveProperty('response');
        }
        expect(
          await repo.findByTeamAndRequestId({ teamId: teamId1, requestId: 'req_empty_payload' })
        ).toMatchObject({
          requestId: 'req_empty_payload',
          body: {},
          response: {}
        });

        // 读路径校验：大小写归一化、跨团队隔离、空入参/非法 ID 短路、批量去重与确定排序
        const found = await repo.findByTeamAndRequestId({
          teamId: teamId1.toUpperCase(),
          requestId: 'req_alpha',
          useReadReplica: true
        });
        expect(found).toEqual({
          _id: persistedId,
          teamId: teamId1,
          requestId: 'req_alpha',
          body: { model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] },
          response: { answerText: 'hello', finish_reason: 'stop' },
          expiredTime: expiredAt
        });
        expect(
          await repo.findByTeamAndRequestId({ teamId: 'invalid-team', requestId: 'req_alpha' })
        ).toBeNull();
        expect(await repo.findByTeamAndRequestId({ teamId: teamId1, requestId: '' })).toBeNull();
        expect(
          await repo.findByTeamAndRequestId({ teamId: createEntityId(), requestId: 'req_alpha' })
        ).toBeNull();

        const batch = await repo.findByTeamAndRequestIds({
          teamId: teamId1.toUpperCase(),
          requestIds: ['req_beta', 'req_alpha', 'req_beta', '', 'missing_id'],
          useReadReplica: true
        });
        expect(batch.map((item) => item.requestId)).toEqual(['req_alpha', 'req_beta']);
        expect(batch.every((item) => item.teamId === teamId1)).toBe(true);
        expect(
          await repo.findByTeamAndRequestIds({ teamId: 'invalid-team', requestIds: ['req_alpha'] })
        ).toEqual([]);
        expect(
          await repo.findByTeamAndRequestIds({ teamId: teamId1, requestIds: ['', ''] })
        ).toEqual([]);

        // 跨分片排序验证：utf8mb4_bin 下 \uFF01 (EF BC 81) 排在非 BMP \u{1F600} (F0 9F 98 80) 之前，
        // 与 JS UTF-16 码元顺序（\uD83D\uDE00 < \uFF01）相反；构造 >500 个请求 ID 确保两者落入不同分片。
        const nonBmpId = 'ord_\u{1F600}';
        const fullWidthId = 'ord_\uFF01';
        await repo.create({
          data: {
            teamId: teamId1,
            requestId: nonBmpId,
            body: { order: 'non-bmp' },
            response: { ok: true },
            expiredTime: expiredAt
          }
        });
        await repo.create({
          data: {
            teamId: teamId1,
            requestId: fullWidthId,
            body: { order: 'full-width' },
            response: { ok: true },
            expiredTime: expiredAt
          }
        });
        const crossChunkIds = [
          nonBmpId,
          ...Array.from({ length: 500 }, (_, idx) => `ord_pad_${idx}`),
          fullWidthId
        ];
        const orderedCrossChunk = await repo.findByTeamAndRequestIds({
          teamId: teamId1,
          requestIds: crossChunkIds
        });
        expect(orderedCrossChunk.map((item) => item.requestId)).toEqual([fullWidthId, nonBmpId]);

        // 写契约严格校验非法 teamId / 空 requestId / 非法日期 / 非对象载荷
        await expect(
          repo.create({
            data: {
              teamId: 'not-an-entity-id',
              requestId: 'req_bad',
              body: {},
              response: {},
              expiredTime: expiredAt
            }
          })
        ).rejects.toThrow();
        await expect(
          repo.create({
            data: {
              teamId: teamId1,
              requestId: '',
              body: {},
              response: {},
              expiredTime: expiredAt
            }
          })
        ).rejects.toThrow();
        await expect(
          repo.create({
            data: {
              teamId: teamId1,
              requestId: 'req_bad_date',
              body: {},
              response: {},
              expiredTime: new Date(Number.NaN)
            }
          })
        ).rejects.toThrow();
      });

      it('reads legacy documents with createdAt and missing/null expiredTime, and isolates corrupted rows', async () => {
        const teamId = createEntityId();
        const legacyCreatedAt = new Date(Date.now() - 60_000);
        const legacyId = createEntityId();

        // 兼容 #8530 之前写入 createdAt 且缺少 expiredTime 的历史记录
        await ctx.insertRawRow({
          table: LLMRequestRecordCollectionName,
          row:
            backend.dialect === 'mongo'
              ? {
                  _id: new Types.ObjectId(legacyId),
                  teamId: new Types.ObjectId(teamId),
                  requestId: 'legacy_before_8530',
                  body: { prompt: 'legacy' },
                  response: { answerText: 'legacy-answer' },
                  createdAt: legacyCreatedAt
                }
              : {
                  _id: legacyId,
                  team_id: teamId,
                  request_id: Buffer.from('legacy_before_8530', 'utf8'),
                  body: JSON.stringify({ prompt: 'legacy' }),
                  response: JSON.stringify({ answerText: 'legacy-answer' }),
                  created_at: legacyCreatedAt,
                  expired_time: null
                }
        });

        const nullFieldsId = createEntityId();
        await ctx.insertRawRow({
          table: LLMRequestRecordCollectionName,
          row:
            backend.dialect === 'mongo'
              ? {
                  _id: new Types.ObjectId(nullFieldsId),
                  teamId: new Types.ObjectId(teamId),
                  requestId: 'legacy_null_dates',
                  createdAt: null,
                  expiredTime: null
                }
              : {
                  _id: nullFieldsId,
                  team_id: teamId,
                  request_id: Buffer.from('legacy_null_dates', 'utf8'),
                  body: sql`CAST('null' AS JSON)`,
                  response: sql`CAST('null' AS JSON)`,
                  created_at: null,
                  expired_time: null
                }
        });

        // 损坏记录：非对象载荷/损坏日期，单查 fail-fast，批查 warn-and-skip
        if (backend.dialect === 'mongo') {
          await ctx.insertRawRow({
            table: LLMRequestRecordCollectionName,
            row: {
              _id: new Types.ObjectId(),
              teamId: new Types.ObjectId(teamId),
              requestId: 'corrupted_date',
              body: { prompt: 'bad' },
              response: { answerText: 'bad' },
              expiredTime: '2026-12-02T00:00:00.000Z'
            }
          });
        } else {
          expect(() =>
            LLMRequestRecordReadSchema.parse({
              _id: createEntityId(),
              teamId,
              requestId: 'corrupted_date',
              body: { prompt: 'bad' },
              response: { answerText: 'bad' },
              expiredTime: '2026-12-02T00:00:00.000Z'
            })
          ).toThrow();
        }
        await ctx.insertRawRow({
          table: LLMRequestRecordCollectionName,
          row:
            backend.dialect === 'mongo'
              ? {
                  _id: new Types.ObjectId(),
                  teamId: new Types.ObjectId(teamId),
                  requestId: 'corrupted_body',
                  body: 'not-a-record',
                  response: { answerText: 'bad' },
                  expiredTime: createFutureExpiredTime()
                }
              : {
                  _id: createEntityId(),
                  team_id: teamId,
                  request_id: Buffer.from('corrupted_body', 'utf8'),
                  body: JSON.stringify('not-a-record'),
                  response: JSON.stringify({ answerText: 'bad' }),
                  expired_time: createFutureExpiredTime()
                }
        });

        const legacyRecord = await repo.findByTeamAndRequestId({
          teamId,
          requestId: 'legacy_before_8530'
        });
        expect(legacyRecord).toEqual({
          _id: legacyId,
          teamId,
          requestId: 'legacy_before_8530',
          body: { prompt: 'legacy' },
          response: { answerText: 'legacy-answer' },
          createdAt: legacyCreatedAt
        });
        expect(Object.hasOwn(legacyRecord!, 'expiredTime')).toBe(false);

        const nullDatesRecord = await repo.findByTeamAndRequestId({
          teamId,
          requestId: 'legacy_null_dates'
        });
        expect(nullDatesRecord?.body).toEqual({});
        expect(nullDatesRecord?.response).toEqual({});
        expect(nullDatesRecord?.createdAt).toBeUndefined();
        expect(nullDatesRecord?.expiredTime).toBeUndefined();

        if (backend.dialect === 'mongo') {
          await expect(
            repo.findByTeamAndRequestId({ teamId, requestId: 'corrupted_date' })
          ).rejects.toBeInstanceOf(DbRecordCorruptedError);
        }
        await expect(
          repo.findByTeamAndRequestId({ teamId, requestId: 'corrupted_body' })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);

        const list = await repo.findByTeamAndRequestIds({
          teamId,
          requestIds: [
            'legacy_before_8530',
            'legacy_null_dates',
            'corrupted_date',
            'corrupted_body'
          ]
        });
        expect(list.map((row) => row.requestId)).toEqual([
          'legacy_before_8530',
          'legacy_null_dates'
        ]);
      });

      it('filters expired records inline via DB server clock while preserving legacy missing-expiredTime rows and corrupted error semantics', async () => {
        const teamId = createEntityId();
        const serverNow = await fetchDbServerNow();
        const expiredRowId = createEntityId();
        const expiredRowTime = new Date(serverNow.getTime() - 1_500);
        const corruptedRowId = createEntityId();
        const fetchRawRequestRows = async (
          requestId: string
        ): Promise<Array<{ _id: string; expiredTime: unknown }>> => {
          if (backend.dialect === 'mongo') {
            const model = getDbRuntime().bindMongoModel<
              LLMRequestRecordMongoDoc,
              Model<LLMRequestRecordMongoDoc>
            >(llmRequestRecordMongoCollection);
            const docs = await model.collection
              .find({
                teamId: new Types.ObjectId(teamId),
                requestId
              })
              .toArray();
            return docs.map((doc) => ({ _id: String(doc._id), expiredTime: doc.expiredTime }));
          }
          const rows = await getObLogDb()
            .selectFrom(LLMRequestRecordTableName)
            .select(['_id', 'expired_time'])
            .where('team_id', '=', teamId)
            .where('request_id', '=', Buffer.from(requestId, 'utf8'))
            .execute();
          return rows.map((row) => ({ _id: row._id, expiredTime: row.expired_time }));
        };

        await ctx.insertRawRow({
          table: LLMRequestRecordCollectionName,
          row:
            backend.dialect === 'mongo'
              ? {
                  _id: new Types.ObjectId(expiredRowId),
                  teamId: new Types.ObjectId(teamId),
                  requestId: 'req_expired',
                  body: { prompt: 'expired' },
                  response: { answerText: 'expired' },
                  expiredTime: expiredRowTime
                }
              : {
                  _id: expiredRowId,
                  team_id: teamId,
                  request_id: Buffer.from('req_expired', 'utf8'),
                  body: JSON.stringify({ prompt: 'expired' }),
                  response: JSON.stringify({ answerText: 'expired' }),
                  expired_time: expiredRowTime
                }
        });
        await ctx.insertRawRow({
          table: LLMRequestRecordCollectionName,
          row:
            backend.dialect === 'mongo'
              ? {
                  _id: new Types.ObjectId(),
                  teamId: new Types.ObjectId(teamId),
                  requestId: 'req_legacy_no_expiry',
                  body: { prompt: 'legacy' },
                  response: { answerText: 'legacy' },
                  createdAt: new Date(serverNow.getTime() - 10_000)
                }
              : {
                  _id: createEntityId(),
                  team_id: teamId,
                  request_id: Buffer.from('req_legacy_no_expiry', 'utf8'),
                  body: JSON.stringify({ prompt: 'legacy' }),
                  response: JSON.stringify({ answerText: 'legacy' }),
                  created_at: new Date(serverNow.getTime() - 10_000),
                  expired_time: null
                }
        });
        await ctx.insertRawRow({
          table: LLMRequestRecordCollectionName,
          row:
            backend.dialect === 'mongo'
              ? {
                  _id: new Types.ObjectId(),
                  teamId: new Types.ObjectId(teamId),
                  requestId: 'req_active',
                  body: { prompt: 'active' },
                  response: { answerText: 'active' },
                  expiredTime: new Date(serverNow.getTime() + 60 * 60 * 1000)
                }
              : {
                  _id: createEntityId(),
                  team_id: teamId,
                  request_id: Buffer.from('req_active', 'utf8'),
                  body: JSON.stringify({ prompt: 'active' }),
                  response: JSON.stringify({ answerText: 'active' }),
                  expired_time: new Date(serverNow.getTime() + 60 * 60 * 1000)
                }
        });
        if (backend.dialect === 'mongo') {
          await ctx.insertRawRow({
            table: LLMRequestRecordCollectionName,
            row: {
              _id: new Types.ObjectId(corruptedRowId),
              teamId: new Types.ObjectId(teamId),
              requestId: 'req_corrupted_expiry',
              body: { prompt: 'bad' },
              response: { answerText: 'bad' },
              expiredTime: '2026-01-01T00:00:00.000Z'
            }
          });
        } else {
          await ctx.insertRawRow({
            table: LLMRequestRecordCollectionName,
            row: {
              _id: corruptedRowId,
              team_id: teamId,
              request_id: Buffer.from('req_corrupted_expiry', 'utf8'),
              body: JSON.stringify({ prompt: 'bad' }),
              response: JSON.stringify(['corrupted-array-response']),
              expired_time: new Date(serverNow.getTime() + 60 * 60 * 1000)
            }
          });
        }

        expect(await repo.findByTeamAndRequestId({ teamId, requestId: 'req_expired' })).toBeNull();
        expect(
          (await repo.findByTeamAndRequestId({ teamId, requestId: 'req_legacy_no_expiry' }))
            ?.requestId
        ).toBe('req_legacy_no_expiry');
        expect(
          (await repo.findByTeamAndRequestId({ teamId, requestId: 'req_active' }))?.requestId
        ).toBe('req_active');
        await expect(
          repo.findByTeamAndRequestId({ teamId, requestId: 'req_corrupted_expiry' })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);

        const batch = await repo.findByTeamAndRequestIds({
          teamId,
          requestIds: ['req_expired', 'req_legacy_no_expiry', 'req_active', 'req_corrupted_expiry']
        });
        expect(batch.map((item) => item.requestId)).toEqual(['req_active', 'req_legacy_no_expiry']);

        // 活跃同键与历史 expired_time IS NULL 同键在双引擎均拒绝并保留原有唯一冲突语义
        const newExpiry = new Date(serverNow.getTime() + 2 * 60 * 60 * 1000);
        const activeConflict = await repo
          .create({
            data: {
              teamId,
              requestId: 'req_active',
              body: { prompt: 'overwrite-active' },
              response: { answerText: 'no' },
              expiredTime: newExpiry
            }
          })
          .catch((error) => error);
        expect(activeConflict).toBeInstanceOf(DbUniqueConflictError);
        expect(
          (await repo.findByTeamAndRequestId({ teamId, requestId: 'req_active' }))?.body
        ).toEqual({ prompt: 'active' });

        const legacyNullConflict = await repo
          .create({
            data: {
              teamId,
              requestId: 'req_legacy_no_expiry',
              body: { prompt: 'overwrite-legacy' },
              response: { answerText: 'no' },
              expiredTime: newExpiry
            }
          })
          .catch((error) => error);
        expect(legacyNullConflict).toBeInstanceOf(DbUniqueConflictError);
        expect(
          (await repo.findByTeamAndRequestId({ teamId, requestId: 'req_legacy_no_expiry' }))?.body
        ).toEqual({ prompt: 'legacy' });

        // 损坏日期或非法载荷行在 create 冲突时同样不得被删除或覆盖
        await expect(
          repo.create({
            data: {
              teamId,
              requestId: 'req_corrupted_expiry',
              body: { prompt: 'overwrite-corrupted' },
              response: { answerText: 'no' },
              expiredTime: newExpiry
            }
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);
        expect((await fetchRawRequestRows('req_corrupted_expiry')).map((row) => row._id)).toEqual([
          corruptedRowId
        ]);

        // Mongo 额外校验字符串/数组包装的历史脏 expiredTime 在事务内外均不被误删
        if (backend.dialect === 'mongo') {
          const corruptedArrayRowId = createEntityId();
          const corruptedArrayValue = [new Date(serverNow.getTime() - 1_500)];
          await ctx.insertRawRow({
            table: LLMRequestRecordCollectionName,
            row: {
              _id: new Types.ObjectId(corruptedArrayRowId),
              teamId: new Types.ObjectId(teamId),
              requestId: 'req_corrupted_array_expiry',
              body: { prompt: 'bad-array' },
              response: { answerText: 'bad-array' },
              expiredTime: corruptedArrayValue
            }
          });
          await expect(
            repo.create({
              data: {
                teamId,
                requestId: 'req_corrupted_array_expiry',
                body: { prompt: 'overwrite-array' },
                response: { answerText: 'no' },
                expiredTime: newExpiry
              }
            })
          ).rejects.toBeInstanceOf(DbUniqueConflictError);
          await expect(
            runInTransaction(
              async (logTx) => {
                await repo.create({
                  data: {
                    teamId,
                    requestId: 'req_corrupted_array_expiry',
                    body: { prompt: 'overwrite-array-tx' },
                    response: { answerText: 'no' },
                    expiredTime: newExpiry
                  },
                  tx: logTx
                });
              },
              { repos: [LLMRequestRecordRepoToken], datasource: 'log' }
            )
          ).rejects.toBeInstanceOf(DbUniqueConflictError);
          expect(await fetchRawRequestRows('req_corrupted_array_expiry')).toEqual([
            { _id: corruptedArrayRowId, expiredTime: corruptedArrayValue }
          ]);
        }

        // 双引擎验证已过期同键重建（含活跃事务回滚不丢旧过期行）及读回新载荷
        await expect(
          runInTransaction(
            async (logTx) => {
              await repo.create({
                data: {
                  teamId,
                  requestId: 'req_expired',
                  body: { prompt: 'recreated-rollback' },
                  response: { answerText: 'rollback' },
                  expiredTime: newExpiry
                },
                tx: logTx
              });
              expect(
                (
                  await repo.findByTeamAndRequestId({
                    teamId,
                    requestId: 'req_expired',
                    tx: logTx
                  })
                )?.body
              ).toEqual({ prompt: 'recreated-rollback' });
              throw new Error('rollback expired recreate');
            },
            { repos: [LLMRequestRecordRepoToken], datasource: 'log' }
          )
        ).rejects.toThrow('rollback expired recreate');
        expect(await repo.findByTeamAndRequestId({ teamId, requestId: 'req_expired' })).toBeNull();
        expect(await fetchRawRequestRows('req_expired')).toEqual([
          { _id: expiredRowId, expiredTime: expiredRowTime }
        ]);

        await repo.create({
          data: {
            teamId,
            requestId: 'req_expired',
            body: { prompt: 'recreated' },
            response: { answerText: 'fresh' },
            expiredTime: newExpiry
          }
        });
        const recreated = await repo.findByTeamAndRequestId({ teamId, requestId: 'req_expired' });
        expect(recreated).toMatchObject({
          teamId,
          requestId: 'req_expired',
          body: { prompt: 'recreated' },
          response: { answerText: 'fresh' },
          expiredTime: newExpiry
        });
        expect(recreated?._id).not.toBe(expiredRowId);
        expect(await fetchRawRequestRows('req_expired')).toEqual([
          { _id: recreated?._id, expiredTime: newExpiry }
        ]);

        // OceanBase 物理约束归因保留在方言分支
        if (backend.dialect === 'oceanbase') {
          expect(activeConflict).toMatchObject({
            table: LLMRequestRecordTableName,
            constraint: LLMRequestRecordTeamRequestUniqueKeyName
          });
          expect(legacyNullConflict).toMatchObject({
            table: LLMRequestRecordTableName,
            constraint: LLMRequestRecordTeamRequestUniqueKeyName
          });
        }
      });

      it('treats requestId as exact raw bytes for trailing-space coexistence, single lookup, cross-chunk IN batching, and expired cleanup', async () => {
        const teamId = createEntityId();
        const serverNow = await fetchDbServerNow();
        const activeExpiry = new Date(serverNow.getTime() + 60 * 60 * 1000);
        const expiredTime = new Date(serverNow.getTime() - 2_000);
        const newExpiry = new Date(serverNow.getTime() + 2 * 60 * 60 * 1000);

        // 1. 仅存在 'r1' 时，按 'r1 ' 单查必须返回 null，跨 500 分片边界批查不得重复命中 'r1'。
        await repo.create({
          data: {
            teamId,
            requestId: 'r1',
            body: { key: 'plain' },
            response: { ok: true },
            expiredTime: activeExpiry
          }
        });
        expect(await repo.findByTeamAndRequestId({ teamId, requestId: 'r1 ' })).toBeNull();
        const crossChunkIds = [
          'r1',
          ...Array.from({ length: 500 }, (_, idx) => `pad_req_${idx}`),
          'r1 '
        ];
        const singleHitBatch = await repo.findByTeamAndRequestIds({
          teamId,
          requestIds: crossChunkIds
        });
        expect(
          singleHitBatch.map((item) => ({ requestId: item.requestId, body: item.body }))
        ).toEqual([{ requestId: 'r1', body: { key: 'plain' } }]);

        // 2. 同团队允许 'r1' 与 'r1 ' 并存；重复写活跃 'r1 ' 仍抛唯一冲突；跨片批查按原始 UTF-8 序各返回一次。
        await repo.create({
          data: {
            teamId,
            requestId: 'r1 ',
            body: { key: 'trailing-space' },
            response: { ok: true },
            expiredTime: activeExpiry
          }
        });
        await expect(
          repo.create({
            data: {
              teamId,
              requestId: 'r1 ',
              body: { key: 'dup' },
              response: { ok: false },
              expiredTime: newExpiry
            }
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        const bothBatch = await repo.findByTeamAndRequestIds({
          teamId,
          requestIds: crossChunkIds
        });
        expect(bothBatch.map((item) => ({ requestId: item.requestId, body: item.body }))).toEqual([
          { requestId: 'r1', body: { key: 'plain' } },
          { requestId: 'r1 ', body: { key: 'trailing-space' } }
        ]);

        // 3. 'r2' 活跃且 'r2 ' 已过期时，重建 'r2 ' 仅回收 'r2 '，保留活跃 'r2' 原数据。
        await repo.create({
          data: {
            teamId,
            requestId: 'r2',
            body: { key: 'r2-active' },
            response: { ok: true },
            expiredTime: activeExpiry
          }
        });
        const expiredR2SpaceId = createEntityId();
        await ctx.insertRawRow({
          table: LLMRequestRecordCollectionName,
          row:
            backend.dialect === 'mongo'
              ? {
                  _id: new Types.ObjectId(expiredR2SpaceId),
                  teamId: new Types.ObjectId(teamId),
                  requestId: 'r2 ',
                  body: { key: 'r2-space-expired' },
                  response: { ok: false },
                  expiredTime
                }
              : {
                  _id: expiredR2SpaceId,
                  team_id: teamId,
                  request_id: Buffer.from('r2 ', 'utf8'),
                  body: JSON.stringify({ key: 'r2-space-expired' }),
                  response: JSON.stringify({ ok: false }),
                  expired_time: expiredTime
                }
        });
        await repo.create({
          data: {
            teamId,
            requestId: 'r2 ',
            body: { key: 'r2-space-fresh' },
            response: { ok: true },
            expiredTime: newExpiry
          }
        });
        expect((await repo.findByTeamAndRequestId({ teamId, requestId: 'r2' }))?.body).toEqual({
          key: 'r2-active'
        });
        const freshR2Space = await repo.findByTeamAndRequestId({ teamId, requestId: 'r2 ' });
        expect(freshR2Space?.body).toEqual({ key: 'r2-space-fresh' });
        expect(freshR2Space?._id).not.toBe(expiredR2SpaceId);

        // 4. OceanBase 验证 VARBINARY(2048) 容量（512 个 4 字节 Emoji）及单查/批查/过期删除均命中 fg_llm_req_team_req。
        if (backend.dialect === 'oceanbase') {
          const obDb = getObLogDb();
          const colInfo = await sql<{
            DATA_TYPE: string;
            CHARACTER_MAXIMUM_LENGTH: number | string;
          }>`
            SELECT \`DATA_TYPE\`, \`CHARACTER_MAXIMUM_LENGTH\`
            FROM \`INFORMATION_SCHEMA\`.\`COLUMNS\`
            WHERE \`TABLE_SCHEMA\` = DATABASE()
              AND \`TABLE_NAME\` = ${LLMRequestRecordTableName}
              AND \`COLUMN_NAME\` = 'request_id'
          `.execute(obDb);
          expect(colInfo.rows[0]?.DATA_TYPE?.toLowerCase()).toBe('varbinary');
          expect(Number(colInfo.rows[0]?.CHARACTER_MAXIMUM_LENGTH ?? 0)).toBe(2048);

          const fullEmojiId = '😀'.repeat(512);
          await repo.create({
            data: {
              teamId,
              requestId: fullEmojiId,
              body: { len: 512 },
              response: { ok: true },
              expiredTime: activeExpiry
            }
          });
          expect(
            (await repo.findByTeamAndRequestId({ teamId, requestId: fullEmojiId }))?.requestId
          ).toBe(fullEmojiId);

          await obDb
            .insertInto(LLMRequestRecordTableName)
            .values(
              Array.from({ length: 120 }, (_, idx) => ({
                _id: createEntityId(),
                team_id: createEntityId(),
                request_id: Buffer.from(`noise_req_${idx}`, 'utf8'),
                body: JSON.stringify({ n: idx }),
                response: JSON.stringify({ ok: true }),
                expired_time: activeExpiry
              }))
            )
            .execute();
          await sql`ANALYZE TABLE \`llm_request_records\``.execute(obDb);

          // 使用真实仓储调用捕获并 EXPLAIN 单查、批查及过期碰撞 DELETE，避免手抄 SQL 漂移。
          const expiredExplainReqId = 'r-explain-expired ';
          await ctx.insertRawRow({
            table: LLMRequestRecordCollectionName,
            row: {
              _id: createEntityId(),
              team_id: teamId,
              request_id: Buffer.from(expiredExplainReqId, 'utf8'),
              body: JSON.stringify({ key: 'expired-explain' }),
              response: JSON.stringify({ ok: false }),
              expired_time: expiredTime
            }
          });
          const explainCapture = createOceanBaseExplainCapture<LLMRequestRecordsDatabase>({
            executor: obDb,
            repoToken: LLMRequestRecordRepoToken,
            datasource: 'log'
          });
          let singleHit: Awaited<ReturnType<typeof repo.findByTeamAndRequestId>> = null;
          const singleQueries = await explainCapture.captureNonTx(async () => {
            singleHit = await repo.findByTeamAndRequestId({ teamId, requestId: 'r1 ' });
          });
          expect(singleHit).not.toBeNull();
          const singlePlans = await explainCapture.explainQueries(singleQueries);
          const explainSingle = singlePlans.find((item) =>
            item.sql.toLowerCase().includes('from `llm_request_records`')
          );
          expect(explainSingle).toBeDefined();
          expect(explainSingle!.plan).toContain(LLMRequestRecordTeamRequestUniqueKeyName);
          expect(explainSingle!.plan).not.toMatch(/TABLE FULL SCAN/i);

          let batchHits: Awaited<ReturnType<typeof repo.findByTeamAndRequestIds>> = [];
          const batchQueries = await explainCapture.captureNonTx(async () => {
            batchHits = await repo.findByTeamAndRequestIds({
              teamId,
              requestIds: ['r1', 'r1 ']
            });
          });
          expect(batchHits).toHaveLength(2);
          const batchPlans = await explainCapture.explainQueries(batchQueries);
          const explainBatch = batchPlans.find((item) =>
            item.sql.toLowerCase().includes('order by `request_id` asc')
          );
          expect(explainBatch).toBeDefined();
          expect(explainBatch!.plan).toContain(LLMRequestRecordTeamRequestUniqueKeyName);
          expect(explainBatch!.plan).not.toMatch(/TABLE FULL SCAN/i);

          const cleanupQueries = await explainCapture.captureRolledBackTx((tx) =>
            repo.create({
              data: {
                teamId,
                requestId: expiredExplainReqId,
                body: { key: 'reclaimed-explain' },
                response: { ok: true },
                expiredTime: newExpiry
              },
              tx
            })
          );
          const cleanupPlans = await explainCapture.explainQueries(cleanupQueries);
          const explainCleanup = cleanupPlans.find((item) =>
            item.sql.toLowerCase().startsWith('delete from `llm_request_records`')
          );
          expect(explainCleanup).toBeDefined();
          expect(explainCleanup!.plan).toContain(LLMRequestRecordTeamRequestUniqueKeyName);
          for (const entry of cleanupPlans) {
            expect(entry.plan).not.toMatch(/TABLE FULL SCAN/i);
          }

          // 在同一会话开启 NO_BACKSLASH_ESCAPES 后直接新写含 " 与 \ 的 JSON 载荷及 requestId，验证零 ERROR 3140 与无翻倍反斜杠。
          await runInTransaction(
            async (tx) => {
              const txDb = getOceanBaseExecutor<LLMRequestRecordsDatabase>({
                runtime: getDbRuntime('oceanbase'),
                datasource: 'log',
                tx
              });
              const prevModeRes = await sql<{ mode: string }>`
                SELECT @@SESSION.sql_mode AS \`mode\`
              `.execute(txDb);
              const prevMode = prevModeRes.rows[0]?.mode ?? '';
              await sql`
                SET SESSION sql_mode = CONCAT_WS(',', NULLIF(@@SESSION.sql_mode, ''), 'NO_BACKSLASH_ESCAPES')
              `.execute(txDb);
              const slashReqId = 'req\\mode\\1';
              const bodyPayload = { prompt: 'say "hi" \\ path\\to\\file' };
              const responsePayload = { answer: 'ok "done" \\\\ kept' };
              try {
                await repo.create({
                  data: {
                    teamId,
                    requestId: slashReqId,
                    body: bodyPayload,
                    response: responsePayload,
                    expiredTime: newExpiry
                  },
                  tx
                });
                const readInMode = await repo.findByTeamAndRequestId({
                  teamId,
                  requestId: slashReqId,
                  tx
                });
                expect(readInMode?.requestId).toBe(slashReqId);
                expect(readInMode?.body).toEqual(bodyPayload);
                expect(readInMode?.response).toEqual(responsePayload);

                const rawHexRow = await sql<{ reqHex: string }>`
                  SELECT HEX(\`request_id\`) AS \`reqHex\`
                  FROM \`llm_request_records\`
                  WHERE \`team_id\` = ${teamId} AND \`request_id\` = ${Buffer.from(slashReqId, 'utf8')}
                `.execute(txDb);
                expect(rawHexRow.rows[0]?.reqHex).toBe(
                  Buffer.from(slashReqId, 'utf8').toString('hex').toUpperCase()
                );
              } finally {
                await sql`SET SESSION sql_mode = ${prevMode}`.execute(txDb);
              }
            },
            { dialect: 'oceanbase', datasource: 'log' }
          );
          const readAfterMode = await repo.findByTeamAndRequestId({
            teamId,
            requestId: 'req\\mode\\1'
          });
          expect(readAfterMode?.body).toEqual({ prompt: 'say "hi" \\ path\\to\\file' });
          expect(readAfterMode?.response).toEqual({ answer: 'ok "done" \\\\ kept' });
        }
      });

      it('commits and rolls back log transactions, checks session boundaries, and rejects main DbSession', async () => {
        const teamId = createEntityId();
        const expiredAt = createFutureExpiredTime();
        const events: string[] = [];

        // 1. 单 log 事务提交 + 事务内读己之写 + afterCommit 回调
        await runInTransaction(
          async (tx) => {
            expect(tx.datasource).toBe('log');
            await repo.create({
              data: {
                teamId,
                requestId: 'req_tx_commit',
                body: { step: 1 },
                response: { ok: true },
                expiredTime: expiredAt
              },
              tx
            });

            const inTx = await repo.findByTeamAndRequestId({
              teamId,
              requestId: 'req_tx_commit',
              tx,
              useReadReplica: true
            });
            expect(inTx?.requestId).toBe('req_tx_commit');

            tx.afterCommit(() => {
              events.push('committed:req_tx_commit');
            });
          },
          { datasource: 'log' }
        );
        expect(events).toEqual(['committed:req_tx_commit']);
        expect(
          (await repo.findByTeamAndRequestId({ teamId, requestId: 'req_tx_commit' }))?.requestId
        ).toBe('req_tx_commit');

        // 2. 单 log 事务回滚并丢弃 afterCommit
        const abortedHook = vi.fn();
        await expect(
          runInTransaction(
            async (tx) => {
              await repo.create({
                data: {
                  teamId,
                  requestId: 'req_tx_rollback',
                  body: { step: 2 },
                  response: { ok: false },
                  expiredTime: expiredAt
                },
                tx
              });
              tx.afterCommit(abortedHook);
              throw new Error('simulated log tx rollback');
            },
            { datasource: 'log' }
          )
        ).rejects.toThrow('simulated log tx rollback');
        expect(abortedHook).not.toHaveBeenCalled();
        expect(
          await repo.findByTeamAndRequestId({ teamId, requestId: 'req_tx_rollback' })
        ).toBeNull();

        if (backend.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<
            LLMRequestRecordMongoDoc,
            Model<LLMRequestRecordMongoDoc>
          >(llmRequestRecordMongoCollection);
          const nonTxSession = await model.db.startSession();
          try {
            const { session: managedLogNonTx } = createManagedDbSession({
              dialect: 'mongo',
              datasource: 'log',
              nativeTx: nonTxSession
            });
            await repo.create({
              data: {
                teamId,
                requestId: 'req_non_tx_session',
                body: { nonTx: true },
                response: { ok: true },
                expiredTime: expiredAt
              },
              tx: managedLogNonTx
            });
            expect(
              (
                await repo.findByTeamAndRequestId({
                  teamId,
                  requestId: 'req_non_tx_session',
                  tx: managedLogNonTx
                })
              )?.requestId
            ).toBe('req_non_tx_session');
          } finally {
            await nonTxSession.endSession();
          }
        }

        // 跨方言 DbSession 必须拒绝
        const foreignDialectTx = createManagedDbSession({
          dialect: backend.dialect === 'mongo' ? 'oceanbase' : 'mongo',
          datasource: 'log',
          nativeTx: { engine: 'foreign-mock' }
        }).session;
        await expect(
          repo.findByTeamAndRequestIds({ teamId, requestIds: [], tx: foreignDialectTx })
        ).rejects.toThrow(/dialect mismatch/i);

        // 4. 传入 datasource: 'main' 的 DbSession 必须严格拒绝（含空入参短路路径）
        await runInTransaction(
          async (mainTx) => {
            expect(mainTx.datasource).toBe('main');
            await expect(
              repo.create({
                data: {
                  teamId,
                  requestId: 'req_wrong_ds',
                  body: {},
                  response: {},
                  expiredTime: expiredAt
                },
                tx: mainTx
              })
            ).rejects.toThrow(/datasource mismatch/i);
            await expect(
              repo.findByTeamAndRequestId({ teamId, requestId: 'req_wrong_ds', tx: mainTx })
            ).rejects.toThrow(/datasource mismatch/i);
            await expect(
              repo.findByTeamAndRequestIds({ teamId, requestIds: [], tx: mainTx })
            ).rejects.toThrow(/datasource mismatch/i);
          },
          { datasource: 'main' }
        );
      });
    });
  }
});

describe('LLMRequestRecordRepository separate log database, legacy index upgrade, query plans & OceanBase hybrid mode', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('routes reads, writes, and transactions exclusively to logClient in logMode=separate and rejects main DbSession', async () => {
    const harness = await createMongoTestHarness({
      collections: [],
      logCollections: [llmRequestRecordMongoCollection],
      logMode: 'separate'
    });

    try {
      expect(harness.logClient).toBeDefined();
      expect(harness.logClient).not.toBe(harness.client);
      const logDb = harness.logClient!.connection.db!;
      const mainDb = harness.client.connection.db!;
      const repo = injectRepo(LLMRequestRecordRepoToken);
      const teamId = createEntityId();
      const expiredAt = createFutureExpiredTime(await getMongoServerTime(harness.logClient!));

      await repo.create({
        data: {
          teamId,
          requestId: 'req_sep_direct',
          body: { mode: 'separate' },
          response: { ok: true },
          expiredTime: expiredAt
        }
      });

      const logDoc = await logDb
        .collection(LLMRequestRecordCollectionName)
        .findOne({ requestId: 'req_sep_direct' });
      expect(logDoc).not.toBeNull();
      expect(Object.hasOwn(logDoc!, 'createdAt')).toBe(false);

      // 主库（main）严禁出现 llm_request_records 数据或集合
      const mainCols = await mainDb
        .listCollections({ name: LLMRequestRecordCollectionName })
        .toArray();
      expect(mainCols).toEqual([]);

      expect(
        (await repo.findByTeamAndRequestId({ teamId, requestId: 'req_sep_direct' }))?.body
      ).toEqual({ mode: 'separate' });

      // separate 模式下 log 事务提交与回滚均只作用于 logClient
      await runInTransaction(
        async (logTx) => {
          await repo.create({
            data: {
              teamId,
              requestId: 'req_sep_tx_commit',
              body: { tx: 'commit' },
              response: { ok: true },
              expiredTime: expiredAt
            },
            tx: logTx
          });
          expect(
            (
              await repo.findByTeamAndRequestIds({
                teamId,
                requestIds: ['req_sep_tx_commit'],
                tx: logTx
              })
            ).map((item) => item.requestId)
          ).toEqual(['req_sep_tx_commit']);
        },
        { datasource: 'log' }
      );
      expect(
        await logDb
          .collection(LLMRequestRecordCollectionName)
          .findOne({ requestId: 'req_sep_tx_commit' })
      ).not.toBeNull();

      await expect(
        runInTransaction(
          async (logTx) => {
            await repo.create({
              data: {
                teamId,
                requestId: 'req_sep_tx_rollback',
                body: { tx: 'rollback' },
                response: { ok: false },
                expiredTime: expiredAt
              },
              tx: logTx
            });
            throw new Error('simulated separate log tx failure');
          },
          { datasource: 'log' }
        )
      ).rejects.toThrow('simulated separate log tx failure');
      expect(
        await repo.findByTeamAndRequestId({ teamId, requestId: 'req_sep_tx_rollback' })
      ).toBeNull();

      // separate 模式下 main DbSession 必须被拒绝
      await runInTransaction(
        async (mainTx) => {
          await expect(
            repo.create({
              data: {
                teamId,
                requestId: 'req_sep_wrong_tx',
                body: {},
                response: {},
                expiredTime: expiredAt
              },
              tx: mainTx
            })
          ).rejects.toThrow(/datasource mismatch/i);
          await expect(
            repo.findByTeamAndRequestId({ teamId, requestId: 'req_sep_direct', tx: mainTx })
          ).rejects.toThrow(/datasource mismatch/i);
          await expect(
            repo.findByTeamAndRequestIds({ teamId, requestIds: [], tx: mainTx })
          ).rejects.toThrow(/datasource mismatch/i);
        },
        { datasource: 'main' }
      );
    } finally {
      await harness.close();
    }
  });

  it('upgrades legacy llm_request_records indexes in place without drift or deleting historical indexes, and hits IXSCAN with zero SORT', async () => {
    const harness = await createMongoTestHarness({
      collections: [],
      logCollections: [],
      logMode: 'separate'
    });

    try {
      const logClient = harness.logClient!;
      const logDb = logClient.connection.db!;
      const collection = logDb.collection(LLMRequestRecordCollectionName);

      // 1. 模拟旧库预置现行 2 条索引（teamId_1_requestId_1、fg_llm_req_expired_time）以及历史上尚未清理的 createdAt_1 / requestId_1
      await collection.createIndex({ teamId: 1, requestId: 1 }, { unique: true });
      await collection.createIndex(
        { expiredTime: 1 },
        { name: LLMRequestRecordExpiredTimeIndexName, expireAfterSeconds: 0 }
      );
      await collection.createIndex(
        { createdAt: 1 },
        { name: 'createdAt_1', expireAfterSeconds: 21600 }
      );
      await collection.createIndex({ requestId: 1 }, { name: 'requestId_1', unique: true });

      const legacyId = createEntityId();
      const legacyTeamId = createEntityId();
      const dbNow = await getMongoServerTime(logClient);
      const legacyCreatedAt = new Date(dbNow.getTime());
      await collection.insertOne({
        _id: new Types.ObjectId(legacyId),
        teamId: new Types.ObjectId(legacyTeamId),
        requestId: 'legacy_upgrade_req',
        body: { prompt: 'legacy' },
        response: { answerText: 'ok' },
        createdAt: legacyCreatedAt,
        __v: 0
      });

      const beforeIndexes = await collection.indexes();

      // 2. 只增同步与巡检：零缺失、零 option 漂移、零新增重复索引，且历史 createdAt_1 / requestId_1 完整保留不误删
      const syncReport = await syncMongoCollectionIndexes({
        client: logClient,
        collections: [llmRequestRecordMongoCollection],
        datasource: 'log'
      });
      expect(syncReport.errors).toEqual([]);
      expect(syncReport.optionDriftWarnings).toEqual([]);
      expect(syncReport.created).toEqual([]);
      expect(syncReport.skippedExisting.map((item) => item.matchedLiveName).sort()).toEqual([
        LLMRequestRecordExpiredTimeIndexName,
        'teamId_1_requestId_1'
      ]);

      const inspect = await inspectMongoIndexes({
        client: logClient,
        collections: [llmRequestRecordMongoCollection],
        datasource: 'log'
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);
      expect(inspect.legacyOrCustomerIndexes.map((item) => item.indexName).sort()).toEqual([
        'createdAt_1',
        'requestId_1'
      ]);

      expect(await collection.indexes()).toEqual(beforeIndexes);

      const repo = injectRepo(LLMRequestRecordRepoToken);
      const legacyRow = await repo.findByTeamAndRequestId({
        teamId: legacyTeamId,
        requestId: 'legacy_upgrade_req'
      });
      expect(legacyRow).toEqual({
        _id: legacyId,
        teamId: legacyTeamId,
        requestId: 'legacy_upgrade_req',
        body: { prompt: 'legacy' },
        response: { answerText: 'ok' },
        createdAt: legacyCreatedAt
      });

      // 2b. 命中历史单列 requestId_1 唯一冲突时（即使对方文档已过期），不得误删其他团队的占位行
      const legacyExpiredId = createEntityId();
      const legacyExpiredTeamId = createEntityId();
      await collection.insertOne({
        _id: new Types.ObjectId(legacyExpiredId),
        teamId: new Types.ObjectId(legacyExpiredTeamId),
        requestId: 'legacy_expired_unique_req',
        body: { prompt: 'other-team-expired' },
        response: { answerText: 'ok' },
        expiredTime: new Date(dbNow.getTime() - 2_000)
      });
      await expect(
        repo.create({
          data: {
            teamId: createEntityId(),
            requestId: 'legacy_expired_unique_req',
            body: { prompt: 'should-fail' },
            response: { answerText: 'no' },
            expiredTime: createFutureExpiredTime(dbNow, 24)
          }
        })
      ).rejects.toBeInstanceOf(DbUniqueConflictError);
      expect(await collection.findOne({ _id: new Types.ObjectId(legacyExpiredId) })).not.toBeNull();

      // 3. 写入多团队样本，捕获真实仓储 Query 验证 explain('executionStats') 全部命中 teamId_1_requestId_1 且零内存 SORT
      const targetTeamId = createEntityId();
      const targetRequestIds = ['plan_req_0', 'plan_req_1', 'plan_req_2', 'plan_req_3'];
      const bulkDocs = [];
      for (let i = 0; i < 60; i += 1) {
        const isTarget = i < 20;
        bulkDocs.push({
          _id: new Types.ObjectId(),
          teamId: new Types.ObjectId(isTarget ? targetTeamId : createEntityId()),
          requestId: isTarget ? `plan_req_${i}` : `other_req_${i}`,
          body: { idx: i },
          response: { ok: true },
          expiredTime: createFutureExpiredTime(dbNow, 24)
        });
      }
      await collection.insertMany(bulkDocs);

      const model = harness.getModel(llmRequestRecordMongoCollection);

      // 3a. findByTeamAndRequestId -> 命中 teamId_1_requestId_1（IXSCAN / EXPRESS_IXSCAN）
      const findOneSpy = vi.spyOn(model, 'findOne');
      let capturedFindOneQuery: ReturnType<typeof model.findOne> | undefined;
      try {
        await repo.findByTeamAndRequestId({
          teamId: targetTeamId,
          requestId: targetRequestIds[0]!
        });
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
        _id: 1,
        teamId: 1,
        requestId: 1,
        body: 1,
        response: 1,
        createdAt: 1,
        expiredTime: 1,
        __dbNow: '$$NOW'
      });

      const findOneExplain = MongoExplainStatsSchema.parse(
        await capturedFindOneQuery.clone().explain('executionStats')
      );
      const findOneStages = collectMongoWinningPlanStages(findOneExplain);
      expect(
        findOneStages.some((stage) => stage.stage === 'SORT' || stage.stage === 'COLLSCAN')
      ).toBe(false);
      expect(
        findOneStages.some((stage) => isMongoIndexScanStage(stage, 'teamId_1_requestId_1'))
      ).toBe(true);

      // 3b. findByTeamAndRequestIds -> 命中 teamId_1_requestId_1，sort={ requestId: 1 } 且零内存 SORT
      const findSpy = vi.spyOn(model, 'find');
      let capturedFindQuery: ReturnType<typeof model.find> | undefined;
      try {
        await repo.findByTeamAndRequestIds({
          teamId: targetTeamId,
          requestIds: targetRequestIds
        });
        const firstResult = findSpy.mock.results[0];
        if (firstResult?.type === 'return') {
          capturedFindQuery = firstResult.value;
        }
      } finally {
        findSpy.mockRestore();
      }
      expect(capturedFindQuery).toBeDefined();
      if (capturedFindQuery === undefined) {
        throw new Error('Expected model.find to return a Query');
      }
      expect(capturedFindQuery.getOptions().sort).toEqual({ requestId: 1 });
      expect(capturedFindQuery.projection()).toEqual({
        _id: 1,
        teamId: 1,
        requestId: 1,
        body: 1,
        response: 1,
        createdAt: 1,
        expiredTime: 1,
        __dbNow: '$$NOW'
      });

      const findExplain = MongoExplainStatsSchema.parse(
        await capturedFindQuery.clone().explain('executionStats')
      );
      const findStages = collectMongoWinningPlanStages(findExplain);
      expect(findStages.some((stage) => stage.stage === 'SORT' || stage.stage === 'COLLSCAN')).toBe(
        false
      );
      expect(findStages.some((stage) => isMongoIndexScanStage(stage, 'teamId_1_requestId_1'))).toBe(
        true
      );
    } finally {
      await harness.close();
    }
  });

  it('routes reads, writes, and transactions exclusively to logDb under OceanBase logMode=separate and rejects foreign sessions', async () => {
    const uri = process.env.FASTGPT_TEST_OCEANBASE_URI;
    if (uri === undefined || uri.trim().length === 0) {
      if (process.env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1') {
        throw new Error(
          'FASTGPT_TEST_REQUIRED_OCEANBASE=1 requires FASTGPT_TEST_OCEANBASE_URI for separate logMode test'
        );
      }
      return;
    }

    const harness = await createOceanBaseTestHarness({
      uri,
      tables: [LLMRequestRecordTableName],
      ddls: [],
      logMode: 'separate'
    });

    try {
      await sql.raw(LLM_REQUEST_RECORD_OCEANBASE_DDL).execute(harness.logDb);

      const mainTablesRes = await sql<{ cnt: string }>`
        SELECT COUNT(*) AS \`cnt\`
        FROM information_schema.tables
        WHERE table_schema = DATABASE()
          AND table_name = ${LLMRequestRecordTableName}
      `.execute(harness.db);
      expect(Number(mainTablesRes.rows[0]?.cnt ?? 0)).toBe(0);

      const repo = injectRepo(LLMRequestRecordRepoToken);
      const teamId = createEntityId();
      const expiredAt = createFutureExpiredTime();

      await repo.create({
        data: {
          teamId,
          requestId: 'ob_sep_direct',
          body: { mode: 'separate' },
          response: { ok: true },
          expiredTime: expiredAt
        }
      });

      const directRow = await sql<{ _id: string }>`
        SELECT \`_id\` FROM \`llm_request_records\` WHERE \`request_id\` = ${Buffer.from('ob_sep_direct', 'utf8')}
      `.execute(harness.logDb);
      expect(directRow.rows).toHaveLength(1);
      expect(
        (await repo.findByTeamAndRequestId({ teamId, requestId: 'ob_sep_direct' }))?.body
      ).toEqual({ mode: 'separate' });

      await runInTransaction(
        async (logTx) => {
          expect(logTx.datasource).toBe('log');
          await repo.create({
            data: {
              teamId,
              requestId: 'ob_sep_tx_commit',
              body: { tx: 'commit' },
              response: { ok: true },
              expiredTime: expiredAt
            },
            tx: logTx
          });
        },
        { dialect: 'oceanbase', datasource: 'log' }
      );
      expect(
        (await repo.findByTeamAndRequestId({ teamId, requestId: 'ob_sep_tx_commit' }))?.requestId
      ).toBe('ob_sep_tx_commit');

      await expect(
        runInTransaction(
          async (logTx) => {
            await repo.create({
              data: {
                teamId,
                requestId: 'ob_sep_tx_rollback',
                body: { tx: 'rollback' },
                response: { ok: false },
                expiredTime: expiredAt
              },
              tx: logTx
            });
            throw new Error('simulated ob separate log rollback');
          },
          { dialect: 'oceanbase', datasource: 'log' }
        )
      ).rejects.toThrow('simulated ob separate log rollback');
      expect(
        await repo.findByTeamAndRequestId({ teamId, requestId: 'ob_sep_tx_rollback' })
      ).toBeNull();

      await runInTransaction(
        async (mainTx) => {
          expect(mainTx.datasource).toBe('main');
          await expect(
            repo.create({
              data: {
                teamId,
                requestId: 'ob_sep_wrong_ds',
                body: {},
                response: {},
                expiredTime: expiredAt
              },
              tx: mainTx
            })
          ).rejects.toThrow(/datasource mismatch/i);
          await expect(
            repo.findByTeamAndRequestId({ teamId, requestId: 'ob_sep_direct', tx: mainTx })
          ).rejects.toThrow(/datasource mismatch/i);
          await expect(
            repo.findByTeamAndRequestIds({ teamId, requestIds: [], tx: mainTx })
          ).rejects.toThrow(/datasource mismatch/i);
        },
        { dialect: 'oceanbase', datasource: 'main' }
      );

      const foreignMongoSession = createManagedDbSession({
        dialect: 'mongo',
        datasource: 'log',
        nativeTx: { engine: 'mongo-mock' }
      }).session;
      await expect(
        repo.findByTeamAndRequestId({ teamId, requestId: 'ob_sep_direct', tx: foreignMongoSession })
      ).rejects.toThrow(/dialect mismatch/i);
    } finally {
      await harness.close();
    }
  }, 90_000);
});
