import { sql, type Kysely } from 'kysely';
import { Mongoose, Schema, Types, type Model, type PipelineStage } from 'mongoose';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { PaginationPageSizeLimit } from '@fastgpt/global/openapi/api';
import { UsageItemTypeEnum, UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError, DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes, syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '@fastgpt/dal/db/mongo/query';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertOceanBaseExplainEntries,
  createOceanBaseExplainCapture,
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  inspectMongoExplainResult,
  withOceanBaseNoBackslashEscapesInTx,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { coreMongoCollections } from '@fastgpt/dal/db/repos/registry';
import {
  UsageRepoToken,
  supportsUsageDetails,
  findLegacyTeamUsage
} from '@fastgpt/dal/db/repos/usage/repo';
import {
  CreateUsageWriteSchema,
  UsageDomainReadSchema,
  UsageExportRowReadSchema,
  UsageOwnerReadSchema,
  UsagePointsBucketReadSchema,
  UsageTimezoneSchema
} from '@fastgpt/dal/db/repos/usage/repo.type';
import {
  USAGE_TTL_SECONDS,
  UsageCollectionName,
  usageMongoCollection,
  type UsageMongoDoc
} from '../../../../db/repos/usage/mongo/schema';
import {
  USAGE_OCEANBASE_DDL,
  UsageTableName,
  type UsageDatabase
} from '../../../../db/repos/usage/oceanbase/table';

const DAY_MS = 24 * 60 * 60 * 1000;

/** 生成相对当前时间偏移 `daysAgo` 天的 UTC 日历锚点（避免命中 360 天 TTL 后台清理）。 */
const buildRecentDate = (daysAgo: number, isoTimeSuffix = 'T12:00:00.000Z'): Date => {
  const base = new Date(Date.now() - daysAgo * DAY_MS);
  const dayStr = base.toISOString().slice(0, 10);
  return new Date(`${dayStr}${isoTimeSuffix}`);
};

const buildLegacyUsageSchema = () =>
  new Schema(
    {
      teamId: { type: Schema.Types.ObjectId, ref: 'teams', required: true },
      tmbId: { type: Schema.Types.ObjectId, ref: 'team_members', required: true },
      source: { type: String, enum: Object.values(UsageSourceEnum), required: true },
      appName: { type: String, default: '' },
      totalPoints: { type: Number, required: true },
      time: { type: Date, default: () => new Date() },
      appId: { type: Schema.Types.ObjectId, ref: 'apps' },
      skillId: { type: Schema.Types.ObjectId, ref: 'agent_skills' },
      datasetId: { type: Schema.Types.ObjectId, ref: 'datasets' },
      trainingCollectionId: { type: Schema.Types.ObjectId, select: false },
      list: { type: Array }
    },
    {
      timestamps: {
        updatedAt: 'time'
      }
    }
  );

describe('UsageRepository Phase 1A purity, schema & OceanBase guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('preserves frozen collection name, main datasource, timestamps/versionKey options, and exact 2 legacy indexes', () => {
    expect(UsageCollectionName).toBe('usages');
    expect(usageMongoCollection.datasource).toBe('main');
    expect(usageMongoCollection.schema.get('versionKey')).toBe('__v');
    expect(usageMongoCollection.schema.get('timestamps')).toEqual({ updatedAt: 'time' });
    expect(
      usageMongoCollection.indexes.map(({ key, options }) => ({
        key,
        name: options?.name,
        expireAfterSeconds: options?.expireAfterSeconds
      }))
    ).toEqual([
      {
        key: { teamId: 1, tmbId: 1, source: 1, time: 1, appName: 1, _id: -1 },
        name: undefined,
        expireAfterSeconds: undefined
      },
      {
        key: { time: 1 },
        name: undefined,
        expireAfterSeconds: USAGE_TTL_SECONDS
      }
    ]);
  });

  it('normalizes historical numeric strings, ObjectId fields, legacy list JSON, narrow views, and timezone validation', () => {
    const id = createEntityId();
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const appId = createEntityId();
    const modelOid = new Types.ObjectId('507F1F77BCF86CD799439011');
    const time = buildRecentDate(5);

    const parsed = UsageDomainReadSchema.parse({
      _id: new Types.ObjectId(id),
      teamId: teamId.toUpperCase(),
      tmbId: new Types.ObjectId(tmbId),
      source: UsageSourceEnum.api,
      appName: null,
      totalPoints: '12.5',
      time,
      appId: appId.toUpperCase(),
      skillId: null,
      datasetId: undefined,
      list: [
        {
          moduleName: null,
          amount: '3.25',
          itemType: 9999,
          modelId: modelOid,
          model: '',
          inputTokens: '100',
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: '20',
          duration: 0,
          sttBilling: 'legacy-extra-stripped'
        },
        {
          moduleName: 'Legacy model name',
          amount: 1,
          itemType: UsageItemTypeEnum.training_qa,
          modelId: 'Text-Embedding-3-Small',
          tokens: 55
        },
        null,
        'corrupted-list-entry'
      ]
    });

    expect(parsed).toEqual({
      _id: id,
      teamId,
      tmbId,
      source: UsageSourceEnum.api,
      appName: '',
      totalPoints: 12.5,
      time,
      appId,
      list: [
        {
          moduleName: '',
          amount: 3.25,
          modelId: '507f1f77bcf86cd799439011',
          model: '',
          inputTokens: 100,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 20,
          duration: 0
        },
        {
          moduleName: 'Legacy model name',
          amount: 1,
          itemType: UsageItemTypeEnum.training_qa,
          modelId: 'Text-Embedding-3-Small',
          tokens: 55
        }
      ]
    });
    expect(parsed).not.toHaveProperty('skillId');
    expect(parsed).not.toHaveProperty('datasetId');

    // 首尾空白十进制数字串（含制表符/换行）与负零应正确归一化
    expect(
      UsageDomainReadSchema.parse({
        _id: id,
        teamId,
        tmbId,
        source: UsageSourceEnum.api,
        appName: 'Trimmed',
        totalPoints: ' \t12.5\n ',
        time
      }).totalPoints
    ).toBe(12.5);
    expect(
      Object.is(
        UsageDomainReadSchema.parse({
          _id: id,
          teamId,
          tmbId,
          source: UsageSourceEnum.api,
          appName: 'NegZero',
          totalPoints: ' -0.0 ',
          time
        }).totalPoints,
        0
      )
    ).toBe(true);

    // 非十进制字面量、非有限数值与溢出十进制串必须被严格拒绝（与 Mongo 聚合对称）
    for (const invalidPoints of [
      '0x10',
      '0b10',
      '0o10',
      'NaN',
      'Infinity',
      '-Infinity',
      '1e400',
      '',
      '   ',
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      true
    ]) {
      expect(
        UsageDomainReadSchema.safeParse({
          _id: id,
          teamId,
          tmbId,
          source: UsageSourceEnum.api,
          appName: 'Invalid',
          totalPoints: invalidPoints,
          time
        }).success
      ).toBe(false);
    }

    const emptyListDoc = UsageDomainReadSchema.parse({
      _id: id,
      teamId,
      tmbId,
      source: UsageSourceEnum.fastgpt,
      totalPoints: null,
      time,
      list: []
    });
    expect(emptyListDoc.totalPoints).toBe(0);
    expect(emptyListDoc).not.toHaveProperty('list');

    expect(() =>
      UsageDomainReadSchema.parse({
        _id: id,
        teamId,
        tmbId,
        source: UsageSourceEnum.api,
        totalPoints: 1,
        time: time.toISOString()
      })
    ).toThrow();

    expect(() =>
      UsageDomainReadSchema.parse({
        _id: id,
        teamId,
        tmbId,
        source: UsageSourceEnum.api,
        totalPoints: 'not-a-number',
        time
      })
    ).toThrow();

    expect(
      UsageExportRowReadSchema.parse({
        _id: id,
        tmbId,
        source: UsageSourceEnum.api,
        appName: 'Exported',
        time,
        totalPoints: '4.5',
        appId: 'corrupted-ignored-in-narrow-export-view'
      })
    ).toEqual({
      _id: id,
      tmbId,
      source: UsageSourceEnum.api,
      appName: 'Exported',
      time,
      totalPoints: 4.5
    });

    // CSV/XLSX 导出读契约保留未知历史/滚动升级来源、source: null、无法解析的 tmbId（归约为 undefined 供导出填 unknown）与无法转数字的 totalPoints（归约为 undefined 供导出留空），新写入契约仍严格校验枚举与成员 ID
    expect(
      UsageExportRowReadSchema.parse({
        _id: id,
        tmbId: tmbId.toUpperCase(),
        source: 'legacy_future_source',
        appName: 'Exported',
        time,
        totalPoints: 3
      })
    ).toEqual({
      _id: id,
      tmbId,
      source: 'legacy_future_source',
      appName: 'Exported',
      time,
      totalPoints: 3
    });
    for (const rawTmbId of [null, undefined, '', 'corrupted-tmb-id', 123, { a: 1 }, [tmbId]]) {
      expect(
        UsageExportRowReadSchema.parse({
          _id: id,
          tmbId: rawTmbId,
          source: UsageSourceEnum.api,
          appName: 'Corrupted Tmb',
          time,
          totalPoints: 1
        })
      ).toEqual({
        _id: id,
        tmbId: undefined,
        source: UsageSourceEnum.api,
        appName: 'Corrupted Tmb',
        time,
        totalPoints: 1
      });
    }
    for (const rawPoints of [null, undefined, '', 'corrupted-not-a-number', Number.NaN, { a: 1 }]) {
      expect(
        UsageExportRowReadSchema.parse({
          _id: id,
          tmbId,
          source: null,
          appName: null,
          time,
          totalPoints: rawPoints
        })
      ).toEqual({
        _id: id,
        tmbId,
        source: '',
        appName: '',
        time,
        totalPoints: undefined
      });
    }
    expect(
      UsageDomainReadSchema.parse({
        _id: id,
        teamId,
        tmbId,
        source: 'legacy_custom_source',
        appName: 'Legacy Source',
        totalPoints: 3,
        time
      })
    ).toMatchObject({
      _id: id,
      source: UNKNOWN_ENUM_VALUE,
      totalPoints: 3
    });
    expect(
      CreateUsageWriteSchema.safeParse({
        teamId,
        tmbId,
        source: 'legacy_future_source',
        totalPoints: 3
      }).success
    ).toBe(false);
    expect(
      CreateUsageWriteSchema.safeParse({
        teamId,
        tmbId: 'corrupted-tmb-id',
        source: UsageSourceEnum.api,
        totalPoints: 3
      }).success
    ).toBe(false);

    expect(
      UsageOwnerReadSchema.parse({
        _id: id,
        teamId: teamId.toUpperCase(),
        time: 'corrupted-ignored-in-owner-view'
      })
    ).toEqual({ _id: id, teamId });

    expect(
      UsagePointsBucketReadSchema.parse({
        date: time,
        totalPoints: null
      })
    ).toEqual({ date: time, totalPoints: 0 });

    for (const validTz of [
      'UTC',
      'GMT',
      'Asia/Shanghai',
      'America/New_York',
      'America/Argentina/Buenos_Aires',
      'Etc/GMT+8',
      '+08:00',
      '-05:00',
      '+00:00',
      '-00:00',
      '+05:30',
      '-12:00',
      '+14:00',
      ' +08:00 '
    ]) {
      expect(UsageTimezoneSchema.parse(validTz)).toBe(validTz.trim());
    }

    for (const invalidTz of [
      '',
      '   ',
      'Mars/Olympus',
      'Etc/Unknown',
      '+14:30',
      '+25:00',
      '-13:00',
      '+08:60',
      'UTC+8',
      'Z',
      '$time',
      'CST'
    ]) {
      expect(() => UsageTimezoneSchema.parse(invalidTz), `should reject ${invalidTz}`).toThrow();
    }
  });

  it('declares native OceanBase utf8mb4_bin DDL, falls back on null CONVERT_TZ, and enforces session/runtime guards', async () => {
    expect(USAGE_OCEANBASE_DDL).toContain('CREATE TABLE IF NOT EXISTS `usages`');
    expect(USAGE_OCEANBASE_DDL).toContain('KEY `fg_usages_team_tmb_src_time`');
    expect(USAGE_OCEANBASE_DDL).toContain('KEY `fg_usages_team_time_id`');
    expect(USAGE_OCEANBASE_DDL).toContain('KEY `fg_usages_time_id`');
    expect(USAGE_OCEANBASE_DDL).toContain('DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;');
    expect(USAGE_OCEANBASE_DDL).not.toContain('explicit_null_mask');

    const { db, queries } = createMockOceanBaseKysely((q) => {
      // 模拟无 IANA 时区名表场景：CONVERT_TZ 返回 bucket_key: null，触发 15 分钟 UTC 切片重分桶降级
      if (q.sql.includes('CONVERT_TZ')) {
        return { rows: [{ bucket_key: null, total_points: 10 }] };
      }
      if (q.sql.includes('quarter_slot')) {
        return {
          rows: [
            { utc_hour: '2026-11-01 04', quarter_slot: 2, total_points: 7 },
            { utc_hour: '2026-11-02 04', quarter_slot: 2, total_points: 11 }
          ]
        };
      }
      return { rows: [] };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const repo = injectRepo(UsageRepoToken);
    const boundCreateMany = repo.createMany.bind(repo);
    const boundListOwners = repo.listOwnersByIds.bind(repo);
    const boundFindTeamPage = repo.findTeamPage.bind(repo);
    const boundFindTeamExportPage = repo.findTeamExportPage.bind(repo);
    const boundAggregateDashboard = repo.aggregateTeamDashboardPoints.bind(repo);
    const boundAggregateAdmin = repo.aggregateAdminCostPoints.bind(repo);
    const validId = createEntityId();
    const now = new Date();
    const dstBuckets = await boundAggregateDashboard({
      teamId: validId,
      scope: { kind: 'all' },
      dateStart: new Date('2026-10-31T00:00:00.000Z'),
      dateEnd: new Date('2026-11-03T00:00:00.000Z'),
      timezone: 'America/New_York',
      granularity: 'day'
    });
    expect(queries.some((q) => q.sql.includes('CONVERT_TZ'))).toBe(true);
    expect(queries.some((q) => q.sql.includes('quarter_slot'))).toBe(true);
    expect(dstBuckets).toEqual([{ date: new Date('2026-11-01T00:00:00.000Z'), totalPoints: 18 }]);

    const wrongDialect = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: undefined
    });
    const wrongDatasource = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'log',
      nativeTx: db
    });
    try {
      for (const badTx of [wrongDialect.session, wrongDatasource.session]) {
        await expect(
          repo.create({
            data: { teamId: validId, tmbId: validId, source: UsageSourceEnum.api, totalPoints: 0 },
            tx: badTx
          })
        ).rejects.toThrow(DbConfigurationError);
        await expect(boundCreateMany({ items: [], tx: badTx })).rejects.toThrow(
          DbConfigurationError
        );
        await expect(
          repo.claimTrainingBill({
            teamId: validId,
            usageId: validId,
            datasetId: validId,
            trainingCollectionId: validId,
            tx: badTx
          })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.incrementPoints({
            teamId: validId,
            usageId: validId,
            totalPointsDelta: 1,
            tx: badTx
          })
        ).rejects.toThrow(DbConfigurationError);
        await expect(repo.bulkIncrementPoints({ items: [], tx: badTx })).rejects.toThrow(
          DbConfigurationError
        );
        await expect(boundListOwners({ usageIds: [], tx: badTx })).rejects.toThrow(
          DbConfigurationError
        );
        await expect(
          boundFindTeamPage({
            teamId: 'invalid-id',
            scope: { kind: 'none' },
            dateStart: now,
            dateEnd: now,
            tx: badTx
          })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          boundFindTeamExportPage({
            teamId: 'invalid-id',
            scope: { kind: 'none' },
            dateStart: now,
            dateEnd: now,
            tx: badTx
          })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          boundAggregateDashboard({
            teamId: 'invalid-id',
            scope: { kind: 'none' },
            dateStart: now,
            dateEnd: now,
            tx: badTx
          })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          boundAggregateAdmin({ startTime: now, sources: [], tx: badTx })
        ).rejects.toThrow(DbConfigurationError);
      }
    } finally {
      wrongDialect.dispose('aborted');
      wrongDatasource.dispose('aborted');
    }

    await closeDbRuntime();
    await expect(boundCreateMany({ items: [] })).rejects.toThrow(DbConfigurationError);
    await expect(boundListOwners({ usageIds: [] })).rejects.toThrow(DbConfigurationError);
    await expect(
      boundFindTeamPage({
        teamId: 'invalid-id',
        scope: { kind: 'none' },
        dateStart: now,
        dateEnd: now
      })
    ).rejects.toThrow(DbConfigurationError);
  });
});

