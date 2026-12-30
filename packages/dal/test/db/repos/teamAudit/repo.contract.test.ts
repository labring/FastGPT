import { sql } from 'kysely';
import { Mongoose, Schema, Types, type Model } from 'mongoose';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
  vi
} from 'vitest';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  AdminAuditEventEnum,
  AuditEventEnum,
  SYSTEM_ADMIN_AUDIT_TEAM_ID,
  TeamAuditEventList
} from '@fastgpt/global/support/user/audit/constants';
import {
  AuditResourceTypeEnum,
  buildAppAuditResource,
  buildCollectionAuditResource,
  type AuditListResourceType,
  type TeamAuditScope,
  type TeamAuditScopeRead
} from '@fastgpt/global/support/user/audit/type';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import {
  DEFAULT_OCEANBASE_MAX_BIND_PARAMS,
  getOceanBaseExecutor
} from '@fastgpt/dal/db/oceanbase/base';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  createOceanBaseExplainCapture,
  createOceanBaseTestHarness,
  getMongoServerTime,
  inspectMongoExplainResult,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { TeamAuditRepoToken } from '@fastgpt/dal/db/repos/teamAudit/repo';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  AdminAuditLogReadSchema,
  CreateTeamAuditWriteSchema,
  MAX_TEAM_AUDIT_IDS_BATCH_LIMIT,
  type TeamAuditArchiveCursor,
  type TeamAuditArchiveDTO,
  type TeamAuditDTO
} from '@fastgpt/dal/db/repos/teamAudit/repo.type';
import {
  TEAM_AUDIT_OCEANBASE_DDL,
  TeamAuditTableName,
  type TeamAuditsDatabase
} from '../../../../db/repos/teamAudit/oceanbase/table';
import { getDbServerNow as getSharedDbServerNow } from '../contractHelpers';
import {
  TeamAuditCollectionName,
  teamAuditMongoCollection,
  type TeamAuditMongoDoc
} from '../../../../db/repos/teamAudit/mongo/schema';

const buildLegacyTeamAuditSchema = () => {
  const schema = new Schema({
    tmbId: {
      type: Schema.Types.ObjectId,
      ref: 'team_members',
      required: function (this: { scope?: 'member' | 'system' }) {
        return this.scope !== 'system';
      }
    },
    scope: {
      type: String,
      enum: ['member', 'system']
    },
    teamId: {
      type: Schema.Types.ObjectId,
      ref: 'teams',
      required: true
    },
    timestamp: {
      type: Date,
      default: () => new Date()
    },
    event: {
      type: String,
      enum: [...TeamAuditEventList, ...Object.values(AdminAuditEventEnum)],
      required: true
    },
    resources: {
      type: [
        new Schema(
          {
            type: {
              type: String,
              enum: Object.values(AuditResourceTypeEnum),
              required: true
            },
            id: String,
            name: String,
            avatar: String,
            datasetId: Schema.Types.ObjectId,
            parentId: Schema.Types.ObjectId,
            collectionType: { type: String, enum: Object.values(DatasetCollectionTypeEnum) },
            deleted: Boolean
          },
          { _id: false, strict: 'throw' }
        )
      ],
      default: undefined
    },
    metadata: {
      type: Object,
      default: {}
    }
  });
  return schema;
};

