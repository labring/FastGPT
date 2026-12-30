import { sql } from 'kysely';
import { Schema, Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  createOceanBaseExplainCapture,
  runPhase1AHybridVerification,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import {
  AIModelConfigPatchSchema,
  AIModelDeprecationConfigReadSchema,
  AIModelDomainReadSchema,
  AIModelScopeFilterSchema,
  AIModelSortOrderReadSchema,
  AIModelStatusSummaryReadSchema,
  CreateAIModelWriteSchema,
  type CreateAIModelWriteInput
} from '@fastgpt/dal/db/repos/aiModel/repo.type';
import { AIModelCatalogRepoToken } from '@fastgpt/dal/db/repos/aiModelCatalog/repo';
import { MongoAIModelCatalogRepository } from '../../../../db/repos/aiModelCatalog/mongo/repo';
import { MongoAIModelRepository } from '../../../../db/repos/aiModel/mongo/repo';
import { aiModelCatalogMongoCollection } from '../../../../db/repos/aiModelCatalog/mongo/schema';
import {
  AIModelCatalogPendingScanTableName,
  AIModelCatalogTableName,
  AI_MODEL_CATALOG_OCEANBASE_DDL,
  AI_MODEL_CATALOG_PENDING_SCAN_OCEANBASE_DDL
} from '../../../../db/repos/aiModelCatalog/oceanbase/table';
import {
  AI_MODEL_COLLECTION_NAME,
  aiModelMongoCollection
} from '../../../../db/repos/aiModel/mongo/schema';
import {
  AIModelTableName,
  AI_MODEL_OCEANBASE_DDL,
  type AIModelDatabase
} from '../../../../db/repos/aiModel/oceanbase/table';
import { getOceanBaseExecutor } from '../../../../db/oceanbase/base';

const buildSystemLlmInput = (
  model: string,
  overrides: Partial<CreateAIModelWriteInput> = {}
): CreateAIModelWriteInput => ({
  model,
  type: ModelTypeEnum.llm,
  provider: 'OpenAI',
  name: `Name ${model}`,
  scope: ModelScopeEnum.system,
  isActive: true,
  config: {
    maxContext: 32000,
    maxResponse: 8000,
    quoteMaxToken: 16000
  },
  ...overrides
});

describe('AIModelRepository purity, schema & OceanBase L0 contracts', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('rejects issue scan operations after the bound Mongo runtime closes', async () => {
    const harness = await createMongoTestHarness({ collections: [] });
    const modelRepo = new MongoAIModelRepository();
    const catalogRepo = new MongoAIModelCatalogRepository();
    await harness.close();

    const scope = { scope: ModelScopeEnum.system } as const;
    const closedRuntime = {
      code: 'DB_CONFIGURATION_ERROR',
      message: expect.stringContaining('DbRuntime is "closed"')
    };
    await expect(modelRepo.listIssueScanModels([])).rejects.toMatchObject(closedRuntime);
    await expect(catalogRepo.listPendingIssueScans(scope)).rejects.toMatchObject(closedRuntime);
    await expect(
      catalogRepo.acknowledgeIssueScans({ scope, revisions: [1] })
    ).rejects.toMatchObject(closedRuntime);
    await expect(
      catalogRepo.iterateScopesWithPendingIssueScans()[Symbol.asyncIterator]().next()
    ).rejects.toMatchObject(closedRuntime);
  });

  it('preserves physical collection options, partial indexes, and historical read tolerance', () => {
    expect(aiModelMongoCollection.name).toBe('ai_models');
    expect(aiModelMongoCollection.datasource).toBe('main');
    expect(aiModelMongoCollection.schema.get('minimize')).toBe(false);
    expect(aiModelMongoCollection.schema.get('versionKey')).toBe('__v');

    const pricingPath = aiModelMongoCollection.schema.path('pricing') as
      | { schema?: Schema }
      | undefined;
    expect(pricingPath?.schema?.get('_id')).toBe(false);
    expect(pricingPath?.schema?.get('minimize')).toBe(false);

    expect(aiModelMongoCollection.indexes).toHaveLength(4);
    expect(aiModelMongoCollection.indexes).toMatchObject([
      {
        key: { scope: 1, isActive: 1, plannedDeprecationAt: 1 },
        options: {
          name: 'fg_ai_model_planned_deprecation',
          partialFilterExpression: {
            scope: ModelScopeEnum.system,
            deleteTime: null,
            isActive: true,
            plannedDeprecationAt: { $type: 'date' }
          }
        }
      },
      {
        key: { scope: 1, model: 1, deleteTime: 1 },
        options: {
          name: 'fg_ai_model_system_name',
          unique: true,
          partialFilterExpression: { scope: ModelScopeEnum.system, deleteTime: null }
        }
      },
      {
        key: { scope: 1, tmbId: 1, model: 1, deleteTime: 1 },
        options: {
          name: 'fg_ai_model_member_name',
          unique: true,
          partialFilterExpression: { scope: ModelScopeEnum.team, deleteTime: null }
        }
      },
      {
        key: { scope: 1, teamId: 1, model: 1 },
        options: {
          partialFilterExpression: { scope: ModelScopeEnum.team }
        }
      }
    ]);
    expect(aiModelMongoCollection.indexes[3].options?.name).toBeUndefined();

    // ReadSchema 保留历史非标 type、旧 pricing、原始 config（含 null/缺省与内部历史字段）、
    // 显式写入的 tmbId/teamId: null 及可选顶层字段的显式 null（交由上层文档合约拒绝或区分）
    const oid = new Types.ObjectId();
    const parsedLegacy = AIModelDomainReadSchema.parse({
      _id: oid,
      model: 'legacy-stt',
      type: 'invalid-future-type',
      provider: 'OpenAI',
      name: 'Legacy STT',
      scope: null,
      sortOrder: null,
      teamId: null,
      tmbId: null,
      isActive: null,
      isUpcomingDeprecation: null,
      plannedDeprecationAt: null,
      requestUrl: null,
      requestAuth: null,
      testMode: null,
      pricing: { unitPrice: 0.2, tiers: [{ maxInputTokens: 0.128, inputPrice: 1 }] },
      config: { maxTemperature: null, reasoningEffortList: null, futureFlag: true }
    });
    expect(parsedLegacy).toEqual({
      _id: oid.toHexString(),
      model: 'legacy-stt',
      type: 'invalid-future-type',
      provider: 'OpenAI',
      name: 'Legacy STT',
      scope: ModelScopeEnum.system,
      sortOrder: null,
      teamId: null,
      tmbId: null,
      isActive: null,
      isUpcomingDeprecation: null,
      plannedDeprecationAt: null,
      requestUrl: null,
      requestAuth: null,
      testMode: null,
      pricing: { unitPrice: 0.2, tiers: [{ maxInputTokens: 0.128, inputPrice: 1 }] },
      config: { maxTemperature: null, reasoningEffortList: null, futureFlag: true }
    });
    // 窄读视图继续保持各自 null -> undefined 的归约契约
    expect(
      AIModelSortOrderReadSchema.parse({ _id: oid, sortOrder: null }).sortOrder
    ).toBeUndefined();
    expect(
      AIModelStatusSummaryReadSchema.parse({
        _id: oid,
        name: 'Legacy STT',
        model: 'legacy-stt',
        provider: 'OpenAI',
        isActive: null
      }).isActive
    ).toBeUndefined();
    expect(
      AIModelDeprecationConfigReadSchema.parse({
        _id: oid,
        name: 'Legacy STT',
        scope: ModelScopeEnum.system,
        isUpcomingDeprecation: null
      }).isUpcomingDeprecation
    ).toBeUndefined();

    const parsedOmitted = AIModelDomainReadSchema.parse({
      _id: oid,
      model: 'omitted-owner',
      type: ModelTypeEnum.stt,
      provider: 'OpenAI',
      name: 'Omitted Owner',
      config: {}
    });
    for (const key of [
      'teamId',
      'tmbId',
      'sortOrder',
      'isActive',
      'isUpcomingDeprecation',
      'plannedDeprecationAt',
      'requestUrl',
      'requestAuth',
      'testMode'
    ] as const) {
      expect(Object.hasOwn(parsedOmitted, key)).toBe(false);
      expect(parsedOmitted[key]).toBeUndefined();
    }
    expect(
      AIModelDomainReadSchema.parse({
        _id: oid,
        model: 'null-config',
        type: ModelTypeEnum.rerank,
        provider: 'OpenAI',
        name: 'Null Config',
        config: null
      }).config
    ).toBeNull();
    expect(
      AIModelDomainReadSchema.parse({
        _id: oid,
        model: 'missing-config',
        type: ModelTypeEnum.rerank,
        provider: 'OpenAI',
        name: 'Missing Config'
      }).config
    ).toBeUndefined();

    // WriteSchema 与 ScopeFilterSchema 严格边界校验
    expect(
      CreateAIModelWriteSchema.safeParse({
        ...buildSystemLlmInput('bad-type'),
        type: 'unknown'
      }).success
    ).toBe(false);
    expect(
      AIModelConfigPatchSchema.safeParse({
        set: { name: 'Valid' },
        unset: ['type']
      }).success
    ).toBe(false);
    expect(
      AIModelScopeFilterSchema.safeParse({ scope: ModelScopeEnum.team, teamId: 'bad-id' }).success
    ).toBe(false);
    expect(
      AIModelScopeFilterSchema.safeParse({
        scope: ModelScopeEnum.team,
        teamId: createEntityId(),
        tmbId: 'bad-tmb'
      }).success
    ).toBe(false);
  });

  it('short-circuits empty/invalid inputs and rejects foreign tx under oceanbase dialect', async () => {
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
      const repo = injectRepo(AIModelRepoToken);
      const systemScope = { scope: ModelScopeEnum.system } as const;

      expect(await repo.listIssueScanModels(['bad-id'])).toEqual([]);
      expect(await repo.listSummariesByIdsInScope({ modelIds: [], scope: systemScope })).toEqual(
        []
      );
      expect(
        await repo.listStatusSummariesByIdsInScope({ modelIds: ['bad'], scope: systemScope })
      ).toEqual([]);
      expect(
        await repo.listSummariesByModelNamesInScope({ models: [], scope: systemScope })
      ).toEqual([]);
      expect(await repo.listModelIdentifiersByIds({ modelIds: [] })).toEqual([]);
      expect(await repo.listSystemDeprecationConfigsByIds({ modelIds: [] })).toEqual([]);
      expect(await repo.findByIdInScope({ modelId: 'invalid', scope: systemScope })).toBeNull();
      expect(await repo.createMany({ items: [] })).toEqual([]);
      expect(
        await repo.updateConfigInScope({
          modelId: 'invalid',
          scope: systemScope,
          patch: { set: {}, unset: [] }
        })
      ).toEqual({ matchedCount: 0, modifiedCount: 0 });
      expect(
        await repo.updateActiveStatusByIdsInScope({
          modelIds: [],
          scope: systemScope,
          isActive: false
        })
      ).toEqual({ matchedCount: 0, modifiedCount: 0 });
      await repo.bulkUpdateSortOrdersInScope({ scope: systemScope, items: [] });
      await repo.bulkSyncSystemModels({ operations: [] });
      expect(await repo.softDeleteByIds({ modelIds: [] })).toBe(0);
      expect(executedSql).toHaveLength(0);

      await expect(
        repo.listByScope({ scope: systemScope, tx: foreignMongoTx.session })
      ).rejects.toThrow(DbConfigurationError);
      await expect(repo.createMany({ items: [], tx: logObTx.session })).rejects.toThrow(
        DbConfigurationError
      );
      await expect(
        repo.softDeleteByIds({ modelIds: [], tx: foreignMongoTx.session })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.bulkSyncSystemModels({ operations: [], tx: logObTx.session })
      ).rejects.toThrow(DbConfigurationError);
    } finally {
      foreignMongoTx.dispose();
      logObTx.dispose();
    }
  });
});

