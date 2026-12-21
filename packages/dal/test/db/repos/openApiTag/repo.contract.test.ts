import { Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sql, type Kysely } from 'kysely';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes, syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE } from '@fastgpt/dal/db/oceanbase/base';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  MongoExplainStatsSchema,
  collectMongoWinningPlanStages,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  isMongoIndexScanStage,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { OpenApiTagRepoToken } from '@fastgpt/dal/db/repos/openApiTag/repo';
import {
  CreateOpenApiTagWriteSchema,
  DEFAULT_OPEN_API_TAG_ORDER,
  OPEN_API_TAG_NAME_MAX_LENGTH,
  UpdateOpenApiTagWriteSchema
} from '@fastgpt/dal/db/repos/openApiTag/repo.type';
import { OPEN_API_TAG_TYPES } from '@fastgpt/global/openapi/support/openapi/tag';
import {
  OpenApiTagCollectionName,
  openApiTagMongoCollection,
  type OpenApiTagMongoDoc
} from '../../../../db/repos/openApiTag/mongo/schema';
import {
  OPEN_API_TAG_OCEANBASE_DDL,
  OpenApiTagTableName,
  type OpenApiTagDatabase
} from '../../../../db/repos/openApiTag/oceanbase/table';

describe('OpenApiTagRepository dialect, schema purity & OceanBase L0 SQL behavior', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('enforces strict write schemas and rejects non-Date persisted timestamps', () => {
    const validDate = new Date('2026-12-01T10:00:00.000Z');
    const teamId = createEntityId();
    const tmbId = createEntityId();

    for (const invalidDate of [
      null,
      '',
      '2026-12-01T10:00:00.000Z',
      Number.NaN,
      new Date(Number.NaN),
      0,
      1700000000000
    ]) {
      expect(
        CreateOpenApiTagWriteSchema.safeParse({
          teamId,
          tmbId,
          name: 'Valid',
          normalizedName: 'valid',
          createTime: invalidDate
        }).success
      ).toBe(false);
      expect(
        UpdateOpenApiTagWriteSchema.safeParse({
          updateTime: invalidDate
        }).success
      ).toBe(false);
    }

    const parsedSystem = CreateOpenApiTagWriteSchema.parse({
      teamId: teamId.toUpperCase(),
      tmbId: tmbId.toUpperCase(),
      name: 'Legacy System',
      normalizedName: 'legacy system',
      type: 'system'
    });
    expect(parsedSystem.teamId).toBe(teamId);
    expect(parsedSystem.tmbId).toBe(tmbId);
    expect(parsedSystem.type).toBe('system');
    expect(parsedSystem.order).toBe(DEFAULT_OPEN_API_TAG_ORDER);

    const parsedDefaultCustom = CreateOpenApiTagWriteSchema.parse({
      teamId,
      tmbId,
      name: 'Custom',
      normalizedName: 'custom'
    });
    expect(parsedDefaultCustom.type).toBe('custom');

    expect(
      CreateOpenApiTagWriteSchema.safeParse({
        teamId,
        tmbId,
        name: '   ',
        normalizedName: 'blank'
      }).success
    ).toBe(false);
    expect(
      CreateOpenApiTagWriteSchema.safeParse({
        teamId,
        tmbId,
        name: 'a'.repeat(OPEN_API_TAG_NAME_MAX_LENGTH + 1),
        normalizedName: 'too-long'
      }).success
    ).toBe(false);
    expect(
      CreateOpenApiTagWriteSchema.safeParse({
        teamId: 'not-hex',
        tmbId,
        name: 'Valid',
        normalizedName: 'valid'
      }).success
    ).toBe(false);

    expect(
      CreateOpenApiTagWriteSchema.safeParse({
        teamId,
        tmbId,
        name: 'Invalid Type',
        normalizedName: 'invalid type',
        type: 'legacy-unknown-type'
      }).success
    ).toBe(false);

    expect(UpdateOpenApiTagWriteSchema.safeParse({}).success).toBe(false);
    expect(UpdateOpenApiTagWriteSchema.safeParse({ order: 0 }).success).toBe(true);
    expect(UpdateOpenApiTagWriteSchema.safeParse({ updateTime: validDate }).success).toBe(true);
    expect(UpdateOpenApiTagWriteSchema.safeParse({ name: '   ' }).success).toBe(false);
    expect(UpdateOpenApiTagWriteSchema.safeParse({ name: 'OnlyName' }).success).toBe(false);
    expect(UpdateOpenApiTagWriteSchema.safeParse({ normalizedName: 'onlynorm' }).success).toBe(
      false
    );
    expect(
      UpdateOpenApiTagWriteSchema.safeParse({ name: 'Valid', normalizedName: 'valid' }).success
    ).toBe(true);
  });

  it('declares native OceanBase DDL with generated sort_order, compiles Kysely queries, and fails closed on invalid runtime/session', async () => {
    await closeDbRuntime();
    expect(OPEN_API_TAG_OCEANBASE_DDL).toContain('CREATE TABLE IF NOT EXISTS `openapi_tags`');
    expect(OPEN_API_TAG_OCEANBASE_DDL).toContain(
      '`sort_order` DOUBLE GENERATED ALWAYS AS (COALESCE(`order`, 100)) STORED'
    );
    expect(OPEN_API_TAG_OCEANBASE_DDL).toContain(
      'UNIQUE KEY `fg_oat_member_norm` (`team_id`, `tmb_id`, `normalized_name`)'
    );
    expect(OPEN_API_TAG_OCEANBASE_DDL).toContain(
      'KEY `fg_oat_member_order` (`team_id`, `tmb_id`, `sort_order`, `create_time`, `_id`)'
    );
    expect(OPEN_API_TAG_OCEANBASE_DDL).toContain('DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;');

    const teamId = createEntityId();
    const tmbId = createEntityId();
    const id = createEntityId();
    const corruptedId = createEntityId();
    const now = new Date('2026-12-01T10:00:00.000Z');

    const { db, queries } = createMockOceanBaseKysely((q) => {
      if (q.sql.startsWith('insert into') && q.parameters[4] === 'dup norm') {
        throw Object.assign(
          new Error("Duplicate entry 'x' for key 'openapi_tags.fg_oat_member_norm'"),
          { code: 'ER_DUP_ENTRY', errno: 1062 }
        );
      }
      if (q.sql.includes('where `_id` = ?') && q.parameters[0] === corruptedId) {
        return {
          rows: [
            {
              _id: corruptedId,
              team_id: teamId,
              tmb_id: tmbId,
              name: 'Corrupted',
              normalized_name: 'corrupted',
              type: 'custom',
              order: 1,
              create_time: now,
              update_time: null
            }
          ]
        };
      }
      if (q.sql.includes('order by `sort_order` asc')) {
        return {
          rows: [
            {
              _id: id,
              team_id: teamId,
              tmb_id: tmbId,
              name: 'Legacy Null Order',
              normalized_name: 'legacy null order',
              type: 'legacy',
              order: null,
              create_time: now,
              update_time: now
            },
            {
              _id: corruptedId,
              team_id: teamId,
              tmb_id: tmbId,
              name: 'Corrupted',
              normalized_name: 'corrupted',
              type: 'custom',
              order: 1,
              create_time: now,
              update_time: null
            }
          ]
        };
      }
      if (q.sql.startsWith('update `openapi_tags`')) {
        return { rows: [], numAffectedRows: 1n, numChangedRows: 0n };
      }
      return { rows: [] };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const repo = injectRepo(OpenApiTagRepoToken);
    const created = await repo.create({
      data: {
        _id: id.toUpperCase(),
        teamId: teamId.toUpperCase(),
        tmbId: tmbId.toUpperCase(),
        name: 'VIP',
        normalizedName: 'vip',
        createTime: now,
        updateTime: now
      }
    });
    expect(created._id).toBe(id);
    expect(created.teamId).toBe(teamId);
    expect(queries[0]?.sql).toContain('insert into `openapi_tags`');

    await expect(repo.findByIdForMember({ id: corruptedId, teamId, tmbId })).rejects.toBeInstanceOf(
      DbRecordCorruptedError
    );

    const list = await repo.findByMember({ teamId, tmbId });
    expect(list).toHaveLength(1);
    expect(list[0]?.order).toBe(DEFAULT_OPEN_API_TAG_ORDER);
    expect(list[0]?.type).toBe('unknown');

    expect(
      await repo.updateByIdForMember({
        id: id.toUpperCase(),
        teamId,
        tmbId,
        data: { order: 100, updateTime: now }
      })
    ).toEqual({ matchedCount: 1, modifiedCount: 0 });

    await expect(
      repo.create({
        data: { teamId, tmbId, name: 'Dup', normalizedName: 'dup norm' }
      })
    ).rejects.toBeInstanceOf(DbUniqueConflictError);

    // 非法 ID / 空数组短路路径在 line-1 仍必须拒绝跨方言或 log 数据源会话
    const mongoSession = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: undefined
    });
    const logObSession = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'log',
      nativeTx: db
    });
    try {
      await expect(
        repo.findByIdForMember({ id: 'bad', teamId, tmbId, tx: mongoSession.session })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.findByIdsForMember({ teamId, tmbId, tagIds: [], tx: logObSession.session })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.deleteByIdForMember({ id: 'bad', teamId, tmbId, tx: logObSession.session })
      ).rejects.toThrow(DbConfigurationError);
    } finally {
      mongoSession.dispose('aborted');
      logObSession.dispose('aborted');
    }
  });

  it('registers both mongo and oceanbase backends when FASTGPT_TEST_REQUIRED_OCEANBASE=1', () => {
    const backends = createContractBackends({
      mongoCollections: [openApiTagMongoCollection],
      oceanBaseTables: [OpenApiTagTableName],
      oceanBaseDdls: [OPEN_API_TAG_OCEANBASE_DDL],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo', 'oceanbase']);
  });
});