describe('UsageRepository legacy upgrade & index parity', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('upgrades a legacy MongoDB usages collection in place with zero drift and passes full registry sync', async () => {
    const harness = await createMongoTestHarness({ collections: [] });
    try {
      const legacyTeamId = new Types.ObjectId();
      const legacyTmbId = new Types.ObjectId();

      const legacyProbe = new Mongoose();
      const legacyModel = legacyProbe.model(UsageCollectionName, buildLegacyUsageSchema());
      expect(legacyModel.collection.name).toBe(UsageCollectionName);

      const { report: syncReport, liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: usageMongoCollection,
        legacyIndexes: [
          { key: { teamId: 1, tmbId: 1, source: 1, time: 1, appName: 1, _id: -1 } },
          { key: { time: 1 }, options: { expireAfterSeconds: USAGE_TTL_SECONDS } }
        ]
      });
      expect(syncReport.created).toEqual([]);
      expect(liveIndexes.map((idx) => idx.name).sort()).toEqual([
        '_id_',
        'teamId_1_tmbId_1_source_1_time_1_appName_1__id_-1',
        'time_1'
      ]);

      await harness.insertRawRow({
        collection: UsageCollectionName,
        doc: {
          teamId: legacyTeamId,
          tmbId: legacyTmbId,
          source: UsageSourceEnum.fastgpt,
          appName: 'Legacy App',
          totalPoints: Types.Decimal128.fromString('12.5'),
          time: buildRecentDate(2),
          list: [{ moduleName: 'Legacy Item', amount: Types.Decimal128.fromString('12.5') }]
        }
      });

      const fullSyncReport = await syncMongoCollectionIndexes({
        client: harness.client,
        collections: coreMongoCollections
      });
      const inspectReport = await inspectMongoIndexes({
        client: harness.client,
        collections: coreMongoCollections
      });
      expect(
        fullSyncReport.errors.filter((entry) => entry.collection === UsageCollectionName)
      ).toEqual([]);
      expect(
        fullSyncReport.created.filter((entry) => entry.collection === UsageCollectionName)
      ).toEqual([]);
      expect(
        inspectReport.missingIndexes.filter((entry) => entry.collection === UsageCollectionName)
      ).toEqual([]);
      expect(
        inspectReport.optionMismatches.filter((entry) => entry.collection === UsageCollectionName)
      ).toEqual([]);

      const repo = injectRepo(UsageRepoToken);
      const page = await repo.findTeamPage({
        teamId: legacyTeamId.toHexString(),
        scope: { kind: 'all' },
        dateStart: buildRecentDate(10),
        dateEnd: buildRecentDate(0)
      });
      expect(page.total).toBe(1);
      expect(page.list[0]).toMatchObject({
        teamId: legacyTeamId.toHexString(),
        tmbId: legacyTmbId.toHexString(),
        appName: 'Legacy App',
        totalPoints: 12.5,
        list: [{ moduleName: 'Legacy Item', amount: 12.5 }]
      });
    } finally {
      await harness.close();
    }
  });
});

const backends = createContractBackends({
  mongoCollections: [usageMongoCollection],
  oceanBaseTables: [UsageTableName],
  oceanBaseDdls: [USAGE_OCEANBASE_DDL]
});