const assertTeamScopedDeletePlan = (plan: string, sqlText: string): void => {
  expect(plan, `full scan in team delete: ${sqlText}`).not.toMatch(/TABLE FULL SCAN/i);
  expect(plan, `expected team-prefixed index in team delete: ${sqlText}`).toMatch(
    /fg_op_log_team_ts_id|fg_op_log_team_tmb_evt/
  );
  expect(plan, `expected exact team_id range predicate in team delete: ${sqlText}`).toMatch(
    /range_cond\(\[operationlogs\.team_id = /
  );
};

describe('TeamAuditRepository Phase 1B dialect, schema purity & contract backend guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('preserves frozen physical collection name operationlogs, log datasource, schema options, and 4 legacy indexes', () => {
    expect(TeamAuditCollectionName).toBe('operationlogs');
    expect(teamAuditMongoCollection.datasource).toBe('log');
    expect(teamAuditMongoCollection.schema.get('minimize')).toBe(true);
    expect(teamAuditMongoCollection.schema.get('timestamps')).toBe(false);
    expect(teamAuditMongoCollection.schema.get('versionKey')).toBe(false);
    expect(
      teamAuditMongoCollection.indexes.map(({ key, options }) => ({
        key,
        name: options?.name
      }))
    ).toEqual([
      { key: { teamId: 1, timestamp: -1, _id: -1 }, name: undefined },
      { key: { teamId: 1, tmbId: 1, event: 1 }, name: undefined },
      { key: { event: 1, _id: -1 }, name: undefined },
      { key: { timestamp: 1, teamId: 1 }, name: undefined }
    ]);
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

    const repo = injectRepo(TeamAuditRepoToken);
    const teamId = createEntityId();
    const tmbId = createEntityId();

    const created = await repo.create({
      data: { teamId, tmbId, event: AuditEventEnum.LOGIN }
    });
    expect(created.teamId).toBe(teamId);
    expect(queries.some((query) => query.sql.includes('`operationlogs`'))).toBe(true);

    const requestedAt = new Date('2026-01-02T03:04:05.123Z');
    const scheduledCancelAt = new Date('2026-01-17T03:04:05.456Z');
    const cancellationFromCreate = await repo.create({
      data: {
        teamId,
        tmbId,
        event: AuditEventEnum.ACCOUNT_CANCELLATION_SUBMIT,
        metadata: {
          userId: createEntityId(),
          operatorUserId: createEntityId(),
          operatorType: 'self',
          requestSource: 'self',
          verificationMethod: 'email',
          affectedTeamIds: [teamId],
          requestedAt,
          scheduledCancelAt,
          rawIsoString: '2026-01-02T03:04:05.123Z'
        }
      }
    });
    expect(cancellationFromCreate.metadata.requestedAt).toBeInstanceOf(Date);
    expect((cancellationFromCreate.metadata.requestedAt as Date).getTime()).toBe(
      requestedAt.getTime()
    );
    expect(cancellationFromCreate.metadata.scheduledCancelAt).toBeInstanceOf(Date);
    expect((cancellationFromCreate.metadata.scheduledCancelAt as Date).getTime()).toBe(
      scheduledCancelAt.getTime()
    );
    expect(cancellationFromCreate.metadata.rawIsoString).toBe('2026-01-02T03:04:05.123Z');

    const foreignMongoSession = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'log',
      nativeTx: { engine: 'mongo-mock' }
    }).session;
    await expect(repo.insertMany({ items: [], tx: foreignMongoSession })).rejects.toThrow(
      /dialect mismatch/i
    );
    await expect(
      repo.findDistinctTeamIdsAtOrBefore({ cutoffDate: new Date(), tx: foreignMongoSession })
    ).rejects.toThrow(/dialect mismatch/i);
  });

  it('registers both mongo and oceanbase backends when OceanBase DDL config is supplied', () => {
    const backends = createContractBackends({
      mongoCollections: [teamAuditMongoCollection],
      oceanBaseTables: [TeamAuditTableName],
      oceanBaseDdls: [TEAM_AUDIT_OCEANBASE_DDL],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo', 'oceanbase']);
  });

  it('keeps compiled SQL bind parameters <= DEFAULT_OCEANBASE_MAX_BIND_PARAMS across offset=500 cursor continuation', async () => {
    let callCount = 0;
    const { db, queries } = createMockOceanBaseKysely(async (compiled) => {
      if (compiled.sql.includes('COUNT(*)')) {
        return { rows: [{ total: '1200' }] };
      }
      if (compiled.sql.includes('select `_id`, `timestamp` from `operationlogs`')) {
        callCount += 1;
        // 首次分片返回 500 条（等于 batchSize），触发后续携带 3 个游标参数 + LIMIT 的续页 SQL。
        if (callCount === 1) {
          const baseMs = Date.parse('2026-10-01T12:00:00.000Z');
          return {
            rows: Array.from({ length: 500 }, (_, idx) => ({
              _id: `6724b000000000000000${String(1000 - idx).padStart(4, '0')}`,
              timestamp: new Date(baseMs - idx * 1_000)
            }))
          };
        }
        return { rows: [] };
      }
      return { rows: [] };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const repo = injectRepo(TeamAuditRepoToken);
    const invokeTeamPage = (params: Record<string, unknown>): Promise<unknown> => {
      const fn: unknown = Reflect.get(repo, 'findTeamPage');
      if (typeof fn !== 'function') {
        throw new TypeError('Expected repository method findTeamPage');
      }
      return Reflect.apply(fn, repo, [params]);
    };

    const tmbIds = Array.from({ length: 520 }, () => createEntityId());
    const events = [
      AuditEventEnum.LOGIN,
      ...Array.from({ length: 1099 }, (_, idx) => `CUSTOM_EVT_${idx}`)
    ];
    await invokeTeamPage({
      teamId: createEntityId(),
      dateStart: new Date('2026-10-01T00:00:00.000Z'),
      dateEnd: new Date('2026-10-02T00:00:00.000Z'),
      tmbIds,
      events,
      offset: 500,
      limit: 20
    });

    const continuationQueries = queries.filter(
      (query) =>
        query.sql.includes('`timestamp` < ?') &&
        query.sql.includes('`_id` < ?') &&
        query.sql.includes('limit ?')
    );
    expect(continuationQueries.length).toBeGreaterThan(0);
    for (const query of queries) {
      expect(query.parameters.length).toBeLessThanOrEqual(DEFAULT_OCEANBASE_MAX_BIND_PARAMS);
    }
  });
});

describe('TeamAuditRepository live contract (MongoDB + OceanBase shared mode)', () => {
  const backends = createContractBackends({
    mongoCollections: [teamAuditMongoCollection],
    oceanBaseTables: [TeamAuditTableName],
    oceanBaseDdls: [TEAM_AUDIT_OCEANBASE_DDL]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(TeamAuditRepoToken);

      const getObLogDb = () =>
        getOceanBaseExecutor<TeamAuditsDatabase>({
          runtime: getDbRuntime('oceanbase'),
          datasource: 'log'
        });

      const getDbServerNow = () =>
        getSharedDbServerNow({
          dialect: backend.dialect,
          mongoCollection: teamAuditMongoCollection,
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

      it('creates member and system audits with strict write validation, BSON ObjectId storage, and DbUniqueConflictError mapping', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const datasetId = createEntityId();
        const collectionId = createEntityId();
        const timestamp = new Date('2026-05-01T10:00:00.000Z');
        const fixedId = createEntityId();

        const created = await repo.create({
          data: {
            _id: fixedId,
            teamId: teamId.toUpperCase(),
            tmbId: tmbId.toUpperCase(),
            timestamp,
            event: AuditEventEnum.DELETE_COLLECTION,
            resources: [
              buildCollectionAuditResource(
                {
                  _id: collectionId,
                  datasetId: datasetId.toUpperCase(),
                  name: 'guide.pdf',
                  type: DatasetCollectionTypeEnum.file
                },
                { deleted: true }
              )
            ],
            metadata: { collectionName: 'guide.pdf', datasetName: 'Docs' }
          }
        });

        expect(created).toEqual({
          _id: fixedId,
          teamId,
          tmbId,
          timestamp,
          event: AuditEventEnum.DELETE_COLLECTION,
          resources: [
            {
              type: AuditResourceTypeEnum.collection,
              id: collectionId,
              datasetId,
              name: 'guide.pdf',
              collectionType: DatasetCollectionTypeEnum.file,
              deleted: true
            }
          ],
          metadata: { collectionName: 'guide.pdf', datasetName: 'Docs' }
        });
        expect(created).not.toHaveProperty('scope');

        if (backend.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<TeamAuditMongoDoc, Model<TeamAuditMongoDoc>>(
            teamAuditMongoCollection
          );
          const rawDoc = await model.collection.findOne({
            _id: new Types.ObjectId(fixedId)
          });
          expect(rawDoc?.teamId).toBeInstanceOf(Types.ObjectId);
          expect(rawDoc?.tmbId).toBeInstanceOf(Types.ObjectId);
          expect(rawDoc?.resources?.[0]?.datasetId).toBeInstanceOf(Types.ObjectId);
        } else {
          const rawRow = await getObLogDb()
            .selectFrom(TeamAuditTableName)
            .selectAll()
            .where('_id', '=', fixedId)
            .executeTakeFirst();
          expect(rawRow?.team_id).toBe(teamId);
          expect(rawRow?.tmb_id).toBe(tmbId);
        }

        // 主键重复统一映射为 DbUniqueConflictError
        await expect(
          repo.create({
            data: {
              _id: fixedId,
              teamId,
              tmbId,
              event: AuditEventEnum.LOGIN
            }
          })
        ).rejects.toThrow(DbUniqueConflictError);

        // system 作用域允许省略 tmbId，同时不写入 resources 键
        const sysAudit = await repo.create({
          data: {
            teamId,
            scope: 'system',
            timestamp,
            event: AuditEventEnum.SYNC_PENDING_LEAVE_TEAM_MEMBER,
            metadata: { memberName: 'Alice' }
          }
        });
        expect(sysAudit.scope).toBe('system');
        expect(sysAudit).not.toHaveProperty('tmbId');
        expect(sysAudit).not.toHaveProperty('resources');

        // 严格写契约拒绝非法 ID、member 缺 tmbId、system 混入 tmbId 与非法枚举值（event / scope / resource）
        for (const badInput of [
          { teamId: 'not-an-id', tmbId, event: AuditEventEnum.LOGIN },
          { teamId, event: AuditEventEnum.LOGIN },
          { teamId, tmbId, scope: 'system', event: AuditEventEnum.LOGIN },
          { teamId, tmbId, scope: 'automation', event: AuditEventEnum.LOGIN },
          { teamId, tmbId, scope: UNKNOWN_ENUM_VALUE, event: AuditEventEnum.LOGIN },
          { teamId, tmbId, event: 'FUTURE_UNKNOWN_AUDIT_EVENT' },
          { teamId, tmbId, event: UNKNOWN_ENUM_VALUE },
          {
            teamId,
            tmbId,
            event: AuditEventEnum.LOGIN,
            resources: [{ type: AuditResourceTypeEnum.app }]
          },
          {
            teamId,
            tmbId,
            event: AuditEventEnum.LOGIN,
            resources: [{ type: 'futureWidget', id: collectionId, name: 'Widget' }]
          },
          {
            teamId,
            tmbId,
            event: AuditEventEnum.LOGIN,
            resources: [
              {
                type: AuditResourceTypeEnum.collection,
                id: collectionId,
                collectionType: 'future_collection_type'
              }
            ]
          }
        ]) {
          expect(CreateTeamAuditWriteSchema.safeParse(badInput).success).toBe(false);
        }

        await expect(
          repo.create({
            data: {
              teamId,
              tmbId,
              event: 'FUTURE_UNKNOWN_AUDIT_EVENT' as AuditEventEnum
            }
          })
        ).rejects.toThrow();
      });

      it('matches legacy Mongoose minimize semantics for omitted, explicit empty, and non-empty metadata on single and batch writes', async () => {
        if (backend.dialect !== 'mongo') {
          return;
        }
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const ts = new Date('2026-05-01T12:00:00.000Z');
        const model = getDbRuntime().bindMongoModel<TeamAuditMongoDoc, Model<TeamAuditMongoDoc>>(
          teamAuditMongoCollection
        );
        const legacyModel =
          model.db.models['operationLogs_legacy_parity'] ??
          model.db.model('operationLogs_legacy_parity', buildLegacyTeamAuditSchema());
        await legacyModel.deleteMany({});

        const omittedId = createEntityId();
        const explicitEmptyId = createEntityId();
        const nonEmptyId = createEntityId();
        const batchOmittedId = createEntityId();
        const batchExplicitEmptyId = createEntityId();
        const batchNonEmptyId = createEntityId();

        const legacyOmittedId = new Types.ObjectId();
        const legacyExplicitEmptyId = new Types.ObjectId();
        const legacyNonEmptyId = new Types.ObjectId();
        const legacyBatchOmittedId = new Types.ObjectId();
        const legacyBatchExplicitEmptyId = new Types.ObjectId();
        const legacyBatchNonEmptyId = new Types.ObjectId();

        try {
          await legacyModel.create([
            { _id: legacyOmittedId, teamId, tmbId, timestamp: ts, event: AuditEventEnum.LOGIN },
            {
              _id: legacyExplicitEmptyId,
              teamId,
              tmbId,
              timestamp: ts,
              event: AuditEventEnum.LOGIN,
              metadata: {}
            },
            {
              _id: legacyNonEmptyId,
              teamId,
              tmbId,
              timestamp: ts,
              event: AuditEventEnum.LOGIN,
              metadata: { action: 'change_password' }
            }
          ]);
          await legacyModel.insertMany([
            {
              _id: legacyBatchOmittedId,
              teamId,
              tmbId,
              timestamp: ts,
              event: AuditEventEnum.LOGIN
            },
            {
              _id: legacyBatchExplicitEmptyId,
              teamId,
              tmbId,
              timestamp: ts,
              event: AuditEventEnum.LOGIN,
              metadata: {}
            },
            {
              _id: legacyBatchNonEmptyId,
              teamId,
              tmbId,
              timestamp: ts,
              event: AuditEventEnum.LOGIN,
              metadata: { action: 'batch_action' }
            }
          ]);

          const createdOmitted = await repo.create({
            data: { _id: omittedId, teamId, tmbId, timestamp: ts, event: AuditEventEnum.LOGIN }
          });
          const createdEmpty = await repo.create({
            data: {
              _id: explicitEmptyId,
              teamId,
              tmbId,
              timestamp: ts,
              event: AuditEventEnum.LOGIN,
              metadata: {}
            }
          });
          const createdNonEmpty = await repo.create({
            data: {
              _id: nonEmptyId,
              teamId,
              tmbId,
              timestamp: ts,
              event: AuditEventEnum.LOGIN,
              metadata: { action: 'change_password' }
            }
          });

          await repo.insertMany({
            items: [
              {
                _id: batchOmittedId,
                teamId,
                tmbId,
                timestamp: ts,
                event: AuditEventEnum.LOGIN
              },
              {
                _id: batchExplicitEmptyId,
                teamId,
                tmbId,
                timestamp: ts,
                event: AuditEventEnum.LOGIN,
                metadata: {}
              },
              {
                _id: batchNonEmptyId,
                teamId,
                tmbId,
                timestamp: ts,
                event: AuditEventEnum.LOGIN,
                metadata: { action: 'batch_action' }
              }
            ]
          });

          const rawPairs: Array<[string, Types.ObjectId, Record<string, unknown> | undefined]> = [
            [omittedId, legacyOmittedId, undefined],
            [explicitEmptyId, legacyExplicitEmptyId, undefined],
            [nonEmptyId, legacyNonEmptyId, { action: 'change_password' }],
            [batchOmittedId, legacyBatchOmittedId, undefined],
            [batchExplicitEmptyId, legacyBatchExplicitEmptyId, undefined],
            [batchNonEmptyId, legacyBatchNonEmptyId, { action: 'batch_action' }]
          ];

          for (const [newId, oldOid, expectedMetadata] of rawPairs) {
            const newRaw = await model.collection.findOne({ _id: new Types.ObjectId(newId) });
            const oldRaw = await legacyModel.collection.findOne({ _id: oldOid });
            expect(newRaw).not.toBeNull();
            expect(oldRaw).not.toBeNull();
            expect(Object.hasOwn(newRaw!, 'metadata')).toBe(Object.hasOwn(oldRaw!, 'metadata'));
            expect(newRaw?.metadata).toEqual(expectedMetadata);
            expect(oldRaw?.metadata).toEqual(expectedMetadata);
          }

          expect(createdOmitted.metadata).toEqual({});
          expect(createdEmpty.metadata).toEqual({});
          expect(createdNonEmpty.metadata).toEqual({ action: 'change_password' });
        } finally {
          await legacyModel.deleteMany({});
        }
      });

      it('chunks insertMany across 500-item batches and validates all items before writing', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const baseTime = new Date('2026-05-02T00:00:00.000Z');

        await expect(repo.insertMany({ items: [] })).resolves.toBeUndefined();

        const items = Array.from({ length: 505 }, (_, index) => ({
          teamId,
          tmbId,
          timestamp: new Date(baseTime.getTime() + index * 1000),
          event: AuditEventEnum.LOGIN,
          metadata: { seq: index }
        }));

        if (backend.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<TeamAuditMongoDoc, Model<TeamAuditMongoDoc>>(
            teamAuditMongoCollection
          );
          const insertSpy = vi.spyOn(model, 'insertMany');
          try {
            await repo.insertMany({ items });
            expect(insertSpy).toHaveBeenCalledTimes(2);
            const calls: ReadonlyArray<readonly unknown[]> = insertSpy.mock.calls;
            expect(calls[0]?.[1]).toMatchObject({ ordered: true });
            expect(calls[1]?.[1]).toMatchObject({ ordered: true });
          } finally {
            insertSpy.mockRestore();
          }

          expect(await model.countDocuments({ teamId: new Types.ObjectId(teamId) })).toBe(505);
        } else {
          await repo.insertMany({ items });
          const countRow = await getObLogDb()
            .selectFrom(TeamAuditTableName)
            .select(sql<string>`COUNT(*)`.as('cnt'))
            .where('team_id', '=', teamId)
            .executeTakeFirst();
          expect(Number(countRow?.cnt ?? 0)).toBe(505);
        }

        // 批内包含非法条目时在落库前整体失败，零部分写入
        const otherTeamId = createEntityId();
        await expect(
          repo.insertMany({
            items: [
              { teamId: otherTeamId, tmbId, event: AuditEventEnum.LOGIN },
              { teamId: 'invalid-id', tmbId, event: AuditEventEnum.LOGIN }
            ]
          })
        ).rejects.toThrow();
        expect(
          await repo.countTeamLogs({
            teamId: otherTeamId,
            dateStart: new Date('2020-01-01T00:00:00.000Z'),
            dateEnd: new Date('2030-01-01T00:00:00.000Z')
          })
        ).toBe(0);
      });

      it('filters admin audit logs by tmbIds/events, supports empty inputs, and excludes team/system events', async () => {
        const rootTeamId = createEntityId();
        const switchedTeamId = createEntityId();
        const rootTmb1 = createEntityId();
        const rootTmb2 = createEntityId();
        const otherTmb = createEntityId();
        const t0 = new Date('2026-05-03T08:00:00.000Z');

        const admin1 = await repo.create({
          data: {
            teamId: rootTeamId,
            tmbId: rootTmb1,
            timestamp: t0,
            event: AdminAuditEventEnum.ADMIN_LOGIN,
            metadata: { ip: '1.1.1.1' }
          }
        });
        const admin2 = await repo.create({
          data: {
            teamId: switchedTeamId,
            tmbId: rootTmb2,
            timestamp: t0,
            event: AdminAuditEventEnum.ADMIN_SWITCH_TEAM,
            metadata: { targetTeamName: 'Tenant' }
          }
        });
        await repo.create({
          data: {
            teamId: rootTeamId,
            tmbId: otherTmb,
            timestamp: t0,
            event: AdminAuditEventEnum.ADMIN_UPDATE_TEAM
          }
        });
        // 团队普通事件与无操作人的登录事件均不得进入管理员日志
        await repo.create({
          data: {
            teamId: rootTeamId,
            tmbId: rootTmb1,
            timestamp: t0,
            event: AuditEventEnum.CREATE_APP
          }
        });
        await ctx.insertRawRow({
          table: TeamAuditCollectionName,
          row:
            backend.dialect === 'mongo'
              ? {
                  _id: new Types.ObjectId(),
                  teamId: new Types.ObjectId(rootTeamId),
                  scope: 'system',
                  timestamp: t0,
                  event: AdminAuditEventEnum.ADMIN_LOGIN,
                  metadata: {}
                }
              : {
                  _id: createEntityId(),
                  team_id: rootTeamId,
                  tmb_id: null,
                  scope: 'system',
                  timestamp: t0,
                  event: AdminAuditEventEnum.ADMIN_LOGIN,
                  metadata: JSON.stringify({})
                }
        });

        const allAdmin = await repo.findAdminPage({ useReadReplica: true });
        expect(allAdmin.total).toBe(3);
        expect(allAdmin.list[0]?._id > allAdmin.list[1]?._id).toBe(true);

        const byTmb = await repo.findAdminPage({
          tmbIds: [rootTmb1, rootTmb2],
          offset: 0,
          limit: 1
        });
        expect(byTmb.total).toBe(2);
        expect(byTmb.list).toHaveLength(1);
        expect(byTmb.list[0]?._id).toBe(admin2._id);

        const byEvent = await repo.findAdminPage({
          tmbIds: [rootTmb1, rootTmb2],
          events: [AdminAuditEventEnum.ADMIN_LOGIN]
        });
        expect(byEvent.total).toBe(1);
        expect(byEvent.list[0]?._id).toBe(admin1._id);

        expect(await repo.findAdminPage({ tmbIds: [] })).toEqual({ total: 0, list: [] });
        expect(await repo.findAdminPage({ events: [] })).toEqual({ total: 0, list: [] });
      });

      (backend.dialect === 'mongo' ? it : it.skip)(
        'includes automated model changes in admin lists and exports without attributing them to a member',
        async () => {
          const data = {
            teamId: SYSTEM_ADMIN_AUDIT_TEAM_ID,
            scope: 'system' as const,
            event: AdminAuditEventEnum.ADMIN_UPDATE_MODEL_STATUS,
            metadata: { trigger: 'system-cron', action: 'disable' }
          };
          const change = await repo.create({ data });
          const tenant = await repo.create({ data: { ...data, teamId: createEntityId() } });
          const login = await repo.create({
            data: { ...data, event: AdminAuditEventEnum.ADMIN_LOGIN }
          });
          const byMember = { tmbIds: [createEntityId()] };
          expect(await repo.findAdminPage({})).toEqual({ total: 1, list: [change] });
          expect(await repo.countAdminLogs({})).toBe(1);
          expect(await repo.findAdminLogIds({})).toEqual([change._id]);
          expect(
            await repo.findAdminLogsByIds({ ids: [tenant._id, change._id, login._id] })
          ).toEqual([change]);
          expect(await repo.countAdminLogs(byMember)).toBe(0);
          expect(await repo.findAdminLogIds(byMember)).toEqual([]);
          expect(await repo.findAdminPage({ events: [AdminAuditEventEnum.ADMIN_LOGIN] })).toEqual({
            total: 0,
            list: []
          });
        }
      );

      it('isolates ADMIN_EXPORT_AUDIT_LOGS under SYSTEM_ADMIN_AUDIT_TEAM_ID from legacy V4.18.0 and current team queries', async () => {
        const customerTeamId = createEntityId();
        const rootTmbId = createEntityId();
        const ts = new Date('2026-05-03T12:00:00.000Z');
        const dateStart = new Date('2026-05-03T00:00:00.000Z');
        const dateEnd = new Date('2026-05-03T23:59:59.999Z');

        const exported = await repo.create({
          data: {
            teamId: SYSTEM_ADMIN_AUDIT_TEAM_ID,
            tmbId: rootTmbId,
            timestamp: ts,
            event: AdminAuditEventEnum.ADMIN_EXPORT_AUDIT_LOGS,
            metadata: { total: '12', events: 'all', tmbIds: 'all' }
          }
        });

        // 模拟已发布 V4.18.0 团队审计读过滤（$nin 不包含新事件 ADMIN_EXPORT_AUDIT_LOGS）
        if (backend.dialect === 'mongo') {
          const v4180AdminEvents = Object.values(AdminAuditEventEnum).filter(
            (event) => event !== AdminAuditEventEnum.ADMIN_EXPORT_AUDIT_LOGS
          );
          const model = getDbRuntime().bindMongoModel<TeamAuditMongoDoc, Model<TeamAuditMongoDoc>>(
            teamAuditMongoCollection
          );
          const legacyTeamDocs = await model
            .find({
              teamId: new Types.ObjectId(customerTeamId),
              timestamp: { $gte: dateStart, $lte: dateEnd },
              event: { $nin: v4180AdminEvents },
              tmbId: { $exists: true, $ne: null }
            })
            .lean();
          expect(legacyTeamDocs).toEqual([]);
        }

        // 当前版本团队查询同样不可见
        const teamPage = await repo.findTeamPage({ teamId: customerTeamId, dateStart, dateEnd });
        expect(teamPage).toEqual({ total: 0, list: [] });

        // 管理员列表与导出路径均正常读取
        const adminPage = await repo.findAdminPage({
          dateStart,
          dateEnd,
          tmbIds: [rootTmbId],
          events: [AdminAuditEventEnum.ADMIN_EXPORT_AUDIT_LOGS]
        });
        expect(adminPage.total).toBe(1);
        expect(adminPage.list[0]?._id).toBe(exported._id);
        expect(adminPage.list[0]?.teamId).toBe(SYSTEM_ADMIN_AUDIT_TEAM_ID);

        const adminIds = await repo.findAdminLogIds({
          dateStart,
          dateEnd,
          tmbIds: [rootTmbId]
        });
        expect(adminIds).toEqual([exported._id]);
        const byIds = await repo.findAdminLogsByIds({ ids: adminIds });
        expect(byIds).toHaveLength(1);
        expect(byIds[0]?.event).toBe(AdminAuditEventEnum.ADMIN_EXPORT_AUDIT_LOGS);
      });

      it('queries team logs, counts, snapshots IDs, and loads ordered batches consistently', async () => {
        const teamId = createEntityId();
        const otherTeamId = createEntityId();
        const memberA = createEntityId();
        const memberB = createEntityId();
        const start = new Date('2026-05-04T00:00:00.000Z');
        const end = new Date('2026-05-04T23:59:59.999Z');

        // 同毫秒记录验证 (timestamp: -1, _id: -1) 稳定顺序
        const prefix = new Types.ObjectId().toHexString().slice(0, 8);
        const lowId = `${prefix}0000000000000001`;
        const highId = `${prefix}0000000000000002`;

        const m1 = await repo.create({
          data: {
            _id: lowId,
            teamId,
            tmbId: memberA,
            timestamp: start,
            event: AuditEventEnum.LOGIN
          }
        });
        const m2 = await repo.create({
          data: {
            _id: highId,
            teamId,
            tmbId: memberB,
            timestamp: start,
            event: AuditEventEnum.CREATE_APP,
            resources: [
              buildAppAuditResource({
                _id: createEntityId(),
                name: 'Bot',
                type: AppTypeEnum.simple
              })
            ]
          }
        });
        const sysAllowed = await repo.create({
          data: {
            teamId,
            scope: 'system',
            timestamp: end,
            event: AuditEventEnum.SYNC_PENDING_LEAVE_TEAM_MEMBER,
            metadata: { memberName: 'Alice' }
          }
        });
        // 越界时间、非白名单 system 事件、管理员事件与他租户日志均被隔离
        await repo.create({
          data: {
            teamId,
            tmbId: memberA,
            timestamp: new Date(start.getTime() - 1),
            event: AuditEventEnum.LOGIN
          }
        });
        await repo.create({
          data: {
            teamId,
            scope: 'system',
            timestamp: start,
            event: AuditEventEnum.CREATE_DATASET
          }
        });
        await repo.create({
          data: {
            teamId,
            tmbId: memberA,
            timestamp: start,
            event: AdminAuditEventEnum.ADMIN_LOGIN
          }
        });
        await repo.create({
          data: {
            teamId: otherTeamId,
            tmbId: memberA,
            timestamp: start,
            event: AuditEventEnum.LOGIN
          }
        });

        const baseQuery = { teamId, dateStart: start, dateEnd: end };
        const page = await repo.findTeamPage({ ...baseQuery, offset: 0, limit: 10 });
        expect(page.total).toBe(3);
        expect(page.list.map((item) => item._id)).toEqual([sysAllowed._id, m2._id, m1._id]);

        expect(await repo.countTeamLogs(baseQuery)).toBe(3);
        const snapshotIds = await repo.findTeamLogIds(baseQuery);
        expect(snapshotIds).toEqual([sysAllowed._id, m2._id, m1._id]);

        // 过滤成员时排除系统作用域日志
        const memberFiltered = await repo.findTeamPage({
          ...baseQuery,
          tmbIds: [memberA, memberB]
        });
        expect(memberFiltered.total).toBe(2);
        expect(memberFiltered.list.map((item) => item._id)).toEqual([m2._id, m1._id]);

        // 空过滤数组或起止时间倒挂返回空结果
        expect(await repo.findTeamPage({ ...baseQuery, events: [] })).toEqual({
          total: 0,
          list: []
        });
        expect(await repo.countTeamLogs({ teamId, dateStart: end, dateEnd: start })).toBe(0);
        expect(await repo.findTeamLogIds({ ...baseQuery, limit: 2 })).toEqual([
          sysAllowed._id,
          m2._id
        ]);

        // findTeamLogsByIds 严格按传入顺序返回并隔离他租户与管理员日志
        const batch = await repo.findTeamLogsByIds({
          teamId,
          ids: [m1._id, createEntityId(), sysAllowed._id, m2._id]
        });
        expect(batch.map((item) => item._id)).toEqual([m1._id, sysAllowed._id, m2._id]);
        expect(await repo.findTeamLogsByIds({ teamId: otherTeamId, ids: [m1._id] })).toEqual([]);

        await expect(
          repo.findTeamLogsByIds({
            teamId,
            ids: Array.from({ length: MAX_TEAM_AUDIT_IDS_BATCH_LIMIT + 1 }, () => createEntityId())
          })
        ).rejects.toThrow(RangeError);
      });

      it('bounds >CHUNK_SIZE (2500) tmbIds across admin and team counts, ID snapshots, and tie-break pagination', async () => {
        const teamId = createEntityId();
        const tmbIds = Array.from({ length: 2500 }, () => createEntityId());
        const mChunk0 = tmbIds[0]!;
        const mChunk1 = tmbIds[500]!;
        const mChunk2 = tmbIds[1001]!;
        const mChunk4a = tmbIds[2498]!;
        const mChunk4b = tmbIds[2499]!;
        const mExcluded = createEntityId();

        const dateStart = new Date('2026-05-10T00:00:00.000Z');
        const dateEnd = new Date('2026-05-10T23:59:59.999Z');
        const tOlder = new Date('2026-05-10T09:00:00.000Z');
        const tTie = new Date('2026-05-10T12:00:00.000Z');
        const tNewer = new Date('2026-05-10T15:00:00.000Z');

        const idPrefix = new Types.ObjectId().toHexString().slice(0, 8);
        const tieLowId = `${idPrefix}0000000000000001`;
        const tieMidId = `${idPrefix}0000000000000002`;
        const tieHighId = `${idPrefix}0000000000000003`;

        const teamOldest = await repo.create({
          data: {
            teamId,
            tmbId: mChunk1,
            timestamp: tOlder,
            event: AuditEventEnum.LOGIN
          }
        });
        const teamTieLow = await repo.create({
          data: {
            _id: tieLowId,
            teamId,
            tmbId: mChunk0,
            timestamp: tTie,
            event: AuditEventEnum.LOGIN
          }
        });
        const teamTieMid = await repo.create({
          data: {
            _id: tieMidId,
            teamId,
            tmbId: mChunk2,
            timestamp: tTie,
            event: AuditEventEnum.LOGIN
          }
        });
        const teamTieHigh = await repo.create({
          data: {
            _id: tieHighId,
            teamId,
            tmbId: mChunk4a,
            timestamp: tTie,
            event: AuditEventEnum.LOGIN
          }
        });
        const teamNewest = await repo.create({
          data: {
            teamId,
            tmbId: mChunk4b,
            timestamp: tNewer,
            event: AuditEventEnum.LOGIN
          }
        });
        await repo.create({
          data: {
            teamId,
            tmbId: mExcluded,
            timestamp: tNewer,
            event: AuditEventEnum.LOGIN
          }
        });

        const expectedTeamIds = [
          teamNewest._id,
          teamTieHigh._id,
          teamTieMid._id,
          teamTieLow._id,
          teamOldest._id
        ];
        expect(await repo.countTeamLogs({ teamId, dateStart, dateEnd, tmbIds })).toBe(5);
        expect(await repo.findTeamLogIds({ teamId, dateStart, dateEnd, tmbIds })).toEqual(
          expectedTeamIds
        );

        const teamPage1 = await repo.findTeamPage({
          teamId,
          dateStart,
          dateEnd,
          tmbIds,
          offset: 0,
          limit: 2
        });
        const teamPage2 = await repo.findTeamPage({
          teamId,
          dateStart,
          dateEnd,
          tmbIds,
          offset: 2,
          limit: 2
        });
        const teamPage3 = await repo.findTeamPage({
          teamId,
          dateStart,
          dateEnd,
          tmbIds,
          offset: 4,
          limit: 2
        });
        expect(teamPage1.total).toBe(5);
        expect([...teamPage1.list, ...teamPage2.list, ...teamPage3.list].map((r) => r._id)).toEqual(
          expectedTeamIds
        );

        const adminTieLowId = `${idPrefix}0000000000000011`;
        const adminTieHighId = `${idPrefix}0000000000000012`;
        const adminOldest = await repo.create({
          data: {
            teamId,
            tmbId: mChunk2,
            timestamp: tOlder,
            event: AdminAuditEventEnum.ADMIN_LOGIN
          }
        });
        const adminTieLow = await repo.create({
          data: {
            _id: adminTieLowId,
            teamId,
            tmbId: mChunk0,
            timestamp: tTie,
            event: AdminAuditEventEnum.ADMIN_LOGIN
          }
        });
        const adminTieHigh = await repo.create({
          data: {
            _id: adminTieHighId,
            teamId,
            tmbId: mChunk4a,
            timestamp: tTie,
            event: AdminAuditEventEnum.ADMIN_LOGIN
          }
        });
        const adminNewest = await repo.create({
          data: {
            teamId,
            tmbId: mChunk4b,
            timestamp: tNewer,
            event: AdminAuditEventEnum.ADMIN_LOGIN
          }
        });
        await repo.create({
          data: {
            teamId,
            tmbId: mExcluded,
            timestamp: tNewer,
            event: AdminAuditEventEnum.ADMIN_LOGIN
          }
        });

        const expectedAdminIdsByTs = [
          adminNewest._id,
          adminTieHigh._id,
          adminTieLow._id,
          adminOldest._id
        ];
        expect(await repo.countAdminLogs({ dateStart, dateEnd, tmbIds })).toBe(4);
        expect(await repo.findAdminLogIds({ dateStart, dateEnd, tmbIds })).toEqual(
          expectedAdminIdsByTs
        );

        const adminPage1 = await repo.findAdminPage({
          dateStart,
          dateEnd,
          tmbIds,
          offset: 0,
          limit: 2
        });
        const adminPage2 = await repo.findAdminPage({
          dateStart,
          dateEnd,
          tmbIds,
          offset: 2,
          limit: 2
        });
        expect(adminPage1.total).toBe(4);
        expect([...adminPage1.list, ...adminPage2.list].map((r) => r._id)).toEqual(
          expectedAdminIdsByTs
        );

        // 未传时间过滤时管理员分页按 _id DESC 归并排序
        const expectedAdminIdsById = [...expectedAdminIdsByTs].sort((a, b) =>
          a > b ? -1 : a < b ? 1 : 0
        );
        const adminNoDate1 = await repo.findAdminPage({ tmbIds, offset: 0, limit: 2 });
        const adminNoDate2 = await repo.findAdminPage({ tmbIds, offset: 2, limit: 2 });
        expect(adminNoDate1.total).toBe(4);
        expect([...adminNoDate1.list, ...adminNoDate2.list].map((r) => r._id)).toEqual(
          expectedAdminIdsById
        );
      });

      it('budgets combined tmbIds and large events arrays within parameter limits without cross-chunk double counting', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const dateStart = new Date('2026-10-01T00:00:00.000Z');
        const dateEnd = new Date('2026-10-02T00:00:00.000Z');
        const loginLog = await repo.create({
          data: {
            teamId,
            tmbId,
            timestamp: new Date('2026-10-01T08:00:00.000Z'),
            event: AuditEventEnum.LOGIN
          }
        });
        const systemLog = await repo.create({
          data: {
            teamId,
            scope: 'system',
            timestamp: new Date('2026-10-01T09:00:00.000Z'),
            event: AuditEventEnum.SYNC_PENDING_LEAVE_TEAM_MEMBER
          }
        });

        // 构造 >1,500 组合参数（520 tmbIds + 1,100 events，含历史/自定义事件字符串），并在跨分片位置放置 'LOGIN' 与 'LOGIN '。
        // TeamAuditFilterParams.events 在编译期收窄为已知枚举联合；此处通过 Reflect.apply 模拟跨版本/运行时传入超预算事件列表。
        const invokeTeamQuery = <T>(
          method: 'countTeamLogs' | 'findTeamLogIds' | 'findTeamPage',
          params: Record<string, unknown>
        ): Promise<T> => {
          const fn: unknown = Reflect.get(repo, method);
          if (typeof fn !== 'function') {
            throw new TypeError(`Expected repository method ${method}`);
          }
          return Reflect.apply(fn, repo, [params]);
        };
        const tmbIds = [tmbId, ...Array.from({ length: 519 }, () => createEntityId())];
        const events = [
          AuditEventEnum.LOGIN,
          ...Array.from({ length: 1098 }, (_, idx) => `CUSTOM_EVT_${idx}`),
          `${AuditEventEnum.LOGIN} `
        ];
        expect(
          await invokeTeamQuery<number>('countTeamLogs', {
            teamId,
            dateStart,
            dateEnd,
            tmbIds,
            events
          })
        ).toBe(1);
        expect(
          await invokeTeamQuery<string[]>('findTeamLogIds', {
            teamId,
            dateStart,
            dateEnd,
            tmbIds,
            events
          })
        ).toEqual([loginLog._id]);
        const teamPage = await invokeTeamQuery<{ total: number; list: Array<{ _id: string }> }>(
          'findTeamPage',
          {
            teamId,
            dateStart,
            dateEnd,
            tmbIds,
            events,
            offset: 0,
            limit: 10
          }
        );
        expect(teamPage.total).toBe(1);
        expect(teamPage.list.map((row) => row._id)).toEqual([loginLog._id]);

        // 无 tmbIds 时同时包含成员日志与 system 日志，且总参数仍受预算控制。
        const wideEvents = [
          AuditEventEnum.LOGIN,
          AuditEventEnum.SYNC_PENDING_LEAVE_TEAM_MEMBER,
          ...Array.from({ length: 1600 }, (_, idx) => `WIDE_EVT_${idx}`),
          `${AuditEventEnum.LOGIN} `
        ];
        expect(
          await invokeTeamQuery<number>('countTeamLogs', {
            teamId,
            dateStart,
            dateEnd,
            events: wideEvents
          })
        ).toBe(2);
        const widePage = await invokeTeamQuery<{ total: number; list: Array<{ _id: string }> }>(
          'findTeamPage',
          {
            teamId,
            dateStart,
            dateEnd,
            events: wideEvents,
            offset: 0,
            limit: 10
          }
        );
        expect(widePage.total).toBe(2);
        expect(widePage.list.map((row) => row._id)).toEqual([systemLog._id, loginLog._id]);
      });

      it('rejects single-chunk trailing-space event variants including ADMIN_LOGIN and LOGIN', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const dateStart = new Date('2026-10-03T00:00:00.000Z');
        const dateEnd = new Date('2026-10-04T00:00:00.000Z');
        await repo.create({
          data: {
            teamId,
            tmbId,
            timestamp: new Date('2026-10-03T08:00:00.000Z'),
            event: AdminAuditEventEnum.ADMIN_LOGIN
          }
        });
        const loginLog = await repo.create({
          data: {
            teamId,
            tmbId,
            timestamp: new Date('2026-10-03T09:00:00.000Z'),
            event: AuditEventEnum.LOGIN
          }
        });

        const invokeTeamQuery = <T>(
          method: 'countTeamLogs' | 'findTeamLogIds' | 'findTeamPage',
          params: Record<string, unknown>
        ): Promise<T> => {
          const fn: unknown = Reflect.get(repo, method);
          if (typeof fn !== 'function') {
            throw new TypeError(`Expected repository method ${method}`);
          }
          return Reflect.apply(fn, repo, [params]);
        };

        // 单分片传入 'ADMIN_LOGIN ' 或 'LOGIN ' 不得借 PAD SPACE 泄露管理员日志或误命中 'LOGIN'。
        for (const paddedEvent of [
          `${AdminAuditEventEnum.ADMIN_LOGIN} `,
          `${AuditEventEnum.LOGIN} `
        ]) {
          expect(
            await invokeTeamQuery<number>('countTeamLogs', {
              teamId,
              dateStart,
              dateEnd,
              events: [paddedEvent]
            })
          ).toBe(0);
          expect(
            await invokeTeamQuery<string[]>('findTeamLogIds', {
              teamId,
              dateStart,
              dateEnd,
              events: [paddedEvent]
            })
          ).toEqual([]);
          expect(
            await invokeTeamQuery<{ total: number; list: Array<{ _id: string }> }>('findTeamPage', {
              teamId,
              dateStart,
              dateEnd,
              events: [paddedEvent],
              offset: 0,
              limit: 10
            })
          ).toEqual({ total: 0, list: [] });
        }

        const mixedPage = await invokeTeamQuery<{ total: number; list: Array<{ _id: string }> }>(
          'findTeamPage',
          {
            teamId,
            dateStart,
            dateEnd,
            events: [AuditEventEnum.LOGIN, `${AdminAuditEventEnum.ADMIN_LOGIN} `],
            offset: 0,
            limit: 10
          }
        );
        expect(mixedPage.total).toBe(1);
        expect(mixedPage.list.map((row) => row._id)).toEqual([loginLog._id]);
      });

      it('normalizes legacy resources, null metadata, unrecognized events, and skips corrupted rows in lists', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const appId = createEntityId();
        const datasetId = createEntityId();
        const collectionId = createEntityId();
        const skillId = createEntityId();
        const t0 = new Date('2026-05-05T12:00:00.000Z');
        const legacyId = new Types.ObjectId();
        const unknownEventId = new Types.ObjectId();

        await ctx.insertRawRow({
          table: TeamAuditCollectionName,
          row:
            backend.dialect === 'mongo'
              ? {
                  _id: legacyId,
                  teamId: new Types.ObjectId(teamId),
                  tmbId: new Types.ObjectId(tmbId),
                  timestamp: t0,
                  event: AuditEventEnum.CREATE_APP,
                  resources: [
                    { appId: new Types.ObjectId(appId), appType: AppTypeEnum.workflowTool },
                    { datasetId: new Types.ObjectId(datasetId) },
                    { skillId: new Types.ObjectId(skillId) },
                    {
                      collectionId: new Types.ObjectId(collectionId),
                      datasetId: new Types.ObjectId(datasetId),
                      collectionType: DatasetCollectionTypeEnum.file
                    }
                  ],
                  metadata: null
                }
              : {
                  _id: legacyId.toHexString(),
                  team_id: teamId,
                  tmb_id: tmbId,
                  timestamp: t0,
                  event: AuditEventEnum.CREATE_APP,
                  resources: JSON.stringify([
                    { appId, appType: AppTypeEnum.workflowTool },
                    { datasetId },
                    { skillId },
                    {
                      collectionId,
                      datasetId,
                      collectionType: DatasetCollectionTypeEnum.file
                    }
                  ]),
                  metadata: null
                }
        });
        await ctx.insertRawRow({
          table: TeamAuditCollectionName,
          row:
            backend.dialect === 'mongo'
              ? {
                  _id: unknownEventId,
                  teamId: new Types.ObjectId(teamId),
                  tmbId: new Types.ObjectId(tmbId),
                  scope: 'future_automation_scope',
                  timestamp: new Date(t0.getTime() + 1000),
                  event: 'FUTURE_AUDIT_EVENT_FROM_NEW_VERSION',
                  resources: [
                    { type: 'futureWidget', id: appId, name: 'Widget A' },
                    {
                      type: AuditResourceTypeEnum.collection,
                      id: collectionId,
                      datasetId: new Types.ObjectId(datasetId),
                      name: 'future-col.pdf',
                      collectionType: 'future_collection_type'
                    }
                  ],
                  metadata: { resourceType: 'futureMetaResource', note: 'keep-me' }
                }
              : {
                  _id: unknownEventId.toHexString(),
                  team_id: teamId,
                  tmb_id: tmbId,
                  scope: 'future_automation_scope',
                  timestamp: new Date(t0.getTime() + 1000),
                  event: 'FUTURE_AUDIT_EVENT_FROM_NEW_VERSION',
                  resources: JSON.stringify([
                    { type: 'futureWidget', id: appId, name: 'Widget A' },
                    {
                      type: AuditResourceTypeEnum.collection,
                      id: collectionId,
                      datasetId,
                      name: 'future-col.pdf',
                      collectionType: 'future_collection_type'
                    }
                  ]),
                  metadata: JSON.stringify({
                    resourceType: 'futureMetaResource',
                    note: 'keep-me'
                  })
                }
        });
        // 缺少合法格式/字段的脏行应在列表读取时被 Warn & Skip 隔离，不影响正常记录
        await ctx.insertRawRow({
          table: TeamAuditCollectionName,
          row:
            backend.dialect === 'mongo'
              ? {
                  _id: new Types.ObjectId(),
                  teamId: new Types.ObjectId(teamId),
                  tmbId: new Types.ObjectId(tmbId),
                  timestamp: 'invalid-date-string',
                  event: AuditEventEnum.LOGIN,
                  metadata: {}
                }
              : {
                  _id: createEntityId(),
                  team_id: teamId,
                  tmb_id: tmbId,
                  timestamp: t0,
                  event: '',
                  metadata: JSON.stringify({})
                }
        });

        const page = await repo.findTeamPage({
          teamId,
          dateStart: new Date(t0.getTime() - 1000),
          dateEnd: new Date(t0.getTime() + 2000)
        });
        expect(page.list).toHaveLength(2);
        expect(page.list[0]).toEqual({
          _id: unknownEventId.toHexString(),
          teamId,
          tmbId,
          scope: UNKNOWN_ENUM_VALUE,
          timestamp: new Date(t0.getTime() + 1000),
          event: 'FUTURE_AUDIT_EVENT_FROM_NEW_VERSION',
          resources: [
            {
              type: UNKNOWN_ENUM_VALUE,
              id: appId,
              name: 'Widget A'
            },
            {
              type: AuditResourceTypeEnum.collection,
              id: collectionId,
              datasetId,
              name: 'future-col.pdf'
            }
          ],
          metadata: { resourceType: 'futureMetaResource', note: 'keep-me' }
        });
        const byIds = await repo.findTeamLogsByIds({
          teamId,
          ids: [unknownEventId.toHexString()]
        });
        expect(byIds[0]?.event).toBe('FUTURE_AUDIT_EVENT_FROM_NEW_VERSION');
        expect(byIds[0]?.scope).toBe(UNKNOWN_ENUM_VALUE);
        expect(byIds[0]?.metadata).toEqual({
          resourceType: 'futureMetaResource',
          note: 'keep-me'
        });

        // 管理员读契约同样容忍跨版本未知 event 与 scope，保留其余字段且不虚构缺失 scope
        const adminFallback = AdminAuditLogReadSchema.parse({
          _id: unknownEventId,
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          scope: 'future_admin_scope',
          timestamp: t0,
          event: 'FUTURE_ADMIN_AUDIT_EVENT',
          metadata: { resourceType: 'futureMetaResource' }
        });
        expect(adminFallback).toEqual({
          _id: unknownEventId.toHexString(),
          teamId,
          tmbId,
          scope: UNKNOWN_ENUM_VALUE,
          timestamp: t0,
          event: UNKNOWN_ENUM_VALUE,
          metadata: { resourceType: 'futureMetaResource' }
        });

        const adminWithoutScope = AdminAuditLogReadSchema.parse({
          _id: unknownEventId,
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          scope: null,
          timestamp: t0,
          event: AdminAuditEventEnum.ADMIN_LOGIN,
          metadata: null
        });
        expect(adminWithoutScope).not.toHaveProperty('scope');
        expect(adminWithoutScope.event).toBe(AdminAuditEventEnum.ADMIN_LOGIN);
        expect(adminWithoutScope.metadata).toEqual({});
        expect(page.list[1]).toEqual({
          _id: legacyId.toHexString(),
          teamId,
          tmbId,
          timestamp: t0,
          event: AuditEventEnum.CREATE_APP,
          resources: [
            { type: AuditResourceTypeEnum.tool, id: appId },
            { type: AuditResourceTypeEnum.dataset, id: datasetId },
            { type: AuditResourceTypeEnum.skill, id: skillId },
            {
              type: AuditResourceTypeEnum.collection,
              id: collectionId,
              datasetId,
              collectionType: DatasetCollectionTypeEnum.file
            }
          ],
          metadata: {}
        });

        // 写入后返读若触发 schema 校验失败必须 Fail-Fast 抛 DbRecordCorruptedError
        if (backend.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<TeamAuditMongoDoc, Model<TeamAuditMongoDoc>>(
            teamAuditMongoCollection
          );
          const createSpy = vi.spyOn(model, 'create').mockResolvedValueOnce([
            {
              toObject: () => ({
                _id: new Types.ObjectId(),
                teamId: new Types.ObjectId(teamId),
                tmbId: new Types.ObjectId(tmbId),
                timestamp: 'corrupted-date',
                event: AuditEventEnum.LOGIN,
                metadata: {}
              })
            }
          ] as Awaited<ReturnType<typeof model.create>>);
          try {
            await expect(
              repo.create({ data: { teamId, tmbId, event: AuditEventEnum.LOGIN } })
            ).rejects.toThrow(DbRecordCorruptedError);
          } finally {
            createSpy.mockRestore();
          }
        }
      });

      it('archives with tiebreaker keyset pagination, advances past trailing corrupted rows, and deletes by team and IDs', async () => {
        const teamA = createEntityId();
        const teamB = createEntityId();
        const tmbId = createEntityId();
        const legacyAppId = createEntityId();
        const cutoff = new Date('2026-05-10T00:00:00.000Z');
        const ts0 = new Date('2026-04-30T00:00:00.000Z');
        const ts1 = new Date('2026-05-01T00:00:00.000Z');
        const ts2 = new Date('2026-05-02T00:00:00.000Z');
        const ts3 = new Date('2026-05-02T00:00:01.000Z');

        const prefix = new Types.ObjectId().toHexString().slice(0, 8);
        const legacyId = `${prefix}0000000000000000`;
        const id1 = `${prefix}0000000000000001`;
        const id2 = `${prefix}0000000000000002`;
        const id3 = `${prefix}0000000000000003`;
        const id4 = `${prefix}0000000000000004`;
        const nullResourcesId = `${prefix}0000000000000005`;

        await ctx.insertRawRow({
          table: TeamAuditCollectionName,
          row:
            backend.dialect === 'mongo'
              ? {
                  _id: new Types.ObjectId(legacyId),
                  teamId: new Types.ObjectId(teamA),
                  tmbId: new Types.ObjectId(tmbId),
                  timestamp: ts0,
                  event: 'LEGACY_EVENT',
                  resources: [
                    {
                      appId: new Types.ObjectId(legacyAppId),
                      appType: AppTypeEnum.workflowTool
                    }
                  ],
                  metadata: { legacyNote: 'raw' }
                }
              : {
                  _id: legacyId,
                  team_id: teamA,
                  tmb_id: tmbId,
                  timestamp: ts0,
                  event: 'LEGACY_EVENT',
                  resources: JSON.stringify([
                    {
                      appId: legacyAppId,
                      appType: AppTypeEnum.workflowTool
                    }
                  ]),
                  metadata: JSON.stringify({ legacyNote: 'raw' })
                }
        });
        await ctx.insertRawRow({
          table: TeamAuditCollectionName,
          row:
            backend.dialect === 'mongo'
              ? {
                  _id: new Types.ObjectId(nullResourcesId),
                  teamId: new Types.ObjectId(teamA),
                  tmbId: new Types.ObjectId(tmbId),
                  timestamp: ts3,
                  event: AuditEventEnum.LOGIN,
                  resources: null,
                  metadata: { kind: 'explicit-null' }
                }
              : {
                  _id: nullResourcesId,
                  team_id: teamA,
                  tmb_id: tmbId,
                  timestamp: ts3,
                  event: AuditEventEnum.LOGIN,
                  resources: sql`CAST('null' AS JSON)`,
                  metadata: JSON.stringify({ kind: 'explicit-null' })
                }
        });
        // 插入 3 条过期记录（含同毫秒 id1/id2 与页尾脏时间戳 id3），加 1 条跨边界 teamB 恰好等于 cutoff
        await repo.insertMany({
          items: [
            { _id: id1, teamId: teamA, tmbId, timestamp: ts1, event: AuditEventEnum.LOGIN },
            { _id: id2, teamId: teamA, tmbId, timestamp: ts1, event: AuditEventEnum.CREATE_APP },
            { _id: id4, teamId: teamA, tmbId, timestamp: ts2, event: AuditEventEnum.DELETE_APP },
            { _id: id3, teamId: teamB, tmbId, timestamp: cutoff, event: AuditEventEnum.LOGIN }
          ]
        });
        // 额外写入一条位于第 2 页起点的脏文档（timestamp 合法，event 非法空串）验证游标仍基于原始文档推进
        const corruptedTailId = `${prefix}0000000000000009`;
        await ctx.insertRawRow({
          table: TeamAuditCollectionName,
          row:
            backend.dialect === 'mongo'
              ? {
                  _id: new Types.ObjectId(corruptedTailId),
                  teamId: new Types.ObjectId(teamA),
                  tmbId: new Types.ObjectId(tmbId),
                  timestamp: ts1,
                  event: '',
                  metadata: {}
                }
              : {
                  _id: corruptedTailId,
                  team_id: teamA,
                  tmb_id: tmbId,
                  timestamp: ts1,
                  event: '',
                  metadata: JSON.stringify({})
                }
        });

        const distinctTeams = await repo.findDistinctTeamIdsAtOrBefore({ cutoffDate: cutoff });
        expect(new Set(distinctTeams)).toEqual(new Set([teamA, teamB]));

        expect(await repo.existsByTeamBefore({ teamId: teamA, cutoffDate: cutoff })).toBe(true);
        expect(await repo.existsByTeamBefore({ teamId: teamB, cutoffDate: cutoff })).toBe(false);

        expectTypeOf<TeamAuditDTO['resources']>().toEqualTypeOf<
          AuditListResourceType[] | undefined
        >();
        expectTypeOf<TeamAuditArchiveDTO['resources']>().toEqualTypeOf<
          Array<Record<string, unknown>> | null | undefined
        >();
        expectTypeOf<TeamAuditDTO['scope']>().toEqualTypeOf<TeamAuditScopeRead | undefined>();
        expectTypeOf<TeamAuditArchiveDTO['scope']>().toEqualTypeOf<TeamAuditScope | undefined>();

        const archivedItems: TeamAuditArchiveDTO[] = [];
        let cursor: TeamAuditArchiveCursor | undefined;
        let pages = 0;
        while (true) {
          const page = await repo.findTeamArchivePage({
            teamId: teamA,
            cutoffDate: cutoff,
            cursor,
            limit: 3
          });
          pages += 1;
          archivedItems.push(...page.items);
          if (page.nextCursor === undefined) {
            break;
          }
          cursor = page.nextCursor;
        }

        expect(pages).toBe(2);
        expect(archivedItems.map((item) => item._id)).toEqual([
          legacyId,
          id1,
          id2,
          id4,
          nullResourcesId
        ]);
        expect(archivedItems[0]).toMatchObject({
          _id: legacyId,
          event: 'LEGACY_EVENT',
          resources: [{ appId: legacyAppId, appType: AppTypeEnum.workflowTool }],
          metadata: { legacyNote: 'raw' }
        });
        expect(typeof archivedItems[0]?.resources?.[0]?.appId).toBe('string');
        expect(Object.hasOwn(archivedItems[1], 'resources')).toBe(false);
        expect(archivedItems[1]?.resources).toBeUndefined();
        expect(Object.hasOwn(archivedItems[4], 'resources')).toBe(true);
        expect(archivedItems[4]?.resources).toBeNull();

        // 传入原始大写 collection datasetId / parentId 时，写入后冷归档与列表读出口均统一归一化为 24-hex 小写
        const mixedCaseArchiveTeam = createEntityId();
        const rawUpperDatasetId = createEntityId().toUpperCase();
        const rawUpperParentId = createEntityId().toUpperCase();
        const rawUpperColId = createEntityId().toUpperCase();
        await repo.create({
          data: {
            teamId: mixedCaseArchiveTeam,
            tmbId,
            timestamp: ts1,
            event: AuditEventEnum.CREATE_COLLECTION,
            resources: [
              {
                type: AuditResourceTypeEnum.collection,
                id: rawUpperColId,
                name: 'UpperCaseCol',
                datasetId: rawUpperDatasetId,
                parentId: rawUpperParentId
              }
            ]
          }
        });
        await repo.insertMany({
          items: [
            {
              teamId: mixedCaseArchiveTeam,
              tmbId,
              timestamp: ts2,
              event: AuditEventEnum.DELETE_COLLECTION,
              resources: [
                {
                  type: AuditResourceTypeEnum.collectionFolder,
                  id: rawUpperColId,
                  name: 'UpperCaseFolder',
                  datasetId: rawUpperDatasetId,
                  parentId: rawUpperParentId
                }
              ]
            }
          ]
        });
        const normalizedArchivePage = await repo.findTeamArchivePage({
          teamId: mixedCaseArchiveTeam,
          cutoffDate: cutoff,
          limit: 10
        });
        expect(normalizedArchivePage.items).toHaveLength(2);
        for (const item of normalizedArchivePage.items) {
          expect(item.resources?.[0]).toMatchObject({
            datasetId: rawUpperDatasetId.toLowerCase(),
            parentId: rawUpperParentId.toLowerCase()
          });
        }
        expect(await repo.deleteByTeam({ teamId: mixedCaseArchiveTeam })).toBe(2);

        // 列表展示读路径对显式 resources: null 仍保持省略语义
        const listPageForNull = await repo.findTeamPage({
          teamId: teamA,
          dateStart: ts3,
          dateEnd: ts3
        });
        expect(listPageForNull.list).toHaveLength(1);
        expect(Object.hasOwn(listPageForNull.list[0], 'resources')).toBe(false);

        // 越界游标短路返回空页
        expect(
          await repo.findTeamArchivePage({
            teamId: teamA,
            cutoffDate: cutoff,
            cursor: { timestamp: cutoff, id: id1 }
          })
        ).toEqual({ items: [] });

        // deleteByTeamAndIds 隔离他租户 ID；deleteByTeam 仅清目标租户
        const deleted = await repo.deleteByTeamAndIds({
          teamId: teamA,
          ids: [legacyId, id1, id2, id3]
        });
        expect(deleted).toBe(3);
        expect(await repo.deleteByTeam({ teamId: teamA })).toBe(3);
        expect(await repo.deleteByTeam({ teamId: teamB })).toBe(1);
      });

      it('batches non-tx deleteByTeam across 500-row limits, preserves other tenants, and rolls back external tx', async () => {
        const teamId = createEntityId();
        const otherTeamId = createEntityId();
        const tmbId = createEntityId();
        const baseTime = new Date('2026-06-02T00:00:00.000Z');
        const targetCount = 505;

        const targetItems = Array.from({ length: targetCount }, (_, idx) => ({
          teamId,
          tmbId,
          timestamp: new Date(baseTime.getTime() + idx * 10),
          event: AuditEventEnum.CREATE_APP,
          resources: [],
          metadata: {}
        }));
        await repo.insertMany({ items: targetItems });
        await repo.create({
          data: {
            teamId: otherTeamId,
            tmbId,
            timestamp: baseTime,
            event: AuditEventEnum.CREATE_APP,
            resources: [],
            metadata: {}
          }
        });

        const txDialect = backend.dialect === 'oceanbase' ? 'oceanbase' : 'mongo';
        await expect(
          runInTransaction(
            async (tx) => {
              expect(await repo.deleteByTeam({ teamId, tx })).toBe(targetCount);
              throw new Error('force rollback');
            },
            { dialect: txDialect, datasource: 'log' }
          )
        ).rejects.toThrow('force rollback');

        expect(
          await repo.countTeamLogs({
            teamId,
            dateStart: new Date(baseTime.getTime() - 1_000),
            dateEnd: new Date(baseTime.getTime() + 60_000)
          })
        ).toBe(targetCount);

        if (backend.dialect === 'oceanbase') {
          const obLogDb = getOceanBaseExecutor<TeamAuditsDatabase>({
            runtime: getDbRuntime('oceanbase'),
            datasource: 'log'
          });
          // 注入多租户噪声行并收集统计信息，避免小表或空表影响 DELETE LIMIT 500 的执行计划判断。
          const noiseRows = Array.from({ length: 600 }, (_, idx) => ({
            _id: createEntityId(),
            team_id: createEntityId(),
            tmb_id: createEntityId(),
            scope: null,
            timestamp: new Date(baseTime.getTime() + idx * 10),
            event: idx % 2 === 0 ? AuditEventEnum.CREATE_APP : AuditEventEnum.DELETE_APP,
            resources: null,
            metadata: '{}'
          }));
          for (let i = 0; i < noiseRows.length; i += 500) {
            await obLogDb
              .insertInto(TeamAuditTableName)
              .values(noiseRows.slice(i, i + 500))
              .execute();
          }
          await sql`ANALYZE TABLE \`operationlogs\``.execute(obLogDb);

          const explainCapture = createOceanBaseExplainCapture<TeamAuditsDatabase>({
            executor: obLogDb,
            repoToken: TeamAuditRepoToken,
            datasource: 'log'
          });
          let deletedCount = 0;
          const capturedQueries = await explainCapture.captureNonTx(async () => {
            deletedCount = await repo.deleteByTeam({ teamId });
          });
          expect(deletedCount).toBe(targetCount);
          expect(capturedQueries).toHaveLength(2);
          for (const q of capturedQueries) {
            const hasBoundLimit500 =
              /\blimit\s+\?/i.test(q.sql) && Number(q.parameters.at(-1)) === 500;
            const hasLiteralLimit500 = /\blimit\s+500\b/i.test(q.sql);
            expect(
              hasBoundLimit500 || hasLiteralLimit500,
              `expected explicit LIMIT 500 in SQL: ${q.sql} params=${JSON.stringify(q.parameters)}`
            ).toBe(true);
          }

          // 重灌 505 条目标行后按真实剩余行数逐批 EXPLAIN（505 行首页批 + 执行首批后剩余 5 行尾批），
          // 防止在目标行已被删空后再执行 EXPLAIN 导致索引断言失真。
          await repo.insertMany({ items: targetItems });
          await sql`ANALYZE TABLE \`operationlogs\``.execute(obLogDb);
          const batch1Plans = await explainCapture.explainQueries([capturedQueries[0]!]);
          expect(batch1Plans).toHaveLength(1);
          assertTeamScopedDeletePlan(batch1Plans[0]!.plan, batch1Plans[0]!.sql);

          await obLogDb.executeQuery(capturedQueries[0]!);
          const remainingAfterBatch1 = await obLogDb
            .selectFrom(TeamAuditTableName)
            .select(sql<string>`COUNT(*)`.as('cnt'))
            .where('team_id', '=', teamId)
            .executeTakeFirst();
          expect(Number(remainingAfterBatch1?.cnt ?? 0)).toBe(5);
          await sql`ANALYZE TABLE \`operationlogs\``.execute(obLogDb);
          const batch2Plans = await explainCapture.explainQueries([capturedQueries[1]!]);
          expect(batch2Plans).toHaveLength(1);
          assertTeamScopedDeletePlan(batch2Plans[0]!.plan, batch2Plans[0]!.sql);

          await obLogDb.executeQuery(capturedQueries[1]!);
          const totalAfterCleanup = await obLogDb
            .selectFrom(TeamAuditTableName)
            .select(sql<string>`COUNT(*)`.as('cnt'))
            .executeTakeFirst();
          expect(Number(totalAfterCleanup?.cnt ?? 0)).toBe(noiseRows.length + 1);
        } else {
          expect(await repo.deleteByTeam({ teamId })).toBe(targetCount);
        }

        expect(
          await repo.countTeamLogs({
            teamId,
            dateStart: new Date(baseTime.getTime() - 1_000),
            dateEnd: new Date(baseTime.getTime() + 60_000)
          })
        ).toBe(0);
        expect(
          await repo.countTeamLogs({
            teamId: otherTeamId,
            dateStart: new Date(baseTime.getTime() - 1_000),
            dateEnd: new Date(baseTime.getTime() + 60_000)
          })
        ).toBe(1);
      });

      it('skips unknown cross-version scope during cold archive while normalizing it to unknown on team list reads', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const ts1 = new Date('2026-05-01T00:00:00.000Z');
        const ts2 = new Date('2026-05-02T00:00:00.000Z');
        const ts3 = new Date('2026-05-03T00:00:00.000Z');
        const cutoff = new Date('2026-05-10T00:00:00.000Z');

        const futureScopeId = createEntityId();
        const memberScopeId = createEntityId();
        const systemScopeId = createEntityId();

        await ctx.insertRawRow({
          table: TeamAuditCollectionName,
          row:
            backend.dialect === 'mongo'
              ? {
                  _id: new Types.ObjectId(futureScopeId),
                  teamId: new Types.ObjectId(teamId),
                  tmbId: new Types.ObjectId(tmbId),
                  scope: 'future_scope',
                  timestamp: ts1,
                  event: AuditEventEnum.CREATE_APP,
                  metadata: { note: 'keep-original-scope-in-mongo' }
                }
              : {
                  _id: futureScopeId,
                  team_id: teamId,
                  tmb_id: tmbId,
                  scope: 'future_scope',
                  timestamp: ts1,
                  event: AuditEventEnum.CREATE_APP,
                  metadata: JSON.stringify({ note: 'keep-original-scope-in-mongo' })
                }
        });
        await repo.insertMany({
          items: [
            {
              _id: memberScopeId,
              teamId,
              tmbId,
              scope: 'member',
              timestamp: ts2,
              event: AuditEventEnum.LOGIN,
              metadata: { note: 'valid-member' }
            },
            {
              _id: systemScopeId,
              teamId,
              scope: 'system',
              timestamp: ts3,
              event: AuditEventEnum.SYNC_PENDING_LEAVE_TEAM_MEMBER,
              metadata: { memberName: 'Alice' }
            }
          ]
        });

        // 交互式列表读取将未知 scope 降级为 'unknown'，且保留全部记录与其余字段
        const listPage = await repo.findTeamPage({ teamId, dateStart: ts1, dateEnd: ts3 });
        expect(listPage.total).toBe(3);
        expect(listPage.list).toHaveLength(3);
        expect(listPage.list.find((item) => item._id === futureScopeId)).toEqual({
          _id: futureScopeId,
          teamId,
          tmbId,
          scope: UNKNOWN_ENUM_VALUE,
          timestamp: ts1,
          event: AuditEventEnum.CREATE_APP,
          metadata: { note: 'keep-original-scope-in-mongo' }
        });
        expect(listPage.list.find((item) => item._id === memberScopeId)?.scope).toBe('member');
        expect(listPage.list.find((item) => item._id === systemScopeId)?.scope).toBe('system');

        // 冷归档按 limit=1 翻页：跳过未识别 scope 记录但游标正常推进，仅返回可无损归档的合法记录
        const archivedItems: TeamAuditArchiveDTO[] = [];
        let cursor: TeamAuditArchiveCursor | undefined;
        while (true) {
          const page = await repo.findTeamArchivePage({
            teamId,
            cutoffDate: cutoff,
            cursor,
            limit: 1
          });
          archivedItems.push(...page.items);
          if (page.nextCursor === undefined) {
            break;
          }
          cursor = page.nextCursor;
        }

        expect(archivedItems.map((item) => ({ _id: item._id, scope: item.scope }))).toEqual([
          { _id: memberScopeId, scope: 'member' },
          { _id: systemScopeId, scope: 'system' }
        ]);

        // 模拟 pro 定时任务按归档返回 ID 删除后，未知 scope 原文档仍完整留在 MongoDB
        const deleted = await repo.deleteByTeamAndIds({
          teamId,
          ids: archivedItems.map((item) => item._id)
        });
        expect(deleted).toBe(2);

        if (backend.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<TeamAuditMongoDoc, Model<TeamAuditMongoDoc>>(
            teamAuditMongoCollection
          );
          const remainingRaw = await model.collection.findOne({
            _id: new Types.ObjectId(futureScopeId)
          });
          expect(remainingRaw).not.toBeNull();
          expect(remainingRaw?.scope).toBe('future_scope');
          expect(remainingRaw?.metadata).toEqual({ note: 'keep-original-scope-in-mongo' });
        } else {
          const remainingRow = await getObLogDb()
            .selectFrom(TeamAuditTableName)
            .select(['scope', 'metadata'])
            .where('_id', '=', futureScopeId)
            .executeTakeFirst();
          expect(remainingRow).toBeDefined();
          expect(remainingRow?.scope).toBe('future_scope');
        }
      });

      it('passes log transactions, rolls back on failure, and rejects mismatched main/foreign DbSession', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const now = await getDbServerNow();

        if (backend.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<TeamAuditMongoDoc, Model<TeamAuditMongoDoc>>(
            teamAuditMongoCollection
          );
          const createSpy = vi.spyOn(model, 'create');
          try {
            await runInTransaction(
              async (tx) => {
                await repo.create({
                  data: { teamId, tmbId, timestamp: now, event: AuditEventEnum.LOGIN },
                  tx
                });
              },
              { repos: [TeamAuditRepoToken], datasource: 'log' }
            );
            expect(createSpy.mock.calls[0]?.[1]).toMatchObject({
              session: expect.objectContaining({ inTransaction: expect.any(Function) })
            });
          } finally {
            createSpy.mockRestore();
          }
        } else {
          await runInTransaction(
            async (tx) => {
              expect(tx.dialect).toBe('oceanbase');
              await repo.create({
                data: { teamId, tmbId, timestamp: now, event: AuditEventEnum.LOGIN },
                tx
              });
            },
            { repos: [TeamAuditRepoToken], datasource: 'log' }
          );
        }
        expect(await repo.countTeamLogs({ teamId, dateStart: now, dateEnd: now })).toBe(1);

        // 2. 事务异常回滚丢弃写入
        await expect(
          runInTransaction(
            async (tx) => {
              await repo.create({
                data: { teamId, tmbId, timestamp: now, event: AuditEventEnum.CREATE_APP },
                tx
              });
              throw new Error('simulated audit tx rollback');
            },
            { repos: [TeamAuditRepoToken], datasource: 'log' }
          )
        ).rejects.toThrow('simulated audit tx rollback');
        expect(await repo.countTeamLogs({ teamId, dateStart: now, dateEnd: now })).toBe(1);

        if (backend.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<TeamAuditMongoDoc, Model<TeamAuditMongoDoc>>(
            teamAuditMongoCollection
          );
          const nonTxSession = await model.db.startSession();
          try {
            const { session: managedLogNonTx } = createManagedDbSession({
              dialect: 'mongo',
              datasource: 'log',
              nativeTx: nonTxSession
            });
            await repo.insertMany({
              items: [{ teamId, tmbId, timestamp: now, event: AuditEventEnum.CREATE_APP }],
              tx: managedLogNonTx
            });
            expect(
              await repo.countTeamLogs({
                teamId,
                dateStart: now,
                dateEnd: now,
                tx: managedLogNonTx
              })
            ).toBe(2);
          } finally {
            await nonTxSession.endSession();
          }
        }

        const foreignDialectTx = createManagedDbSession({
          dialect: backend.dialect === 'mongo' ? 'oceanbase' : 'mongo',
          datasource: 'log',
          nativeTx: { engine: 'foreign-mock' }
        }).session;
        await expect(
          repo.findTeamPage({ teamId, dateStart: now, dateEnd: now, tx: foreignDialectTx })
        ).rejects.toThrow(/dialect mismatch/i);
        await expect(
          repo.insertMany({
            items: [
              { teamId: 'invalid-team-id', tmbId, timestamp: now, event: AuditEventEnum.LOGIN }
            ],
            tx: foreignDialectTx
          })
        ).rejects.toThrow(DbConfigurationError);

        // 4. 传入 main 数据源 DbSession 必须严格拒绝（含空入参短路路径与非法入参路径）
        await runInTransaction(
          async (mainTx) => {
            await expect(repo.insertMany({ items: [], tx: mainTx })).rejects.toThrow(
              /datasource mismatch/i
            );
            await expect(
              repo.insertMany({
                items: [
                  { teamId: 'invalid-team-id', tmbId, timestamp: now, event: AuditEventEnum.LOGIN }
                ],
                tx: mainTx
              })
            ).rejects.toThrow(DbConfigurationError);
            await expect(
              repo.findTeamPage({ teamId, dateStart: now, dateEnd: now, tx: mainTx })
            ).rejects.toThrow(/datasource mismatch/i);
            await expect(repo.deleteByTeam({ teamId, tx: mainTx })).rejects.toThrow(
              /datasource mismatch/i
            );
          },
          { datasource: 'main' }
        );
      });

      it('preserves Date instances with ms precision in cancellation & admin-delete metadata while leaving plain ISO strings untouched across all read/write exits', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const targetUserId = createEntityId();
        const operatorUserId = createEntityId();

        const requestedAt = new Date('2026-01-02T03:04:05.123Z');
        const scheduledCancelAt = new Date('2026-01-17T03:04:05.456Z');
        const finalizedAt = new Date('2026-01-17T03:05:06.789Z');
        const plainIsoValue = '2026-01-02T03:04:05.123Z';

        const tsSubmit = new Date('2026-01-02T03:04:05.123Z');
        const tsCancel = new Date('2026-01-03T03:04:05.123Z');
        const tsFinalize = new Date('2026-01-17T03:05:06.789Z');
        const tsAdminDelete = new Date('2026-01-18T04:05:06.123Z');
        const tsNonDateEvent = new Date('2026-01-19T04:05:06.123Z');
        const dateStart = new Date('2026-01-01T00:00:00.000Z');
        const dateEnd = new Date('2026-01-20T00:00:00.000Z');
        const archiveCutoff = new Date('2026-02-01T00:00:00.000Z');

        const assertMetadataShape = (
          metadata: Record<string, unknown>,
          expectedDates: ReadonlyArray<[string, Date]>
        ) => {
          for (const [key, expectedDate] of expectedDates) {
            const actual = metadata[key];
            expect(actual, `${key} should be Date`).toBeInstanceOf(Date);
            expect((actual as Date).getTime(), `${key} ms mismatch`).toBe(expectedDate.getTime());
          }
          expect(typeof metadata.rawIsoString).toBe('string');
          expect(metadata.rawIsoString).toBe(plainIsoValue);
        };

        // 1. 单条写入 create() 覆盖 ACCOUNT_CANCELLATION_SUBMIT 与 ADMIN_DELETE_USER
        const createdSubmit = await repo.create({
          data: {
            teamId,
            tmbId,
            timestamp: tsSubmit,
            event: AuditEventEnum.ACCOUNT_CANCELLATION_SUBMIT,
            metadata: {
              userId: targetUserId,
              operatorUserId,
              operatorType: 'self',
              requestSource: 'self',
              verificationMethod: 'email',
              affectedTeamIds: [teamId],
              requestedAt,
              scheduledCancelAt,
              rawIsoString: plainIsoValue
            }
          }
        });
        assertMetadataShape(createdSubmit.metadata, [
          ['requestedAt', requestedAt],
          ['scheduledCancelAt', scheduledCancelAt]
        ]);

        const createdAdminDelete = await repo.create({
          data: {
            teamId,
            tmbId,
            timestamp: tsAdminDelete,
            event: AdminAuditEventEnum.ADMIN_DELETE_USER,
            metadata: {
              userId: targetUserId,
              userName: 'cancel-user',
              operatorUserId,
              operatorType: 'admin',
              requestSource: 'admin',
              requestedAt,
              scheduledCancelAt,
              rawIsoString: plainIsoValue
            }
          }
        });
        assertMetadataShape(createdAdminDelete.metadata, [
          ['requestedAt', requestedAt],
          ['scheduledCancelAt', scheduledCancelAt]
        ]);

        // 2. 批量写入 insertMany() 覆盖 ACCOUNT_CANCELLATION_CANCEL、ACCOUNT_CANCELLATION_FINALIZE 与普通事件同名键对照
        const cancelId = createEntityId();
        const finalizeId = createEntityId();
        const loginControlId = createEntityId();
        await repo.insertMany({
          items: [
            {
              _id: cancelId,
              teamId,
              tmbId,
              timestamp: tsCancel,
              event: AuditEventEnum.ACCOUNT_CANCELLATION_CANCEL,
              metadata: {
                userId: targetUserId,
                operatorUserId,
                operatorType: 'self',
                requestSource: 'self',
                requestedAt,
                scheduledCancelAt,
                rawIsoString: plainIsoValue
              }
            },
            {
              _id: finalizeId,
              teamId,
              tmbId,
              timestamp: tsFinalize,
              event: AuditEventEnum.ACCOUNT_CANCELLATION_FINALIZE,
              metadata: {
                userId: targetUserId,
                operatorUserId,
                operatorType: 'system',
                requestSource: 'self',
                requestedAt,
                scheduledCancelAt,
                finalizedAt,
                rawIsoString: plainIsoValue
              }
            },
            {
              _id: loginControlId,
              teamId,
              tmbId,
              timestamp: tsNonDateEvent,
              event: AuditEventEnum.LOGIN,
              metadata: {
                requestedAt: plainIsoValue,
                rawIsoString: plainIsoValue
              }
            }
          ]
        });

        // 3. findTeamPage()
        const teamPage = await repo.findTeamPage({ teamId, dateStart, dateEnd, limit: 20 });
        expect(teamPage.total).toBe(4);
        const submitFromPage = teamPage.list.find((item) => item._id === createdSubmit._id)!;
        const cancelFromPage = teamPage.list.find((item) => item._id === cancelId)!;
        const finalizeFromPage = teamPage.list.find((item) => item._id === finalizeId)!;
        const loginFromPage = teamPage.list.find((item) => item._id === loginControlId)!;

        assertMetadataShape(submitFromPage.metadata, [
          ['requestedAt', requestedAt],
          ['scheduledCancelAt', scheduledCancelAt]
        ]);
        assertMetadataShape(cancelFromPage.metadata, [
          ['requestedAt', requestedAt],
          ['scheduledCancelAt', scheduledCancelAt]
        ]);
        assertMetadataShape(finalizeFromPage.metadata, [
          ['requestedAt', requestedAt],
          ['scheduledCancelAt', scheduledCancelAt],
          ['finalizedAt', finalizedAt]
        ]);
        expect(typeof loginFromPage.metadata.requestedAt).toBe('string');
        expect(loginFromPage.metadata.requestedAt).toBe(plainIsoValue);

        // 4. findTeamLogsByIds()
        const teamByIds = await repo.findTeamLogsByIds({
          teamId,
          ids: [createdSubmit._id, cancelId, finalizeId, loginControlId]
        });
        expect(teamByIds).toHaveLength(4);
        assertMetadataShape(teamByIds[0]!.metadata, [
          ['requestedAt', requestedAt],
          ['scheduledCancelAt', scheduledCancelAt]
        ]);

        // 0000..0099 年份严格公历校验：闰年 0000-02-29（旧 Date.UTC 会误映射为非闰年 1900）与 0050-06-15 正常还原 Date；
        // 平年 0050-02-29 挂在受控 Date 字段上仍保持原始字符串，不被误解析进位为 0050-03-01。
        const yearZeroLeap = new Date('0000-02-29T00:00:00.000Z');
        const year50Date = new Date('0050-06-15T12:00:00.000Z');
        const invalidYear50Leap = '0050-02-29T00:00:00.000Z';
        const earlyYearRecord = await repo.create({
          data: {
            teamId,
            tmbId,
            timestamp: new Date(tsSubmit.getTime() + 1_000),
            event: AuditEventEnum.ACCOUNT_CANCELLATION_SUBMIT,
            metadata: {
              userId: targetUserId,
              requestSource: 'self',
              requestedAt: yearZeroLeap,
              scheduledCancelAt: year50Date,
              rawIsoString: plainIsoValue
            }
          }
        });
        const invalidLeapRecord = await repo.create({
          data: {
            teamId,
            tmbId,
            timestamp: new Date(tsSubmit.getTime() + 1_500),
            event: AuditEventEnum.ACCOUNT_CANCELLATION_SUBMIT,
            metadata: {
              userId: targetUserId,
              requestSource: 'self',
              requestedAt: invalidYear50Leap
            }
          }
        });
        const earlyYearRead = await repo.findTeamLogsByIds({
          teamId,
          ids: [earlyYearRecord._id, invalidLeapRecord._id]
        });
        expect(earlyYearRead).toHaveLength(2);
        assertMetadataShape(earlyYearRead[0]!.metadata, [
          ['requestedAt', yearZeroLeap],
          ['scheduledCancelAt', year50Date]
        ]);
        expect(earlyYearRead[1]!.metadata.requestedAt).toBe(invalidYear50Leap);
        assertMetadataShape(teamByIds[1]!.metadata, [
          ['requestedAt', requestedAt],
          ['scheduledCancelAt', scheduledCancelAt]
        ]);
        assertMetadataShape(teamByIds[2]!.metadata, [
          ['requestedAt', requestedAt],
          ['scheduledCancelAt', scheduledCancelAt],
          ['finalizedAt', finalizedAt]
        ]);
        expect(typeof teamByIds[3]!.metadata.requestedAt).toBe('string');
        expect(teamByIds[3]!.metadata.requestedAt).toBe(plainIsoValue);

        // 5. findAdminPage() 与 findAdminLogsByIds()
        const adminPage = await repo.findAdminPage({
          dateStart,
          dateEnd,
          tmbIds: [tmbId],
          events: [AdminAuditEventEnum.ADMIN_DELETE_USER]
        });
        expect(adminPage.total).toBe(1);
        assertMetadataShape(adminPage.list[0]!.metadata, [
          ['requestedAt', requestedAt],
          ['scheduledCancelAt', scheduledCancelAt]
        ]);

        const adminByIds = await repo.findAdminLogsByIds({ ids: [createdAdminDelete._id] });
        expect(adminByIds).toHaveLength(1);
        assertMetadataShape(adminByIds[0]!.metadata, [
          ['requestedAt', requestedAt],
          ['scheduledCancelAt', scheduledCancelAt]
        ]);

        // 6. findTeamArchivePage()
        const archivePage = await repo.findTeamArchivePage({
          teamId,
          cutoffDate: archiveCutoff,
          limit: 20
        });
        expect(archivePage.items).toHaveLength(7);
        const archivedEarlyYear = archivePage.items.find(
          (item) => item._id === earlyYearRecord._id
        )!;
        const archivedInvalidLeap = archivePage.items.find(
          (item) => item._id === invalidLeapRecord._id
        )!;
        assertMetadataShape(archivedEarlyYear.metadata, [
          ['requestedAt', yearZeroLeap],
          ['scheduledCancelAt', year50Date]
        ]);
        expect(archivedInvalidLeap.metadata.requestedAt).toBe(invalidYear50Leap);
        const archivedSubmit = archivePage.items.find((item) => item._id === createdSubmit._id)!;
        const archivedCancel = archivePage.items.find((item) => item._id === cancelId)!;
        const archivedFinalize = archivePage.items.find((item) => item._id === finalizeId)!;
        const archivedAdminDelete = archivePage.items.find(
          (item) => item._id === createdAdminDelete._id
        )!;
        const archivedLogin = archivePage.items.find((item) => item._id === loginControlId)!;

        assertMetadataShape(archivedSubmit.metadata, [
          ['requestedAt', requestedAt],
          ['scheduledCancelAt', scheduledCancelAt]
        ]);
        assertMetadataShape(archivedCancel.metadata, [
          ['requestedAt', requestedAt],
          ['scheduledCancelAt', scheduledCancelAt]
        ]);
        assertMetadataShape(archivedFinalize.metadata, [
          ['requestedAt', requestedAt],
          ['scheduledCancelAt', scheduledCancelAt],
          ['finalizedAt', finalizedAt]
        ]);
        assertMetadataShape(archivedAdminDelete.metadata, [
          ['requestedAt', requestedAt],
          ['scheduledCancelAt', scheduledCancelAt]
        ]);
        expect(typeof archivedLogin.metadata.requestedAt).toBe('string');
        expect(archivedLogin.metadata.requestedAt).toBe(plainIsoValue);

        // 7. OceanBase 边界保护：非严格 ISO 日期文本或越界日历（如 2026-02-30）保持原字符串不强转
        if (backend.dialect === 'oceanbase') {
          const invalidIsoId = createEntityId();
          await ctx.insertRawRow({
            table: TeamAuditCollectionName,
            row: {
              _id: invalidIsoId,
              team_id: teamId,
              tmb_id: tmbId,
              timestamp: tsNonDateEvent,
              event: AuditEventEnum.ACCOUNT_CANCELLATION_SUBMIT,
              metadata: JSON.stringify({
                requestedAt: '2026-02-30T03:04:05.123Z',
                scheduledCancelAt: 'not-an-iso-date',
                rawIsoString: plainIsoValue
              })
            }
          });
          const [edgeItem] = await repo.findTeamLogsByIds({ teamId, ids: [invalidIsoId] });
          expect(edgeItem?.metadata).toEqual({
            requestedAt: '2026-02-30T03:04:05.123Z',
            scheduledCancelAt: 'not-an-iso-date',
            rawIsoString: plainIsoValue
          });
        }
      });
    });
  }
});