describe('OpenApiTagRepository dual-engine live contract (MongoDB + OceanBase/SeekDB)', () => {
  const backends = createContractBackends({
    mongoCollections: [openApiTagMongoCollection],
    oceanBaseTables: [OpenApiTagTableName],
    oceanBaseDdls: [OPEN_API_TAG_OCEANBASE_DDL]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(OpenApiTagRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      }, 120_000);

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      }, 120_000);

      it('supports full CRUD, normalizes EntityIds and Dates, sorts deterministically, and guards invalid IDs', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const otherTmbId = createEntityId();
        const t1 = new Date('2026-12-01T08:00:00.000Z');
        const t2 = new Date('2026-12-01T09:00:00.000Z');
        const tag1Id = createEntityId(Date.UTC(2026, 11, 1, 8, 0, 0));
        const tag2Id = createEntityId(Date.UTC(2026, 11, 1, 8, 0, 1));
        const tag3Id = createEntityId(Date.UTC(2026, 11, 1, 8, 0, 2));

        const tag2 = await repo.create({
          data: {
            _id: tag2Id.toUpperCase(),
            teamId: teamId.toUpperCase(),
            tmbId: tmbId.toUpperCase(),
            name: 'Alpha',
            normalizedName: 'alpha',
            type: 'custom',
            order: 0,
            createTime: t1,
            updateTime: t1
          }
        });
        const tag3 = await repo.create({
          data: {
            _id: tag3Id,
            teamId,
            tmbId,
            name: 'Beta',
            normalizedName: 'beta',
            type: 'system',
            order: 0,
            createTime: t1,
            updateTime: t1
          }
        });
        const tag1 = await repo.create({
          data: {
            _id: tag1Id,
            teamId,
            tmbId,
            name: 'Pinned',
            normalizedName: 'pinned',
            type: 'custom',
            order: -10,
            createTime: t2,
            updateTime: t2
          }
        });
        const otherMemberTag = await repo.create({
          data: {
            teamId,
            tmbId: otherTmbId,
            name: 'Alpha',
            normalizedName: 'alpha',
            type: 'custom',
            order: 100
          }
        });

        expect(tag2).toEqual({
          _id: tag2Id,
          teamId,
          tmbId,
          name: 'Alpha',
          normalizedName: 'alpha',
          type: 'custom',
          order: 0,
          createTime: t1,
          updateTime: t1
        });

        // 单查 & 成员隔离 & 非法 ID 安全兜底
        expect(
          await repo.findByIdForMember({
            id: tag2Id.toUpperCase(),
            teamId: teamId.toUpperCase(),
            tmbId: tmbId.toUpperCase(),
            useReadReplica: true
          })
        ).toEqual(tag2);
        expect(await repo.findByIdForMember({ id: tag2Id, teamId, tmbId: otherTmbId })).toBeNull();
        expect(await repo.findByIdForMember({ id: 'bad-id', teamId, tmbId })).toBeNull();
        expect(await repo.findByIdForMember({ id: createEntityId(), teamId, tmbId })).toBeNull();

        // 排序：{ order: 1, createTime: 1, _id: 1 }
        expect(await repo.findFirstOrderByMember({ teamId, tmbId, useReadReplica: true })).toEqual({
          _id: tag1Id,
          order: -10
        });
        expect(await repo.findFirstOrderByMember({ teamId: 'bad-team', tmbId })).toBeNull();
        expect(await repo.findByMember({ teamId, tmbId, useReadReplica: true })).toEqual([
          tag1,
          tag2,
          tag3
        ]);
        expect(await repo.findByMember({ teamId, tmbId: 'bad-tmb' })).toEqual([]);

        // existsByNormalizedName（含 excludeId 与非法 excludeId 防护）
        expect(
          await repo.existsByNormalizedName({
            teamId,
            tmbId,
            normalizedName: 'alpha',
            useReadReplica: true
          })
        ).toBe(true);
        expect(
          await repo.existsByNormalizedName({
            teamId,
            tmbId,
            normalizedName: 'alpha',
            excludeId: tag2Id.toUpperCase()
          })
        ).toBe(false);
        expect(
          await repo.existsByNormalizedName({
            teamId,
            tmbId,
            normalizedName: 'alpha',
            excludeId: 'invalid-exclude-id'
          })
        ).toBe(true);
        expect(
          await repo.existsByNormalizedName({
            teamId: 'bad-team',
            tmbId,
            normalizedName: 'alpha'
          })
        ).toBe(false);

        // findByIdsForMember & findExistingIdsForMember（过滤非法 ID、去重、跨成员隔离）
        expect(
          await repo.findByIdsForMember({
            teamId,
            tmbId,
            tagIds: [tag3Id.toUpperCase(), tag1Id, otherMemberTag._id, 'not-an-id'],
            useReadReplica: true
          })
        ).toEqual([tag1, tag3]);
        expect(await repo.findByIdsForMember({ teamId, tmbId, tagIds: ['not-an-id'] })).toEqual([]);
        expect(
          await repo.findByIdsForMember({ teamId: 'bad-team', tmbId, tagIds: [tag1Id] })
        ).toEqual([]);

        const existingIds = await repo.findExistingIdsForMember({
          teamId,
          tmbId,
          tagIds: [
            tag3Id.toUpperCase(),
            tag1Id.toUpperCase(),
            tag2Id,
            tag1Id,
            otherMemberTag._id,
            'invalid'
          ],
          useReadReplica: true
        });
        expect(existingIds).toEqual([tag1Id, tag2Id, tag3Id]);
        expect(await repo.findExistingIdsForMember({ teamId, tmbId, tagIds: ['invalid'] })).toEqual(
          []
        );

        // 更新与删除（含跨成员隔离与非法 ID 防护）
        const updatedAt = new Date('2026-12-01T10:00:00.000Z');
        expect(
          await repo.updateByIdForMember({
            id: tag2Id,
            teamId,
            tmbId,
            data: {
              name: 'Alpha Renamed',
              normalizedName: 'alpha renamed',
              order: 5,
              updateTime: updatedAt
            }
          })
        ).toEqual({ matchedCount: 1, modifiedCount: 1 });
        expect(await repo.findByIdForMember({ id: tag2Id, teamId, tmbId })).toMatchObject({
          name: 'Alpha Renamed',
          normalizedName: 'alpha renamed',
          order: 5,
          updateTime: updatedAt
        });
        expect(
          await repo.updateByIdForMember({
            id: tag2Id,
            teamId,
            tmbId: otherTmbId,
            data: { order: 99 }
          })
        ).toEqual({ matchedCount: 0, modifiedCount: 0 });
        expect(
          await repo.updateByIdForMember({
            id: 'bad-id',
            teamId,
            tmbId,
            data: { order: 99 }
          })
        ).toEqual({ matchedCount: 0, modifiedCount: 0 });

        expect(await repo.deleteByIdForMember({ id: tag2Id, teamId, tmbId: otherTmbId })).toBe(0);
        expect(await repo.deleteByIdForMember({ id: 'bad-id', teamId, tmbId })).toBe(0);
        expect(await repo.deleteByIdForMember({ id: tag2Id, teamId, tmbId })).toBe(1);
        expect(await repo.findByIdForMember({ id: tag2Id, teamId, tmbId })).toBeNull();
      });

      it('normalizes legacy null or missing order to DEFAULT_OPEN_API_TAG_ORDER across reads and unified sorting', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const t1 = new Date('2026-12-01T06:00:00.000Z');
        const t2 = new Date('2026-12-01T07:00:00.000Z');
        const t3 = new Date('2026-12-01T08:00:00.000Z');
        const t4 = new Date('2026-12-01T09:00:00.000Z');

        const normal100EarlierId = createEntityId();
        const nullOrderId = createEntityId();
        const omittedOrderId = createEntityId();
        const normal10Id = createEntityId();
        const normal200Id = createEntityId();

        const insertTagRawRow = async (params: {
          id: string;
          tmb: string;
          name: string;
          normalizedName: string;
          type: string;
          order?: number | null;
          createTime: Date | null;
          updateTime: Date | null;
        }) => {
          if (ctx.dialect === 'mongo') {
            await ctx.insertRawRow({
              table: OpenApiTagCollectionName,
              row: {
                _id: new Types.ObjectId(params.id),
                teamId: new Types.ObjectId(teamId),
                tmbId: new Types.ObjectId(params.tmb),
                name: params.name,
                normalizedName: params.normalizedName,
                type: params.type,
                ...(params.order !== undefined ? { order: params.order } : {}),
                createTime: params.createTime,
                updateTime: params.updateTime
              }
            });
            return;
          }
          await ctx.insertRawRow({
            table: OpenApiTagTableName,
            row: {
              _id: params.id,
              team_id: teamId,
              tmb_id: params.tmb,
              name: params.name,
              normalized_name: params.normalizedName,
              type: params.type,
              ...(params.order !== undefined ? { order: params.order } : {}),
              create_time: params.createTime,
              update_time: params.updateTime
            }
          });
        };

        await insertTagRawRow({
          id: nullOrderId,
          tmb: tmbId,
          name: 'Legacy Null Order',
          normalizedName: 'legacy null order',
          type: 'system',
          order: null,
          createTime: t2,
          updateTime: t2
        });
        await insertTagRawRow({
          id: omittedOrderId,
          tmb: tmbId,
          name: 'Legacy Omitted Order',
          normalizedName: 'legacy omitted order',
          type: 'custom',
          createTime: t3,
          updateTime: t3
        });
        await insertTagRawRow({
          id: normal10Id,
          tmb: tmbId,
          name: 'Ordered 10',
          normalizedName: 'ordered 10',
          type: 'custom',
          order: 10,
          createTime: t4,
          updateTime: t4
        });
        await insertTagRawRow({
          id: normal100EarlierId,
          tmb: tmbId,
          name: 'Ordered 100 Earlier',
          normalizedName: 'ordered 100 earlier',
          type: 'custom',
          order: 100,
          createTime: t1,
          updateTime: t1
        });
        await insertTagRawRow({
          id: normal200Id,
          tmb: tmbId,
          name: 'Ordered 200',
          normalizedName: 'ordered 200',
          type: 'custom',
          order: 200,
          createTime: t1,
          updateTime: t1
        });

        expect((await repo.findByIdForMember({ id: nullOrderId, teamId, tmbId }))?.order).toBe(
          DEFAULT_OPEN_API_TAG_ORDER
        );
        expect((await repo.findByIdForMember({ id: omittedOrderId, teamId, tmbId }))?.order).toBe(
          DEFAULT_OPEN_API_TAG_ORDER
        );

        // 混合 null/缺失与显式数值时，findFirstOrderByMember、findByMember 与 findByIdsForMember 口径一致
        expect(await repo.findFirstOrderByMember({ teamId, tmbId })).toEqual({
          _id: normal10Id,
          order: 10
        });
        const memberRows = await repo.findByMember({ teamId, tmbId });
        expect(memberRows.map((row) => ({ _id: row._id, order: row.order }))).toEqual([
          { _id: normal10Id, order: 10 },
          { _id: normal100EarlierId, order: 100 },
          { _id: nullOrderId, order: DEFAULT_OPEN_API_TAG_ORDER },
          { _id: omittedOrderId, order: DEFAULT_OPEN_API_TAG_ORDER },
          { _id: normal200Id, order: 200 }
        ]);
        expect(
          (
            await repo.findByIdsForMember({
              teamId,
              tmbId,
              tagIds: [normal200Id, omittedOrderId, nullOrderId, normal10Id]
            })
          ).map((row) => row._id)
        ).toEqual([normal10Id, nullOrderId, omittedOrderId, normal200Id]);

        // 仅含 null 与大于默认权重 100 的记录时，首条与列表首位均归一为 DEFAULT_OPEN_API_TAG_ORDER(100)
        const tmb2Id = createEntityId();
        const nullOnlyId = createEntityId();
        const order200Id = createEntityId();
        await insertTagRawRow({
          id: nullOnlyId,
          tmb: tmb2Id,
          name: 'Null Only',
          normalizedName: 'null only',
          type: 'system',
          order: null,
          createTime: t2,
          updateTime: t2
        });
        await insertTagRawRow({
          id: order200Id,
          tmb: tmb2Id,
          name: 'After Default',
          normalizedName: 'after default',
          type: 'custom',
          order: 200,
          createTime: t1,
          updateTime: t1
        });
        expect(await repo.findFirstOrderByMember({ teamId, tmbId: tmb2Id })).toEqual({
          _id: nullOnlyId,
          order: DEFAULT_OPEN_API_TAG_ORDER
        });
        expect((await repo.findByMember({ teamId, tmbId: tmb2Id })).map((row) => row._id)).toEqual([
          nullOnlyId,
          order200Id
        ]);
      });

      it('wraps duplicate (teamId, tmbId, normalizedName) on create & update into DbUniqueConflictError without reusing aborted tx', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();

        const first = await repo.create({
          data: {
            teamId,
            tmbId,
            name: 'Prod',
            normalizedName: 'prod',
            order: 10
          }
        });
        const second = await repo.create({
          data: {
            teamId,
            tmbId,
            name: 'Dev',
            normalizedName: 'dev',
            order: 20
          }
        });

        // 1. 非事务创建重复 normalizedName -> DbUniqueConflictError
        let createCaught: unknown;
        try {
          await repo.create({
            data: {
              teamId,
              tmbId,
              name: 'PROD',
              normalizedName: 'prod'
            }
          });
        } catch (error) {
          createCaught = error;
        }
        expect(createCaught).toBeInstanceOf(DbUniqueConflictError);
        if (createCaught instanceof DbUniqueConflictError) {
          expect(createCaught.code).toBe('DB_UNIQUE_CONFLICT');
          expect(createCaught.table).toBe(
            ctx.dialect === 'mongo' ? OpenApiTagCollectionName : OpenApiTagTableName
          );
        }

        // 1b. 主键 _id 重复冲突 -> DbUniqueConflictError
        await expect(
          repo.create({
            data: {
              _id: first._id,
              teamId,
              tmbId,
              name: 'Dup Id',
              normalizedName: 'dup id'
            }
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        // 2. 非事务重命名撞上其他标签的 normalizedName -> DbUniqueConflictError
        let updateCaught: unknown;
        try {
          await repo.updateByIdForMember({
            id: second._id,
            teamId,
            tmbId,
            data: {
              name: 'PROD',
              normalizedName: 'prod'
            }
          });
        } catch (error) {
          updateCaught = error;
        }
        expect(updateCaught).toBeInstanceOf(DbUniqueConflictError);
        expect((await repo.findByIdForMember({ id: second._id, teamId, tmbId }))?.name).toBe('Dev');

        // 3. 活跃事务内撞唯一索引：直接抛 DbUniqueConflictError 并中止事务，不在仓储内复用已中止 tx
        await expect(
          runInTransaction(async (tx) => {
            await repo.create({
              data: {
                teamId,
                tmbId,
                name: 'Temp In Tx',
                normalizedName: 'temp in tx'
              },
              tx
            });
            await repo.create({
              data: {
                teamId,
                tmbId,
                name: 'PROD',
                normalizedName: 'prod'
              },
              tx
            });
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        expect(
          await repo.existsByNormalizedName({
            teamId,
            tmbId,
            normalizedName: 'temp in tx'
          })
        ).toBe(false);

        await expect(
          runInTransaction(async (tx) => {
            await repo.updateByIdForMember({
              id: second._id,
              teamId,
              tmbId,
              data: {
                name: 'PROD',
                normalizedName: 'prod'
              },
              tx
            });
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);
        expect((await repo.findByIdForMember({ id: first._id, teamId, tmbId }))?.name).toBe('Prod');
      });

      it('degrades unknown persisted type to unknown while failing fast or skipping structurally corrupted rows', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const valid = await repo.create({
          data: {
            teamId,
            tmbId,
            name: 'Valid Tag',
            normalizedName: 'valid tag',
            order: 10
          }
        });

        const unknownTypeId = createEntityId();
        const badDateId = createEntityId();
        const badOrderId = createEntityId();
        const unknownTypeTime = new Date('2026-12-01T08:00:00.000Z');

        if (ctx.dialect === 'mongo') {
          await ctx.insertRawRow({
            table: OpenApiTagCollectionName,
            row: {
              _id: new Types.ObjectId(unknownTypeId),
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(tmbId),
              name: 'Legacy Type',
              normalizedName: 'legacy type',
              type: 'legacy-unknown-type',
              order: 1,
              createTime: unknownTypeTime,
              updateTime: unknownTypeTime
            }
          });
          await ctx.insertRawRow({
            table: OpenApiTagCollectionName,
            row: {
              _id: new Types.ObjectId(badDateId),
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(tmbId),
              name: 'Bad Date',
              normalizedName: 'bad date',
              type: 'custom',
              order: 2,
              createTime: '2026-12-01T00:00:00.000Z',
              updateTime: null
            }
          });
          await ctx.insertRawRow({
            table: OpenApiTagCollectionName,
            row: {
              _id: new Types.ObjectId(badOrderId),
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(tmbId),
              name: 'Bad Order',
              normalizedName: 'bad order',
              type: 'custom',
              order: 'not-a-number',
              createTime: new Date(),
              updateTime: new Date()
            }
          });
        } else {
          await ctx.insertRawRow({
            table: OpenApiTagTableName,
            row: {
              _id: unknownTypeId,
              team_id: teamId,
              tmb_id: tmbId,
              name: 'Legacy Type',
              normalized_name: 'legacy type',
              type: 'legacy-unknown-type',
              order: 1,
              create_time: unknownTypeTime,
              update_time: unknownTypeTime
            }
          });
          await ctx.insertRawRow({
            table: OpenApiTagTableName,
            row: {
              _id: badDateId,
              team_id: teamId,
              tmb_id: tmbId,
              name: 'Bad Date',
              normalized_name: 'bad date',
              type: 'custom',
              order: 2,
              create_time: null,
              update_time: null
            }
          });
          await ctx.insertRawRow({
            table: OpenApiTagTableName,
            row: {
              _id: badOrderId,
              team_id: teamId,
              tmb_id: tmbId,
              name: 'Corrupted Update Time',
              normalized_name: 'corrupted update time',
              type: 'custom',
              order: 3,
              create_time: unknownTypeTime,
              update_time: null
            }
          });
        }

        const expectedUnknownTag = {
          _id: unknownTypeId,
          teamId,
          tmbId,
          name: 'Legacy Type',
          normalizedName: 'legacy type',
          type: 'unknown' as const,
          order: 1,
          createTime: unknownTypeTime,
          updateTime: unknownTypeTime
        };
        expect(await repo.findByIdForMember({ id: unknownTypeId, teamId, tmbId })).toEqual(
          expectedUnknownTag
        );

        for (const badId of [badDateId, badOrderId]) {
          await expect(repo.findByIdForMember({ id: badId, teamId, tmbId })).rejects.toBeInstanceOf(
            DbRecordCorruptedError
          );
        }

        expect(await repo.findByMember({ teamId, tmbId })).toEqual([expectedUnknownTag, valid]);
        expect(
          await repo.findByIdsForMember({
            teamId,
            tmbId,
            tagIds: [valid._id, unknownTypeId, badDateId, badOrderId]
          })
        ).toEqual([expectedUnknownTag, valid]);
      });

      it('commits with afterCommit hooks, preserves read-your-writes, and rolls back on error', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const events: string[] = [];

        const committed = await runInTransaction(async (tx) => {
          const created = await repo.create({
            data: {
              teamId,
              tmbId,
              name: 'Tx Commit',
              normalizedName: 'tx commit',
              order: 10
            },
            tx
          });

          // 活跃事务内开启 useReadReplica 仍须读到未提交己写（含 aggregate 排序路径）
          const inTxRead = await repo.findByIdForMember({
            id: created._id,
            teamId,
            tmbId,
            tx,
            useReadReplica: true
          });
          expect(inTxRead?._id).toBe(created._id);
          expect(
            await repo.findFirstOrderByMember({ teamId, tmbId, tx, useReadReplica: true })
          ).toEqual({
            _id: created._id,
            order: 10
          });
          expect(
            (await repo.findByMember({ teamId, tmbId, tx, useReadReplica: true })).map(
              (row) => row._id
            )
          ).toEqual([created._id]);
          expect(
            (
              await repo.findByIdsForMember({
                teamId,
                tmbId,
                tagIds: [created._id],
                tx,
                useReadReplica: true
              })
            ).map((row) => row._id)
          ).toEqual([created._id]);

          await repo.updateByIdForMember({
            id: created._id,
            teamId,
            tmbId,
            data: { order: 20 },
            tx
          });

          tx.afterCommit(() => {
            events.push(`first:${created._id}`);
          });
          tx.afterCommit(() => {
            events.push(`second:${teamId}`);
          });
          return created;
        });

        expect(events).toEqual([`first:${committed._id}`, `second:${teamId}`]);
        expect((await repo.findByIdForMember({ id: committed._id, teamId, tmbId }))?.order).toBe(
          20
        );

        const abortedHook = vi.fn();
        await expect(
          runInTransaction(async (tx) => {
            await repo.create({
              data: {
                teamId,
                tmbId,
                name: 'Tx Rollback',
                normalizedName: 'tx rollback'
              },
              tx
            });
            tx.afterCommit(abortedHook);
            throw new Error('simulated rollback');
          })
        ).rejects.toThrow('simulated rollback');

        expect(abortedHook).not.toHaveBeenCalled();
        expect(
          await repo.existsByNormalizedName({
            teamId,
            tmbId,
            normalizedName: 'tx rollback'
          })
        ).toBe(false);
      });

      it('globally re-sorts 501 cross-chunk findByIdsForMember/findExistingIdsForMember results and verifies OceanBase EXPLAIN plans', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const total = DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE + 1;
        const t0 = new Date('2026-12-01T00:00:00.000Z');

        // 批量构造前 500 条跨越单片上限的数据，再通过 repo.create 写入第 501 条(order=-999) 验证全局重排与契约写路径
        const batchCount = total - 1;
        const batchIds = Array.from({ length: batchCount }, () => createEntityId());
        if (ctx.dialect === 'mongo') {
          const model = getDbRuntime('mongo').bindMongoModel<
            OpenApiTagMongoDoc,
            Model<OpenApiTagMongoDoc>
          >(openApiTagMongoCollection);
          await model.insertMany(
            batchIds.map((id, i) => ({
              _id: new Types.ObjectId(id),
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(tmbId),
              name: `Tag-${i}`,
              normalizedName: `tag-${i}`,
              type: OPEN_API_TAG_TYPES[0],
              order: 100 + i,
              createTime: t0,
              updateTime: t0
            }))
          );
        } else {
          const obDb = getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
            datasource: 'main'
          }) as Kysely<OpenApiTagDatabase>;
          await obDb
            .insertInto(OpenApiTagTableName)
            .values(
              batchIds.map((id, i) => ({
                _id: id,
                team_id: teamId,
                tmb_id: tmbId,
                name: `Tag-${i}`,
                normalized_name: `tag-${i}`,
                type: OPEN_API_TAG_TYPES[0],
                order: 100 + i,
                create_time: t0,
                update_time: t0
              }))
            )
            .execute();
        }

        const lastRow = await repo.create({
          data: {
            teamId,
            tmbId,
            name: `Tag-${total - 1}`,
            normalizedName: `tag-${total - 1}`,
            order: -999,
            createTime: t0,
            updateTime: t0
          }
        });
        const createdIds = [...batchIds, lastRow._id];

        const chunk2LowestOrderId = createdIds[total - 1]!;
        const byIds = await repo.findByIdsForMember({
          teamId,
          tmbId,
          tagIds: createdIds
        });
        expect(byIds).toHaveLength(total);
        expect(byIds[0]?._id).toBe(chunk2LowestOrderId);
        expect(byIds[0]?.order).toBe(-999);
        expect(byIds[1]?.order).toBe(100);
        expect(byIds[total - 1]?.order).toBe(100 + total - 2);

        const existingIds = await repo.findExistingIdsForMember({
          teamId,
          tmbId,
          tagIds: [...createdIds].reverse()
        });
        expect(existingIds).toEqual([...createdIds].sort());

        if (ctx.dialect === 'oceanbase') {
          const obDb = getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
            datasource: 'main'
          }) as Kysely<OpenApiTagDatabase>;
          const explainTeamId = createEntityId();
          const explainTmbId = createEntityId();
          await repo.create({
            data: {
              teamId: explainTeamId,
              tmbId: explainTmbId,
              name: 'Explain Tag',
              normalizedName: 'explain tag',
              order: 1,
              createTime: t0,
              updateTime: t0
            }
          });
          const memberOrderExplain = await sql
            .raw<Record<string, unknown>>(
              `EXPLAIN SELECT _id, team_id, tmb_id, name, normalized_name, type, \`order\`, create_time, update_time
               FROM openapi_tags
               WHERE team_id = '${explainTeamId}' AND tmb_id = '${explainTmbId}'
               ORDER BY sort_order ASC, create_time ASC, _id ASC`
            )
            .execute(obDb);
          const memberPlanText = JSON.stringify(memberOrderExplain.rows);
          expect(memberPlanText).toContain('fg_oat_member_order');
          expect(memberPlanText).not.toContain('TABLE FULL SCAN');

          const existsExplain = await sql
            .raw<Record<string, unknown>>(
              `EXPLAIN SELECT _id FROM openapi_tags
               WHERE team_id = '${explainTeamId}' AND tmb_id = '${explainTmbId}' AND normalized_name = 'explain tag'
               LIMIT 1`
            )
            .execute(obDb);
          const existsPlanText = JSON.stringify(existsExplain.rows);
          expect(existsPlanText).toContain('fg_oat_member_norm');
          expect(existsPlanText).not.toContain('TABLE FULL SCAN');
        }
      }, 60_000);
    });
  }
});