describe('AIModelRepository live contract (dual-engine MongoDB & OceanBase)', () => {
  const backends = createContractBackends({
    mongoCollections: [aiModelMongoCollection, aiModelCatalogMongoCollection],
    oceanBaseTables: [
      AIModelTableName,
      AIModelCatalogTableName,
      AIModelCatalogPendingScanTableName
    ],
    oceanBaseDdls: [
      AI_MODEL_OCEANBASE_DDL,
      AI_MODEL_CATALOG_OCEANBASE_DDL,
      AI_MODEL_CATALOG_PENDING_SCAN_OCEANBASE_DDL
    ]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(AIModelRepoToken);
      const catalogRepo = injectRepo(AIModelCatalogRepoToken);

      const insertRawModelRow = async (doc: {
        _id: Types.ObjectId | string;
        model: unknown;
        type: string;
        provider: unknown;
        name: unknown;
        scope: string | null;
        sortOrder?: number | null;
        tmbId?: Types.ObjectId | string | null;
        teamId?: Types.ObjectId | string | null;
        isActive?: unknown;
        isUpcomingDeprecation?: boolean | null;
        requestUrl?: string | null;
        requestAuth?: string | null;
        testMode?: boolean | null;
        pricing?: unknown;
        config?: unknown;
      }) => {
        if (ctx.dialect === 'mongo') {
          await ctx.insertRawRow({ table: AI_MODEL_COLLECTION_NAME, row: doc });
          return;
        }

        await ctx.insertRawRow({
          table: AIModelTableName,
          row: {
            _id: doc._id instanceof Types.ObjectId ? doc._id.toHexString() : doc._id,
            model: doc.model,
            type: doc.type,
            provider: doc.provider,
            name: doc.name,
            scope: doc.scope,
            sort_order: doc.sortOrder ?? null,
            tmb_id:
              doc.tmbId instanceof Types.ObjectId ? doc.tmbId.toHexString() : (doc.tmbId ?? null),
            team_id:
              doc.teamId instanceof Types.ObjectId
                ? doc.teamId.toHexString()
                : (doc.teamId ?? null),
            is_active:
              typeof doc.isActive === 'boolean'
                ? doc.isActive
                  ? 1
                  : 0
                : typeof doc.isActive === 'number'
                  ? doc.isActive
                  : null,
            is_upcoming_deprecation:
              doc.isUpcomingDeprecation === undefined || doc.isUpcomingDeprecation === null
                ? null
                : doc.isUpcomingDeprecation
                  ? 1
                  : 0,
            request_url: doc.requestUrl ?? null,
            request_auth: doc.requestAuth ?? null,
            test_mode:
              doc.testMode === undefined || doc.testMode === null ? null : doc.testMode ? 1 : 0,
            pricing:
              doc.pricing === undefined || doc.pricing === null
                ? null
                : JSON.stringify(doc.pricing),
            config:
              doc.config === undefined || doc.config === null ? null : JSON.stringify(doc.config)
          }
        });
      };

      beforeAll(async () => {
        ctx = await backend.setup();
      }, 90_000);

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('creates single/chunked models, preserves null/empty config shapes, and enforces scoped unique indexes', async () => {
        const teamId = createEntityId();
        const tmbA = createEntityId();
        const tmbB = createEntityId();

        // 1. 系统与不同成员可共存同名模型；同作用域内同名触发 DbUniqueConflictError
        const sysModel = await repo.create({
          data: buildSystemLlmInput('shared-name', {
            sortOrder: 0,
            pricing: {},
            config: {
              maxContext: 32000,
              maxTemperature: null,
              omittedKey: undefined,
              nested: { keep: 0, keepFalse: false, drop: undefined }
            }
          })
        });
        expect(sysModel.pricing).toEqual({});
        expect(sysModel.config).toEqual({
          maxContext: 32000,
          maxTemperature: null,
          nested: { keep: 0, keepFalse: false }
        });

        await expect(
          repo.create({ data: buildSystemLlmInput('shared-name') })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        const teamAModel = await repo.create({
          data: buildSystemLlmInput('shared-name', {
            scope: ModelScopeEnum.team,
            teamId,
            tmbId: tmbA
          })
        });
        const teamBModel = await repo.create({
          data: buildSystemLlmInput('shared-name', {
            scope: ModelScopeEnum.team,
            teamId,
            tmbId: tmbB
          })
        });
        expect(teamAModel._id).not.toBe(teamBModel._id);

        await expect(
          repo.create({
            data: buildSystemLlmInput('shared-name', {
              scope: ModelScopeEnum.team,
              teamId,
              tmbId: tmbA
            })
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        // 团队作用域 tmbId: null 时部分唯一索引依然生效，且软删除后允许同名复用
        await repo.create({
          data: buildSystemLlmInput('team-null-tmb', {
            scope: ModelScopeEnum.team,
            teamId,
            tmbId: null
          })
        });
        await expect(
          repo.create({
            data: buildSystemLlmInput('team-null-tmb', {
              scope: ModelScopeEnum.team,
              teamId,
              tmbId: null
            })
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        expect(await repo.softDeleteByIds({ modelIds: [teamBModel._id] })).toBe(1);
        const deletedSummaries = await repo.listDeletedSummaries({
          teamId,
          modelIds: [teamBModel._id]
        });
        expect(deletedSummaries).toHaveLength(1);
        expect(deletedSummaries[0]).toMatchObject({
          _id: teamBModel._id,
          scope: ModelScopeEnum.team
        });
        const recreatedTeamB = await repo.create({
          data: buildSystemLlmInput('shared-name', {
            scope: ModelScopeEnum.team,
            teamId,
            tmbId: tmbB
          })
        });
        expect(recreatedTeamB._id).not.toBe(teamBModel._id);
        expect(await repo.listIssueScanModels([sysModel._id, teamBModel._id, 'not-an-id'])).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ _id: sysModel._id, isActive: true }),
            expect.objectContaining({
              _id: teamBModel._id,
              teamId,
              isActive: false,
              isUpcomingDeprecation: false,
              deleteTime: expect.any(Date)
            })
          ])
        );

        // 2. 跨 500 分片 createMany / softDeleteByIds 与单调 _id 顺序
        expect(await repo.createMany({ items: [] })).toEqual([]);
        const bulkItems = Array.from({ length: 501 }, (_, idx) =>
          buildSystemLlmInput(`bulk-model-${idx}`, { sortOrder: 0 })
        );
        const createdMany = await repo.createMany({ items: bulkItems });
        expect(createdMany).toHaveLength(501);

        // 单调 _id：idDesc 排列时最后创建的记录排在首位
        const descModels = await repo.listByScope({
          scope: { scope: ModelScopeEnum.system },
          sortBy: 'idDesc'
        });
        expect(descModels[0]._id).toBe(createdMany[500]._id);
        expect(descModels.at(-1)?._id).toBe(sysModel._id);

        // 跨 500 分片查询（含去重与非法 ID 忽略）
        const createdIds = createdMany.map((item) => item._id);
        const identifiers = await repo.listModelIdentifiersByIds({
          modelIds: [...createdIds, createdIds[0], 'not-an-object-id', ''],
          useReadReplica: true
        });
        expect(identifiers).toHaveLength(501);

        const deprecationConfigs = await repo.listSystemDeprecationConfigsByIds({
          modelIds: [...createdIds, createdIds[0], teamAModel._id, 'not-an-object-id', '']
        });
        expect(deprecationConfigs).toHaveLength(501);

        const summariesByIds = await repo.listSummariesByIdsInScope({
          modelIds: [...createdIds, teamAModel._id, 'not-an-object-id'],
          scope: { scope: ModelScopeEnum.system }
        });
        expect(summariesByIds).toHaveLength(501);

        const statusSummariesByIds = await repo.listStatusSummariesByIdsInScope({
          modelIds: [...createdIds, teamAModel._id, 'not-an-object-id'],
          scope: { scope: ModelScopeEnum.system }
        });
        expect(statusSummariesByIds).toHaveLength(501);

        const summariesByNames = await repo.listSummariesByModelNamesInScope({
          models: [...bulkItems.map((item) => item.model), bulkItems[0].model, ''],
          scope: { scope: ModelScopeEnum.system }
        });
        expect(summariesByNames).toHaveLength(501);

        // 跨 500 分片批量更新排序与启停状态
        await repo.bulkUpdateSortOrdersInScope({
          scope: { scope: ModelScopeEnum.system },
          items: createdIds.map((modelId, idx) => ({ modelId, sortOrder: idx + 1 }))
        });
        const sortOrders = await repo.listSortOrdersInScope({
          scope: { scope: ModelScopeEnum.system }
        });
        expect(sortOrders.find((row) => row._id === createdIds[500])?.sortOrder).toBe(501);

        const toggled = await repo.updateActiveStatusByIdsInScope({
          modelIds: [...createdIds, teamAModel._id, 'bad-id'],
          scope: { scope: ModelScopeEnum.system },
          isActive: false
        });
        expect(toggled).toEqual({ matchedCount: 501, modifiedCount: 501 });
        expect(
          (
            await repo.findByIdInScope({
              modelId: teamAModel._id,
              scope: { scope: ModelScopeEnum.team, teamId, tmbId: tmbA }
            })
          )?.isActive
        ).toBe(true);

        // 跨 500 分片删除（自动过滤非法 ID 并去重）
        expect(await repo.softDeleteByIds({ modelIds: [] })).toBe(0);
        expect(await repo.softDeleteByIds({ modelIds: ['invalid-oid'] })).toBe(0);
        expect(
          await repo.softDeleteByIds({ modelIds: [...createdIds, createdIds[0], 'invalid-oid'] })
        ).toBe(501);
        expect(await repo.listSystemModelIdentities()).toHaveLength(1);
        const sample = createdIds[0];
        await expect(
          repo.listSystemDeprecationConfigsByIds({ modelIds: [sample] })
        ).resolves.toEqual([]);
      });

      it('fails fast on authoritative listByScope while preserving raw historical pricing/type and isolating narrow projections', async () => {
        const legacySttId = new Types.ObjectId();
        await insertRawModelRow({
          _id: legacySttId,
          model: 'legacy-stt',
          type: 'invalid-legacy-type',
          provider: 'OpenAI',
          name: 'Legacy STT',
          scope: ModelScopeEnum.system,
          isActive: true,
          isUpcomingDeprecation: true,
          pricing: { unitPrice: 0.2 },
          config: { vision: true, reasoningEffortList: null }
        });

        // 权威读取不丢弃历史非标 type 与旧 pricing（由上层业务统一处理或显式阻断发布）
        const listed = await repo.listByScope({ scope: { scope: ModelScopeEnum.system } });
        expect(listed).toHaveLength(1);
        expect(listed[0]).toMatchObject({
          _id: legacySttId.toHexString(),
          type: 'invalid-legacy-type',
          pricing: { unitPrice: 0.2 },
          config: { vision: true, reasoningEffortList: null }
        });

        expect(await repo.listSystemModelsForDefaultCheck()).toEqual([
          {
            _id: legacySttId.toHexString(),
            name: 'Legacy STT',
            model: 'legacy-stt',
            type: 'invalid-legacy-type',
            isActive: true,
            config: { vision: true }
          }
        ]);
        expect(
          await repo.listSystemDeprecationConfigsByIds({
            modelIds: [legacySttId.toHexString(), 'bad-id']
          })
        ).toEqual([
          {
            _id: legacySttId.toHexString(),
            name: 'Legacy STT',
            scope: ModelScopeEnum.system,
            isUpcomingDeprecation: true,
            ...(ctx.dialect === 'mongo' && { isActive: true })
          }
        ]);

        // 插入缺失/损坏核心字段（Mongo provider 为数字，OceanBase tmbId 非法串）的文档：
        // - 权威宽读 listByScope 必须 Fail-Fast 抛 DbRecordCorruptedError（严禁 Warn & Skip 静默丢行）
        // - 窄读 listModelIdentifiersByIds / listSystemDeprecationConfigsByIds / listSortOrdersInScope / listSystemModelsForDefaultCheck 不读损坏列，正常返回
        const corruptProviderId = new Types.ObjectId();
        await insertRawModelRow(
          ctx.dialect === 'mongo'
            ? {
                _id: corruptProviderId,
                model: 'corrupt-provider-model',
                type: ModelTypeEnum.llm,
                provider: 12345,
                name: 'Corrupt Provider',
                scope: ModelScopeEnum.system,
                sortOrder: 9,
                config: 'not-an-object'
              }
            : {
                _id: corruptProviderId,
                model: 'corrupt-provider-model',
                type: ModelTypeEnum.llm,
                provider: 'OpenAI',
                name: 'Corrupt Provider',
                scope: ModelScopeEnum.system,
                tmbId: 'corrupt-tmb-id',
                sortOrder: 9,
                config: 'not-an-object'
              }
        );

        await expect(
          repo.listByScope({ scope: { scope: ModelScopeEnum.system } })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);
        expect(
          await repo.listModelIdentifiersByIds({ modelIds: [corruptProviderId.toHexString()] })
        ).toEqual([
          {
            _id: corruptProviderId.toHexString(),
            model: 'corrupt-provider-model'
          }
        ]);
        expect(
          await repo.listSystemDeprecationConfigsByIds({
            modelIds: [corruptProviderId.toHexString()]
          })
        ).toMatchObject([
          {
            _id: corruptProviderId.toHexString(),
            name: 'Corrupt Provider'
          }
        ]);
        expect(
          (await repo.listSortOrdersInScope({ scope: { scope: ModelScopeEnum.system } })).find(
            (row) => row._id === corruptProviderId.toHexString()
          )
        ).toEqual({
          _id: corruptProviderId.toHexString(),
          sortOrder: 9
        });
        expect(
          (await repo.listSystemModelsForDefaultCheck()).find(
            (row) => row._id === corruptProviderId.toHexString()
          )
        ).toEqual({
          _id: corruptProviderId.toHexString(),
          name: 'Corrupt Provider',
          model: 'corrupt-provider-model',
          type: ModelTypeEnum.llm,
          isActive: undefined,
          config: {}
        });

        // 按调用方严格隔离未消费字段异常：
        // 1) Mongo 下 model/name 非字符串 -> 仅损坏消费者过滤自身字段；
        // 2) isActive 为历史非布尔值（Mongo 'yes' / OceanBase TINYINT 2）-> 未消费 isActive 的摘要查询正常返回，
        //    显式消费 isActive 的 listStatusSummariesByIdsInScope Fail-Fast 抛 DbRecordCorruptedError
        if (ctx.dialect === 'mongo') {
          const corruptNameId = new Types.ObjectId();
          const corruptModelId = new Types.ObjectId();
          await insertRawModelRow({
            _id: corruptNameId,
            model: 'valid-usage-model',
            type: ModelTypeEnum.llm,
            provider: 'OpenAI',
            name: 99999,
            scope: ModelScopeEnum.system,
            config: {}
          });
          await insertRawModelRow({
            _id: corruptModelId,
            model: 88888,
            type: ModelTypeEnum.llm,
            provider: 'OpenAI',
            name: 'Valid Deprecation Name',
            scope: ModelScopeEnum.system,
            config: {}
          });
          expect(
            await repo.listModelIdentifiersByIds({ modelIds: [corruptNameId.toHexString()] })
          ).toEqual([{ _id: corruptNameId.toHexString(), model: 'valid-usage-model' }]);
          expect(
            await repo.listSystemDeprecationConfigsByIds({
              modelIds: [corruptModelId.toHexString()]
            })
          ).toMatchObject([{ _id: corruptModelId.toHexString(), name: 'Valid Deprecation Name' }]);
        }

        const corruptActiveId = new Types.ObjectId();
        await insertRawModelRow({
          _id: corruptActiveId,
          model: 'legacy-non-bool-active',
          type: ModelTypeEnum.llm,
          provider: 'OpenAI',
          name: 'Legacy Non Bool Active',
          scope: ModelScopeEnum.system,
          isActive: ctx.dialect === 'mongo' ? 'yes' : 2,
          config: {}
        });
        expect(
          await repo.listSummariesByModelNamesInScope({
            models: ['legacy-non-bool-active'],
            scope: { scope: ModelScopeEnum.system }
          })
        ).toEqual([
          {
            _id: corruptActiveId.toHexString(),
            name: 'Legacy Non Bool Active',
            model: 'legacy-non-bool-active',
            provider: 'OpenAI'
          }
        ]);
        expect(
          await repo.listSummariesByIdsInScope({
            modelIds: [corruptActiveId.toHexString()],
            scope: { scope: ModelScopeEnum.system }
          })
        ).toEqual([
          {
            _id: corruptActiveId.toHexString(),
            name: 'Legacy Non Bool Active',
            model: 'legacy-non-bool-active',
            provider: 'OpenAI'
          }
        ]);
        await expect(
          repo.listStatusSummariesByIdsInScope({
            modelIds: [corruptActiveId.toHexString()],
            scope: { scope: ModelScopeEnum.system }
          })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);

        // 保留原始 config（null 与缺失均不得在仓储层静默补成 {}）与标量字符串（防 JSON 双重解析失真）
        await ctx.clearAll();
        const nullConfigId = new Types.ObjectId();
        const missingConfigId = new Types.ObjectId();
        const scalarJsonStringId = new Types.ObjectId();
        const objectJsonStringId = new Types.ObjectId();
        const realObjectConfigId = new Types.ObjectId();
        await insertRawModelRow({
          _id: nullConfigId,
          model: 'rerank-null-config',
          type: ModelTypeEnum.rerank,
          provider: 'OpenAI',
          name: 'Rerank Null Config',
          scope: ModelScopeEnum.system,
          isActive: true,
          config: null
        });
        await insertRawModelRow({
          _id: missingConfigId,
          model: 'rerank-missing-config',
          type: ModelTypeEnum.rerank,
          provider: 'OpenAI',
          name: 'Rerank Missing Config',
          scope: ModelScopeEnum.system,
          isActive: true
        });
        await insertRawModelRow({
          _id: scalarJsonStringId,
          model: 'rerank-scalar-json-string',
          type: ModelTypeEnum.rerank,
          provider: 'OpenAI',
          name: 'Rerank Scalar JSON String',
          scope: ModelScopeEnum.system,
          isActive: true,
          pricing: '123',
          config: 'true'
        });
        await insertRawModelRow({
          _id: objectJsonStringId,
          model: 'rerank-object-json-string',
          type: ModelTypeEnum.rerank,
          provider: 'OpenAI',
          name: 'Rerank Object JSON String',
          scope: ModelScopeEnum.system,
          isActive: true,
          pricing: '[]',
          config: '{"vision":true}'
        });
        await insertRawModelRow({
          _id: realObjectConfigId,
          model: 'rerank-real-object',
          type: ModelTypeEnum.rerank,
          provider: 'OpenAI',
          name: 'Rerank Real Object',
          scope: ModelScopeEnum.system,
          isActive: true,
          pricing: [],
          config: { vision: true }
        });
        const rawConfigRows = await repo.listByScope({ scope: { scope: ModelScopeEnum.system } });
        const nullConfigRow = rawConfigRows.find((row) => row._id === nullConfigId.toHexString());
        if (ctx.dialect === 'mongo') {
          expect(nullConfigRow?.config).toBeNull();
        } else {
          // OceanBase 方案 A 两态边界：SQL NULL 统一映射为 undefined（不保真区分显式 null 与缺省）
          expect(nullConfigRow && Object.hasOwn(nullConfigRow, 'config')).toBe(false);
          expect(nullConfigRow?.config).toBeUndefined();
        }
        expect(
          rawConfigRows.find((row) => row._id === missingConfigId.toHexString())?.config
        ).toBeUndefined();
        const scalarRow = rawConfigRows.find((row) => row._id === scalarJsonStringId.toHexString());
        expect(scalarRow?.pricing).toBe('123');
        expect(scalarRow?.config).toBe('true');
        const objectStringRow = rawConfigRows.find(
          (row) => row._id === objectJsonStringId.toHexString()
        );
        expect(objectStringRow?.pricing).toBe('[]');
        expect(objectStringRow?.config).toBe('{"vision":true}');
        const realObjectRow = rawConfigRows.find(
          (row) => row._id === realObjectConfigId.toHexString()
        );
        expect(realObjectRow?.pricing).toEqual([]);
        expect(realObjectRow?.config).toEqual({ vision: true });

        const defaultChecks = await repo.listSystemModelsForDefaultCheck();
        expect(
          defaultChecks.find((row) => row._id === objectJsonStringId.toHexString())?.config
        ).toEqual({});
        expect(
          defaultChecks.find((row) => row._id === realObjectConfigId.toHexString())?.config
        ).toEqual({ vision: true });

        // 完整读取保留 6 个顶层可选字段的显式 null 与缺省差异；窄读视图各自维持原归约契约
        await ctx.clearAll();
        const explicitNullFieldsId = new Types.ObjectId();
        const omittedFieldsId = new Types.ObjectId();
        await insertRawModelRow({
          _id: explicitNullFieldsId,
          model: 'rerank-explicit-null-fields',
          type: ModelTypeEnum.rerank,
          provider: 'OpenAI',
          name: 'Rerank Explicit Null Fields',
          scope: ModelScopeEnum.system,
          sortOrder: null,
          isActive: null,
          isUpcomingDeprecation: null,
          requestUrl: null,
          requestAuth: null,
          testMode: null,
          config: {}
        });
        await insertRawModelRow({
          _id: omittedFieldsId,
          model: 'rerank-omitted-fields',
          type: ModelTypeEnum.rerank,
          provider: 'OpenAI',
          name: 'Rerank Omitted Fields',
          scope: ModelScopeEnum.system,
          config: {}
        });
        const fullRows = await repo.listByScope({ scope: { scope: ModelScopeEnum.system } });
        const explicitNullRow = fullRows.find(
          (row) => row._id === explicitNullFieldsId.toHexString()
        );
        const omittedRow = fullRows.find((row) => row._id === omittedFieldsId.toHexString());
        const nullableOptionalKeys = [
          'sortOrder',
          'isActive',
          'isUpcomingDeprecation',
          'requestUrl',
          'requestAuth',
          'testMode'
        ] as const;
        if (ctx.dialect === 'mongo') {
          expect(explicitNullRow).toMatchObject({
            sortOrder: null,
            isActive: null,
            isUpcomingDeprecation: null,
            requestUrl: null,
            requestAuth: null,
            testMode: null
          });
        } else {
          // OceanBase 方案 A 两态边界：读侧 SQL NULL 统一输出 undefined 且不保留空键
          for (const key of nullableOptionalKeys) {
            expect(explicitNullRow && Object.hasOwn(explicitNullRow, key)).toBe(false);
            expect(explicitNullRow?.[key]).toBeUndefined();
          }
          const issueScanRow = (
            await repo.listIssueScanModels([explicitNullFieldsId.toHexString()])
          )[0];
          for (const key of [
            'teamId',
            'isActive',
            'isUpcomingDeprecation',
            'deleteTime'
          ] as const) {
            expect(issueScanRow && Object.hasOwn(issueScanRow, key)).toBe(false);
            expect(issueScanRow?.[key]).toBeUndefined();
          }
          const identityRow = (await repo.listSystemModelIdentities()).find(
            (row) => row._id === explicitNullFieldsId.toHexString()
          );
          for (const key of ['isActive', 'isUpcomingDeprecation'] as const) {
            expect(identityRow && Object.hasOwn(identityRow, key)).toBe(false);
            expect(identityRow?.[key]).toBeUndefined();
          }
        }
        for (const key of nullableOptionalKeys) {
          expect(omittedRow && Object.hasOwn(omittedRow, key)).toBe(false);
          expect(omittedRow?.[key]).toBeUndefined();
        }
        expect(
          (await repo.listSortOrdersInScope({ scope: { scope: ModelScopeEnum.system } })).find(
            (row) => row._id === explicitNullFieldsId.toHexString()
          )?.sortOrder
        ).toBeUndefined();
        expect(
          (
            await repo.listStatusSummariesByIdsInScope({
              modelIds: [explicitNullFieldsId.toHexString()],
              scope: { scope: ModelScopeEnum.system }
            })
          )[0]?.isActive
        ).toBeUndefined();
        const notificationModels = await repo.listSystemDeprecationConfigsByIds({
          modelIds: [explicitNullFieldsId.toHexString(), omittedFieldsId.toHexString()]
        });
        expect(notificationModels).toHaveLength(2);
        for (const model of notificationModels) {
          expect(model.isActive).toBeUndefined();
          expect(model.isUpcomingDeprecation).toBeUndefined();
        }
      });

      it('handles explicit null vs omitted tmbId/teamId across create, bulkSyncSystemModels, and reads (Mongo 3-state, OceanBase 2-state read + 3-state patch)', async () => {
        const explicitNullModel = await repo.create({
          data: buildSystemLlmInput('explicit-null-owner', {
            tmbId: null,
            teamId: null
          })
        });
        const omittedOwnerModel = await repo.create({
          data: buildSystemLlmInput('omitted-owner')
        });

        if (ctx.dialect === 'mongo') {
          expect(explicitNullModel.tmbId).toBeNull();
          expect(explicitNullModel.teamId).toBeNull();
        } else {
          expect(Object.hasOwn(explicitNullModel, 'tmbId')).toBe(false);
          expect(Object.hasOwn(explicitNullModel, 'teamId')).toBe(false);
          expect(explicitNullModel.tmbId).toBeUndefined();
          expect(explicitNullModel.teamId).toBeUndefined();
        }
        expect(omittedOwnerModel.tmbId).toBeUndefined();
        expect(omittedOwnerModel.teamId).toBeUndefined();

        await repo.bulkSyncSystemModels({
          operations: [
            {
              kind: 'upsertNew',
              data: buildSystemLlmInput('synced-null-owner', {
                tmbId: null,
                teamId: null
              })
            },
            {
              kind: 'upsertNew',
              data: buildSystemLlmInput('synced-omitted-owner')
            }
          ]
        });

        const listed = await repo.listByScope({ scope: { scope: ModelScopeEnum.system } });
        const dtoByModel = new Map(listed.map((row) => [row.model, row]));
        if (ctx.dialect === 'mongo') {
          expect(dtoByModel.get('explicit-null-owner')?.tmbId).toBeNull();
          expect(dtoByModel.get('explicit-null-owner')?.teamId).toBeNull();
          expect(dtoByModel.get('synced-null-owner')?.tmbId).toBeNull();
          expect(dtoByModel.get('synced-null-owner')?.teamId).toBeNull();
        } else {
          for (const modelName of ['explicit-null-owner', 'synced-null-owner'] as const) {
            const row = dtoByModel.get(modelName);
            expect(row && Object.hasOwn(row, 'tmbId')).toBe(false);
            expect(row && Object.hasOwn(row, 'teamId')).toBe(false);
            expect(row?.tmbId).toBeUndefined();
            expect(row?.teamId).toBeUndefined();
          }
        }
        expect(dtoByModel.get('omitted-owner')?.tmbId).toBeUndefined();
        expect(dtoByModel.get('omitted-owner')?.teamId).toBeUndefined();
        expect(dtoByModel.get('synced-omitted-owner')?.tmbId).toBeUndefined();
        expect(dtoByModel.get('synced-omitted-owner')?.teamId).toBeUndefined();

        // 写入 Patch 语义双端均保持三态：undefined 保留原值，显式 null 清空原值
        const seededTeamId = createEntityId();
        const seededTmbId = createEntityId();
        const patchTarget = await repo.create({
          data: buildSystemLlmInput('patch-three-state-owner', {
            teamId: seededTeamId,
            tmbId: seededTmbId
          })
        });
        await repo.bulkSyncSystemModels({
          operations: [
            {
              kind: 'upsertNew',
              data: buildSystemLlmInput('patch-three-state-owner', {
                name: 'Preserve Owner'
              })
            }
          ]
        });
        const preserved = await repo.findByIdInScope({
          modelId: patchTarget._id,
          scope: { scope: ModelScopeEnum.system }
        });
        expect(preserved).toMatchObject({
          name: 'Preserve Owner',
          teamId: seededTeamId,
          tmbId: seededTmbId
        });

        await repo.bulkSyncSystemModels({
          operations: [
            {
              kind: 'upsertNew',
              data: buildSystemLlmInput('patch-three-state-owner', {
                name: 'Cleared Owner',
                teamId: null,
                tmbId: null
              })
            }
          ]
        });
        const cleared = await repo.findByIdInScope({
          modelId: patchTarget._id,
          scope: { scope: ModelScopeEnum.system }
        });
        expect(cleared?.name).toBe('Cleared Owner');
        if (ctx.dialect === 'mongo') {
          expect(cleared?.teamId).toBeNull();
          expect(cleared?.tmbId).toBeNull();
        } else {
          expect(cleared && Object.hasOwn(cleared, 'teamId')).toBe(false);
          expect(cleared && Object.hasOwn(cleared, 'tmbId')).toBe(false);
          expect(cleared?.teamId).toBeUndefined();
          expect(cleared?.tmbId).toBeUndefined();
        }
      });

      it('supports scope-bounded lookup, config replacement with $unset, and bulkSyncSystemModels with tx rollback', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const systemScope = { scope: ModelScopeEnum.system } as const;

        const first = await repo.create({
          data: buildSystemLlmInput('model-a', {
            sortOrder: 3,
            requestUrl: 'https://first.example.test/v1',
            requestAuth: 'fixture-auth-value',
            testMode: true,
            pricing: { tiers: [{ inputPrice: 1, outputPrice: 2 }] }
          })
        });
        const second = await repo.create({
          data: buildSystemLlmInput('model-b', { sortOrder: 4 })
        });
        const teamModel = await repo.create({
          data: buildSystemLlmInput('model-a', {
            scope: ModelScopeEnum.team,
            teamId,
            tmbId
          })
        });

        // findByIdInScope 与 existsByModelNameInScope 严格隔离作用域与非法 ID
        expect(
          await repo.findByIdInScope({ modelId: 'invalid-id', scope: systemScope })
        ).toBeNull();
        expect(
          await repo.findByIdInScope({ modelId: teamModel._id, scope: systemScope })
        ).toBeNull();
        expect(await repo.existsByModelNameInScope({ scope: systemScope, model: 'model-a' })).toBe(
          true
        );
        expect(
          await repo.existsByModelNameInScope({
            scope: systemScope,
            model: 'model-a',
            excludeModelId: first._id
          })
        ).toBe(false);
        expect(
          await repo.existsByModelNameInScope({
            scope: systemScope,
            model: 'model-a',
            excludeModelId: 'invalid-id'
          })
        ).toBe(true);

        // updateConfigInScope：支持 $set + $unset，保留 sortOrder/null，并防空补丁崩溃
        expect(
          await repo.updateConfigInScope({
            modelId: 'invalid-id',
            scope: systemScope,
            patch: { set: { name: 'Ignored' }, unset: [] }
          })
        ).toEqual({ matchedCount: 0, modifiedCount: 0 });
        expect(
          await repo.updateConfigInScope({
            modelId: first._id,
            scope: systemScope,
            patch: { set: {}, unset: [] }
          })
        ).toEqual({ matchedCount: 1, modifiedCount: 0 });

        const updated = await repo.updateConfigInScope({
          modelId: first._id,
          scope: systemScope,
          patch: {
            set: {
              name: 'Updated A',
              pricing: {},
              config: { maxContext: 64000, maxTemperature: null, dropMe: undefined }
            },
            unset: ['requestUrl', 'requestAuth', 'testMode']
          }
        });
        expect(updated).toEqual({ matchedCount: 1, modifiedCount: 1 });
        const afterUpdate = await repo.findByIdInScope({ modelId: first._id, scope: systemScope });
        expect(afterUpdate).toMatchObject({
          _id: first._id,
          name: 'Updated A',
          sortOrder: 3,
          pricing: {},
          config: { maxContext: 64000, maxTemperature: null }
        });
        expect(afterUpdate?.requestUrl).toBeUndefined();
        expect(afterUpdate?.requestAuth).toBeUndefined();
        expect(afterUpdate?.testMode).toBeUndefined();

        // 重名更新映射 DbUniqueConflictError
        await expect(
          repo.updateConfigInScope({
            modelId: first._id,
            scope: systemScope,
            patch: { set: { model: 'model-b' }, unset: [] }
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        // bulkSyncSystemModels + catalogRepo 跨仓储事务提交与原子回滚
        const txOptions = {
          repos: [AIModelRepoToken, AIModelCatalogRepoToken],
          readConsistency: 'snapshot' as const,
          writeDurability: 'majority' as const
        };

        await runInTransaction(async (tx) => {
          await repo.bulkSyncSystemModels({
            operations: [
              {
                kind: 'updateExisting',
                modelId: second._id,
                patch: { set: { name: 'Synced B' }, unset: ['testMode'] }
              },
              {
                kind: 'updateExisting',
                modelId: first._id,
                patch: { set: {}, unset: [] }
              },
              {
                kind: 'upsertNew',
                data: buildSystemLlmInput('model-c', { sortOrder: 0 })
              }
            ],
            tx
          });
          await repo.bulkUpdateSortOrdersInScope({
            scope: systemScope,
            items: [{ modelId: first._id, sortOrder: 9 }],
            tx
          });
          await catalogRepo.incrementRevision({ scope: systemScope, tx });
        }, txOptions);

        expect(
          (await repo.findByIdInScope({ modelId: second._id, scope: systemScope }))?.name
        ).toBe('Synced B');
        expect(await repo.existsByModelNameInScope({ scope: systemScope, model: 'model-c' })).toBe(
          true
        );
        expect(
          (await repo.listSortOrdersInScope({ scope: systemScope })).find(
            (row) => row._id === first._id
          )?.sortOrder
        ).toBe(9);
        expect(await catalogRepo.readRevision({ scope: systemScope })).toBe(1);

        // 事务异常中止时模型同步与目录修订号必须一起回滚
        await expect(
          runInTransaction(async (tx) => {
            await repo.bulkSyncSystemModels({
              operations: [{ kind: 'upsertNew', data: buildSystemLlmInput('model-rollback') }],
              tx
            });
            await catalogRepo.incrementRevision({ scope: systemScope, tx });
            throw new Error('abort bulk sync tx');
          }, txOptions)
        ).rejects.toThrow('abort bulk sync tx');

        expect(
          await repo.existsByModelNameInScope({ scope: systemScope, model: 'model-rollback' })
        ).toBe(false);
        expect(await catalogRepo.readRevision({ scope: systemScope })).toBe(1);
      });

      it('round-trips 129/256-character provider/model/name and 80KB text without truncation or hash collision', async () => {
        const provider = 'p'.repeat(129);
        const model = 'm'.repeat(256);
        const name = 'n'.repeat(256);
        const requestUrl = `https://example.test/${'u'.repeat(80_000)}`;
        const requestAuth = `auth-${'a'.repeat(80_000)}`;

        const created = await repo.create({
          data: buildSystemLlmInput(model, {
            type: ModelTypeEnum.rerank,
            provider,
            name,
            requestUrl,
            requestAuth,
            config: { vision: true }
          })
        });
        expect(created).toMatchObject({ model, provider, name, requestUrl, requestAuth });
        const loaded = await repo.findByIdInScope({
          modelId: created._id,
          scope: { scope: ModelScopeEnum.system }
        });
        expect(loaded).toMatchObject({
          model,
          provider,
          name,
          requestUrl,
          requestAuth,
          config: { vision: true }
        });

        await expect(
          repo.create({ data: buildSystemLlmInput(model, { provider, name }) })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        const trailingSpaceModel = `${model} `;
        const spaced = await repo.create({
          data: buildSystemLlmInput(trailingSpaceModel, { provider, name })
        });
        expect(spaced.model).toBe(trailingSpaceModel);
        expect(
          await repo.existsByModelNameInScope({
            scope: { scope: ModelScopeEnum.system },
            model: trailingSpaceModel
          })
        ).toBe(true);
        expect(
          await repo.existsByModelNameInScope({
            scope: { scope: ModelScopeEnum.system },
            model,
            excludeModelId: created._id
          })
        ).toBe(false);
        expect(
          await repo.existsByModelNameInScope({
            scope: { scope: ModelScopeEnum.system },
            model: trailingSpaceModel,
            excludeModelId: created._id
          })
        ).toBe(true);
        expect(
          await repo.listSummariesByModelNamesInScope({
            scope: { scope: ModelScopeEnum.system },
            models: [model, trailingSpaceModel]
          })
        ).toHaveLength(2);

        expect(await repo.softDeleteByIds({ modelIds: [created._id] })).toBe(1);
        const recreated = await repo.create({
          data: buildSystemLlmInput(model, { provider, name })
        });
        expect(recreated._id).not.toBe(created._id);
      });

      if (backend.dialect === 'oceanbase') {
        it('round-trips JSON and backslash-bearing identifiers under NO_BACKSLASH_ESCAPES', async () => {
          const modelId = 'ns-model-\\a"b%_! ';
          const provider = 'prov\\ider';
          const name = 'name\\"quoted';
          const requestUrl = 'https://example.test/a\\b?x=1';
          const requestAuth = 'auth\\1"2';
          const config = { 'k\\"1': 'v\\1', nested: { q: 'x\\y"z' } };
          const pricing = { unitPrice: 1.5 };
          const systemScope = { scope: ModelScopeEnum.system } as const;
          let createdId = '';

          await runInTransaction(
            async (tx) => {
              const obDb = getOceanBaseExecutor<AIModelDatabase>({ tx });
              const modeRow = await sql<{
                mode: string;
              }>`SELECT @@SESSION.sql_mode AS mode`.execute(obDb);
              const originalMode = modeRow.rows[0]?.mode ?? '';
              const nextMode =
                originalMode.length > 0
                  ? `${originalMode},NO_BACKSLASH_ESCAPES`
                  : 'NO_BACKSLASH_ESCAPES';
              await sql`SET SESSION sql_mode = ${nextMode}`.execute(obDb);
              try {
                const created = await repo.create({
                  data: buildSystemLlmInput(modelId, {
                    provider,
                    name,
                    requestUrl,
                    requestAuth,
                    pricing,
                    config
                  }),
                  tx
                });
                createdId = created._id;
                expect(
                  await repo.existsByModelNameInScope({ scope: systemScope, model: modelId, tx })
                ).toBe(true);
                expect(
                  await repo.existsByModelNameInScope({
                    scope: systemScope,
                    model: 'ns-model-\\a"b%_!',
                    tx
                  })
                ).toBe(false);
                expect(
                  await repo.listSummariesByModelNamesInScope({
                    scope: systemScope,
                    models: [modelId],
                    tx
                  })
                ).toHaveLength(1);
                const updated = await repo.updateConfigInScope({
                  modelId: created._id,
                  scope: systemScope,
                  patch: {
                    set: { name: 'updated\\name', config: { 'u\\"': 'v\\2' }, pricing },
                    unset: []
                  },
                  tx
                });
                expect(updated).toEqual({ matchedCount: 1, modifiedCount: 1 });
                expect(
                  (await repo.findByIdInScope({ modelId: created._id, scope: systemScope, tx }))
                    ?.config
                ).toEqual({ 'u\\"': 'v\\2' });
              } finally {
                await sql`SET SESSION sql_mode = ${originalMode}`.execute(obDb);
              }
            },
            { repos: [AIModelRepoToken] }
          );

          const loaded = await repo.findByIdInScope({ modelId: createdId, scope: systemScope });
          expect(loaded).toMatchObject({
            model: modelId,
            provider,
            name: 'updated\\name',
            requestUrl,
            requestAuth,
            pricing,
            config: { 'u\\"': 'v\\2' }
          });
          expect(await repo.existsByModelNameInScope({ scope: systemScope, model: modelId })).toBe(
            true
          );
        });

        it('keeps explicit-ID import atomic under concurrent rename/soft-delete and preserves primary key conflicts', async () => {
          const systemScope = { scope: ModelScopeEnum.system } as const;
          const existing = await repo.create({
            data: buildSystemLlmInput('sync-existing', { name: 'Old' })
          });
          const ignoredId = createEntityId();
          await repo.bulkSyncSystemModels({
            operations: [
              {
                kind: 'upsertNew',
                data: buildSystemLlmInput('sync-existing', { _id: ignoredId, name: 'Updated' })
              }
            ]
          });
          expect(
            (await repo.findByIdInScope({ modelId: existing._id, scope: systemScope }))?.name
          ).toBe('Updated');
          expect(await repo.findByIdInScope({ modelId: ignoredId, scope: systemScope })).toBeNull();

          const teamId = createEntityId();
          const tmbId = createEntityId();
          const conflictId = createEntityId();
          await repo.create({
            data: buildSystemLlmInput('team-conflict-model', {
              _id: conflictId,
              scope: ModelScopeEnum.team,
              teamId,
              tmbId,
              name: 'Team Original'
            })
          });
          let conflictError: unknown;
          try {
            await repo.bulkSyncSystemModels({
              operations: [
                {
                  kind: 'upsertNew',
                  data: buildSystemLlmInput('system-new-name', {
                    _id: conflictId,
                    name: 'Should Conflict'
                  })
                }
              ]
            });
          } catch (error) {
            conflictError = error;
          }
          expect(conflictError).toBeInstanceOf(DbUniqueConflictError);
          expect(conflictError).toMatchObject({ constraint: 'PRIMARY' });
          expect(
            await repo.findByIdInScope({
              modelId: conflictId,
              scope: { scope: ModelScopeEnum.team, teamId }
            })
          ).toMatchObject({ model: 'team-conflict-model', name: 'Team Original' });

          const runConcurrentRace = async (mode: 'rename' | 'softDelete') => {
            const raceModel = `race-${mode}`;
            const raceRow = await repo.create({
              data: buildSystemLlmInput(raceModel, { name: `Original ${mode}` })
            });
            const explicitId = createEntityId();
            let releaseCommit!: () => void;
            const commitGate = new Promise<void>((resolve) => {
              releaseCommit = resolve;
            });
            let lockAcquired!: () => void;
            const lockReady = new Promise<void>((resolve) => {
              lockAcquired = resolve;
            });

            const mutatorTx = runInTransaction(
              async (tx) => {
                const db = getOceanBaseExecutor<AIModelDatabase>({ tx });
                await db
                  .selectFrom(AIModelTableName)
                  .select(['_id'])
                  .where('_id', '=', raceRow._id)
                  .forUpdate()
                  .execute();
                lockAcquired();
                await commitGate;
                if (mode === 'rename') {
                  await db
                    .updateTable(AIModelTableName)
                    .set({ model: 'renamed-model' })
                    .where('_id', '=', raceRow._id)
                    .execute();
                } else {
                  await db
                    .updateTable(AIModelTableName)
                    .set({
                      delete_time: new Date(),
                      is_active: 0,
                      is_upcoming_deprecation: 0
                    })
                    .where('_id', '=', raceRow._id)
                    .execute();
                }
              },
              { repos: [AIModelRepoToken], timeoutMs: 20_000 }
            );
            await lockReady;
            const obDb = getOceanBaseExecutor<AIModelDatabase>();
            const executor = obDb.getExecutor();
            const originalExecuteQuery = executor.executeQuery.bind(executor);
            let releaseActiveUpdate!: () => void;
            const activeUpdateStarted = new Promise<void>((resolve) => {
              releaseActiveUpdate = resolve;
            });
            let activeUpdateSql: string | undefined;
            const executeQuerySpy = vi
              .spyOn(executor, 'executeQuery')
              .mockImplementation(async (compiledQuery, queryId) => {
                const sqlText = compiledQuery.sql;
                const isActiveModelUpdate =
                  /^\s*update\s+`?ai_models`?/i.test(sqlText) &&
                  /`?model_hash`?\s*=/i.test(sqlText) &&
                  /`?delete_time`?\s+is\s+null/i.test(sqlText);
                if (isActiveModelUpdate) {
                  const resultPromise = originalExecuteQuery(compiledQuery, queryId);
                  activeUpdateSql ??= sqlText;
                  releaseActiveUpdate();
                  return resultPromise;
                }
                return originalExecuteQuery(compiledQuery, queryId);
              });
            let released = false;
            const releaseCommitOnce = () => {
              if (released) return;
              released = true;
              releaseCommit();
            };
            let syncPromise: Promise<void> | undefined;
            try {
              syncPromise = repo.bulkSyncSystemModels({
                operations: [
                  {
                    kind: 'upsertNew',
                    data: buildSystemLlmInput(raceModel, {
                      _id: explicitId,
                      name: `Imported ${mode}`
                    })
                  }
                ]
              });
              syncPromise.catch(() => undefined);
              try {
                await new Promise<void>((resolve, reject) => {
                  const timer = setTimeout(
                    () =>
                      reject(
                        new Error('bulkSyncSystemModels did not issue the active-model UPDATE SQL')
                      ),
                    10_000
                  );
                  timer.unref?.();
                  void activeUpdateStarted.then(() => {
                    clearTimeout(timer);
                    resolve();
                  });
                });
                expect(activeUpdateSql).toMatch(/^\s*update\s+`?ai_models`?/i);
                expect(activeUpdateSql).toMatch(/`?model_hash`?\s*=/i);
                expect(activeUpdateSql).toMatch(/`?delete_time`?\s+is\s+null/i);
              } finally {
                releaseCommitOnce();
              }
              await mutatorTx;
              await syncPromise;
            } finally {
              releaseCommitOnce();
              executeQuerySpy.mockRestore();
              await Promise.allSettled([mutatorTx, syncPromise ?? Promise.resolve()]);
            }

            expect(
              await repo.findByIdInScope({ modelId: explicitId, scope: systemScope })
            ).toMatchObject({ model: raceModel, name: `Imported ${mode}` });
            if (mode === 'rename') {
              expect(
                await repo.findByIdInScope({ modelId: raceRow._id, scope: systemScope })
              ).toMatchObject({ model: 'renamed-model', name: `Original ${mode}` });
            } else {
              expect(
                await repo.findByIdInScope({ modelId: raceRow._id, scope: systemScope })
              ).toBeNull();
              const deleted = await repo.listDeletedSummaries({
                teamId: createEntityId(),
                modelIds: [raceRow._id]
              });
              expect(deleted).toHaveLength(1);
              expect(deleted[0]).toMatchObject({
                _id: raceRow._id,
                name: `Original ${mode}`
              });
            }
          };

          await runConcurrentRace('rename');
          await runConcurrentRace('softDelete');
        }, 60_000);

        it('uses STORED unique generated columns without null_fields and enforces concurrent write uniqueness', async () => {
          const obDb = getOceanBaseExecutor<AIModelDatabase>();
          const columnRows = await sql<{
            column_name: string;
            extra: string;
          }>`
            SELECT LOWER(COLUMN_NAME) AS column_name, UPPER(EXTRA) AS extra
            FROM information_schema.columns
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ${AIModelTableName}
          `.execute(obDb);
          const extraByCol = new Map(
            columnRows.rows.map((row) => [row.column_name, row.extra ?? ''])
          );
          expect(extraByCol.has('null_fields')).toBe(false);
          for (const col of [
            'system_active_model_hash',
            'member_active_tmb_id',
            'member_active_model_hash'
          ] as const) {
            const extra = extraByCol.get(col) ?? '';
            expect(extra, col).toContain('STORED GENERATED');
            expect(extra, col).not.toContain('VIRTUAL');
          }

          const assertSingleUniqueWinner = async <T>(
            tasks: readonly [Promise<T>, Promise<T>],
            expectedConstraint: string
          ): Promise<Awaited<T>> => {
            const results = await Promise.allSettled(tasks);
            const fulfilled = results.filter(
              (item): item is PromiseFulfilledResult<Awaited<T>> => item.status === 'fulfilled'
            );
            const rejected = results.filter(
              (item): item is PromiseRejectedResult => item.status === 'rejected'
            );
            expect(fulfilled).toHaveLength(1);
            expect(rejected).toHaveLength(1);
            expect(rejected[0].reason).toBeInstanceOf(DbUniqueConflictError);
            expect(rejected[0].reason).toMatchObject({
              table: AIModelTableName,
              constraint: expectedConstraint
            });
            return fulfilled[0].value;
          };

          // 1. 系统活跃模型并发写入撞 fg_ai_model_system_name
          const sysWinner = await assertSingleUniqueWinner(
            [
              repo.create({ data: buildSystemLlmInput('concurrent-sys-model') }),
              repo.create({ data: buildSystemLlmInput('concurrent-sys-model') })
            ],
            'fg_ai_model_system_name'
          );

          // 2. 团队成员活跃模型（非空 tmbId 与 null tmbId）并发写入撞 fg_ai_model_member_name
          const teamId = createEntityId();
          const tmbId = createEntityId();
          await assertSingleUniqueWinner(
            [
              repo.create({
                data: buildSystemLlmInput('concurrent-member-model', {
                  scope: ModelScopeEnum.team,
                  teamId,
                  tmbId
                })
              }),
              repo.create({
                data: buildSystemLlmInput('concurrent-member-model', {
                  scope: ModelScopeEnum.team,
                  teamId,
                  tmbId
                })
              })
            ],
            'fg_ai_model_member_name'
          );

          await assertSingleUniqueWinner(
            [
              repo.create({
                data: buildSystemLlmInput('concurrent-null-tmb-model', {
                  scope: ModelScopeEnum.team,
                  teamId,
                  tmbId: null
                })
              }),
              repo.create({
                data: buildSystemLlmInput('concurrent-null-tmb-model', {
                  scope: ModelScopeEnum.team,
                  teamId,
                  tmbId: null
                })
              })
            ],
            'fg_ai_model_member_name'
          );

          // 3. 并发重命名更新撞 fg_ai_model_system_name
          const systemScope = { scope: ModelScopeEnum.system } as const;
          const renameA = await repo.create({ data: buildSystemLlmInput('concurrent-rename-a') });
          const renameB = await repo.create({ data: buildSystemLlmInput('concurrent-rename-b') });
          await assertSingleUniqueWinner(
            [
              repo.updateConfigInScope({
                modelId: renameA._id,
                scope: systemScope,
                patch: { set: { model: 'concurrent-rename-target' }, unset: [] }
              }),
              repo.updateConfigInScope({
                modelId: renameB._id,
                scope: systemScope,
                patch: { set: { model: 'concurrent-rename-target' }, unset: [] }
              })
            ],
            'fg_ai_model_system_name'
          );

          // 4. 软删清空 STORED 活跃列后，并发重建仍精确保持单胜者
          expect(await repo.softDeleteByIds({ modelIds: [sysWinner._id] })).toBe(1);
          const recreatedWinner = await assertSingleUniqueWinner(
            [
              repo.create({ data: buildSystemLlmInput('concurrent-sys-model') }),
              repo.create({ data: buildSystemLlmInput('concurrent-sys-model') })
            ],
            'fg_ai_model_system_name'
          );
          expect(recreatedWinner._id).not.toBe(sysWinner._id);
        }, 60_000);

        it('hits expected indexes without TABLE FULL SCAN across model reads, writes and deletes', async () => {
          const obDb = getOceanBaseExecutor<AIModelDatabase>();
          const teamId = createEntityId();
          const tmbId = createEntityId();
          const otherTmbId = createEntityId();
          const otherTeamIds = Array.from({ length: 4 }, () => createEntityId());
          const systemScope = { scope: ModelScopeEnum.system } as const;
          const teamScope = { scope: ModelScopeEnum.team, teamId, tmbId } as const;
          const createdSystem = await repo.createMany({
            items: Array.from({ length: 60 }, (_, i) => buildSystemLlmInput(`explain-sys-${i}`))
          });
          const createdTeam = await repo.createMany({
            items: Array.from({ length: 40 }, (_, i) =>
              buildSystemLlmInput(`explain-team-${i}`, {
                scope: ModelScopeEnum.team,
                teamId,
                tmbId
              })
            )
          });
          const createdOtherMember = await repo.createMany({
            items: Array.from({ length: 80 }, (_, i) =>
              buildSystemLlmInput(`explain-other-member-${i}`, {
                scope: ModelScopeEnum.team,
                teamId,
                tmbId: otherTmbId
              })
            )
          });
          const createdOtherTeams = await repo.createMany({
            items: otherTeamIds.flatMap((noiseTeamId, teamIndex) => {
              const noiseTmbId = createEntityId();
              return Array.from({ length: 200 }, (_, i) =>
                buildSystemLlmInput(`explain-noise-t${teamIndex}-${i}`, {
                  scope: ModelScopeEnum.team,
                  teamId: noiseTeamId,
                  tmbId: noiseTmbId
                })
              );
            })
          });
          await repo.softDeleteByIds({
            modelIds: [
              createdSystem[0]._id,
              createdSystem[1]._id,
              createdTeam[0]._id,
              createdOtherMember[0]._id,
              createdOtherTeams[0]._id
            ]
          });
          await sql`ANALYZE TABLE ai_models`.execute(obDb);

          const capture = createOceanBaseExplainCapture({
            executor: obDb,
            repoToken: AIModelRepoToken
          });
          const nonTxCaptured = await capture.captureNonTx(async () => {
            expect(await repo.listByScope({ scope: systemScope, sortBy: 'idDesc' })).toHaveLength(
              58
            );
            expect(await repo.listByScope({ scope: systemScope, sortBy: 'none' })).toHaveLength(58);
            expect(await repo.listByScope({ scope: teamScope, sortBy: 'idDesc' })).toHaveLength(39);
            expect(
              await repo.existsByModelNameInScope({ scope: systemScope, model: 'explain-sys-10' })
            ).toBe(true);
            expect(
              await repo.listSummariesByModelNamesInScope({
                scope: systemScope,
                models: ['explain-sys-10', 'explain-sys-11']
              })
            ).toHaveLength(2);
            expect(await repo.listDeletedSummaries({ teamId })).toHaveLength(4);
            expect(await repo.listSystemModelsForDefaultCheck()).toHaveLength(58);
            expect(
              await repo.findByIdInScope({ modelId: createdSystem[2]._id, scope: systemScope })
            ).not.toBeNull();
            expect(await repo.listSortOrdersInScope({ scope: systemScope })).toHaveLength(58);
            expect(
              await repo.listIssueScanModels([createdSystem[2]._id, createdSystem[0]._id])
            ).toHaveLength(2);
            expect(
              await repo.listDeletedSummaries({
                teamId,
                modelIds: [createdSystem[0]._id, createdTeam[0]._id]
              })
            ).toHaveLength(2);
            expect(
              await repo.findByIdInScope({ modelId: createdTeam[1]._id, scope: teamScope })
            ).not.toBeNull();
          });
          const txCaptured = await capture.captureRolledBackTx(async (tx) => {
            expect(await repo.listSystemModelIdentities({ tx })).toHaveLength(58);
            expect(
              await repo.updateConfigInScope({
                modelId: createdSystem[2]._id,
                scope: systemScope,
                patch: { set: { name: 'Explain Updated' }, unset: [] },
                tx
              })
            ).toEqual({ matchedCount: 1, modifiedCount: 1 });
            await repo.bulkSyncSystemModels({
              operations: [
                {
                  kind: 'updateExisting',
                  modelId: createdSystem[3]._id,
                  patch: {
                    set: {
                      name: 'Explain Update Existing',
                      requestUrl: 'https://example.invalid/explain-update-existing'
                    },
                    unset: []
                  }
                },
                {
                  kind: 'upsertNew',
                  data: buildSystemLlmInput('explain-sys-10', {
                    _id: createdSystem[3]._id,
                    name: 'Explain Sync'
                  })
                }
              ],
              tx
            });
            await repo.bulkUpdateSortOrdersInScope({
              scope: systemScope,
              items: [{ modelId: createdSystem[2]._id, sortOrder: 99 }],
              tx
            });
            await repo.softDeleteByIds({ modelIds: [createdSystem[4]._id], tx });
            expect(
              await repo.updateActiveStatusByIdsInScope({
                modelIds: [
                  createdSystem[5]._id,
                  createdSystem[6]._id,
                  createdTeam[1]._id,
                  'bad-id'
                ],
                scope: systemScope,
                isActive: false,
                tx
              })
            ).toEqual({ matchedCount: 2, modifiedCount: 2 });
          });
          const nonTxPlans = await capture.explainQueries(nonTxCaptured);
          const txPlans = await capture.explainQueries(txCaptured);
          const plans = [...nonTxPlans, ...txPlans];
          expect(plans.length).toBeGreaterThan(0);
          for (const { sql: querySql, plan } of plans) {
            expect(plan, querySql).not.toMatch(/TABLE FULL SCAN/i);
            expect(plan, querySql).toMatch(/fg_ai_model_|PRIMARY|range_key\(\[ai_models\._id\]\)/);
            if (/order by\s+`?_id`?\s+desc/i.test(querySql)) {
              expect(plan, querySql).toMatch(
                /fg_ai_model_scope_del_id|fg_ai_model_scope_team_del_id/i
              );
            }
            if (/`?model_hash`?\s*(=|in)/i.test(querySql)) {
              expect(plan, querySql).toMatch(
                /fg_ai_model_scope_del_model|fg_ai_model_scope_team_del_model/i
              );
            }
            if (/delete_time`? is not null/i.test(querySql) && !/`_id`\s+in\s*\(/i.test(querySql)) {
              expect(plan, querySql).toMatch(/fg_ai_model_scope_(?:team_)?del_(?:id|model)/i);
            }
          }
          const systemIdentityPlans = txPlans.filter(
            ({ sql: querySql }) =>
              /^\s*select\b/i.test(querySql) &&
              /`?is_upcoming_deprecation`?/i.test(querySql) &&
              /`?scope`?\s*=\s*\?/i.test(querySql) &&
              /`?delete_time`?\s+is\s+null/i.test(querySql) &&
              !/`?pricing_json_type`?/i.test(querySql)
          );
          expect(systemIdentityPlans).toHaveLength(1);
          for (const { sql: querySql, plan } of systemIdentityPlans) {
            expect(plan, querySql).not.toMatch(/TABLE FULL SCAN/i);
            expect(plan, querySql).toMatch(/fg_ai_model_scope_del_(?:id|model)/i);
          }
          const exportListPlans = nonTxPlans.filter(
            ({ sql: querySql }) =>
              /^\s*select\b/i.test(querySql) &&
              /`?pricing_json_type`?/i.test(querySql) &&
              /`?scope`?\s*=\s*\?/i.test(querySql) &&
              /`?delete_time`?\s+is\s+null/i.test(querySql) &&
              !/order\s+by/i.test(querySql) &&
              !/`_id`\s*=\s*\?/i.test(querySql)
          );
          expect(exportListPlans).toHaveLength(1);
          for (const { sql: querySql, plan } of exportListPlans) {
            expect(plan, querySql).not.toMatch(/TABLE FULL SCAN/i);
            expect(plan, querySql).toMatch(/fg_ai_model_scope_del_(?:id|model)/i);
          }
          const bulkUpdateExistingPlans = txPlans.filter(
            ({ sql: querySql }) =>
              /^\s*update\s+`?ai_models`?/i.test(querySql) &&
              /`?request_url`?\s*=/i.test(querySql) &&
              /`?_id`?\s*=\s*\?/i.test(querySql) &&
              /`?scope`?\s*=\s*\?/i.test(querySql) &&
              /`?delete_time`?\s+is\s+null/i.test(querySql)
          );
          expect(bulkUpdateExistingPlans).toHaveLength(1);
          for (const { sql: querySql, plan } of bulkUpdateExistingPlans) {
            expect(plan, querySql).not.toMatch(/TABLE FULL SCAN/i);
            expect(plan, querySql).toMatch(/PRIMARY|range_key\(\[ai_models\._id\]\)/i);
          }
          const deletedByIdPlans = plans.filter(
            ({ sql: querySql }) =>
              /delete_time`?\s+is\s+not\s+null/i.test(querySql) && /`_id`\s+in\s*\(/i.test(querySql)
          );
          expect(deletedByIdPlans.length).toBeGreaterThan(0);
          for (const { sql: querySql, plan } of deletedByIdPlans) {
            expect(plan, querySql).not.toMatch(/TABLE FULL SCAN/i);
            expect(plan, querySql).toMatch(/PRIMARY|range_key\(\[ai_models\._id\]\)/i);
          }
          const memberPointPlans = plans.filter(
            ({ sql: querySql }) =>
              /`_id`\s*=\s*\?/i.test(querySql) &&
              /`tmb_id`\s*=\s*\?/i.test(querySql) &&
              /`delete_time`\s+is\s+null/i.test(querySql)
          );
          expect(memberPointPlans.length).toBeGreaterThan(0);
          for (const { sql: querySql, plan } of memberPointPlans) {
            expect(plan, querySql).not.toMatch(/TABLE FULL SCAN/i);
            expect(plan, querySql).toMatch(
              /PRIMARY|fg_ai_model_scope_team_del_id|range_key\(\[ai_models\._id\]\)/i
            );
          }
          const activeUpdatePlans = plans.filter(
            ({ sql: querySql }) =>
              /^\s*update\s+`?ai_models`?/i.test(querySql) &&
              /`?is_active`?\s*=/i.test(querySql) &&
              /`_id`\s+in\s*\(/i.test(querySql) &&
              !/`?model_hash`?\s*=/i.test(querySql)
          );
          expect(activeUpdatePlans.length).toBeGreaterThan(0);
          for (const { sql: querySql, plan } of activeUpdatePlans) {
            expect(plan, querySql).not.toMatch(/TABLE FULL SCAN/i);
            expect(plan, querySql).toMatch(
              /PRIMARY|range_key\(\[ai_models\._id\]\)|fg_ai_model_scope_(?:team_)?del_id/i
            );
          }
        }, 120_000);
      }
    });
  }
});

describe('AIModelRepository legacy index upgrade, explain plans & nativeTx (MongoDB)', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('selects only active scheduled system models and applies each date-matched transition once', async () => {
    await runPhase1AHybridVerification({
      collections: [aiModelMongoCollection],
      verify: async ({ harness, assertRejectsOceanBaseTx }) => {
        const repo = new MongoAIModelRepository(getDbRuntime('mongo'));
        const model = harness.getModel(aiModelMongoCollection);
        const plannedDeprecationAt = new Date('2027-03-31T00:00:00+08:00');
        const later = new Date('2027-04-01T00:00:00+08:00');
        const created = await repo.create({
          data: buildSystemLlmInput('active', { plannedDeprecationAt })
        });
        const modelId = created._id;
        const [disabled, team, deleted] = await repo.createMany({
          items: [
            buildSystemLlmInput('disabled', { isActive: false, plannedDeprecationAt }),
            buildSystemLlmInput('team', {
              scope: ModelScopeEnum.team,
              teamId: createEntityId(),
              tmbId: createEntityId(),
              plannedDeprecationAt
            }),
            buildSystemLlmInput('deleted', { plannedDeprecationAt }),
            buildSystemLlmInput('legacy', { isUpcomingDeprecation: true }),
            buildSystemLlmInput('cleared', { plannedDeprecationAt: null }),
            buildSystemLlmInput('later', { plannedDeprecationAt: later }),
            ...Array.from({ length: 100 }, (_, index) => buildSystemLlmInput(`unplanned-${index}`))
          ]
        });
        await repo.softDeleteByIds({ modelIds: [deleted._id] });
        expect(await model.findById(deleted._id).lean()).toMatchObject({
          plannedDeprecationAt: null,
          isActive: false,
          isUpcomingDeprecation: false
        });
        // 旧库软删数据可能仍有日期和启用标记。非原生日期也不能参与每日扫描。
        for (const [name, fields] of Object.entries({
          tombstone: { deleteTime: new Date(), plannedDeprecationAt },
          invalidDate: { plannedDeprecationAt: plannedDeprecationAt.toISOString() }
        })) {
          await harness.insertRawRow({
            collection: AI_MODEL_COLLECTION_NAME,
            doc: { ...buildSystemLlmInput(name), ...fields }
          });
        }
        const scheduled = (range: { after?: Date; through?: Date } = {}) =>
          Array.fromAsync(repo.iterateScheduledSystemModels(range));
        expect(await scheduled()).toHaveLength(2);
        expect(await scheduled({ after: plannedDeprecationAt, through: later })).toEqual([
          expect.objectContaining({ name: 'Name later', plannedDeprecationAt: later })
        ]);
        expect(await scheduled({ after: later })).toEqual([]);
        expect(
          await repo.listSystemDeprecationConfigsByIds({
            modelIds: [modelId, deleted._id, team._id, 'invalid']
          })
        ).toEqual([
          {
            _id: modelId,
            scope: ModelScopeEnum.system,
            name: created.name,
            isActive: true,
            plannedDeprecationAt
          }
        ]);
        for (const range of [{}, { after: plannedDeprecationAt, through: later }]) {
          const { explain } = await captureAndExplainMongoQuery({
            model,
            method: 'find',
            run: () => scheduled(range)
          });
          expect(explain.usesIndex('fg_ai_model_planned_deprecation')).toBe(true);
          expect(explain.hasCollscan || explain.hasSort).toBe(false);
          expect(explain.explain.executionStats.totalDocsExamined).toBeLessThanOrEqual(2);
        }

        const data = { modelId, plannedDeprecationAt, action: 'warn' as const };
        await expect(
          repo.applyScheduledDeprecation({ data: { ...data, modelId: 'bad' } })
        ).rejects.toMatchObject({ issues: [expect.objectContaining({ path: ['modelId'] })] });
        await assertRejectsOceanBaseTx((tx) => repo.applyScheduledDeprecation({ data, tx }));
        for (const id of [disabled._id, team._id, deleted._id, createEntityId()]) {
          expect(
            await repo.applyScheduledDeprecation({ data: { ...data, modelId: id } })
          ).toBeNull();
        }
        expect(
          await repo.applyScheduledDeprecation({ data: { ...data, plannedDeprecationAt: later } })
        ).toBeNull();
        const { explain } = await captureAndExplainMongoQuery({
          model,
          method: 'findOneAndUpdate',
          run: () => repo.applyScheduledDeprecation({ data })
        });
        expect(explain.usesIndex('_id_')).toBe(true);
        expect(explain.hasCollscan || explain.hasSort).toBe(false);
        expect(await repo.applyScheduledDeprecation({ data })).toBeNull();
        const clearWarning = { ...data, action: 'clearWarning' as const };
        expect(await repo.applyScheduledDeprecation({ data: clearWarning })).toEqual({
          _id: modelId,
          isActive: true,
          isUpcomingDeprecation: true
        });
        expect(await repo.applyScheduledDeprecation({ data: clearWarning })).toBeNull();
        expect(await repo.applyScheduledDeprecation({ data })).toEqual({
          _id: modelId,
          isActive: true,
          isUpcomingDeprecation: false
        });
        expect(
          await repo.applyScheduledDeprecation({ data: { ...data, action: 'disable' } })
        ).toEqual({
          _id: modelId,
          isActive: true,
          isUpcomingDeprecation: true
        });
        expect(
          await repo.applyScheduledDeprecation({ data: { ...data, action: 'disable' } })
        ).toBeNull();
        expect(
          await repo.findByIdInScope({ modelId, scope: { scope: ModelScopeEnum.system } })
        ).toMatchObject({
          isActive: false,
          isUpcomingDeprecation: false,
          plannedDeprecationAt
        });
        // 用相同日期跨过一次游标批次，确认同日模型全部返回且没有重复。
        const batch = await repo.createMany({
          items: Array.from({ length: 101 }, (_, index) =>
            buildSystemLlmInput(`scheduled-${index}`, { plannedDeprecationAt })
          )
        });
        const rows = await scheduled({ through: plannedDeprecationAt });
        expect(rows.map(({ _id }) => _id).toSorted()).toEqual(
          batch.map(({ _id }) => _id).toSorted()
        );
      }
    });
  });

  it('builds the scheduled deprecation and unique indexes alongside legacy indexes before index cleanup', async () => {
    const harness = await createMongoTestHarness({ collections: [] });

    try {
      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) return;

      // 1. 复现 $MERGE_BASE 两参 model()（禁止第 3 参），确认物理集合名与 3 条存量索引完全一致
      const legacySchema = new Schema(
        {
          model: { type: String, required: true },
          type: { type: String, required: true },
          provider: { type: String, required: true },
          name: { type: String, required: true },
          scope: { type: String, enum: Object.values(ModelScopeEnum), required: true },
          tmbId: Schema.Types.ObjectId,
          teamId: Schema.Types.ObjectId,
          config: { type: Schema.Types.Mixed, required: true, default: {} }
        },
        { minimize: false }
      );
      const legacyConnection = harness.client.connection.useDb(harness.client.connection.name, {
        noListener: true
      });
      const legacyModel = legacyConnection.model('ai_models', legacySchema);
      expect(legacyModel.collection.name).toBe(aiModelMongoCollection.name);

      const replacementIndexes = [
        'fg_ai_model_member_name',
        'fg_ai_model_planned_deprecation',
        'fg_ai_model_system_name'
      ];
      const { report } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: aiModelMongoCollection,
        legacyIndexes: [
          {
            key: { scope: 1, model: 1 },
            options: { unique: true, partialFilterExpression: { scope: ModelScopeEnum.system } }
          },
          {
            key: { scope: 1, tmbId: 1, model: 1 },
            options: { unique: true, partialFilterExpression: { scope: ModelScopeEnum.team } }
          },
          {
            key: { scope: 1, teamId: 1, model: 1 },
            options: { partialFilterExpression: { scope: ModelScopeEnum.team } }
          }
        ],
        expectedCreatedIndexNames: replacementIndexes
      });
      expect(report.created.map(({ indexName }) => indexName).sort()).toEqual(replacementIndexes);
      expect(report.errors).toEqual([]);
      expect(report.optionDriftWarnings).toEqual([]);
      expect(report.skippedExisting.map((item) => item.matchedLiveName)).toEqual([
        'scope_1_teamId_1_model_1'
      ]);

      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [aiModelMongoCollection]
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);

      // 2. 写入系统与多团队样本数据，验证核心读方法命中索引无 COLLSCAN
      const repo = injectRepo(AIModelRepoToken);
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const otherTeamId = createEntityId();
      const otherTmbId = createEntityId();

      const sysModels = await repo.createMany({
        items: Array.from({ length: 10 }, (_, idx) => buildSystemLlmInput(`sys-${idx}`))
      });
      await repo.createMany({
        items: Array.from({ length: 10 }, (_, idx) =>
          buildSystemLlmInput(`team-a-${idx}`, {
            scope: ModelScopeEnum.team,
            teamId,
            tmbId
          })
        )
      });
      await repo.createMany({
        items: Array.from({ length: 10 }, (_, idx) =>
          buildSystemLlmInput(`team-b-${idx}`, {
            scope: ModelScopeEnum.team,
            teamId: otherTeamId,
            tmbId: otherTmbId
          })
        )
      });

      const model = harness.getModel(aiModelMongoCollection);

      const { explain: sysListPlan } = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listByScope({ scope: { scope: ModelScopeEnum.system }, sortBy: 'idDesc' })
      });
      expect(sysListPlan.hasCollscan).toBe(false);
      expect(
        sysListPlan.usesIndex('fg_ai_model_system_name') || sysListPlan.usesIndex('scope_1_model_1')
      ).toBe(true);

      const { explain: teamListPlan } = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.listByScope({ scope: { scope: ModelScopeEnum.team, teamId }, sortBy: 'idDesc' })
      });
      expect(teamListPlan.hasCollscan).toBe(false);
      expect(teamListPlan.usesIndex('scope_1_teamId_1_model_1')).toBe(true);

      const { explain: memberExistsPlan } = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () =>
          repo.existsByModelNameInScope({
            scope: { scope: ModelScopeEnum.team, teamId, tmbId },
            model: 'team-a-3'
          })
      });
      expect(memberExistsPlan.hasCollscan).toBe(false);
      expect(
        memberExistsPlan.usesIndex('fg_ai_model_member_name') ||
          memberExistsPlan.usesIndex('scope_1_tmbId_1_model_1') ||
          memberExistsPlan.usesIndex('scope_1_teamId_1_model_1')
      ).toBe(true);

      const { explain: identifiersByIdsPlan } = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.listModelIdentifiersByIds({ modelIds: [sysModels[0]._id, sysModels[1]._id] })
      });
      expect(identifiersByIdsPlan.hasCollscan).toBe(false);
      expect(identifiersByIdsPlan.usesIndex('_id_')).toBe(true);

      const { explain: deprecationConfigPlan } = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.listSystemDeprecationConfigsByIds({ modelIds: [sysModels[0]._id, sysModels[1]._id] })
      });
      expect(deprecationConfigPlan.hasCollscan).toBe(false);
      expect(deprecationConfigPlan.usesIndex('_id_')).toBe(true);

      // 3. 验证显式 null 与缺省归属字段在 Mongo 物理 BSON 中的保真区分
      await repo.create({
        data: buildSystemLlmInput('bson-null-owner', { tmbId: null, teamId: null })
      });
      await repo.create({
        data: buildSystemLlmInput('bson-omitted-owner')
      });
      await repo.bulkSyncSystemModels({
        operations: [
          {
            kind: 'upsertNew',
            data: buildSystemLlmInput('bson-sync-null-owner', { tmbId: null, teamId: null })
          },
          {
            kind: 'upsertNew',
            data: buildSystemLlmInput('bson-sync-omitted-owner')
          }
        ]
      });
      const rawCollection = db.collection(AI_MODEL_COLLECTION_NAME);
      for (const name of ['bson-null-owner', 'bson-sync-null-owner']) {
        const rawDoc = await rawCollection.findOne({ scope: ModelScopeEnum.system, model: name });
        expect(rawDoc).not.toBeNull();
        expect(Object.hasOwn(rawDoc!, 'tmbId')).toBe(true);
        expect(Object.hasOwn(rawDoc!, 'teamId')).toBe(true);
        expect(rawDoc?.tmbId).toBeNull();
        expect(rawDoc?.teamId).toBeNull();
      }
      for (const name of ['bson-omitted-owner', 'bson-sync-omitted-owner']) {
        const rawDoc = await rawCollection.findOne({ scope: ModelScopeEnum.system, model: name });
        expect(rawDoc).not.toBeNull();
        expect(Object.hasOwn(rawDoc!, 'tmbId')).toBe(false);
        expect(Object.hasOwn(rawDoc!, 'teamId')).toBe(false);
      }

      // 4. NativeTx 桥接校验：拒绝已释放 session，真实 ClientSession 正常回滚
      const nativeSession = await harness.client.startSession();
      try {
        const { session: disposedTx, dispose } = createManagedDbSession({
          dialect: 'mongo',
          datasource: 'main',
          nativeTx: nativeSession
        });
        dispose('aborted');
        await expect(
          repo.softDeleteByIds({ modelIds: [sysModels[0]._id], tx: disposedTx })
        ).rejects.toThrow();

        await expect(
          nativeSession.withTransaction(async () => {
            const { session: bridgedTx } = createManagedDbSession({
              dialect: 'mongo',
              datasource: 'main',
              nativeTx: nativeSession
            });
            await repo.softDeleteByIds({ modelIds: [sysModels[0]._id], tx: bridgedTx });
            throw new Error('abort native model delete');
          })
        ).rejects.toThrow('abort native model delete');
        expect(
          await repo.findByIdInScope({
            modelId: sysModels[0]._id,
            scope: { scope: ModelScopeEnum.system }
          })
        ).not.toBeNull();
      } finally {
        await nativeSession.endSession();
      }
    } finally {
      await harness.close();
    }
  });
});