describe('TeamAuditRepository separate log database, legacy index upgrade, explain & hybrid mode', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('routes exclusively to logClient in logMode=separate, upgrades legacy indexes in-place, and avoids COLLSCAN/blocking SORT in explain', async () => {
    const harness = await createMongoTestHarness({
      collections: [],
      logCollections: [],
      logMode: 'separate'
    });

    try {
      const logClient = harness.logClient!;
      const mainDb = harness.client.connection.db!;
      const logDb = logClient.connection.db!;

      // 1. 验证旧版 2-arg model('operationLogs', legacySchema) 物理集合名完全一致（在隔离 Mongoose 实例上校验避免污染 DAL binder）
      const legacyProbeClient = new Mongoose();
      const legacyModel = legacyProbeClient.model('operationLogs', buildLegacyTeamAuditSchema());
      expect(legacyModel.collection.name).toBe(TeamAuditCollectionName);

      const { liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: logClient,
        collection: teamAuditMongoCollection,
        legacyIndexes: [
          { key: { teamId: 1, timestamp: -1, _id: -1 } },
          { key: { teamId: 1, tmbId: 1, event: 1 } },
          { key: { event: 1, _id: -1 } },
          { key: { timestamp: 1, teamId: 1 } }
        ]
      });
      expect(liveIndexes.map((idx) => idx.name).sort()).toEqual([
        '_id_',
        'event_1__id_-1',
        'teamId_1_timestamp_-1__id_-1',
        'teamId_1_tmbId_1_event_1',
        'timestamp_1_teamId_1'
      ]);

      const inspect = await inspectMongoIndexes({
        client: logClient,
        collections: [teamAuditMongoCollection],
        datasource: 'log'
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);

      // 2. 写入样本数据验证 logMode='separate' 物理隔离及全查询路径 explain 执行计划
      const repo = injectRepo(TeamAuditRepoToken);
      const dbNow = await getMongoServerTime(logClient);
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const start = new Date(dbNow.getTime() - 10 * 24 * 3600_000);
      const cutoff = new Date(dbNow.getTime() + 1000);

      await repo.insertMany({
        items: Array.from({ length: 12 }, (_, idx) => ({
          teamId,
          tmbId,
          timestamp: new Date(dbNow.getTime() - idx * 60_000),
          event: idx === 0 ? AdminAuditEventEnum.ADMIN_LOGIN : AuditEventEnum.LOGIN,
          metadata: { idx }
        }))
      });

      expect(await mainDb.listCollections({ name: TeamAuditCollectionName }).toArray()).toEqual([]);
      expect(await logDb.collection(TeamAuditCollectionName).countDocuments()).toBe(12);

      const boundModel = harness.getModel(teamAuditMongoCollection);

      // 2a. findTeamPage 主分页查询命中 teamId_1_timestamp_-1__id_-1（零 COLLSCAN、零阻塞 SORT）
      const teamPageExplain = await captureAndExplainMongoQuery({
        model: boundModel,
        method: 'find',
        run: () => repo.findTeamPage({ teamId, dateStart: start, dateEnd: cutoff, limit: 5 })
      });
      expect(teamPageExplain.explain.hasCollscan).toBe(false);
      expect(teamPageExplain.explain.hasSort).toBe(false);
      expect(teamPageExplain.explain.usesIndex('teamId_1_timestamp_-1__id_-1')).toBe(true);

      // 2b. findTeamLogIds 导出 ID 快照命中 teamId_1_timestamp_-1__id_-1
      const logIdsExplain = await captureAndExplainMongoQuery({
        model: boundModel,
        method: 'find',
        run: () => repo.findTeamLogIds({ teamId, dateStart: start, dateEnd: cutoff, limit: 10 })
      });
      expect(logIdsExplain.explain.hasCollscan).toBe(false);
      expect(logIdsExplain.explain.hasSort).toBe(false);

      // 2c. findTeamArchivePage 第 1 页与第 2 页游标翻页均命中索引且零内存 SORT
      const archivePage1Explain = await captureAndExplainMongoQuery({
        model: boundModel,
        method: 'find',
        run: () => repo.findTeamArchivePage({ teamId, cutoffDate: cutoff, limit: 4 })
      });
      expect(archivePage1Explain.explain.hasCollscan).toBe(false);
      expect(archivePage1Explain.explain.hasSort).toBe(false);

      const page1 = await repo.findTeamArchivePage({ teamId, cutoffDate: cutoff, limit: 4 });
      expect(page1.nextCursor).toBeDefined();

      const archivePage2Explain = await captureAndExplainMongoQuery({
        model: boundModel,
        method: 'find',
        run: () =>
          repo.findTeamArchivePage({
            teamId,
            cutoffDate: cutoff,
            cursor: page1.nextCursor,
            limit: 4
          })
      });
      expect(archivePage2Explain.explain.hasCollscan).toBe(false);
      expect(archivePage2Explain.explain.hasSort).toBe(false);

      // 2d. findAdminPage 单事件筛选命中 event_1__id_-1
      const adminExplain = await captureAndExplainMongoQuery({
        model: boundModel,
        method: 'find',
        run: () => repo.findAdminPage({ events: [AdminAuditEventEnum.ADMIN_LOGIN], limit: 5 })
      });
      expect(adminExplain.explain.hasCollscan).toBe(false);
      expect(adminExplain.explain.hasSort).toBe(false);
      expect(adminExplain.explain.usesIndex('event_1__id_-1')).toBe(true);

      // 2e. existsByTeamBefore 与 findDistinctTeamIdsAtOrBefore 均命中索引
      const existsExplain = await captureAndExplainMongoQuery({
        model: boundModel,
        method: 'findOne',
        run: () => repo.existsByTeamBefore({ teamId, cutoffDate: cutoff })
      });
      expect(existsExplain.explain.hasCollscan).toBe(false);

      const aggregateSpy = vi.spyOn(boundModel, 'aggregate');
      try {
        await repo.findDistinctTeamIdsAtOrBefore({ cutoffDate: cutoff });
        expect(aggregateSpy).toHaveBeenCalledTimes(1);
        const capturedPipeline = aggregateSpy.mock.calls[0]?.[0];
        const rawAggregateExplain = await boundModel
          .aggregate(capturedPipeline)
          .explain('executionStats');
        const distinctExplain = inspectMongoExplainResult(rawAggregateExplain);
        expect(distinctExplain.hasCollscan).toBe(false);
        expect(distinctExplain.usesIndex('timestamp_1_teamId_1')).toBe(true);
      } finally {
        aggregateSpy.mockRestore();
      }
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
      tables: [TeamAuditTableName],
      ddls: [],
      logMode: 'separate'
    });

    try {
      await sql.raw(TEAM_AUDIT_OCEANBASE_DDL).execute(harness.logDb);

      const mainTablesRes = await sql<{ cnt: string }>`
        SELECT COUNT(*) AS \`cnt\`
        FROM information_schema.tables
        WHERE table_schema = DATABASE()
          AND table_name = ${TeamAuditTableName}
      `.execute(harness.db);
      expect(Number(mainTablesRes.rows[0]?.cnt ?? 0)).toBe(0);

      const repo = injectRepo(TeamAuditRepoToken);
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const now = new Date();

      await repo.create({
        data: { teamId, tmbId, timestamp: now, event: AuditEventEnum.LOGIN }
      });
      const logCountRes = await sql<{ cnt: string }>`
        SELECT COUNT(*) AS \`cnt\` FROM \`operationlogs\` WHERE \`team_id\` = ${teamId}
      `.execute(harness.logDb);
      expect(Number(logCountRes.rows[0]?.cnt ?? 0)).toBe(1);

      await runInTransaction(
        async (logTx) => {
          expect(logTx.datasource).toBe('log');
          await repo.create({
            data: { teamId, tmbId, timestamp: now, event: AuditEventEnum.CREATE_APP },
            tx: logTx
          });
        },
        { dialect: 'oceanbase', datasource: 'log' }
      );
      expect(await repo.countTeamLogs({ teamId, dateStart: now, dateEnd: now })).toBe(2);

      await expect(
        runInTransaction(
          async (logTx) => {
            await repo.create({
              data: { teamId, tmbId, timestamp: now, event: AuditEventEnum.DELETE_APP },
              tx: logTx
            });
            throw new Error('simulated ob separate audit rollback');
          },
          { dialect: 'oceanbase', datasource: 'log' }
        )
      ).rejects.toThrow('simulated ob separate audit rollback');
      expect(await repo.countTeamLogs({ teamId, dateStart: now, dateEnd: now })).toBe(2);

      await runInTransaction(
        async (mainTx) => {
          expect(mainTx.datasource).toBe('main');
          await expect(repo.insertMany({ items: [], tx: mainTx })).rejects.toThrow(
            /datasource mismatch/i
          );
          await expect(
            repo.insertMany({
              items: [
                { teamId: 'invalid-team-id', tmbId, timestamp: now, event: AuditEventEnum.LOGIN }
              ],
              tx: mainTx
            })
          ).rejects.toThrow(DbConfigurationError);
          await expect(
            repo.findTeamPage({ teamId, dateStart: now, dateEnd: now, tx: mainTx })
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
        repo.findTeamPage({ teamId, dateStart: now, dateEnd: now, tx: foreignMongoSession })
      ).rejects.toThrow(/dialect mismatch/i);
      await expect(
        repo.insertMany({
          items: [
            { teamId: 'invalid-team-id', tmbId, timestamp: now, event: AuditEventEnum.LOGIN }
          ],
          tx: foreignMongoSession
        })
      ).rejects.toThrow(DbConfigurationError);
    } finally {
      await harness.close();
    }
  }, 90_000);

  it('uses expected SeekDB indexes in EXPLAIN for core team, admin, and archive audit queries', async () => {
    const uri = process.env.FASTGPT_TEST_OCEANBASE_URI;
    if (uri === undefined || uri.trim().length === 0) {
      if (process.env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1') {
        throw new Error(
          'FASTGPT_TEST_REQUIRED_OCEANBASE=1 requires FASTGPT_TEST_OCEANBASE_URI for teamAudit EXPLAIN test'
        );
      }
      return;
    }

    const harness = await createOceanBaseTestHarness({
      uri,
      tables: [TeamAuditTableName],
      ddls: [TEAM_AUDIT_OCEANBASE_DDL]
    });

    try {
      const obLogDb = getOceanBaseExecutor<TeamAuditsDatabase>({
        runtime: getDbRuntime('oceanbase'),
        datasource: 'log'
      });
      const repo = injectRepo(TeamAuditRepoToken);
      const targetTeamId = createEntityId();
      const targetTmbId = createEntityId();
      const baseTime = new Date('2026-10-10T12:00:00.000Z');
      const dateStart = new Date('2026-10-10T11:00:00.000Z');
      const dateEnd = new Date('2026-10-10T13:00:00.000Z');
      const earlyArchiveTime = new Date('2026-10-10T09:00:00.000Z');
      const earlyArchiveCutoff = new Date('2026-10-10T10:00:00.000Z');
      const earlyArchiveTeamId = createEntityId();
      const targetArchiveId1 = createEntityId();
      const targetArchiveId2 = createEntityId();
      const [sortedArchiveId1, sortedArchiveId2] = [targetArchiveId1, targetArchiveId2].sort();

      await obLogDb
        .insertInto(TeamAuditTableName)
        .values([
          {
            _id: createEntityId(),
            team_id: earlyArchiveTeamId,
            tmb_id: targetTmbId,
            scope: null,
            timestamp: earlyArchiveTime,
            event: AuditEventEnum.LOGIN,
            resources: null,
            metadata: '{}'
          },
          {
            _id: sortedArchiveId1!,
            team_id: targetTeamId,
            tmb_id: targetTmbId,
            scope: null,
            timestamp: baseTime,
            event: AuditEventEnum.LOGIN,
            resources: null,
            metadata: '{}'
          },
          {
            _id: sortedArchiveId2!,
            team_id: targetTeamId,
            tmb_id: targetTmbId,
            scope: null,
            timestamp: baseTime,
            event: AuditEventEnum.LOGIN,
            resources: null,
            metadata: '{}'
          },
          {
            _id: createEntityId(),
            team_id: SYSTEM_ADMIN_AUDIT_TEAM_ID,
            tmb_id: targetTmbId,
            scope: null,
            timestamp: baseTime,
            event: AdminAuditEventEnum.ADMIN_LOGIN,
            resources: null,
            metadata: '{}'
          }
        ])
        .execute();

      // 在查询窗口 [dateStart, dateEnd] 内写入足量他团队同类 CREATE_APP/DELETE_APP/LOGIN 噪声行，
      // 确保 targetTeamId 与 bulkTeamId（505 行）在窗口内具备真实团队选择性，避免 SeekDB 1.0.1.0 误选低选择性的 evt/ts 索引。
      const inWindowEvents = [
        AuditEventEnum.CREATE_APP,
        AuditEventEnum.DELETE_APP,
        AuditEventEnum.LOGIN
      ] as const;
      const inWindowNoiseRows = Array.from({ length: 3_600 }, (_, idx) => ({
        _id: createEntityId(),
        team_id: createEntityId(),
        tmb_id: createEntityId(),
        scope: null,
        timestamp: new Date(dateStart.getTime() + (idx + 1) * 1_800),
        event: inWindowEvents[idx % inWindowEvents.length]!,
        resources: null,
        metadata: '{}'
      }));
      for (let i = 0; i < inWindowNoiseRows.length; i += 500) {
        await obLogDb
          .insertInto(TeamAuditTableName)
          .values(inWindowNoiseRows.slice(i, i + 500))
          .execute();
      }

      // 另在归档截止 dateEnd 之后保留他团队近期噪声行，体现归档截止 timestamp < dateEnd 的时间选择性。
      const postWindowNoiseRows = Array.from({ length: 1_800 }, (_, idx) => ({
        _id: createEntityId(),
        team_id: createEntityId(),
        tmb_id: createEntityId(),
        scope: null,
        timestamp: new Date(dateEnd.getTime() + (idx + 1) * 1_000),
        event: idx % 2 === 0 ? AuditEventEnum.CREATE_APP : AuditEventEnum.DELETE_APP,
        resources: null,
        metadata: '{}'
      }));
      for (let i = 0; i < postWindowNoiseRows.length; i += 500) {
        await obLogDb
          .insertInto(TeamAuditTableName)
          .values(postWindowNoiseRows.slice(i, i + 500))
          .execute();
      }

      // 写入独立租户 bulkTeamId 的 505 条命中行，既保持 targetTeamId/bulkTeamId 选择性又触发 mergeChunkedAuditKeys 的 batchSize=500 翻批 keyset OR 分支。
      const bulkTeamId = createEntityId();
      const multiChunkRows = Array.from({ length: 505 }, (_, idx) => ({
        _id: createEntityId(),
        team_id: bulkTeamId,
        tmb_id: targetTmbId,
        scope: null,
        timestamp: new Date(baseTime.getTime() - (idx + 1) * 10),
        event: AuditEventEnum.CREATE_APP,
        resources: null,
        metadata: '{}'
      }));
      await obLogDb.insertInto(TeamAuditTableName).values(multiChunkRows).execute();

      // 另在查询窗口外写入历史管理员登录噪声行，验证带时间窗的管理端查询严格命中 fg_op_log_evt_ts_id（而非 fg_op_log_evt_id 或 fg_op_log_ts_team）。
      const historicalAdminNoiseRows = Array.from({ length: 200 }, (_, idx) => ({
        _id: createEntityId(),
        team_id: SYSTEM_ADMIN_AUDIT_TEAM_ID,
        tmb_id: createEntityId(),
        scope: null,
        timestamp: new Date(dateStart.getTime() - (idx + 1) * 60_000),
        event: AdminAuditEventEnum.ADMIN_LOGIN,
        resources: null,
        metadata: '{}'
      }));
      await obLogDb.insertInto(TeamAuditTableName).values(historicalAdminNoiseRows).execute();

      await sql`ANALYZE TABLE \`operationlogs\``.execute(obLogDb);

      const archivePage1 = await repo.findTeamArchivePage({
        teamId: targetTeamId,
        cutoffDate: dateEnd,
        limit: 1
      });
      expect(archivePage1.nextCursor).toBeDefined();

      const multiChunkTmbIds = [
        targetTmbId,
        ...Array.from({ length: 500 }, () => createEntityId())
      ];

      const explainCases: Array<{
        name: string;
        run: () => Promise<unknown>;
        expectedPageIndex: RegExp;
        expectedCursorOrIndex?: RegExp;
        expectedCountIndex?: RegExp;
        expectIdLookup?: boolean;
        assertWideTmbChunkCoveringIndex?: boolean;
      }> = [
        {
          name: 'findTeamPage',
          run: () =>
            repo.findTeamPage({
              teamId: targetTeamId,
              dateStart,
              dateEnd,
              offset: 0,
              limit: 10
            }),
          expectedPageIndex: /fg_op_log_team_ts_id/,
          expectedCountIndex: /fg_op_log_team_ts_id/
        },
        {
          name: 'findTeamPage (filtered)',
          run: () =>
            repo.findTeamPage({
              teamId: targetTeamId,
              dateStart,
              dateEnd,
              tmbIds: [targetTmbId],
              events: [AuditEventEnum.LOGIN],
              offset: 0,
              limit: 10
            }),
          expectedPageIndex: /fg_op_log_team_ts_id|fg_op_log_team_tmb_evt/,
          expectedCountIndex: /fg_op_log_team_ts_id|fg_op_log_team_tmb_evt/
        },
        {
          name: 'findTeamPage (multi-chunk keyset OR)',
          run: () =>
            repo.findTeamPage({
              teamId: bulkTeamId,
              dateStart,
              dateEnd,
              tmbIds: multiChunkTmbIds,
              offset: 500,
              limit: 5
            }),
          expectedPageIndex: /fg_op_log_team_ts_id|fg_op_log_team_tmb_evt/,
          expectedCursorOrIndex: /fg_op_log_team_ts_id|fg_op_log_team_tmb_evt/,
          expectedCountIndex: /fg_op_log_team_ts_id|fg_op_log_team_tmb_evt/,
          expectIdLookup: true,
          assertWideTmbChunkCoveringIndex: true
        },
        {
          name: 'findAdminPage',
          run: () =>
            repo.findAdminPage({
              dateStart,
              dateEnd,
              events: [AdminAuditEventEnum.ADMIN_LOGIN],
              offset: 0,
              limit: 10
            }),
          expectedPageIndex: /fg_op_log_evt_ts_id/,
          expectedCountIndex: /fg_op_log_evt_ts_id/
        },
        {
          name: 'findTeamArchivePage',
          run: () =>
            repo.findTeamArchivePage({
              teamId: targetTeamId,
              cutoffDate: dateEnd,
              limit: 10
            }),
          expectedPageIndex: /fg_op_log_team_ts_id/
        },
        {
          name: 'findTeamArchivePage (page 2 cursor OR)',
          run: () =>
            repo.findTeamArchivePage({
              teamId: targetTeamId,
              cutoffDate: dateEnd,
              cursor: archivePage1.nextCursor,
              limit: 1
            }),
          expectedPageIndex: /fg_op_log_team_ts_id/,
          expectedCursorOrIndex: /fg_op_log_team_ts_id/
        }
      ];

      const explainCapture = createOceanBaseExplainCapture<TeamAuditsDatabase>({
        executor: obLogDb,
        repoToken: TeamAuditRepoToken,
        datasource: 'log'
      });
      for (const {
        name,
        run,
        expectedPageIndex,
        expectedCursorOrIndex,
        expectedCountIndex,
        expectIdLookup,
        assertWideTmbChunkCoveringIndex
      } of explainCases) {
        const capturedQueries = await explainCapture.captureNonTx(run);
        const nonInsertQueries = capturedQueries.filter(
          (query) => !/^\s*insert\b/i.test(query.sql)
        );
        const queryPlans = await explainCapture.explainQueries(capturedQueries);
        expect(queryPlans.length, `no query captured for ${name}`).toBeGreaterThan(0);
        expect(queryPlans).toHaveLength(nonInsertQueries.length);
        for (const entry of queryPlans) {
          expect(entry.plan, `full scan in ${name}: ${entry.sql}`).not.toMatch(/TABLE FULL SCAN/i);
        }
        const orderedLimitPlans = queryPlans.filter((item) => {
          const lowerSql = item.sql.toLowerCase();
          return lowerSql.includes('order by') && lowerSql.includes('limit');
        });
        if (expectedCursorOrIndex !== undefined) {
          const cursorOrPlans = orderedLimitPlans.filter((item) =>
            item.sql.toLowerCase().includes(' or ')
          );
          expect(cursorOrPlans.length, `missing cursor OR query for ${name}`).toBeGreaterThan(0);
          for (const cursorPlan of cursorOrPlans) {
            expect(
              cursorPlan.plan,
              `cursor OR plan mismatch for ${name}: ${cursorPlan.sql}`
            ).toMatch(expectedCursorOrIndex);
          }
          const firstPagePlans = orderedLimitPlans.filter(
            (item) => !item.sql.toLowerCase().includes(' or ')
          );
          for (const firstPagePlan of firstPagePlans) {
            expect(
              firstPagePlan.plan,
              `first-page plan mismatch for ${name}: ${firstPagePlan.sql}`
            ).toMatch(expectedPageIndex);
          }
        } else {
          expect(orderedLimitPlans.length, `missing page query for ${name}`).toBeGreaterThan(0);
          for (const pagePlan of orderedLimitPlans) {
            expect(pagePlan.plan, `page plan mismatch for ${name}: ${pagePlan.sql}`).toMatch(
              expectedPageIndex
            );
          }
        }
        if (expectedCountIndex !== undefined) {
          const countPlans = queryPlans.filter((item) =>
            item.sql.toLowerCase().includes('count(*)')
          );
          expect(countPlans.length, `missing COUNT(*) query for ${name}`).toBeGreaterThan(0);
          for (const countPlan of countPlans) {
            expect(countPlan.plan, `COUNT(*) plan mismatch for ${name}: ${countPlan.sql}`).toMatch(
              expectedCountIndex
            );
          }
        }
        if (assertWideTmbChunkCoveringIndex) {
          // 500 个成员 ID 分片的 COUNT、首批取键与 OR 续页须严格命中覆盖索引 fg_op_log_team_ts_id，
          // 避免回表与首批 TOP-N SORT（1 个 ID 的尾片允许走 fg_op_log_team_tmb_evt）。
          const wideEntries = queryPlans.filter(
            (_, idx) => (nonInsertQueries[idx]?.parameters.length ?? 0) >= 500
          );
          const wideCountPlans = wideEntries.filter((item) =>
            item.sql.toLowerCase().includes('count(*)')
          );
          expect(wideCountPlans).toHaveLength(1);
          expect(wideCountPlans[0]!.plan).toContain('fg_op_log_team_ts_id');
          expect(wideCountPlans[0]!.plan).toMatch(/is_index_back=false/i);
          expect(wideCountPlans[0]!.plan).not.toMatch(/is_index_back=true|TOP-N SORT/i);

          const wideOrderedPlans = wideEntries.filter((item) => {
            const lowerSql = item.sql.toLowerCase();
            return lowerSql.includes('order by') && lowerSql.includes('limit');
          });
          const wideFirstPagePlans = wideOrderedPlans.filter(
            (item) => !item.sql.toLowerCase().includes(' or ')
          );
          expect(wideFirstPagePlans).toHaveLength(1);
          expect(wideFirstPagePlans[0]!.plan).toContain('fg_op_log_team_ts_id');
          expect(wideFirstPagePlans[0]!.plan).toMatch(/is_index_back=false/i);
          expect(wideFirstPagePlans[0]!.plan).not.toMatch(/is_index_back=true|TOP-N SORT/i);

          const wideCursorOrPlans = wideOrderedPlans.filter((item) =>
            item.sql.toLowerCase().includes(' or ')
          );
          expect(wideCursorOrPlans.length).toBeGreaterThan(0);
          for (const cursorPlan of wideCursorOrPlans) {
            expect(cursorPlan.plan).toContain('fg_op_log_team_ts_id');
            expect(cursorPlan.plan).toMatch(/is_index_back=false/i);
            expect(cursorPlan.plan).not.toMatch(/is_index_back=true/i);
          }
        }
        if (expectIdLookup) {
          const idPlans = queryPlans.filter((item) =>
            item.sql.toLowerCase().includes('`_id` in (')
          );
          expect(idPlans.length, `missing _id IN readback query for ${name}`).toBeGreaterThan(0);
          for (const idPlan of idPlans) {
            expect(idPlan.plan).toMatch(/range_key\(\[operationlogs\._id\]\)|TABLE GET/i);
          }
        }
      }

      // 覆盖导出 ID 快照、批量回读、归档枚举、存在性探测与按团队/ID 删除的核心读改删计划。
      let teamIdsExport: string[] = [];
      const teamIdsQueries = await explainCapture.captureNonTx(async () => {
        teamIdsExport = await repo.findTeamLogIds({
          teamId: targetTeamId,
          dateStart,
          dateEnd,
          limit: 10
        });
      });
      expect(teamIdsExport.length).toBeGreaterThanOrEqual(2);
      const teamIdsPlans = await explainCapture.explainQueries(teamIdsQueries);
      expect(teamIdsPlans).toHaveLength(1);
      expect(teamIdsPlans[0]!.plan).toContain('fg_op_log_team_ts_id');
      expect(teamIdsPlans[0]!.plan).not.toMatch(/TABLE FULL SCAN/i);

      let teamBatchRows: Awaited<ReturnType<typeof repo.findTeamLogsByIds>> = [];
      const teamBatchQueries = await explainCapture.captureNonTx(async () => {
        teamBatchRows = await repo.findTeamLogsByIds({
          teamId: targetTeamId,
          ids: teamIdsExport
        });
      });
      expect(teamBatchRows.length).toBeGreaterThanOrEqual(2);
      const teamBatchPlans = await explainCapture.explainQueries(teamBatchQueries);
      expect(teamBatchPlans).toHaveLength(1);
      expect(teamBatchPlans[0]!.plan).toMatch(/range_key\(\[operationlogs\._id\]\)|TABLE GET/i);
      expect(teamBatchPlans[0]!.plan).not.toMatch(/TABLE FULL SCAN/i);

      let adminIdsExport: string[] = [];
      const adminIdsQueries = await explainCapture.captureNonTx(async () => {
        adminIdsExport = await repo.findAdminLogIds({
          dateStart,
          dateEnd,
          events: [AdminAuditEventEnum.ADMIN_LOGIN],
          limit: 10
        });
      });
      expect(adminIdsExport.length).toBeGreaterThanOrEqual(1);
      const adminIdsPlans = await explainCapture.explainQueries(adminIdsQueries);
      expect(adminIdsPlans).toHaveLength(1);
      expect(adminIdsPlans[0]!.plan).toContain('fg_op_log_evt_ts_id');
      expect(adminIdsPlans[0]!.plan).not.toMatch(/TABLE FULL SCAN/i);

      // 单分区超大 offset 溢出保护：findTeamPage / findAdminPage 返回准确总数与空页且不触发 SeekDB INT64 报错。
      const overflowTeamPage = await repo.findTeamPage({
        teamId: targetTeamId,
        dateStart,
        dateEnd,
        offset: Number.MAX_SAFE_INTEGER,
        limit: 10
      });
      expect(overflowTeamPage.total).toBeGreaterThanOrEqual(2);
      expect(overflowTeamPage.list).toEqual([]);
      const overflowAdminPage = await repo.findAdminPage({
        dateStart,
        dateEnd,
        events: [AdminAuditEventEnum.ADMIN_LOGIN],
        offset: Number.MAX_SAFE_INTEGER,
        limit: 10
      });
      expect(overflowAdminPage.total).toBeGreaterThanOrEqual(1);
      expect(overflowAdminPage.list).toEqual([]);

      let adminBatchRows: Awaited<ReturnType<typeof repo.findAdminLogsByIds>> = [];
      const adminBatchQueries = await explainCapture.captureNonTx(async () => {
        adminBatchRows = await repo.findAdminLogsByIds({ ids: adminIdsExport });
      });
      expect(adminBatchRows.length).toBeGreaterThanOrEqual(1);
      const adminBatchPlans = await explainCapture.explainQueries(adminBatchQueries);
      expect(adminBatchPlans).toHaveLength(1);
      expect(adminBatchPlans[0]!.plan).toMatch(/range_key\(\[operationlogs\._id\]\)|TABLE GET/i);
      expect(adminBatchPlans[0]!.plan).not.toMatch(/TABLE FULL SCAN/i);

      let distinctTeams: string[] = [];
      const distinctTeamsQueries = await explainCapture.captureNonTx(async () => {
        distinctTeams = await repo.findDistinctTeamIdsAtOrBefore({
          cutoffDate: earlyArchiveCutoff
        });
      });
      expect(distinctTeams).toContain(earlyArchiveTeamId);
      expect(distinctTeams).not.toContain(targetTeamId);
      expect(distinctTeams).not.toContain(bulkTeamId);
      const distinctTeamsPlans = await explainCapture.explainQueries(distinctTeamsQueries);
      expect(distinctTeamsPlans).toHaveLength(1);
      expect(distinctTeamsPlans[0]!.plan).toContain('fg_op_log_ts_team');
      expect(distinctTeamsPlans[0]!.plan).not.toMatch(/TABLE FULL SCAN/i);

      let hasArchiveBefore = false;
      const existsQueries = await explainCapture.captureNonTx(async () => {
        hasArchiveBefore = await repo.existsByTeamBefore({
          teamId: targetTeamId,
          cutoffDate: dateEnd
        });
      });
      expect(hasArchiveBefore).toBe(true);
      const existsPlans = await explainCapture.explainQueries(existsQueries);
      expect(existsPlans).toHaveLength(1);
      expect(existsPlans[0]!.plan).toContain('fg_op_log_team_ts_id');
      expect(existsPlans[0]!.plan).not.toMatch(/TABLE FULL SCAN/i);

      let deletedByIds = 0;
      const deleteByIdsQueries = await explainCapture.captureRolledBackTx(async (tx) => {
        deletedByIds = await repo.deleteByTeamAndIds({
          teamId: targetTeamId,
          ids: [sortedArchiveId1!, sortedArchiveId2!],
          tx
        });
      });
      expect(deletedByIds).toBe(2);
      const deleteByIdsPlans = await explainCapture.explainQueries(deleteByIdsQueries);
      expect(deleteByIdsPlans).toHaveLength(1);
      expect(deleteByIdsPlans[0]!.plan).toMatch(
        /range_key\(\[operationlogs\._id\]\)|TABLE GET|fg_op_log_team_ts_id/i
      );
      expect(deleteByIdsPlans[0]!.plan).not.toMatch(/TABLE FULL SCAN/i);

      let deletedTeamCount = 0;
      const deleteTeamQueries = await explainCapture.captureRolledBackTx(async (tx) => {
        deletedTeamCount = await repo.deleteByTeam({
          teamId: targetTeamId,
          tx
        });
      });
      expect(deletedTeamCount).toBe(2);
      const deleteTeamPlans = await explainCapture.explainQueries(deleteTeamQueries);
      expect(deleteTeamPlans).toHaveLength(1);
      assertTeamScopedDeletePlan(deleteTeamPlans[0]!.plan, deleteTeamPlans[0]!.sql);

      // NO_BACKSLASH_ESCAPES 会话内新写 create / insertMany 含 " 与 \ 的资源快照与 metadata，验证零 ERROR 3140 与无损回读。
      const modeTeamId = createEntityId();
      const modeTmbId = createEntityId();
      const modeAppId = createEntityId();
      const modeMeta = { note: 'audit "quote" \\ path\\segment' };
      const modeResources = [buildAppAuditResource({ id: modeAppId, name: 'app "a" \\ b' })];
      let createdModeId = '';
      await runInTransaction(
        async (tx) => {
          const txDb = getOceanBaseExecutor<TeamAuditsDatabase>({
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
          try {
            const created = await repo.create({
              data: {
                teamId: modeTeamId,
                tmbId: modeTmbId,
                timestamp: baseTime,
                event: AuditEventEnum.CREATE_APP,
                resources: modeResources,
                metadata: modeMeta
              },
              tx
            });
            createdModeId = created._id;
            await repo.insertMany({
              items: [
                {
                  teamId: modeTeamId,
                  tmbId: modeTmbId,
                  timestamp: baseTime,
                  event: AuditEventEnum.CREATE_APP,
                  resources: modeResources,
                  metadata: { ...modeMeta, batch: true }
                }
              ],
              tx
            });
          } finally {
            await sql`SET SESSION sql_mode = ${prevMode}`.execute(txDb);
          }
        },
        { dialect: 'oceanbase', datasource: 'log' }
      );
      const modePage = await repo.findTeamPage({
        teamId: modeTeamId,
        dateStart,
        dateEnd,
        offset: 0,
        limit: 10
      });
      expect(modePage.total).toBe(2);
      const createdBack = modePage.list.find((item) => item._id === createdModeId);
      const batchBack = modePage.list.find((item) => item._id !== createdModeId);
      expect(createdBack?.metadata).toEqual(modeMeta);
      expect(createdBack?.resources).toEqual(modeResources);
      expect(batchBack?.metadata).toEqual({ ...modeMeta, batch: true });
      expect(batchBack?.resources).toEqual(modeResources);
    } finally {
      await harness.close();
    }
  }, 90_000);
});