describe('OpenApiTagRepository MongoDB upgrade index sync, query plans & bridged ClientSession', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('syncs additively against pre-existing legacy openapi_tags indexes with zero drift and verifies IXSCAN query plans', async () => {
    const harness = await createMongoTestHarness({ collections: [] });
    try {
      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) {
        return;
      }

      // 1. 模拟旧版 openapi_tags 存量库：先按旧索引定义建表建索引并写入存量数据（含 type=system 与 order=null）
      const collection = db.collection(OpenApiTagCollectionName);
      await collection.createIndex({ teamId: 1, tmbId: 1, normalizedName: 1 }, { unique: true });
      await collection.createIndex({ teamId: 1, tmbId: 1, type: 1, order: 1 });

      const teamId = createEntityId();
      const tmbId = createEntityId();
      const legacySystemId = createEntityId();
      const legacyTime = new Date('2025-10-01T00:00:00.000Z');
      await collection.insertOne({
        _id: new Types.ObjectId(legacySystemId),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        name: 'Legacy System Tag',
        normalizedName: 'legacy system tag',
        type: 'system',
        order: null,
        createTime: legacyTime,
        updateTime: legacyTime
      });

      // 2. 用新版 DAL 声明执行只增同步与巡检：零错误、零漂移、零重建、未新增重复索引
      const syncReport = await syncMongoCollectionIndexes({
        client: harness.client,
        collections: [openApiTagMongoCollection]
      });
      expect(syncReport.errors).toEqual([]);
      expect(syncReport.optionDriftWarnings).toEqual([]);
      expect(syncReport.created).toEqual([]);
      expect(syncReport.skippedExisting).toHaveLength(2);

      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [openApiTagMongoCollection]
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);

      const liveIndexes = await collection.indexes();
      const indexByName = new Map(liveIndexes.map((idx) => [idx.name, idx]));
      expect(indexByName.get('teamId_1_tmbId_1_normalizedName_1')?.key).toEqual({
        teamId: 1,
        tmbId: 1,
        normalizedName: 1
      });
      expect(indexByName.get('teamId_1_tmbId_1_normalizedName_1')?.unique).toBe(true);
      expect(indexByName.get('teamId_1_tmbId_1_type_1_order_1')?.key).toEqual({
        teamId: 1,
        tmbId: 1,
        type: 1,
        order: 1
      });

      const repo = injectRepo(OpenApiTagRepoToken);
      const loadedLegacy = await repo.findByIdForMember({ id: legacySystemId, teamId, tmbId });
      expect(loadedLegacy).toEqual({
        _id: legacySystemId,
        teamId,
        tmbId,
        name: 'Legacy System Tag',
        normalizedName: 'legacy system tag',
        type: 'system',
        order: DEFAULT_OPEN_API_TAG_ORDER,
        createTime: legacyTime,
        updateTime: legacyTime
      });

      // 3. 写入多成员样本并用 explain 验证真实查询索引命中
      const sampleDocs = Array.from({ length: 120 }, (_, index) => ({
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(index % 4 === 0 ? teamId : createEntityId()),
        tmbId: new Types.ObjectId(index % 4 === 0 ? tmbId : createEntityId()),
        name: `Sample-${index}`,
        normalizedName: `sample-${index}`,
        type: 'custom',
        order: index,
        createTime: legacyTime,
        updateTime: legacyTime
      }));
      await collection.insertMany(sampleDocs);

      // 3a. existsByNormalizedName 命中唯一索引 teamId_1_tmbId_1_normalizedName_1，零 SORT / 零 COLLSCAN
      const model = harness.getModel(openApiTagMongoCollection);
      const findOneSpy = vi.spyOn(model, 'findOne');
      let capturedExistsQuery: ReturnType<typeof model.findOne> | undefined;
      try {
        await repo.existsByNormalizedName({
          teamId,
          tmbId,
          normalizedName: 'legacy system tag'
        });
        const firstResult = findOneSpy.mock.results[0];
        if (firstResult?.type === 'return') {
          capturedExistsQuery = firstResult.value;
        }
      } finally {
        findOneSpy.mockRestore();
      }
      expect(capturedExistsQuery).toBeDefined();
      expect(capturedExistsQuery!.projection()).toEqual({ _id: 1 });
      const existsExplain = MongoExplainStatsSchema.parse(
        await capturedExistsQuery!.clone().explain('executionStats')
      );
      const existsStages = collectMongoWinningPlanStages(existsExplain);
      expect(existsStages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
      expect(existsStages.some((stage) => stage.stage === 'SORT')).toBe(false);
      expect(
        existsStages.some((stage) =>
          isMongoIndexScanStage(stage, 'teamId_1_tmbId_1_normalizedName_1')
        )
      ).toBe(true);
      expect(existsExplain.executionStats.nReturned).toBe(1);
      expect(existsExplain.executionStats.totalKeysExamined).toBeLessThanOrEqual(1);
      expect(existsExplain.executionStats.totalDocsExamined).toBeLessThanOrEqual(1);

      // 3b. findByMember 与 findFirstOrderByMember 命中 teamId + tmbId 前缀索引（零 COLLSCAN），且统一使用 $ifNull 排序与投影
      const captureAggregate = async (action: () => Promise<unknown>) => {
        const aggSpy = vi.spyOn(model, 'aggregate');
        let captured: ReturnType<typeof model.aggregate> | undefined;
        try {
          await action();
          const firstResult = aggSpy.mock.results[0];
          if (firstResult?.type === 'return') {
            captured = firstResult.value;
          }
        } finally {
          aggSpy.mockRestore();
        }
        expect(captured).toBeDefined();
        return { aggregate: captured! };
      };

      const assertAggregateCursorUsesMemberIndex = async (
        agg: ReturnType<typeof model.aggregate>
      ) => {
        const rawExplain: unknown = await agg.explain('executionStats');
        const firstStage: unknown =
          typeof rawExplain === 'object' &&
          rawExplain !== null &&
          'stages' in rawExplain &&
          Array.isArray(rawExplain.stages)
            ? rawExplain.stages[0]
            : undefined;
        const cursorExplain: unknown =
          typeof firstStage === 'object' && firstStage !== null && '$cursor' in firstStage
            ? firstStage.$cursor
            : rawExplain;
        const parsedExplain = MongoExplainStatsSchema.parse(cursorExplain);
        const stages = collectMongoWinningPlanStages(parsedExplain);
        expect(stages.some((stage) => stage.stage === 'COLLSCAN')).toBe(false);
        expect(
          stages.some(
            (stage) =>
              isMongoIndexScanStage(stage, 'teamId_1_tmbId_1_normalizedName_1') ||
              isMongoIndexScanStage(stage, 'teamId_1_tmbId_1_type_1_order_1')
          )
        ).toBe(true);
      };

      const { aggregate: memberAgg } = await captureAggregate(() =>
        repo.findByMember({ teamId, tmbId })
      );
      expect(memberAgg.pipeline()).toEqual([
        {
          $match: {
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(tmbId)
          }
        },
        {
          $project: {
            _id: 1,
            teamId: 1,
            tmbId: 1,
            name: 1,
            normalizedName: 1,
            type: 1,
            order: { $ifNull: ['$order', DEFAULT_OPEN_API_TAG_ORDER] },
            createTime: 1,
            updateTime: 1
          }
        },
        { $sort: { order: 1, createTime: 1, _id: 1 } }
      ]);
      await assertAggregateCursorUsesMemberIndex(memberAgg);

      const { aggregate: firstOrderAgg } = await captureAggregate(() =>
        repo.findFirstOrderByMember({ teamId, tmbId })
      );
      expect(firstOrderAgg.pipeline()).toEqual([
        {
          $match: {
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(tmbId)
          }
        },
        {
          $project: {
            _id: 1,
            order: { $ifNull: ['$order', DEFAULT_OPEN_API_TAG_ORDER] },
            createTime: 1
          }
        },
        { $sort: { order: 1, createTime: 1, _id: 1 } },
        { $limit: 1 },
        { $project: { _id: 1, order: 1 } }
      ]);
      await assertAggregateCursorUsesMemberIndex(firstOrderAgg);

      // 4. 普通非事务 ClientSession 与事务内 ClientSession 经 createManagedDbSession 透传
      const ordinarySession = await harness.client.startSession();
      try {
        expect(ordinarySession.inTransaction()).toBe(false);
        const ordinaryTx = createManagedDbSession({
          dialect: 'mongo',
          datasource: 'main',
          nativeTx: ordinarySession
        }).session;
        const ordinaryCreated = await repo.create({
          data: {
            teamId,
            tmbId,
            name: 'Ordinary Session Tag',
            normalizedName: 'ordinary session tag'
          },
          tx: ordinaryTx
        });
        expect(
          await repo.findByIdForMember({
            id: ordinaryCreated._id,
            teamId,
            tmbId,
            tx: ordinaryTx
          })
        ).toEqual(ordinaryCreated);

        // 核对原始 Mongo BSON 字段类型：ObjectId / Date / 无 Mongoose __v
        const rawCreatedDoc = await collection.findOne({
          _id: new Types.ObjectId(ordinaryCreated._id)
        });
        expect(rawCreatedDoc).toMatchObject({
          _id: expect.any(Types.ObjectId),
          teamId: expect.any(Types.ObjectId),
          tmbId: expect.any(Types.ObjectId),
          name: 'Ordinary Session Tag',
          normalizedName: 'ordinary session tag',
          type: 'custom'
        });
        expect(rawCreatedDoc?.createTime).toBeInstanceOf(Date);
        expect(rawCreatedDoc?.updateTime).toBeInstanceOf(Date);
        expect(rawCreatedDoc).not.toHaveProperty('__v');
      } finally {
        await ordinarySession.endSession();
      }

      const activeClientSession = await harness.client.startSession();
      try {
        let bridgedId = '';
        await activeClientSession.withTransaction(async () => {
          const bridgedTx = createManagedDbSession({
            dialect: 'mongo',
            datasource: 'main',
            nativeTx: activeClientSession
          }).session;
          const row = await repo.create({
            data: {
              teamId,
              tmbId,
              name: 'Bridged Session Tag',
              normalizedName: 'bridged session tag'
            },
            tx: bridgedTx
          });
          bridgedId = row._id;
        });
        expect(await repo.findByIdForMember({ id: bridgedId, teamId, tmbId })).not.toBeNull();
      } finally {
        await activeClientSession.endSession();
      }
    } finally {
      await harness.close();
    }
  });
});