describe.each(backends)('UsageRepository contract ($name)', (backend) => {
  let ctx: ContractBackendContext;

  const getUsageModel = (): Model<UsageMongoDoc> =>
    getDbRuntime('mongo').bindMongoModel<UsageMongoDoc, Model<UsageMongoDoc>>(usageMongoCollection);

  const getOceanBaseDb = () =>
    getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
      datasource: 'main',
      useReadReplica: false
    }) as Kysely<UsageDatabase>;

  beforeAll(async () => {
    ctx = await backend.setup();
  }, 60_000);

  afterAll(async () => {
    await backend.teardown();
  }, 60_000);

  afterEach(async () => {
    await ctx.clearAll();
  });

  it('creates single and chunked (>500) usage records, honors explicit time, maps _id conflict, and rolls back in transaction', async () => {
    const repo = injectRepo(UsageRepoToken);
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const appId = createEntityId();
    const explicitTime = buildRecentDate(3, 'T08:30:00.000Z');
    const fixedId = createEntityId();

    const created = await repo.create({
      data: {
        _id: fixedId,
        teamId: teamId.toUpperCase(),
        tmbId: tmbId.toUpperCase(),
        appId: appId.toUpperCase(),
        appName: 'Created App',
        source: UsageSourceEnum.api,
        totalPoints: 2.5,
        time: explicitTime
      }
    });
    expect(created).toEqual({
      _id: fixedId,
      teamId,
      tmbId,
      appId,
      appName: 'Created App',
      source: UsageSourceEnum.api,
      totalPoints: 2.5,
      time: explicitTime
    });
    expect(created).not.toHaveProperty('list');

    if (ctx.dialect === 'mongo') {
      const rawDoc = await getUsageModel().collection.findOne({ _id: new Types.ObjectId(fixedId) });
      expect(rawDoc?.time).toEqual(explicitTime);
      expect(rawDoc?.list).toEqual([]);
      expect(rawDoc?.__v).toBe(0);
    } else {
      const rawRow = await getOceanBaseDb()
        .selectFrom(UsageTableName)
        .selectAll()
        .where('_id', '=', fixedId)
        .executeTakeFirstOrThrow();
      expect(rawRow.time).toEqual(explicitTime);
      expect(rawRow.list_json).toBeNull();
      expect(rawRow.version).toBe(0);
    }

    await expect(
      repo.create({
        data: {
          _id: fixedId,
          teamId,
          tmbId,
          source: UsageSourceEnum.api,
          totalPoints: 1
        }
      })
    ).rejects.toBeInstanceOf(DbUniqueConflictError);

    expect(await repo.createMany({ items: [] })).toEqual([]);

    const chunkedCount = DEFAULT_MONGO_INSERT_CHUNK_SIZE + 1;
    const bulkIds = await repo.createMany({
      items: Array.from({ length: chunkedCount }, (_, index) => ({
        teamId,
        tmbId,
        appName: `Batch ${index}`,
        source: UsageSourceEnum.training,
        totalPoints: 0,
        trainingCollectionId: createEntityId(),
        time: explicitTime
      }))
    });
    expect(bulkIds).toHaveLength(chunkedCount);
    expect(new Set(bulkIds).size).toBe(chunkedCount);

    if (ctx.dialect === 'mongo') {
      const sampleBulkDoc = await getUsageModel().collection.findOne({
        _id: new Types.ObjectId(bulkIds[0])
      });
      expect(sampleBulkDoc?.list).toEqual([]);
      expect(sampleBulkDoc?.__v).toBe(0);

      // 对照旧 Mongoose UsageSchema 默认落盘样本：单条与批量写入均保持 list: [] 与 __v: 0 形状一致
      const legacyModelName = `LegacyShapeProbe_${fixedId}`;
      const legacyShapeModel = getUsageModel().db.model(
        legacyModelName,
        buildLegacyUsageSchema(),
        UsageCollectionName
      );
      const [legacyCreated] = await legacyShapeModel.create([
        {
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          source: UsageSourceEnum.api,
          totalPoints: 2.5
        }
      ]);
      const legacyInserted = await legacyShapeModel.insertMany([
        {
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          source: UsageSourceEnum.training,
          totalPoints: 0
        }
      ]);
      const dalCreated = await repo.create({
        data: {
          teamId,
          tmbId,
          source: UsageSourceEnum.api,
          totalPoints: 2.5
        }
      });
      const [dalBulkId] = await repo.createMany({
        items: [
          {
            teamId,
            tmbId,
            source: UsageSourceEnum.training,
            totalPoints: 0
          }
        ]
      });
      const [rawLegacyCreated, rawLegacyBulk, rawDalCreated, rawDalBulk] = await Promise.all([
        getUsageModel().collection.findOne({ _id: legacyCreated._id }),
        getUsageModel().collection.findOne({ _id: legacyInserted[0]._id }),
        getUsageModel().collection.findOne({ _id: new Types.ObjectId(dalCreated._id) }),
        getUsageModel().collection.findOne({ _id: new Types.ObjectId(dalBulkId) })
      ]);
      expect(Object.keys(rawDalCreated ?? {}).sort()).toEqual(
        Object.keys(rawLegacyCreated ?? {}).sort()
      );
      expect(Object.keys(rawDalBulk ?? {}).sort()).toEqual(Object.keys(rawLegacyBulk ?? {}).sort());
      expect(rawDalCreated?.list).toEqual(rawLegacyCreated?.list);
      expect(rawDalBulk?.list).toEqual(rawLegacyBulk?.list);
      expect(rawDalCreated?.__v).toBe(rawLegacyCreated?.__v);
      expect(rawDalBulk?.__v).toBe(rawLegacyBulk?.__v);
    } else {
      const sampleRow = await getOceanBaseDb()
        .selectFrom(UsageTableName)
        .selectAll()
        .where('_id', '=', bulkIds[0]!)
        .executeTakeFirstOrThrow();
      expect(sampleRow.version).toBe(0);
      expect(sampleRow.list_json).toBeNull();
    }

    const rollbackTeamId = createEntityId();
    await expect(
      runInTransaction(
        async (tx) => {
          await repo.create({
            data: {
              teamId: rollbackTeamId,
              tmbId,
              source: UsageSourceEnum.evaluation,
              totalPoints: 0
            },
            tx
          });
          throw new Error('force rollback');
        },
        { repos: [UsageRepoToken] }
      )
    ).rejects.toThrow('force rollback');
    if (ctx.dialect === 'mongo') {
      expect(
        await getUsageModel().countDocuments({ teamId: new Types.ObjectId(rollbackTeamId) })
      ).toBe(0);
    } else {
      const rollbackCount = await getOceanBaseDb()
        .selectFrom(UsageTableName)
        .select((eb) => eb.fn.countAll<string>().as('count'))
        .where('team_id', '=', rollbackTeamId)
        .executeTakeFirstOrThrow();
      expect(Number(rollbackCount.count)).toBe(0);
    }
  });

  it('atomically claims eligible training bills matching exact baseline predicates, leaves rejected docs untouched, and hits _id index', async () => {
    const repo = injectRepo(UsageRepoToken);
    const teamId = createEntityId();
    const otherTeamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const otherDatasetId = createEntityId();
    const collectionA = createEntityId();
    const collectionB = createEntityId();
    const initialTime = buildRecentDate(2);

    const decimalZeroId = createEntityId();
    const stringZeroId = createEntityId();
    const nullCollectionId = createEntityId();
    const nullDatasetId = createEntityId();
    const nullPointsId = createEntityId();
    const missingPointsId = createEntityId();
    const nonZeroId = createEntityId();
    const corruptedPointsId = createEntityId();
    const wrongSourceId = createEntityId();
    const matchingDatasetId = createEntityId();

    if (ctx.dialect === 'mongo') {
      await getUsageModel().collection.insertMany([
        {
          _id: new Types.ObjectId(decimalZeroId),
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          source: UsageSourceEnum.training,
          totalPoints: Types.Decimal128.fromString('0'),
          time: initialTime
        },
        {
          _id: new Types.ObjectId(stringZeroId),
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          source: UsageSourceEnum.training,
          totalPoints: '0.0',
          time: initialTime
        },
        {
          _id: new Types.ObjectId(nullCollectionId),
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          source: UsageSourceEnum.training,
          totalPoints: 0,
          trainingCollectionId: null,
          time: initialTime
        },
        {
          _id: new Types.ObjectId(nullDatasetId),
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          source: UsageSourceEnum.training,
          totalPoints: 0,
          datasetId: null,
          time: initialTime
        },
        {
          _id: new Types.ObjectId(nullPointsId),
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          source: UsageSourceEnum.training,
          totalPoints: null,
          time: initialTime
        },
        {
          _id: new Types.ObjectId(missingPointsId),
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          source: UsageSourceEnum.training,
          time: initialTime
        },
        {
          _id: new Types.ObjectId(nonZeroId),
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          source: UsageSourceEnum.training,
          totalPoints: Types.Decimal128.fromString('0.5'),
          time: initialTime
        },
        {
          _id: new Types.ObjectId(corruptedPointsId),
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          source: UsageSourceEnum.training,
          totalPoints: 'corrupted',
          time: initialTime
        },
        {
          _id: new Types.ObjectId(wrongSourceId),
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          source: UsageSourceEnum.api,
          totalPoints: 0,
          time: initialTime
        },
        {
          _id: new Types.ObjectId(matchingDatasetId),
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          source: UsageSourceEnum.training,
          datasetId: new Types.ObjectId(datasetId),
          totalPoints: 0,
          time: initialTime
        }
      ]);

      // 并发竞争认领同一张合法账单：仅允许 1 个调用方成功
      const [race1, race2] = await Promise.all([
        repo.claimTrainingBill({
          teamId,
          usageId: decimalZeroId,
          datasetId,
          trainingCollectionId: collectionA
        }),
        repo.claimTrainingBill({
          teamId,
          usageId: decimalZeroId,
          datasetId,
          trainingCollectionId: collectionB
        })
      ]);
      expect([race1, race2].filter(Boolean)).toHaveLength(1);

      // 与基线精确条件对照：显式 null 字段、字符串零、缺失/null/非零/损坏积分、错源、错库、错队均拒绝且文档保持原状
      const rejectedIds = [
        stringZeroId,
        nullCollectionId,
        nullDatasetId,
        nullPointsId,
        missingPointsId,
        nonZeroId,
        corruptedPointsId,
        wrongSourceId
      ];
      for (const badId of rejectedIds) {
        const before = await getUsageModel().collection.findOne({ _id: new Types.ObjectId(badId) });
        const baselineMatchCount = await getUsageModel().collection.countDocuments({
          _id: new Types.ObjectId(badId),
          teamId: new Types.ObjectId(teamId),
          source: UsageSourceEnum.training,
          totalPoints: 0,
          trainingCollectionId: { $exists: false },
          $or: [{ datasetId: new Types.ObjectId(datasetId) }, { datasetId: { $exists: false } }]
        });
        expect(baselineMatchCount).toBe(0);
        expect(
          await repo.claimTrainingBill({
            teamId,
            usageId: badId,
            datasetId,
            trainingCollectionId: collectionA
          })
        ).toBe(false);
        const after = await getUsageModel().collection.findOne({ _id: new Types.ObjectId(badId) });
        expect(after).toEqual(before);
      }

      // 错 datasetId / 错 teamId 拒绝且不改动文档，随后正确参数认领成功
      const matchingBefore = await getUsageModel().collection.findOne({
        _id: new Types.ObjectId(matchingDatasetId)
      });
      expect(
        await repo.claimTrainingBill({
          teamId,
          usageId: matchingDatasetId,
          datasetId: otherDatasetId,
          trainingCollectionId: collectionA
        })
      ).toBe(false);
      expect(
        await repo.claimTrainingBill({
          teamId: otherTeamId,
          usageId: matchingDatasetId,
          datasetId,
          trainingCollectionId: collectionA
        })
      ).toBe(false);
      expect(
        await getUsageModel().collection.findOne({ _id: new Types.ObjectId(matchingDatasetId) })
      ).toEqual(matchingBefore);

      expect(
        await repo.claimTrainingBill({
          teamId,
          usageId: matchingDatasetId,
          datasetId,
          trainingCollectionId: collectionA
        })
      ).toBe(true);

      // 验证 claimTrainingBill 查询走 _id_ 主键索引，绝不 COLLSCAN
      const rawExplain = await getUsageModel()
        .find(
          {
            _id: new Types.ObjectId(matchingDatasetId),
            teamId: new Types.ObjectId(teamId),
            source: UsageSourceEnum.training,
            totalPoints: 0,
            trainingCollectionId: { $exists: false },
            $or: [{ datasetId: new Types.ObjectId(datasetId) }, { datasetId: { $exists: false } }]
          },
          { _id: 1 }
        )
        .explain('executionStats');
      const inspected = inspectMongoExplainResult(rawExplain);
      expect(inspected.hasCollscan).toBe(false);
      expect(inspected.hasStage('IDHACK') || inspected.usesIndex('_id_')).toBe(true);
    } else {
      const unclaimedId = createEntityId();
      const alreadyClaimedId = createEntityId();
      await Promise.all([
        repo.create({
          data: {
            _id: unclaimedId,
            teamId,
            tmbId,
            source: UsageSourceEnum.training,
            totalPoints: 0,
            time: initialTime
          }
        }),
        repo.create({
          data: {
            _id: alreadyClaimedId,
            teamId,
            tmbId,
            source: UsageSourceEnum.training,
            trainingCollectionId: createEntityId(),
            totalPoints: 0,
            time: initialTime
          }
        }),
        repo.create({
          data: {
            _id: nonZeroId,
            teamId,
            tmbId,
            source: UsageSourceEnum.training,
            totalPoints: 0.5,
            time: initialTime
          }
        }),
        repo.create({
          data: {
            _id: wrongSourceId,
            teamId,
            tmbId,
            source: UsageSourceEnum.api,
            totalPoints: 0,
            time: initialTime
          }
        }),
        repo.create({
          data: {
            _id: matchingDatasetId,
            teamId,
            tmbId,
            source: UsageSourceEnum.training,
            datasetId,
            totalPoints: 0,
            time: initialTime
          }
        }),
        ctx.insertRawRow({
          table: UsageTableName,
          row: {
            _id: nullPointsId,
            team_id: teamId,
            tmb_id: tmbId,
            source: UsageSourceEnum.training,
            total_points: null,
            time: initialTime
          }
        }),
        ctx.insertRawRow({
          table: UsageTableName,
          row: {
            _id: nullCollectionId,
            team_id: teamId,
            tmb_id: tmbId,
            source: UsageSourceEnum.training,
            total_points: 0,
            training_collection_id: null,
            time: initialTime
          }
        }),
        ctx.insertRawRow({
          table: UsageTableName,
          row: {
            _id: nullDatasetId,
            team_id: teamId,
            tmb_id: tmbId,
            source: UsageSourceEnum.training,
            total_points: 0,
            dataset_id: null,
            time: initialTime
          }
        })
      ]);

      const [race1, race2] = await Promise.all([
        repo.claimTrainingBill({
          teamId,
          usageId: unclaimedId,
          datasetId,
          trainingCollectionId: collectionA
        }),
        repo.claimTrainingBill({
          teamId,
          usageId: unclaimedId,
          datasetId,
          trainingCollectionId: collectionB
        })
      ]);
      expect([race1, race2].filter(Boolean)).toHaveLength(1);

      for (const badId of [alreadyClaimedId, nonZeroId, wrongSourceId, nullPointsId]) {
        expect(
          await repo.claimTrainingBill({
            teamId,
            usageId: badId,
            datasetId,
            trainingCollectionId: collectionA
          })
        ).toBe(false);
      }

      // 方案 A 两态语义：training_collection_id IS NULL / dataset_id IS NULL 均视为未绑定可原子认领一次
      for (const nullableId of [nullCollectionId, nullDatasetId]) {
        expect(
          await repo.claimTrainingBill({
            teamId,
            usageId: nullableId,
            datasetId,
            trainingCollectionId: collectionA
          })
        ).toBe(true);
        expect(
          await repo.claimTrainingBill({
            teamId,
            usageId: nullableId,
            datasetId,
            trainingCollectionId: collectionB
          })
        ).toBe(false);
      }

      expect(
        await repo.claimTrainingBill({
          teamId,
          usageId: matchingDatasetId,
          datasetId: otherDatasetId,
          trainingCollectionId: collectionA
        })
      ).toBe(false);
      expect(
        await repo.claimTrainingBill({
          teamId: otherTeamId,
          usageId: matchingDatasetId,
          datasetId,
          trainingCollectionId: collectionA
        })
      ).toBe(false);
      expect(
        await repo.claimTrainingBill({
          teamId,
          usageId: matchingDatasetId,
          datasetId,
          trainingCollectionId: collectionA
        })
      ).toBe(true);
      expect(
        await repo.claimTrainingBill({
          teamId,
          usageId: matchingDatasetId,
          datasetId,
          trainingCollectionId: collectionB
        })
      ).toBe(false);
    }
  });

  it('increments points atomically, honors bumpVersion/touchTime, and supports optional teamId/occurredAt in bulk writes', async () => {
    const repo = injectRepo(UsageRepoToken);
    const teamId = createEntityId();
    const otherTeamId = createEntityId();
    const tmbId = createEntityId();
    const initialTime = buildRecentDate(4, 'T06:00:00.000Z');
    const occurredAt = new Date(initialTime.getTime() + 60 * 60 * 1000);

    const decimalId = createEntityId();
    const missingPointsId = createEntityId();
    const idOnlyBillId = createEntityId();
    const occurredAtBillId = createEntityId();

    if (ctx.dialect === 'mongo') {
      const stringId = createEntityId();
      const baselineStringId = createEntityId();
      const nullId = createEntityId();
      await getUsageModel().collection.insertMany([
        {
          _id: new Types.ObjectId(decimalId),
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          source: UsageSourceEnum.training,
          totalPoints: Types.Decimal128.fromString('10.25'),
          time: initialTime,
          __v: 0
        },
        {
          _id: new Types.ObjectId(missingPointsId),
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          source: UsageSourceEnum.training,
          time: initialTime
        },
        {
          _id: new Types.ObjectId(stringId),
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          source: UsageSourceEnum.training,
          totalPoints: '7',
          time: initialTime
        },
        {
          _id: new Types.ObjectId(baselineStringId),
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          source: UsageSourceEnum.training,
          totalPoints: '7',
          time: initialTime
        },
        {
          _id: new Types.ObjectId(nullId),
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          source: UsageSourceEnum.training,
          totalPoints: null,
          time: initialTime
        },
        {
          _id: new Types.ObjectId(idOnlyBillId),
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          source: UsageSourceEnum.api,
          totalPoints: 10,
          time: initialTime
        },
        {
          _id: new Types.ObjectId(occurredAtBillId),
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          source: UsageSourceEnum.api,
          totalPoints: 5,
          time: initialTime
        }
      ]);

      // 对字符串 "7" 与 null 加 1：与基线原生 $inc 一致抛出 Mongo 错误 14（TypeMismatch），且 BSON 保持原值
      let baselineErrCode: number | undefined;
      try {
        await getUsageModel().collection.updateOne(
          { _id: new Types.ObjectId(baselineStringId), teamId: new Types.ObjectId(teamId) },
          { $inc: { totalPoints: 1 } }
        );
      } catch (error) {
        baselineErrCode = (error as { code?: number }).code;
      }
      let dalErrCode: number | undefined;
      try {
        await repo.incrementPoints({
          teamId,
          usageId: stringId,
          totalPointsDelta: 1
        });
      } catch (error) {
        dalErrCode = (error as { code?: number }).code;
      }
      expect(baselineErrCode).toBe(14);
      expect(dalErrCode).toBe(14);
      await expect(
        repo.incrementPoints({
          teamId,
          usageId: nullId,
          totalPointsDelta: 1
        })
      ).rejects.toMatchObject({ code: 14 });
      const [rawStrDoc, rawBaselineStrDoc, rawNullDoc] = await Promise.all([
        getUsageModel().collection.findOne({ _id: new Types.ObjectId(stringId) }),
        getUsageModel().collection.findOne({ _id: new Types.ObjectId(baselineStringId) }),
        getUsageModel().collection.findOne({ _id: new Types.ObjectId(nullId) })
      ]);
      expect(rawStrDoc?.totalPoints).toBe('7');
      expect(rawBaselineStrDoc?.totalPoints).toBe('7');
      expect(rawNullDoc?.totalPoints).toBeNull();
    } else {
      await Promise.all([
        repo.create({
          data: {
            _id: decimalId,
            teamId,
            tmbId,
            source: UsageSourceEnum.training,
            totalPoints: 10.25,
            time: initialTime
          }
        }),
        ctx.insertRawRow({
          table: UsageTableName,
          row: {
            _id: missingPointsId,
            team_id: teamId,
            tmb_id: tmbId,
            source: UsageSourceEnum.training,
            total_points: null,
            time: initialTime,
            version: 0
          }
        }),
        repo.create({
          data: {
            _id: idOnlyBillId,
            teamId,
            tmbId,
            source: UsageSourceEnum.api,
            totalPoints: 10,
            time: initialTime
          }
        }),
        repo.create({
          data: {
            _id: occurredAtBillId,
            teamId,
            tmbId,
            source: UsageSourceEnum.api,
            totalPoints: 5,
            time: initialTime
          }
        })
      ]);
    }

    // 跨租户 teamId 不匹配时返回 false 且不修改文档
    expect(
      await repo.incrementPoints({
        teamId: otherTeamId,
        usageId: decimalId,
        totalPointsDelta: 99
      })
    ).toBe(false);

    // 零积分 + bumpVersion: true + touchTime: false：仅递增版本号持锁，保持原 time 不变
    expect(
      await repo.incrementPoints({
        teamId,
        usageId: decimalId,
        totalPointsDelta: 0,
        bumpVersion: true,
        touchTime: false
      })
    ).toBe(true);
    if (ctx.dialect === 'mongo') {
      const lockedDoc = await getUsageModel().collection.findOne({
        _id: new Types.ObjectId(decimalId)
      });
      expect(Number(String(lockedDoc?.totalPoints))).toBe(10.25);
      expect(lockedDoc?.__v).toBe(1);
      expect(lockedDoc?.time).toEqual(initialTime);
    } else {
      const lockedRow = await getOceanBaseDb()
        .selectFrom(UsageTableName)
        .selectAll()
        .where('_id', '=', decimalId)
        .executeTakeFirstOrThrow();
      expect(lockedRow.total_points).toBe(10.25);
      expect(lockedRow.version).toBe(1);
      expect(lockedRow.time).toEqual(initialTime);
    }

    // 批量更新：支持传入 teamId（按 teamId+_id）与省略 teamId（按 _id 对齐 pushUsageItemsTimer 基线），返回真实 matchedCount
    expect(await repo.bulkIncrementPoints({ items: [] })).toBe(0);
    const bulkMatchedCount = await repo.bulkIncrementPoints({
      items: [
        { teamId, usageId: decimalId, totalPointsDelta: 1.75, bumpVersion: true, touchTime: true },
        {
          teamId,
          usageId: missingPointsId,
          totalPointsDelta: 3,
          bumpVersion: true,
          touchTime: true
        },
        // 省略 teamId：按 _id 命中 idOnlyBillId
        { usageId: idOnlyBillId, totalPointsDelta: 5 },
        // occurredAt 按 GREATEST/$max 将 time 推进到指定时间
        { teamId, usageId: occurredAtBillId, totalPointsDelta: 2, occurredAt, touchTime: false },
        // 显式传错 teamId 与不存在的父账单不命中，matchedCount 必须如实反映仅命中 4 条
        { teamId: otherTeamId, usageId: decimalId, totalPointsDelta: 99 },
        { teamId, usageId: createEntityId(), totalPointsDelta: 99 }
      ]
    });
    expect(bulkMatchedCount).toBe(4);

    if (ctx.dialect === 'mongo') {
      const [docA, docMissing, docIdOnly, docOccurredAt] = await Promise.all([
        getUsageModel().collection.findOne({ _id: new Types.ObjectId(decimalId) }),
        getUsageModel().collection.findOne({ _id: new Types.ObjectId(missingPointsId) }),
        getUsageModel().collection.findOne({ _id: new Types.ObjectId(idOnlyBillId) }),
        getUsageModel().collection.findOne({ _id: new Types.ObjectId(occurredAtBillId) })
      ]);
      expect(Number(String(docA?.totalPoints))).toBe(12);
      expect(docA?.__v).toBe(2);
      expect((docA?.time as Date).getTime()).toBeGreaterThan(initialTime.getTime());
      expect(docMissing?.totalPoints).toBe(3);
      expect(docMissing?.__v).toBe(1);
      expect(docIdOnly?.totalPoints).toBe(15);
      expect(docOccurredAt?.totalPoints).toBe(7);
      expect((docOccurredAt?.time as Date).getTime()).toBe(occurredAt.getTime());
    } else {
      const [rowA, rowMissing, rowIdOnly, rowOccurredAt] = await Promise.all([
        getOceanBaseDb()
          .selectFrom(UsageTableName)
          .selectAll()
          .where('_id', '=', decimalId)
          .executeTakeFirstOrThrow(),
        getOceanBaseDb()
          .selectFrom(UsageTableName)
          .selectAll()
          .where('_id', '=', missingPointsId)
          .executeTakeFirstOrThrow(),
        getOceanBaseDb()
          .selectFrom(UsageTableName)
          .selectAll()
          .where('_id', '=', idOnlyBillId)
          .executeTakeFirstOrThrow(),
        getOceanBaseDb()
          .selectFrom(UsageTableName)
          .selectAll()
          .where('_id', '=', occurredAtBillId)
          .executeTakeFirstOrThrow()
      ]);
      expect(rowA.total_points).toBe(12);
      expect(rowA.version).toBe(2);
      expect(rowA.time.getTime()).toBeGreaterThan(initialTime.getTime());
      expect(rowMissing.total_points).toBe(3);
      expect(rowMissing.version).toBe(1);
      expect(rowIdOnly.total_points).toBe(15);
      expect(rowOccurredAt.total_points).toBe(7);
      expect(rowOccurredAt.time.getTime()).toBe(occurredAt.getTime());
    }

    // 跨分片批量更新（501 条）在活跃事务内串行有序提交
    const chunkedIds = await repo.createMany({
      items: Array.from({ length: DEFAULT_MONGO_INSERT_CHUNK_SIZE + 1 }, () => ({
        teamId,
        tmbId,
        source: UsageSourceEnum.api,
        totalPoints: 1,
        time: initialTime
      }))
    });
    const chunkedMatchedCount = await runInTransaction(
      (tx) =>
        repo.bulkIncrementPoints({
          items: chunkedIds.map((usageId) => ({
            teamId,
            usageId,
            totalPointsDelta: 2
          })),
          tx
        }),
      { repos: [UsageRepoToken] }
    );
    expect(chunkedMatchedCount).toBe(DEFAULT_MONGO_INSERT_CHUNK_SIZE + 1);
    if (ctx.dialect === 'mongo') {
      expect(
        await getUsageModel().countDocuments({
          _id: { $in: chunkedIds.map((id) => new Types.ObjectId(id)) },
          totalPoints: 3
        })
      ).toBe(DEFAULT_MONGO_INSERT_CHUNK_SIZE + 1);
    } else {
      const updatedRows = await getOceanBaseDb()
        .selectFrom(UsageTableName)
        .select('total_points')
        .where('_id', 'in', chunkedIds)
        .execute();
      expect(updatedRows).toHaveLength(DEFAULT_MONGO_INSERT_CHUNK_SIZE + 1);
      expect(updatedRows.every((row) => row.total_points === 3)).toBe(true);
    }
  });

  it('lists actual parent bill owners by usageIds across chunks so callers can distinguish matched, cross-tenant, and missing parents', async () => {
    const repo = injectRepo(UsageRepoToken);
    const teamA = createEntityId();
    const teamB = createEntityId();
    const tmbId = createEntityId();
    const count = DEFAULT_MONGO_INSERT_CHUNK_SIZE + 1;

    const idsA = await repo.createMany({
      items: Array.from({ length: count }, () => ({
        teamId: teamA,
        tmbId,
        source: UsageSourceEnum.training,
        totalPoints: 0
      }))
    });
    const billB = await repo.create({
      data: {
        teamId: teamB,
        tmbId,
        source: UsageSourceEnum.training,
        totalPoints: 0
      }
    });

    const owners = await repo.listOwnersByIds({
      usageIds: [
        ...idsA.map((usageId) => usageId.toUpperCase()),
        billB._id,
        billB._id.toUpperCase(),
        createEntityId(),
        'invalid-usage-id'
      ]
    });

    expect(owners).toHaveLength(count + 1);
    const ownerByUsageId = new Map(owners.map((entry) => [entry.usageId, entry.teamId]));
    expect(ownerByUsageId.get(billB._id)).toBe(teamB);
    expect(ownerByUsageId.get(idsA[0])).toBe(teamA);
    expect(ownerByUsageId.get(idsA[idsA.length - 1])).toBe(teamA);
  });

  it('accepts classified chat orders for both single and batch writes', async () => {
    const repo = injectRepo(UsageRepoToken);
    const teamId = createEntityId(),
      tmbId = createEntityId(),
      appId = createEntityId();
    const data = {
      teamId,
      tmbId,
      appId,
      appName: 'Chat',
      source: UsageSourceEnum.fastgpt,
      totalPoints: 0,
      usageCategory: 'appRun',
      usageScene: 'appUsage',
      sourceChannel: 'web',
      relatedObjectType: 'app',
      relatedObjectId: appId,
      relatedObjectName: 'Chat'
    } as const;
    const order = await repo.create({ data });
    expect(order).toMatchObject({ teamId, tmbId, appId, source: data.source });
    const [second] = await repo.createMany({ items: [data] });
    expect(second).toBeDefined();
    const time = new Date(Date.now() + 10000);
    await repo.bulkIncrementPoints({
      items: [order._id, second].map((usageId) => ({
        teamId,
        usageId,
        occurredAt: time,
        totalPointsDelta: 1
      }))
    });
    const lookup = (member: string, usageId = order._id) =>
      runInTransaction(
        (tx) =>
          findLegacyTeamUsage(repo, {
            teamId,
            usageId,
            scope: { kind: 'self', tmbId: member },
            tx
          }),
        { repos: [UsageRepoToken], readConsistency: 'snapshot' }
      );
    expect(await lookup(tmbId)).toMatchObject({ _id: order._id, appId, tmbId, totalPoints: 1 });
    expect(await lookup(createEntityId())).toBeNull();
    expect(await lookup(tmbId, createEntityId())).toBeNull();
    await expect(
      repo.create({ data: { ...data, relatedObjectId: createEntityId() } })
    ).rejects.toThrow('Mismatched usage target');
  });
  (backend.dialect === 'mongo' ? it : it.skip)(
    'increments only reported token deltas for each order in a batch',
    async () => {
      const repo = injectRepo(UsageRepoToken);
      if (!supportsUsageDetails(repo)) throw new Error('Missing usage detail support');
      const teamId = createEntityId(),
        appId = createEntityId();
      const deltas = [undefined, 0, 12];
      const ids = await repo.createMany({
        items: deltas.map(() => ({
          teamId,
          source: UsageSourceEnum.fastgpt,
          appId,
          usageCategory: 'appRun' as const,
          usageScene: 'appUsage' as const,
          relatedObjectType: 'app' as const,
          relatedObjectId: appId,
          sourceChannel: 'web' as const,
          totalPoints: 0
        }))
      });
      await repo.bulkIncrementPoints({
        items: ids.map((usageId, i) => ({
          teamId,
          usageId,
          totalPointsDelta: 1,
          totalTokensDelta: deltas[i],
          touchTime: false
        }))
      });
      for (const [i, usageId] of ids.entries()) {
        const row = await repo.findTeamUsage({ teamId, usageId });
        expect(row?.totalPoints).toBe(1);
        expect(row?.totalTokens).toBe(deltas[i]);
      }
    }
  );

  (backend.dialect === 'mongo' ? it : it.skip)(
    'keeps list and detail reads on the same snapshot during concurrent settlement',
    async () => {
      const repo = injectRepo(UsageRepoToken);
      if (!supportsUsageDetails(repo)) throw new Error('Missing usage detail support');
      const teamId = createEntityId(),
        appId = createEntityId();
      const time = new Date();
      const { _id: usageId } = await repo.create({
        data: {
          teamId,
          appId,
          source: UsageSourceEnum.fastgpt,
          time,
          usageCategory: 'appRun',
          usageScene: 'appUsage',
          relatedObjectType: 'app',
          relatedObjectId: appId,
          sourceChannel: 'web',
          totalPoints: 1,
          totalTokens: 5
        }
      });
      await runInTransaction(
        async (tx) => {
          const page = await repo.findTeamPage({
            teamId,
            scope: { kind: 'all' },
            dateStart: new Date(time.getTime() - 1000),
            dateEnd: new Date(time.getTime() + 1000),
            limit: 10,
            offset: 0,
            tx
          });
          expect(page.list[0]).toMatchObject({ _id: usageId, totalTokens: 5 });
          await runInTransaction(
            (writer) =>
              repo.bulkIncrementPoints({
                items: [
                  { teamId, usageId, totalPointsDelta: 1, totalTokensDelta: 5, touchTime: false }
                ],
                tx: writer
              }),
            { repos: [UsageRepoToken] }
          );
          expect(await repo.findTeamUsage({ teamId, usageId, tx })).toMatchObject({
            totalPoints: 1,
            totalTokens: 5
          });
        },
        { repos: [UsageRepoToken], readConsistency: 'snapshot' }
      );
      expect(await repo.findTeamUsage({ teamId, usageId })).toMatchObject({
        totalPoints: 2,
        totalTokens: 10
      });
    }
  );

  (backend.dialect === 'mongo' ? it : it.skip)(
    'intersects categories and legacy sources across team list, count, export and dashboard',
    async () => {
      const repo = injectRepo(UsageRepoToken);
      if (!supportsUsageDetails(repo)) throw new Error('Missing usage detail support');
      const teamId = createEntityId(),
        appId = createEntityId(),
        tmbId = createEntityId();
      const time = new Date();
      const team = {
        teamId,
        appId,
        source: UsageSourceEnum.fastgpt,
        appName: 'Chat',
        time
      } as const;
      const platformId = createEntityId();
      await repo.createMany({
        items: [
          { ...team, tmbId, totalPoints: 1 },
          {
            ...team,
            usageCategory: 'appRun',
            usageScene: 'appUsage',
            relatedObjectType: 'app',
            relatedObjectId: appId,
            sourceChannel: 'web',
            totalPoints: 2,
            totalTokens: 0
          },
          {
            ...team,
            tmbId,
            usageCategory: 'debug',
            usageScene: 'app',
            relatedObjectType: 'app',
            relatedObjectId: appId,
            sourceChannel: 'web',
            totalPoints: 4,
            totalTokens: 12
          },
          {
            _id: platformId,
            time,
            usageCategory: 'platform',
            usageScene: 'chatTitle',
            relatedObjectType: 'platform',
            sourceChannel: 'internal',
            totalPoints: 7,
            totalTokens: 20
          }
        ]
      });
      const filter = {
        teamId,
        dateStart: new Date(time.getTime() - 1000),
        dateEnd: new Date(time.getTime() + 1000),
        scope: { kind: 'all' as const }
      };
      const classified = repo.withCategoryFilter?.({
        category: 'appRun',
        scenes: ['appUsage'],
        legacySources: [UsageSourceEnum.fastgpt]
      });
      if (!classified) throw new Error('Missing classified usage queries');
      const page = await classified.findTeamPage({ ...filter, limit: 10, offset: 0 });
      expect(page.total).toBe(2);
      expect(page.list.map((row) => row.totalPoints).sort()).toEqual([1, 2]);
      const summary = (await classified.findTeamExportPage({ ...filter, limit: 10 })).items;
      expect(summary).toHaveLength(2);
      expect(summary.find((row) => row.usageCategory === 'appRun')).toMatchObject({
        usageScene: 'appUsage',
        relatedObjectType: 'app',
        relatedObjectId: appId,
        sourceChannel: 'web',
        totalTokens: 0
      });
      const points = await classified.aggregateTeamDashboardPoints({
        ...filter,
        granularity: 'day',
        timezone: 'UTC'
      });
      expect(points.reduce((total, row) => total + row.totalPoints, 0)).toBe(3);
      expect(
        (
          await classified.findTeamPage({
            ...filter,
            limit: 10,
            offset: 0,
            sources: [UsageSourceEnum.api]
          })
        ).total
      ).toBe(0);
      expect(
        (
          await classified.findTeamPage({
            ...filter,
            scope: { kind: 'self', tmbId },
            limit: 10,
            offset: 0
          })
        ).total
      ).toBe(1);
      expect((await repo.findTeamPage(filter)).total).toBe(3);
      expect((await classified.findTeamPage({ ...filter, teamId: 'bad' })).total).toBe(0);
      expect((await classified.findTeamExportPage({ ...filter, sources: [] })).items).toEqual([]);
      expect(
        await classified.aggregateTeamDashboardPoints({ ...filter, scope: { kind: 'none' } })
      ).toEqual([]);
      const usageId = page.list.find((row) => row.usageCategory === 'appRun')!._id;
      expect(await repo.listOwnersByIds({ usageIds: [usageId] })).toEqual([
        { teamId, usageId, usageCategory: 'appRun', usageScene: 'appUsage' }
      ]);
      expect(await repo.findTeamUsage({ teamId, usageId })).toMatchObject({
        appId,
        usageCategory: 'appRun',
        totalTokens: 0
      });
      expect(await repo.findTeamUsage({ teamId: createEntityId(), usageId })).toBeNull();
      expect(await repo.findTeamUsage({ teamId, usageId: 'invalid' })).toBeNull();
      expect(await repo.findTeamUsage({ teamId: 'bad', usageId })).toBeNull();
      const foreign = createManagedDbSession({
        dialect: ctx.dialect === 'mongo' ? 'oceanbase' : 'mongo',
        datasource: 'main',
        nativeTx: {}
      });
      try {
        const empty = { ...filter, sources: [], tx: foreign.session };
        await expect(classified.findTeamPage(empty)).rejects.toThrow(DbConfigurationError);
        await expect(classified.findTeamExportPage(empty)).rejects.toThrow(DbConfigurationError);
        await expect(classified.aggregateTeamDashboardPoints(empty)).rejects.toThrow(
          DbConfigurationError
        );
        for (const id of [platformId, 'invalid']) {
          await expect(repo.hasPlatformTitle({ usageId: id, tx: foreign.session })).rejects.toThrow(
            DbConfigurationError
          );
        }
        await expect(repo.findTeamUsage({ teamId, usageId, tx: foreign.session })).rejects.toThrow(
          DbConfigurationError
        );
      } finally {
        foreign.dispose('aborted');
      }
      expect(await repo.hasPlatformTitle({ usageId: platformId })).toBe(true);
      expect(await repo.hasPlatformTitle({ usageId })).toBe(false);
      expect(await repo.hasPlatformTitle({ usageId: 'invalid' })).toBe(false);
      expect(await repo.findTeamUsage({ teamId, usageId: platformId })).toBeNull();
      expect(await repo.listOwnersByIds({ usageIds: [platformId] })).toEqual([]);
      const adminPoints = await repo.aggregateAdminCostPoints({
        startTime: new Date(time.getTime() - 1000),
        timezone: 'UTC',
        granularity: 'day'
      });
      expect(adminPoints.reduce((total, row) => total + row.totalPoints, 0)).toBe(7);
    }
  );

  it('paginates team usages with PaginationPageSizeLimit, legacy list/Decimal128 compat, keyset export cursor resilience, and index explain', async () => {
    const repo = injectRepo(UsageRepoToken);
    const teamId = createEntityId();
    const tmbA = createEntityId();
    const tmbB = createEntityId();
    const dayStart = buildRecentDate(5, 'T00:00:00.000Z');
    const dayEnd = buildRecentDate(5, 'T23:59:59.999Z');
    const insideTime = buildRecentDate(5, 'T12:00:00.000Z');

    // 插入含历史 Decimal128/内嵌 list 的记录、正常记录、未知来源记录、null/非数字积分记录与真正无法解析 tmbId 的损坏记录
    const id1 = new Types.ObjectId();
    const id2 = new Types.ObjectId();
    const unknownSourceId = new Types.ObjectId();
    const corruptedPointsId = new Types.ObjectId();
    const corruptedTmbId = new Types.ObjectId();
    const id3 = new Types.ObjectId();

    if (ctx.dialect === 'mongo') {
      await getUsageModel().collection.insertMany([
        {
          _id: id1,
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbA),
          source: UsageSourceEnum.api,
          appName: 'App.[Alpha]',
          totalPoints: Types.Decimal128.fromString('1.5'),
          time: insideTime,
          list: [
            {
              moduleName: 'Legacy Chat',
              amount: Types.Decimal128.fromString('1.5'),
              inputTokens: 100,
              cacheReadTokens: 0
            }
          ]
        },
        {
          _id: id2,
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbB),
          source: UsageSourceEnum.fastgpt,
          appName: 'App.[Alpha] Pro',
          totalPoints: '2.5',
          time: insideTime
        },
        {
          _id: unknownSourceId,
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbA),
          source: 'legacy_custom_source',
          appName: 'App.[Alpha]',
          totalPoints: 3,
          time: insideTime
        },
        {
          _id: corruptedPointsId,
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbA),
          source: UsageSourceEnum.api,
          appName: 'App.[Alpha] NonNumericPoints',
          totalPoints: 'corrupted-not-a-number',
          time: insideTime
        },
        {
          _id: corruptedTmbId,
          teamId: new Types.ObjectId(teamId),
          tmbId: 'corrupted-tmb-id',
          source: UsageSourceEnum.api,
          appName: 'App.[Alpha] CorruptedTmb',
          totalPoints: 2,
          time: insideTime
        },
        {
          _id: id3,
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbA),
          source: UsageSourceEnum.api,
          appName: 'App.[Alpha]',
          totalPoints: 4,
          time: insideTime
        }
      ]);
    } else {
      await Promise.all([
        ctx.insertRawRow({
          table: UsageTableName,
          row: {
            _id: id1.toHexString(),
            team_id: teamId,
            tmb_id: tmbA,
            source: UsageSourceEnum.api,
            app_name: 'App.[Alpha]',
            total_points: 1.5,
            time: insideTime,
            list_json: JSON.stringify([
              {
                moduleName: 'Legacy Chat',
                amount: 1.5,
                inputTokens: 100,
                cacheReadTokens: 0
              }
            ])
          }
        }),
        ctx.insertRawRow({
          table: UsageTableName,
          row: {
            _id: id2.toHexString(),
            team_id: teamId,
            tmb_id: tmbB,
            source: UsageSourceEnum.fastgpt,
            app_name: 'App.[Alpha] Pro',
            total_points: 2.5,
            time: insideTime
          }
        }),
        ctx.insertRawRow({
          table: UsageTableName,
          row: {
            _id: unknownSourceId.toHexString(),
            team_id: teamId,
            tmb_id: tmbA,
            source: 'legacy_custom_source',
            app_name: 'App.[Alpha]',
            total_points: 3,
            time: insideTime
          }
        }),
        ctx.insertRawRow({
          table: UsageTableName,
          row: {
            _id: corruptedPointsId.toHexString(),
            team_id: teamId,
            tmb_id: tmbA,
            source: UsageSourceEnum.api,
            app_name: 'App.[Alpha] NonNumericPoints',
            total_points: null,
            time: insideTime
          }
        }),
        ctx.insertRawRow({
          table: UsageTableName,
          row: {
            _id: corruptedTmbId.toHexString(),
            team_id: teamId,
            tmb_id: 'corrupted-tmb-id',
            source: UsageSourceEnum.api,
            app_name: 'App.[Alpha] CorruptedTmb',
            total_points: 2,
            time: insideTime
          }
        }),
        ctx.insertRawRow({
          table: UsageTableName,
          row: {
            _id: id3.toHexString(),
            team_id: teamId,
            tmb_id: tmbA,
            source: UsageSourceEnum.api,
            app_name: 'App.[Alpha]',
            total_points: 4,
            time: insideTime
          }
        })
      ]);
    }

    const filter = {
      teamId,
      scope: { kind: 'all' as const },
      dateStart: dayStart,
      dateEnd: dayEnd,
      projectName: 'app.[alpha]'
    };

    // 活跃事务内串行执行 count + find 且支持超出 PaginationPageSizeLimit 自动钳制到 500
    const pageInTx = await runInTransaction(
      (tx) =>
        repo.findTeamPage({
          ...filter,
          offset: 0,
          limit: PaginationPageSizeLimit + 100,
          tx
        }),
      { repos: [UsageRepoToken] }
    );
    expect(pageInTx.total).toBe(6);
    if (ctx.dialect === 'mongo') {
      expect(pageInTx.list.map((row) => row._id)).toEqual([
        id3.toHexString(),
        unknownSourceId.toHexString(),
        id2.toHexString(),
        id1.toHexString()
      ]);
      expect(pageInTx.list[1]).toMatchObject({
        _id: unknownSourceId.toHexString(),
        source: UNKNOWN_ENUM_VALUE,
        totalPoints: 3
      });
      expect(pageInTx.list[3].totalPoints).toBe(1.5);
      expect(pageInTx.list[3].list).toEqual([
        { moduleName: 'Legacy Chat', amount: 1.5, inputTokens: 100, cacheReadTokens: 0 }
      ]);
    } else {
      // SQL DOUBLE NULL 归约为 0，故 corruptedPointsId 在 DomainRead 中也合法，仅 corruptedTmbId 被 Warn & Skip
      expect(pageInTx.list.map((row) => row._id)).toEqual([
        id3.toHexString(),
        corruptedPointsId.toHexString(),
        unknownSourceId.toHexString(),
        id2.toHexString(),
        id1.toHexString()
      ]);
      expect(pageInTx.list[1].totalPoints).toBe(0);
      expect(pageInTx.list[2]).toMatchObject({
        _id: unknownSourceId.toHexString(),
        source: UNKNOWN_ENUM_VALUE,
        totalPoints: 3
      });
      expect(pageInTx.list[4].totalPoints).toBe(1.5);
      expect(pageInTx.list[4].list).toEqual([
        { moduleName: 'Legacy Chat', amount: 1.5, inputTokens: 100, cacheReadTokens: 0 }
      ]);
    }

    // 验证空来源 [] 与 scope: none 严格短路返回 0
    expect(await repo.findTeamPage({ ...filter, sources: [] })).toEqual({ total: 0, list: [] });
    expect(await repo.findTeamPage({ ...filter, scope: { kind: 'none' } })).toEqual({
      total: 0,
      list: []
    });

    // Keyset 导出分页：
    // - 页 1 完整保留正常行 id3 与无法解析 tmbId 的历史行 corruptedTmbId（tmbId 归约为 undefined，项目名与积分保留）；
    // - 页 2 完整保留非数字积分行 corruptedPointsId（totalPoints 归约为 undefined）与未知来源行 unknownSourceId；
    // - 页 3 导出 id2 与 id1 并结束；成员筛选条件仍保持严格 ObjectId 校验不放宽。
    const exportPage1 = await repo.findTeamExportPage({ ...filter, limit: 2 });
    expect(exportPage1.items.map((row) => row._id)).toEqual([
      id3.toHexString(),
      corruptedTmbId.toHexString()
    ]);
    expect(exportPage1.items[0]).not.toHaveProperty('list');
    expect(exportPage1.items[1]).toMatchObject({
      _id: corruptedTmbId.toHexString(),
      tmbId: undefined,
      appName: 'App.[Alpha] CorruptedTmb',
      totalPoints: 2
    });
    expect(exportPage1.nextCursor).toBe(corruptedTmbId.toHexString());

    // 成员筛选条件不放宽：非法成员 ID 短路返回空，指定成员范围不包含损坏 tmbId 行
    expect(
      await repo.findTeamExportPage({
        ...filter,
        scope: { kind: 'members', ids: ['corrupted-tmb-id'] }
      })
    ).toEqual({ items: [] });
    const selfExport = await repo.findTeamExportPage({
      ...filter,
      scope: { kind: 'self', tmbId: tmbA },
      limit: 10
    });
    expect(selfExport.items.map((row) => row._id)).not.toContain(corruptedTmbId.toHexString());

    const exportPage2 = await repo.findTeamExportPage({
      ...filter,
      cursor: exportPage1.nextCursor,
      limit: 2
    });
    expect(exportPage2.items.map((row) => row._id)).toEqual([
      corruptedPointsId.toHexString(),
      unknownSourceId.toHexString()
    ]);
    expect(exportPage2.items[0]).toMatchObject({
      _id: corruptedPointsId.toHexString(),
      appName: 'App.[Alpha] NonNumericPoints',
      totalPoints: undefined
    });
    expect(exportPage2.items[1]).toMatchObject({
      _id: unknownSourceId.toHexString(),
      source: 'legacy_custom_source',
      totalPoints: 3
    });
    expect(exportPage2.nextCursor).toBe(unknownSourceId.toHexString());

    const exportPage3 = await repo.findTeamExportPage({
      ...filter,
      cursor: exportPage2.nextCursor,
      limit: 2
    });
    expect(exportPage3.items.map((row) => row._id)).toEqual([id2.toHexString(), id1.toHexString()]);
    expect(exportPage3.nextCursor).toBeUndefined();

    // 补充同时间窗口的他队样本，确保优化器按选择性命中索引
    if (ctx.dialect === 'mongo') {
      const otherTeamId = new Types.ObjectId();
      await getUsageModel().collection.insertMany(
        Array.from({ length: 20 }, () => ({
          teamId: otherTeamId,
          tmbId: new Types.ObjectId(),
          source: UsageSourceEnum.fastgpt,
          appName: 'Other Team',
          totalPoints: 1,
          time: insideTime
        }))
      );

      if (!supportsUsageDetails(repo)) throw new Error('Missing usage detail support');
      const detail = await captureAndExplainMongoQuery({
        model: getUsageModel(),
        method: 'findOne',
        run: () => repo.findTeamUsage({ teamId, usageId: id1.toHexString() })
      });
      expect(detail.explain.hasCollscan).toBe(false);
      expect(detail.explain.usesIndex('_id_')).toBe(true);
      const title = await captureAndExplainMongoQuery({
        model: getUsageModel(),
        method: 'findOne',
        run: () => repo.hasPlatformTitle({ usageId: id1.toHexString() })
      });
      expect(title.explain.hasCollscan).toBe(false);
      expect(title.explain.usesIndex('_id_')).toBe(true);

      const classified = repo.withCategoryFilter?.({
        category: 'appRun',
        scenes: ['appUsage'],
        legacySources: [UsageSourceEnum.api]
      });
      if (!classified) throw new Error('Missing classified usage queries');
      const categorized = {
        teamId,
        scope: { kind: 'self' as const, tmbId: tmbA },
        dateStart: dayStart,
        dateEnd: dayEnd,
        sources: [UsageSourceEnum.api]
      };
      const { explain } = await captureAndExplainMongoQuery({
        model: getUsageModel(),
        method: 'find',
        run: () => classified.findTeamPage(categorized)
      });
      expect(explain.hasCollscan).toBe(false);
      expect(explain.usesIndex('teamId_1_tmbId_1_source_1_time_1_appName_1__id_-1')).toBe(true);
      for (const cursor of [undefined, exportPage1.nextCursor]) {
        const pagePlan = await captureAndExplainMongoQuery({
          model: getUsageModel(),
          method: 'find',
          run: () => classified.findTeamExportPage({ ...categorized, cursor, limit: 2 })
        });
        expect(pagePlan.explain.hasCollscan).toBe(false);
      }
      const spy = vi.spyOn(getUsageModel(), 'aggregate');
      try {
        await classified.aggregateTeamDashboardPoints({
          ...categorized,
          timezone: 'UTC',
          granularity: 'day'
        });
        const pipeline = spy.mock.calls[0]![0]!;
        const plan = inspectMongoExplainResult(
          await getUsageModel().aggregate(pipeline).explain('executionStats')
        );
        expect(plan.hasCollscan).toBe(false);
        expect(plan.usesIndex('teamId_1_tmbId_1_source_1_time_1_appName_1__id_-1')).toBe(true);
      } finally {
        spy.mockRestore();
      }
    } else {
      const obDb = getOceanBaseDb();
      const otherTeamId = createEntityId();
      const claimableTrainingId = createEntityId();
      const olderNoiseTime = buildRecentDate(20);
      await repo.createMany({
        items: [
          {
            _id: claimableTrainingId,
            teamId,
            tmbId: tmbA,
            source: UsageSourceEnum.training,
            appName: 'Claimable Training Bill',
            totalPoints: 0,
            time: insideTime
          },
          ...Array.from({ length: 20 }, () => ({
            teamId: otherTeamId,
            tmbId: createEntityId(),
            source: UsageSourceEnum.fastgpt,
            appName: 'Other Team',
            totalPoints: 1,
            time: insideTime
          })),
          // 注入更早窗口的多租户背景噪声，确保选择性窗口管理聚合走 `fg_usages_time_id` 范围扫描。
          ...Array.from({ length: 60 }, () => ({
            teamId: createEntityId(),
            tmbId: createEntityId(),
            source: UsageSourceEnum.fastgpt,
            appName: 'Older Noise',
            totalPoints: 1,
            time: olderNoiseTime
          }))
        ]
      });
      await sql.raw(`ANALYZE TABLE \`${UsageTableName}\``).execute(obDb);

      const { captureNonTx, captureRolledBackTx, explainQueries } =
        createOceanBaseExplainCapture<UsageDatabase>({
          executor: obDb,
          repoToken: UsageRepoToken
        });

      const teamIndexes = ['fg_usages_team_time_id', 'fg_usages_team_tmb_src_time'] as const;
      const usageExplainRules = (
        sqlPrefix: 'select' | 'update' | 'delete',
        index: string | readonly string[],
        label: string,
        count = 1
      ) =>
        Array.from({ length: count }, (_, idx) => ({
          sqlPrefix,
          label: `${label}${count > 1 ? ` #${idx + 1}` : ''}`,
          scans: [{ table: UsageTableName, index }]
        }));

      const pageCaptured = await captureNonTx(() =>
        repo.findTeamPage({
          teamId,
          scope: { kind: 'self', tmbId: tmbA },
          sources: [UsageSourceEnum.api],
          dateStart: dayStart,
          dateEnd: dayEnd
        })
      );
      await assertOceanBaseExplainEntries({
        captured: pageCaptured,
        explainQueries,
        rules: usageExplainRules('select', teamIndexes, 'usage.findTeamPage', 2),
        label: 'usage.findTeamPage'
      });

      const exportPage1Captured = await captureNonTx(() =>
        repo.findTeamExportPage({
          teamId,
          scope: { kind: 'self', tmbId: tmbA },
          sources: [UsageSourceEnum.api],
          dateStart: dayStart,
          dateEnd: dayEnd,
          limit: 10
        })
      );
      await assertOceanBaseExplainEntries({
        captured: exportPage1Captured,
        explainQueries,
        rules: usageExplainRules('select', teamIndexes, 'usage.findTeamExportPage page 1'),
        label: 'usage.findTeamExportPage page 1'
      });

      // 真实游标次页查询 EXPLAIN：允许优化器在「team 复合索引范围扫描」或「PRIMARY 逆序范围扫描」二选一，
      // 但两者均须显式拒绝全表扫描，主键路径额外核验范围键、游标上界与 LIMIT。
      const exportPage2Captured = await captureNonTx(() =>
        repo.findTeamExportPage({
          ...filter,
          cursor: exportPage1.nextCursor,
          limit: 2
        })
      );
      const exportPage2Plans = await explainQueries(exportPage2Captured);
      expect(exportPage2Plans).toHaveLength(1);
      const exportPage2Entry = exportPage2Plans[0]!;
      const exportPage2Sql = exportPage2Entry.sql;
      const exportPage2Plan = exportPage2Entry.plan;
      expect(exportPage2Plan, exportPage2Sql).not.toMatch(/TABLE FULL SCAN/i);
      expect(exportPage2Sql).toMatch(/_id`?\s*<\s*(\?|'[0-9a-f]{24}')/i);
      expect(exportPage2Sql).toMatch(/order by\s+.*_id`?\s+desc/i);
      expect(exportPage2Sql).toMatch(/limit\s+(\?|3)/i);
      expect(exportPage2Captured[0]?.parameters).toContain(exportPage1.nextCursor);
      if (exportPage2Plan.match(/usages\(fg_usages_team_/i)) {
        expect(exportPage2Plan, exportPage2Sql).toMatch(
          /usages\(fg_usages_team_(?:time_id|tmb_src_time)\)/i
        );
      } else {
        expect(exportPage2Plan, exportPage2Sql).toMatch(
          /TABLE RANGE SCAN\s*\|\s*usages\(Reverse\)/i
        );
        expect(exportPage2Plan, exportPage2Sql).toContain('range_key([usages._id])');
        expect(exportPage2Plan, exportPage2Sql).toMatch(/limit\(3\)/i);
      }

      const ownerCaptured = await captureNonTx(() =>
        repo.listOwnersByIds({ usageIds: [id1.toHexString()] })
      );
      await assertOceanBaseExplainEntries({
        captured: ownerCaptured,
        explainQueries,
        rules: usageExplainRules('select', 'PRIMARY', 'usage.listOwnersByIds'),
        label: 'usage.listOwnersByIds'
      });

      const teamDashCaptured = await captureNonTx(() =>
        repo.aggregateTeamDashboardPoints({
          teamId,
          scope: { kind: 'self', tmbId: tmbA },
          sources: [UsageSourceEnum.api],
          dateStart: dayStart,
          dateEnd: dayEnd,
          timezone: 'UTC',
          granularity: 'day'
        })
      );
      await assertOceanBaseExplainEntries({
        captured: teamDashCaptured,
        explainQueries,
        rules: usageExplainRules('select', teamIndexes, 'usage.aggregateTeamDashboardPoints'),
        label: 'usage.aggregateTeamDashboardPoints'
      });

      // 选择性窗口命中 fg_usages_time_id 范围扫描
      const aggSelectiveCaptured = await captureNonTx(() =>
        repo.aggregateAdminCostPoints({
          startTime: dayStart,
          timezone: 'UTC',
          granularity: 'day'
        })
      );
      await assertOceanBaseExplainEntries({
        captured: aggSelectiveCaptured,
        explainQueries,
        rules: usageExplainRules('select', 'fg_usages_time_id', 'usage.aggregateAdminCostPoints'),
        label: 'usage.aggregateAdminCostPoints'
      });

      const claimCaptured = await captureRolledBackTx(async (tx) => {
        const claimed = await repo.claimTrainingBill({
          teamId,
          usageId: claimableTrainingId,
          datasetId: createEntityId(),
          trainingCollectionId: createEntityId(),
          tx
        });
        expect(claimed).toBe(true);
      });
      await assertOceanBaseExplainEntries({
        captured: claimCaptured,
        explainQueries,
        rules: usageExplainRules('update', 'PRIMARY', 'usage.claimTrainingBill'),
        label: 'usage.claimTrainingBill'
      });

      const incCaptured = await captureRolledBackTx((tx) =>
        repo.incrementPoints({
          teamId,
          usageId: id1.toHexString(),
          totalPointsDelta: 0,
          tx
        })
      );
      await assertOceanBaseExplainEntries({
        captured: incCaptured,
        explainQueries,
        rules: usageExplainRules('update', 'PRIMARY', 'usage.incrementPoints'),
        label: 'usage.incrementPoints'
      });

      const bulkIncCaptured = await captureRolledBackTx((tx) =>
        repo.bulkIncrementPoints({
          items: [
            { teamId, usageId: id1.toHexString(), totalPointsDelta: 1 },
            { teamId, usageId: id2.toHexString(), totalPointsDelta: 1 }
          ],
          tx
        })
      );
      await assertOceanBaseExplainEntries({
        captured: bulkIncCaptured,
        explainQueries,
        rules: usageExplainRules('update', 'PRIMARY', 'usage.bulkIncrementPoints', 2),
        label: 'usage.bulkIncrementPoints'
      });
    }
  });

  it('aggregates team dashboard and admin cost buckets across fixed offsets, IANA DST timezones, day/month/quarter, and heterogeneous totalPoints', async () => {
    const repo = injectRepo(UsageRepoToken);
    const teamId = createEntityId();
    const tmbId = createEntityId();

    // 选择当前年份内的固定相对月份（近 2 个月，远离 360 天 TTL 边界），验证日/月/季与固定偏移边界
    const now = new Date();
    const baseYear = now.getUTCFullYear();
    const prevMonthIndex = now.getUTCMonth() === 0 ? 0 : now.getUTCMonth() - 1;
    const prevMonth = String(prevMonthIndex + 1).padStart(2, '0');
    const prevMonthStartPlus8 = new Date(`${baseYear}-${prevMonth}-01T00:00:00.000+08:00`);
    const prevMonthDay1EndPlus8 = new Date(`${baseYear}-${prevMonth}-01T23:59:59.999+08:00`);
    const prevMonthDay2StartPlus8 = new Date(`${baseYear}-${prevMonth}-02T00:00:00.000+08:00`);
    const prevMonthDay2MidPlus8 = new Date(`${baseYear}-${prevMonth}-02T12:00:00.000+08:00`);

    if (ctx.dialect === 'mongo') {
      await getUsageModel().collection.insertMany([
        // 落入 day 1 (+08:00)：混合 number + Decimal128 + 数字串 + null + 坏串 + bool(true 应归 0)
        {
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          source: UsageSourceEnum.api,
          appName: 'Dash',
          totalPoints: 10,
          time: prevMonthStartPlus8
        },
        {
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          source: UsageSourceEnum.api,
          appName: 'Dash',
          totalPoints: Types.Decimal128.fromString('2.5'),
          time: prevMonthDay1EndPlus8
        },
        {
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          source: UsageSourceEnum.api,
          appName: 'Dash',
          totalPoints: '3.5',
          time: prevMonthDay1EndPlus8
        },
        {
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          source: UsageSourceEnum.api,
          appName: 'Dash',
          totalPoints: null,
          time: prevMonthDay1EndPlus8
        },
        {
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          source: UsageSourceEnum.api,
          appName: 'Dash',
          totalPoints: 'not-a-number',
          time: prevMonthDay1EndPlus8
        },
        {
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          source: UsageSourceEnum.api,
          appName: 'Dash',
          totalPoints: true,
          time: prevMonthDay1EndPlus8
        },
        // 落入 day 2 (+08:00)：仅 1ms 之差必须跨天
        {
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          source: UsageSourceEnum.fastgpt,
          appName: 'Dash',
          totalPoints: 20,
          time: prevMonthDay2StartPlus8
        },
        {
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          source: UsageSourceEnum.fastgpt,
          appName: 'Dash',
          totalPoints: 5.9,
          time: prevMonthDay2MidPlus8
        }
      ]);
    } else {
      await Promise.all([
        repo.createMany({
          items: [
            {
              teamId,
              tmbId,
              source: UsageSourceEnum.api,
              appName: 'Dash',
              totalPoints: 10,
              time: prevMonthStartPlus8
            },
            {
              teamId,
              tmbId,
              source: UsageSourceEnum.api,
              appName: 'Dash',
              totalPoints: 2.5,
              time: prevMonthDay1EndPlus8
            },
            {
              teamId,
              tmbId,
              source: UsageSourceEnum.fastgpt,
              appName: 'Dash',
              totalPoints: 20,
              time: prevMonthDay2StartPlus8
            },
            {
              teamId,
              tmbId,
              source: UsageSourceEnum.fastgpt,
              appName: 'Dash',
              totalPoints: 5.9,
              time: prevMonthDay2MidPlus8
            }
          ]
        }),
        ctx.insertRawRow({
          table: UsageTableName,
          row: {
            _id: createEntityId(),
            team_id: teamId,
            tmb_id: tmbId,
            source: UsageSourceEnum.api,
            app_name: 'Dash',
            total_points: null,
            time: prevMonthDay1EndPlus8
          }
        })
      ]);
    }

    const day1Date = new Date(`${baseYear}-${prevMonth}-01T00:00:00.000Z`);
    const day2Date = new Date(`${baseYear}-${prevMonth}-02T00:00:00.000Z`);
    const quarterStartMonth = String(Math.floor(prevMonthIndex / 3) * 3 + 1).padStart(2, '0');
    const quarterDate = new Date(`${baseYear}-${quarterStartMonth}-01T00:00:00.000Z`);

    // 固定偏移 +08:00 与 IANA Asia/Shanghai 结果一致
    const plus8Daily = await repo.aggregateTeamDashboardPoints({
      teamId,
      scope: { kind: 'all' },
      dateStart: prevMonthStartPlus8,
      dateEnd: prevMonthDay2MidPlus8,
      timezone: '+08:00',
      granularity: 'day'
    });
    const shanghaiDaily = await repo.aggregateTeamDashboardPoints({
      teamId,
      scope: { kind: 'all' },
      dateStart: prevMonthStartPlus8,
      dateEnd: prevMonthDay2MidPlus8,
      timezone: 'Asia/Shanghai',
      granularity: 'day'
    });
    expect(plus8Daily).toEqual([
      { date: day1Date, totalPoints: 12.5 },
      { date: day2Date, totalPoints: 25.9 }
    ]);
    expect(shanghaiDaily).toEqual(plus8Daily);

    // 缺省 timezone 回退 UTC：prevMonthStartPlus8（前一日 16:00Z）落入 UTC 前一日
    const utcDefaultDaily = await repo.aggregateTeamDashboardPoints({
      teamId,
      scope: { kind: 'all' },
      dateStart: prevMonthStartPlus8,
      dateEnd: prevMonthDay2MidPlus8
    });
    expect(utcDefaultDaily).toHaveLength(3);
    expect(utcDefaultDaily.reduce((sum, item) => sum + item.totalPoints, 0)).toBeCloseTo(38.4, 10);

    // Admin 全局聚合支持 month / quarter 与 sources 筛选
    const adminMonthly = await repo.aggregateAdminCostPoints({
      startTime: prevMonthStartPlus8,
      timezone: '+08:00',
      granularity: 'month'
    });
    expect(adminMonthly).toEqual([{ date: day1Date, totalPoints: 38.4 }]);

    const adminQuarterlyApiOnly = await repo.aggregateAdminCostPoints({
      startTime: prevMonthStartPlus8,
      sources: [UsageSourceEnum.api],
      timezone: '+08:00',
      granularity: 'quarter'
    });
    expect(adminQuarterlyApiOnly).toEqual([{ date: quarterDate, totalPoints: 12.5 }]);

    expect(
      await repo.aggregateAdminCostPoints({
        startTime: prevMonthStartPlus8,
        sources: [],
        timezone: '+08:00'
      })
    ).toEqual([]);

    // 非法 / 空时区立即 fail-fast
    await expect(
      repo.aggregateTeamDashboardPoints({
        teamId,
        scope: { kind: 'all' },
        dateStart: prevMonthStartPlus8,
        dateEnd: prevMonthDay2MidPlus8,
        timezone: 'Invalid/Timezone'
      })
    ).rejects.toThrow();
    await expect(
      repo.aggregateAdminCostPoints({
        startTime: prevMonthStartPlus8,
        timezone: ''
      })
    ).rejects.toThrow();

    // 验证 IANA 夏令时切换（America/New_York：EDT -04:00 vs EST -05:00）
    // 动态定位距离当前时间最近的过去夏令时回拨日（11 月第一个周日）或春拨日（3 月第二个周日），确保远离 360 天 TTL 边界。
    const dstTeamId = createEntityId();
    const dstMonth = now.getUTCMonth();
    const useNovemberFallBack = dstMonth >= 10 || dstMonth < 3;
    const dstYear = useNovemberFallBack ? (dstMonth >= 10 ? baseYear : baseYear - 1) : baseYear;
    if (useNovemberFallBack) {
      const nov1DayOfWeek = new Date(Date.UTC(dstYear, 10, 1)).getUTCDay();
      const fallBackDay = 1 + ((7 - nov1DayOfWeek) % 7);
      const fallBackDayStr = String(fallBackDay).padStart(2, '0');
      const nextDayStr = String(fallBackDay + 1).padStart(2, '0');
      // 04:30Z 在 EDT(-04:00) 为当日 00:30（fallBackDay），次日 04:30Z 在 EST(-05:00) 为 23:30（仍归入 fallBackDay）。
      const tBeforeDstEnd = new Date(Date.UTC(dstYear, 10, fallBackDay, 4, 30, 0));
      const tAfterDstEnd = new Date(Date.UTC(dstYear, 10, fallBackDay + 1, 4, 30, 0));
      await repo.createMany({
        items: [
          {
            teamId: dstTeamId,
            tmbId,
            source: UsageSourceEnum.api,
            totalPoints: 7,
            time: tBeforeDstEnd
          },
          {
            teamId: dstTeamId,
            tmbId,
            source: UsageSourceEnum.api,
            totalPoints: 11,
            time: tAfterDstEnd
          }
        ]
      });
      const dstDateStart = new Date(tBeforeDstEnd.getTime() - DAY_MS);
      const dstDateEnd = new Date(tAfterDstEnd.getTime() + DAY_MS);
      const nyBuckets = await repo.aggregateTeamDashboardPoints({
        teamId: dstTeamId,
        scope: { kind: 'all' },
        dateStart: dstDateStart,
        dateEnd: dstDateEnd,
        timezone: 'America/New_York',
        granularity: 'day'
      });
      const fixedMinus4Buckets = await repo.aggregateTeamDashboardPoints({
        teamId: dstTeamId,
        scope: { kind: 'all' },
        dateStart: dstDateStart,
        dateEnd: dstDateEnd,
        timezone: '-04:00',
        granularity: 'day'
      });
      expect(nyBuckets).toEqual([
        { date: new Date(`${dstYear}-11-${fallBackDayStr}T00:00:00.000Z`), totalPoints: 18 }
      ]);
      expect(fixedMinus4Buckets).toEqual([
        { date: new Date(`${dstYear}-11-${fallBackDayStr}T00:00:00.000Z`), totalPoints: 7 },
        { date: new Date(`${dstYear}-11-${nextDayStr}T00:00:00.000Z`), totalPoints: 11 }
      ]);
    } else {
      const mar1DayOfWeek = new Date(Date.UTC(dstYear, 2, 1)).getUTCDay();
      const springForwardDay = 8 + ((7 - mar1DayOfWeek) % 7);
      const springDayStr = String(springForwardDay).padStart(2, '0');
      const nextDayStr = String(springForwardDay + 1).padStart(2, '0');
      // 04:30Z 在 EST(-05:00) 为前一日 23:30，次日 04:30Z 在 EDT(-04:00) 为次日 00:30（跨天）。
      const tBeforeDstStart = new Date(Date.UTC(dstYear, 2, springForwardDay, 4, 30, 0));
      const tAfterDstStart = new Date(Date.UTC(dstYear, 2, springForwardDay + 1, 4, 30, 0));
      await repo.createMany({
        items: [
          {
            teamId: dstTeamId,
            tmbId,
            source: UsageSourceEnum.api,
            totalPoints: 7,
            time: tBeforeDstStart
          },
          {
            teamId: dstTeamId,
            tmbId,
            source: UsageSourceEnum.api,
            totalPoints: 11,
            time: tAfterDstStart
          }
        ]
      });
      const dstDateStart = new Date(tBeforeDstStart.getTime() - DAY_MS);
      const dstDateEnd = new Date(tAfterDstStart.getTime() + DAY_MS);
      const nyBuckets = await repo.aggregateTeamDashboardPoints({
        teamId: dstTeamId,
        scope: { kind: 'all' },
        dateStart: dstDateStart,
        dateEnd: dstDateEnd,
        timezone: 'America/New_York',
        granularity: 'day'
      });
      const prevDayStr = String(springForwardDay - 1).padStart(2, '0');
      expect(nyBuckets).toEqual([
        { date: new Date(`${dstYear}-03-${prevDayStr}T00:00:00.000Z`), totalPoints: 7 },
        { date: new Date(`${dstYear}-03-${nextDayStr}T00:00:00.000Z`), totalPoints: 11 }
      ]);
      const fixedMinus5Buckets = await repo.aggregateTeamDashboardPoints({
        teamId: dstTeamId,
        scope: { kind: 'all' },
        dateStart: dstDateStart,
        dateEnd: dstDateEnd,
        timezone: '-05:00',
        granularity: 'day'
      });
      expect(fixedMinus5Buckets).toEqual([
        { date: new Date(`${dstYear}-03-${prevDayStr}T00:00:00.000Z`), totalPoints: 7 },
        { date: new Date(`${dstYear}-03-${springDayStr}T00:00:00.000Z`), totalPoints: 11 }
      ]);
    }

    if (ctx.dialect === 'mongo') {
      // 捕获真实 aggregateAdminCostPoints 聚合管道并验证命中 time_1 索引
      let capturedPipeline: PipelineStage[] | undefined;
      const aggSpy = vi.spyOn(getUsageModel(), 'aggregate');
      try {
        await repo.aggregateAdminCostPoints({
          startTime: prevMonthStartPlus8,
          timezone: '+08:00',
          granularity: 'day'
        });
        capturedPipeline = aggSpy.mock.calls[0]?.[0];
      } finally {
        aggSpy.mockRestore();
      }
      expect(capturedPipeline).toBeDefined();
      const aggExplain = await getUsageModel()
        .aggregate(capturedPipeline!)
        .explain('executionStats');
      const inspectedAgg = inspectMongoExplainResult(aggExplain);
      expect(inspectedAgg.hasCollscan).toBe(false);
      expect(inspectedAgg.usesIndex('time_1')).toBe(true);
    } else {
      // 验证极端正偏移 +14:00 跨日聚合（TIMESTAMPADD 下推，绕开 CONVERT_TZ +14:00 限制）
      const plus14Buckets = await repo.aggregateTeamDashboardPoints({
        teamId,
        scope: { kind: 'all' },
        dateStart: prevMonthStartPlus8,
        dateEnd: prevMonthDay2MidPlus8,
        timezone: '+14:00',
        granularity: 'day'
      });
      expect(plus14Buckets.reduce((sum, item) => sum + item.totalPoints, 0)).toBeCloseTo(38.4, 10);
    }
  });

  it('preserves default predicates and nullable source handling (Mongo three-state vs OceanBase two-state)', async () => {
    const repo = injectRepo(UsageRepoToken);
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const recentDay = buildRecentDate(4);
    const bucketDayStr = recentDay.toISOString().slice(0, 10);
    const bucketTime = new Date(`${bucketDayStr}T10:00:00.000Z`);
    const dateStart = new Date(`${bucketDayStr}T00:00:00.000Z`);
    const dateEnd = new Date(`${bucketDayStr}T23:59:59.999Z`);

    const numThreeId = new Types.ObjectId();
    const strSevenId = new Types.ObjectId();
    const numZeroId = new Types.ObjectId();
    const missingAppNameId = new Types.ObjectId();
    const missingSourceId = new Types.ObjectId();
    const nullSourceId = new Types.ObjectId();

    if (ctx.dialect === 'mongo') {
      await getUsageModel().collection.insertMany([
        {
          _id: numThreeId,
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          source: UsageSourceEnum.api,
          appName: 'Valid 3',
          totalPoints: 3,
          time: bucketTime
        },
        {
          _id: strSevenId,
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          source: UsageSourceEnum.api,
          appName: 'String 7',
          totalPoints: '7',
          time: bucketTime
        },
        {
          _id: numZeroId,
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          source: UsageSourceEnum.api,
          appName: 'Zero',
          totalPoints: 0,
          time: bucketTime
        },
        // 缺少 appName 字段的 6 分记录：基线默认筛选要求 appName: { $exists: true }，应返回 0 条
        {
          _id: missingAppNameId,
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          source: UsageSourceEnum.api,
          totalPoints: 6,
          time: bucketTime
        },
        // 缺少 source 字段的记录：基线默认筛选要求 source: { $exists: true }，应返回 0 条
        {
          _id: missingSourceId,
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          appName: 'Missing source',
          totalPoints: 9,
          time: bucketTime
        },
        // source 显式为 null：基线 { source: { $exists: true } } 命中且导出保留
        {
          _id: nullSourceId,
          teamId: new Types.ObjectId(teamId),
          tmbId: new Types.ObjectId(tmbId),
          source: null,
          appName: 'Legacy null source',
          totalPoints: 0,
          time: bucketTime
        }
      ]);

      const baselineTeamWhere = {
        teamId: new Types.ObjectId(teamId),
        time: { $gte: dateStart, $lte: dateEnd },
        source: { $exists: true },
        appName: { $exists: true }
      };

      const [baselineTeamAgg] = await getUsageModel()
        .collection.aggregate([
          { $match: baselineTeamWhere },
          { $group: { _id: null, totalPoints: { $sum: '$totalPoints' } } }
        ])
        .toArray();
      const teamBuckets = await repo.aggregateTeamDashboardPoints({
        teamId,
        scope: { kind: 'all' },
        dateStart,
        dateEnd,
        timezone: 'UTC',
        granularity: 'day'
      });
      expect(baselineTeamAgg?.totalPoints).toBe(3);
      expect(teamBuckets).toEqual([{ date: dateStart, totalPoints: 3 }]);

      const [baselineAdminAgg] = await getUsageModel()
        .collection.aggregate([
          { $match: { time: { $gte: dateStart } } },
          { $group: { _id: null, totalPoints: { $sum: '$totalPoints' } } }
        ])
        .toArray();
      const adminBuckets = await repo.aggregateAdminCostPoints({
        startTime: dateStart,
        timezone: 'UTC',
        granularity: 'day'
      });
      expect(baselineAdminAgg?.totalPoints).toBe(18);
      expect(adminBuckets).toEqual([{ date: dateStart, totalPoints: 18 }]);

      const baselineCount = await getUsageModel().collection.countDocuments(baselineTeamWhere);
      expect(baselineCount).toBe(4);

      const page = await repo.findTeamPage({
        teamId,
        scope: { kind: 'all' },
        dateStart,
        dateEnd
      });
      expect(page.total).toBe(baselineCount);
      expect(page.list).toHaveLength(baselineCount);
      expect(page.list[0]).toMatchObject({
        _id: nullSourceId.toHexString(),
        source: UNKNOWN_ENUM_VALUE
      });
      expect(page.list.map((item) => item._id)).not.toContain(missingAppNameId.toHexString());
      expect(page.list.map((item) => item._id)).not.toContain(missingSourceId.toHexString());

      const exportPage = await repo.findTeamExportPage({
        teamId,
        scope: { kind: 'all' },
        dateStart,
        dateEnd,
        limit: 10
      });
      expect(exportPage.items).toHaveLength(baselineCount);
      expect(exportPage.items.map((item) => item._id)).toEqual([
        nullSourceId.toHexString(),
        numZeroId.toHexString(),
        strSevenId.toHexString(),
        numThreeId.toHexString()
      ]);
      expect(exportPage.items[0]).toMatchObject({
        _id: nullSourceId.toHexString(),
        source: '',
        appName: 'Legacy null source',
        totalPoints: 0
      });
    } else {
      await Promise.all([
        ctx.insertRawRow({
          table: UsageTableName,
          row: {
            _id: numThreeId.toHexString(),
            team_id: teamId,
            tmb_id: tmbId,
            source: UsageSourceEnum.api,
            app_name: 'Valid 3',
            total_points: 3,
            time: bucketTime
          }
        }),
        ctx.insertRawRow({
          table: UsageTableName,
          row: {
            _id: numZeroId.toHexString(),
            team_id: teamId,
            tmb_id: tmbId,
            source: UsageSourceEnum.api,
            app_name: 'Zero',
            total_points: 0,
            time: bucketTime
          }
        }),
        ctx.insertRawRow({
          table: UsageTableName,
          row: {
            _id: nullSourceId.toHexString(),
            team_id: teamId,
            tmb_id: tmbId,
            source: null,
            app_name: 'Legacy null source',
            total_points: 0,
            time: bucketTime
          }
        }),
        ctx.insertRawRow({
          table: UsageTableName,
          row: {
            _id: missingSourceId.toHexString(),
            team_id: teamId,
            tmb_id: tmbId,
            source: null,
            app_name: 'Missing source',
            total_points: 5,
            time: bucketTime
          }
        }),
        ctx.insertRawRow({
          table: UsageTableName,
          row: {
            _id: missingAppNameId.toHexString(),
            team_id: teamId,
            tmb_id: tmbId,
            source: UsageSourceEnum.api,
            app_name: null,
            total_points: 3,
            time: bucketTime
          }
        })
      ]);

      expect(
        await repo.aggregateTeamDashboardPoints({
          teamId,
          scope: { kind: 'all' },
          dateStart,
          dateEnd,
          timezone: 'UTC',
          granularity: 'day'
        })
      ).toEqual([{ date: dateStart, totalPoints: 3 }]);

      expect(
        await repo.aggregateAdminCostPoints({
          startTime: dateStart,
          timezone: 'UTC',
          granularity: 'day'
        })
      ).toEqual([{ date: dateStart, totalPoints: 11 }]);

      const page = await repo.findTeamPage({
        teamId,
        scope: { kind: 'all' },
        dateStart,
        dateEnd
      });
      // 方案 A 两态语义：默认筛选 source IS NOT NULL AND app_name IS NOT NULL，排除 NULL 行
      expect(page.total).toBe(2);
      expect(page.list.map((item) => item._id)).toEqual([
        numZeroId.toHexString(),
        numThreeId.toHexString()
      ]);
      expect(page.list.map((item) => item._id)).not.toContain(nullSourceId.toHexString());
      expect(page.list.map((item) => item._id)).not.toContain(missingAppNameId.toHexString());
      expect(page.list.map((item) => item._id)).not.toContain(missingSourceId.toHexString());

      const exportPage = await repo.findTeamExportPage({
        teamId,
        scope: { kind: 'all' },
        dateStart,
        dateEnd,
        limit: 10
      });
      expect(exportPage.items.map((item) => item._id)).toEqual([
        numZeroId.toHexString(),
        numThreeId.toHexString()
      ]);
    }
  });

  it('returns empty results for invalid teamId under valid session/window/all scope and rejects invalid usageId without partial bulk writes', async () => {
    const repo = injectRepo(UsageRepoToken);
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const sampleTime = buildRecentDate(2, 'T12:00:00.000Z');
    const dateStart = new Date(sampleTime.getTime() - 60_000);
    const dateEnd = new Date(sampleTime.getTime() + 60_000);

    const billId = createEntityId();
    const trainingBillId = createEntityId();
    await repo.createMany({
      items: [
        {
          _id: billId,
          teamId,
          tmbId,
          source: UsageSourceEnum.api,
          appName: 'Valid Bill',
          totalPoints: 4,
          time: sampleTime
        },
        {
          _id: trainingBillId,
          teamId,
          tmbId,
          source: UsageSourceEnum.training,
          appName: 'Valid Training',
          totalPoints: 0,
          time: sampleTime
        }
      ]
    });

    // 基线正例：确认有效团队在同会话/时间窗/scope: all 下确有数据，避免空表假通过
    const validFilter = {
      teamId,
      scope: { kind: 'all' as const },
      dateStart,
      dateEnd
    };
    expect((await repo.findTeamPage(validFilter)).total).toBe(2);
    expect((await repo.findTeamExportPage(validFilter)).items).toHaveLength(2);
    expect(
      await repo.aggregateTeamDashboardPoints({
        ...validFilter,
        timezone: 'UTC',
        granularity: 'day'
      })
    ).toEqual([
      { date: new Date(`${sampleTime.toISOString().slice(0, 10)}T00:00:00.000Z`), totalPoints: 4 }
    ]);

    // 有效会话、有效时间窗与 scope: all 下传入非法 teamId，列表、导出与看板均短路返回空结果（含显式事务会话）
    const invalidTeamFilter = {
      teamId: 'invalid-id',
      scope: { kind: 'all' as const },
      dateStart,
      dateEnd
    };
    expect(await repo.findTeamPage(invalidTeamFilter)).toEqual({ total: 0, list: [] });
    expect(await repo.findTeamExportPage(invalidTeamFilter)).toEqual({ items: [] });
    expect(
      await repo.aggregateTeamDashboardPoints({
        ...invalidTeamFilter,
        timezone: 'UTC',
        granularity: 'day'
      })
    ).toEqual([]);
    await runInTransaction(
      async (tx) => {
        expect(await repo.findTeamPage({ ...invalidTeamFilter, tx })).toEqual({
          total: 0,
          list: []
        });
        expect(await repo.findTeamExportPage({ ...invalidTeamFilter, tx })).toEqual({
          items: []
        });
        expect(
          await repo.aggregateTeamDashboardPoints({
            ...invalidTeamFilter,
            timezone: 'UTC',
            granularity: 'day',
            tx
          })
        ).toEqual([]);
      },
      { repos: [UsageRepoToken] }
    );

    // 认领、单笔与批量累加传入非法 usageId 必须在写入前抛 ZodError
    const expectInvalidUsageIdError = async (run: () => Promise<unknown>) => {
      let caught: unknown;
      try {
        await run();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ZodError);
      expect((caught as ZodError).issues).toEqual(
        expect.arrayContaining([expect.objectContaining({ path: ['usageId'] })])
      );
    };

    await expectInvalidUsageIdError(() =>
      repo.claimTrainingBill({
        teamId,
        usageId: 'invalid-usage-id',
        datasetId: createEntityId(),
        trainingCollectionId: createEntityId()
      })
    );
    await expectInvalidUsageIdError(() =>
      repo.incrementPoints({
        teamId,
        usageId: 'invalid-usage-id',
        totalPointsDelta: 5
      })
    );
    await expectInvalidUsageIdError(() =>
      repo.bulkIncrementPoints({
        items: [
          {
            teamId,
            usageId: billId,
            totalPointsDelta: 5,
            bumpVersion: true,
            touchTime: true
          },
          {
            teamId,
            usageId: 'invalid-usage-id',
            totalPointsDelta: 1
          }
        ]
      })
    );

    // 核对批量首项合法账单与训练账单均未被部分写入
    if (ctx.dialect === 'mongo') {
      const [billDoc, trainingDoc] = await Promise.all([
        getUsageModel().collection.findOne({ _id: new Types.ObjectId(billId) }),
        getUsageModel().collection.findOne({ _id: new Types.ObjectId(trainingBillId) })
      ]);
      expect(billDoc?.totalPoints).toBe(4);
      expect(billDoc?.__v).toBe(0);
      expect(billDoc?.time).toEqual(sampleTime);
      expect(trainingDoc?.trainingCollectionId).toBeUndefined();
      expect(trainingDoc?.time).toEqual(sampleTime);
    } else {
      const [billRow, trainingRow] = await Promise.all([
        getOceanBaseDb()
          .selectFrom(UsageTableName)
          .selectAll()
          .where('_id', '=', billId)
          .executeTakeFirstOrThrow(),
        getOceanBaseDb()
          .selectFrom(UsageTableName)
          .selectAll()
          .where('_id', '=', trainingBillId)
          .executeTakeFirstOrThrow()
      ]);
      expect(billRow.total_points).toBe(4);
      expect(billRow.version).toBe(0);
      expect(billRow.time).toEqual(sampleTime);
      expect(trainingRow.training_collection_id).toBeNull();
      expect(trainingRow.time).toEqual(sampleTime);
    }
  });

  it('enforces 360-day TTL, NULL totalPoints COALESCE increment, and line-1 createMany session guard on OceanBase', async () => {
    if (ctx.dialect !== 'oceanbase') {
      return;
    }
    const repo = injectRepo(UsageRepoToken);
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const expiredId = createEntityId();
    const nullPointsId = createEntityId();
    const expiredTime = new Date(Date.now() - 361 * DAY_MS);
    const recentTime = buildRecentDate(1);

    await ctx.insertRawRow({
      table: UsageTableName,
      row: {
        _id: expiredId,
        team_id: teamId,
        tmb_id: tmbId,
        source: UsageSourceEnum.training,
        app_name: 'Expired App',
        total_points: 0,
        time: expiredTime
      }
    });
    await ctx.insertRawRow({
      table: UsageTableName,
      row: {
        _id: nullPointsId,
        team_id: teamId,
        tmb_id: tmbId,
        source: UsageSourceEnum.api,
        app_name: 'Null Points App',
        total_points: null,
        time: recentTime
      }
    });

    const rangeStart = new Date(Date.now() - 400 * DAY_MS);
    const rangeEnd = new Date(Date.now() + DAY_MS);
    expect(await repo.listOwnersByIds({ usageIds: [expiredId] })).toEqual([]);
    expect(
      (
        await repo.findTeamPage({
          teamId,
          scope: { kind: 'all' },
          dateStart: rangeStart,
          dateEnd: rangeEnd
        })
      ).total
    ).toBe(1);
    expect(
      (
        await repo.findTeamExportPage({
          teamId,
          scope: { kind: 'all' },
          dateStart: rangeStart,
          dateEnd: rangeEnd
        })
      ).items.map((item) => item._id)
    ).toEqual([nullPointsId]);
    expect(
      await repo.aggregateTeamDashboardPoints({
        teamId,
        scope: { kind: 'all' },
        dateStart: rangeStart,
        dateEnd: rangeEnd,
        timezone: 'UTC',
        granularity: 'day'
      })
    ).toEqual([
      { date: new Date(`${recentTime.toISOString().slice(0, 10)}T00:00:00.000Z`), totalPoints: 0 }
    ]);
    expect(
      await repo.aggregateAdminCostPoints({
        startTime: rangeStart,
        timezone: 'UTC',
        granularity: 'day'
      })
    ).toEqual([
      { date: new Date(`${recentTime.toISOString().slice(0, 10)}T00:00:00.000Z`), totalPoints: 0 }
    ]);
    expect(
      await repo.claimTrainingBill({
        teamId,
        usageId: expiredId,
        datasetId: createEntityId(),
        trainingCollectionId: createEntityId()
      })
    ).toBe(false);
    expect(
      await repo.incrementPoints({
        teamId,
        usageId: expiredId,
        totalPointsDelta: 5
      })
    ).toBe(false);
    const expiredAfter = await getOceanBaseDb()
      .selectFrom(UsageTableName)
      .select('time')
      .where('_id', '=', expiredId)
      .executeTakeFirstOrThrow();
    expect(expiredAfter.time.getTime()).toBeLessThan(Date.now() - 360 * DAY_MS);

    // 方案 A 两态语义：SQL NULL total_points 累加直接走 COALESCE(total_points, 0) + delta
    expect(
      await repo.incrementPoints({
        teamId,
        usageId: nullPointsId,
        totalPointsDelta: 5
      })
    ).toBe(true);
    const nullAfter = await getOceanBaseDb()
      .selectFrom(UsageTableName)
      .select('total_points')
      .where('_id', '=', nullPointsId)
      .executeTakeFirstOrThrow();
    expect(nullAfter.total_points).toBe(5);

    // createMany 外方言会话 + 非法非空载荷首行抛 DbConfigurationError（而非 ZodError）
    const foreignManaged = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    });
    try {
      await expect(
        repo.createMany({
          // @ts-expect-error 故意传入非法非空载荷，验证首行先拒绝外方言会话而非抛 ZodError
          items: [{}],
          tx: foreignManaged.session
        })
      ).rejects.toThrow(DbConfigurationError);
    } finally {
      foreignManaged.dispose('aborted');
    }

    // 27,307 汉字（81,921 字节）appName 写后回读无截断
    const longAppName = '用'.repeat(27_307);
    const longCreated = await repo.create({
      data: {
        teamId,
        tmbId,
        source: UsageSourceEnum.fastgpt,
        appName: longAppName,
        totalPoints: 1.5,
        time: recentTime
      }
    });
    const longPage = await repo.findTeamPage({
      teamId,
      scope: { kind: 'self', tmbId },
      dateStart: new Date(recentTime.getTime() - 1000),
      dateEnd: new Date(recentTime.getTime() + 1000)
    });
    expect(longPage.list.find((row) => row._id === longCreated._id)?.appName).toBe(longAppName);

    // 5,001 个成员 ID 严格按单语句参数预算分片（<= 1,500），保持全局计数、分页、游标导出与分桶聚合等价
    const largeTeamId = createEntityId();
    const memberIds = Array.from({ length: 5_001 }, () => createEntityId());
    const t0 = new Date(recentTime.getTime() - 2 * DAY_MS);
    const t1 = new Date(recentTime.getTime() - DAY_MS);
    const largeRows = [
      { _id: '690000000000000000000001', tmbId: memberIds[0]!, totalPoints: 10, time: t0 },
      { _id: '690000000000000000000002', tmbId: memberIds[1_234]!, totalPoints: 20, time: t0 },
      { _id: '690000000000000000000003', tmbId: memberIds[2_500]!, totalPoints: 30, time: t1 },
      { _id: '690000000000000000000004', tmbId: memberIds[5_000]!, totalPoints: 40, time: t1 }
    ];
    await repo.createMany({
      items: largeRows.map((row) => ({
        _id: row._id,
        teamId: largeTeamId,
        tmbId: row.tmbId,
        source: UsageSourceEnum.fastgpt,
        appName: 'Large Team',
        totalPoints: row.totalPoints,
        time: row.time
      }))
    });

    const captureMaxParams = async (fn: () => Promise<unknown>): Promise<number> => {
      const executor = getOceanBaseDb().getExecutor();
      const spy = vi.spyOn(executor, 'executeQuery');
      let maxParams = 0;
      try {
        await fn();
        for (const call of spy.mock.calls) {
          const count = call[0]?.parameters.length ?? 0;
          if (count > maxParams) maxParams = count;
        }
      } finally {
        spy.mockRestore();
      }
      return maxParams;
    };

    const largeFilter = {
      teamId: largeTeamId,
      scope: { kind: 'members' as const, ids: memberIds },
      dateStart: new Date(t0.getTime() - 1000),
      dateEnd: new Date(t1.getTime() + 1000)
    };
    const page1Max = await captureMaxParams(async () => {
      const page1 = await repo.findTeamPage({ ...largeFilter, offset: 0, limit: 2 });
      expect(page1.total).toBe(4);
      expect(page1.list.map((r) => r._id)).toEqual([
        '690000000000000000000004',
        '690000000000000000000003'
      ]);
      const page2 = await repo.findTeamPage({ ...largeFilter, offset: 2, limit: 2 });
      expect(page2.total).toBe(4);
      expect(page2.list.map((r) => r._id)).toEqual([
        '690000000000000000000002',
        '690000000000000000000001'
      ]);
    });
    expect(page1Max).toBeLessThanOrEqual(1_500);

    const exportMax = await captureMaxParams(async () => {
      const exp1 = await repo.findTeamExportPage({ ...largeFilter, limit: 2 });
      expect(exp1.items.map((r) => r._id)).toEqual([
        '690000000000000000000004',
        '690000000000000000000003'
      ]);
      expect(exp1.nextCursor).toBe('690000000000000000000003');
      const exp2 = await repo.findTeamExportPage({
        ...largeFilter,
        cursor: exp1.nextCursor,
        limit: 2
      });
      expect(exp2.items.map((r) => r._id)).toEqual([
        '690000000000000000000002',
        '690000000000000000000001'
      ]);
      expect(exp2.nextCursor).toBeUndefined();
    });
    expect(exportMax).toBeLessThanOrEqual(1_500);

    const aggMax = await captureMaxParams(async () => {
      const buckets = await repo.aggregateTeamDashboardPoints({
        ...largeFilter,
        timezone: 'UTC',
        granularity: 'day'
      });
      expect(buckets.reduce((sum, b) => sum + b.totalPoints, 0)).toBe(100);
      expect(buckets.length).toBeGreaterThanOrEqual(2);
    });
    expect(aggMax).toBeLessThanOrEqual(1_500);

    // 验证 createMany 空与非空调用均仅解析一次执行器（无首行校验后丢弃执行器）
    const activeRuntime = getDbRuntime('oceanbase');
    const resolveSpy = vi.spyOn(activeRuntime, 'getOceanBaseExecutorResolver');
    try {
      await repo.createMany({ items: [] });
      expect(resolveSpy).toHaveBeenCalledTimes(1);
      resolveSpy.mockClear();
      await repo.createMany({
        items: [
          {
            teamId: largeTeamId,
            tmbId: memberIds[0]!,
            source: UsageSourceEnum.fastgpt,
            appName: 'Single Resolve',
            totalPoints: 1,
            time: recentTime
          }
        ]
      });
      expect(resolveSpy).toHaveBeenCalledTimes(1);
    } finally {
      resolveSpy.mockRestore();
    }
  });

  it('matches appName with Unicode case folding (Greek sigma, Turkish dotted I) and special characters identically across list, export, and dashboard', async () => {
    const repo = injectRepo(UsageRepoToken);
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const sampleTime = buildRecentDate(1, 'T12:00:00.000Z');
    const dateStart = new Date(sampleTime.getTime() - 60_000);
    const dateEnd = new Date(sampleTime.getTime() + 60_000);

    const greekUpperId = createEntityId();
    const greekFinalId = createEntityId();
    const greekLowerId = createEntityId();
    const turkishDottedId = createEntityId();
    const turkishCombiningId = createEntityId();
    const specialCharsId = createEntityId();

    await repo.createMany({
      items: [
        {
          _id: greekUpperId,
          teamId,
          tmbId,
          source: UsageSourceEnum.fastgpt,
          appName: 'greek-Σ',
          totalPoints: 11,
          time: sampleTime
        },
        {
          _id: greekFinalId,
          teamId,
          tmbId,
          source: UsageSourceEnum.fastgpt,
          appName: 'greek-ς',
          totalPoints: 13,
          time: sampleTime
        },
        {
          _id: greekLowerId,
          teamId,
          tmbId,
          source: UsageSourceEnum.fastgpt,
          appName: 'greek-σ',
          totalPoints: 17,
          time: sampleTime
        },
        {
          _id: turkishDottedId,
          teamId,
          tmbId,
          source: UsageSourceEnum.fastgpt,
          appName: 'turkish-İ',
          totalPoints: 41,
          time: sampleTime
        },
        {
          _id: turkishCombiningId,
          teamId,
          tmbId,
          source: UsageSourceEnum.fastgpt,
          appName: 'turkish-i\u0307',
          totalPoints: 53,
          time: sampleTime
        },
        {
          _id: specialCharsId,
          teamId,
          tmbId,
          source: UsageSourceEnum.fastgpt,
          appName: 'App.%_!\\End',
          totalPoints: 7,
          time: sampleTime
        }
      ]
    });

    const assertAcrossReadPaths = async (
      projectName: string,
      expectedIds: string[],
      expectedPoints: number
    ) => {
      const sortedExpectedIds = [...expectedIds].sort().reverse();
      const page = await repo.findTeamPage({
        teamId,
        scope: { kind: 'all' },
        dateStart,
        dateEnd,
        projectName
      });
      expect(page.total).toBe(sortedExpectedIds.length);
      expect(page.list.map((row) => row._id)).toEqual(sortedExpectedIds);

      const exported = await repo.findTeamExportPage({
        teamId,
        scope: { kind: 'all' },
        dateStart,
        dateEnd,
        projectName,
        limit: 10
      });
      expect(exported.items.map((row) => row._id)).toEqual(sortedExpectedIds);
      expect(exported.nextCursor).toBeUndefined();

      const dashboard = await repo.aggregateTeamDashboardPoints({
        teamId,
        scope: { kind: 'all' },
        dateStart,
        dateEnd,
        projectName,
        timezone: 'UTC',
        granularity: 'day'
      });
      const totalDashboardPoints = dashboard.reduce((sum, bucket) => sum + bucket.totalPoints, 0);
      expect(totalDashboardPoints).toBe(expectedPoints);
    };

    await assertAcrossReadPaths('greek-Σ', [greekUpperId, greekFinalId, greekLowerId], 41);
    await assertAcrossReadPaths('turkish-İ', [turkishDottedId], 41);
    await assertAcrossReadPaths('App.%_!\\End', [specialCharsId], 7);
    await assertAcrossReadPaths('app.%_!\\end', [specialCharsId], 7);
  });

  it('stores and matches backslash appName losslessly under OceanBase NO_BACKSLASH_ESCAPES', async () => {
    if (ctx.dialect !== 'oceanbase') {
      return;
    }
    const repo = injectRepo(UsageRepoToken);
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const recentTime = new Date(Date.now() - 60_000);
    const dateStart = new Date(recentTime.getTime() - 60_000);
    const dateEnd = new Date(recentTime.getTime() + 60_000);

    await runInTransaction(
      async (tx) => {
        await withOceanBaseNoBackslashEscapesInTx({
          tx,
          run: async () => {
            await repo.create({
              data: {
                teamId,
                tmbId,
                source: UsageSourceEnum.fastgpt,
                appName: 'App\\1',
                totalPoints: 2,
                time: recentTime
              },
              tx
            });
            await repo.createMany({
              items: [
                {
                  teamId,
                  tmbId,
                  source: UsageSourceEnum.fastgpt,
                  appName: 'App\\\\1',
                  totalPoints: 3,
                  time: recentTime
                }
              ],
              tx
            });

            const matched = await repo.findTeamPage({
              teamId,
              scope: { kind: 'all' },
              dateStart,
              dateEnd,
              projectName: 'App\\1',
              tx
            });
            expect(matched.total).toBe(1);
            expect(matched.list.map((r) => r.appName)).toEqual(['App\\1']);

            const rawAll = await repo.findTeamPage({
              teamId,
              scope: { kind: 'all' },
              dateStart,
              dateEnd,
              tx
            });
            expect(rawAll.list.map((r) => r.appName).sort()).toEqual(['App\\1', 'App\\\\1']);

            const exactSingle = await repo.findTeamPage({
              teamId,
              scope: { kind: 'all' },
              dateStart,
              dateEnd,
              projectName: 'App\\\\1',
              tx
            });
            expect(exactSingle.list.map((r) => r.appName)).toEqual(['App\\\\1']);

            const exportedSingle = await repo.findTeamExportPage({
              teamId,
              scope: { kind: 'all' },
              dateStart,
              dateEnd,
              projectName: 'App\\1',
              limit: 10,
              tx
            });
            expect(exportedSingle.items.map((r) => r.appName)).toEqual(['App\\1']);

            const dashSingle = await repo.aggregateTeamDashboardPoints({
              teamId,
              scope: { kind: 'all' },
              dateStart,
              dateEnd,
              projectName: 'App\\1',
              timezone: 'UTC',
              granularity: 'day',
              tx
            });
            expect(dashSingle.reduce((sum, b) => sum + b.totalPoints, 0)).toBe(2);
          }
        });
      },
      { repos: [UsageRepoToken] }
    );
  });
});
