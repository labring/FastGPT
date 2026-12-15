import { Schema, Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbRecordCorruptedError, DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { closeDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  assertPhase1APureOceanBaseFailClosed,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMongoTestHarness,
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
  AI_MODEL_COLLECTION_NAME,
  aiModelMongoCollection
} from '../../../../db/repos/aiModel/mongo/schema';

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

describe('AIModelRepository Phase 1A purity, schema & OceanBase guards', () => {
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

    expect(aiModelMongoCollection.indexes).toHaveLength(3);
    expect(aiModelMongoCollection.indexes).toMatchObject([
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
    expect(aiModelMongoCollection.indexes[2].options?.name).toBeUndefined();

    // ReadSchema 保留历史非标 type、旧 pricing、原始 config（含 null/缺省与内部历史字段）、
    // 显式写入的 tmbId/teamId: null 以及 6 个可选顶层字段的显式 null（交由上层文档合约拒绝或区分）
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

  it('fails closed in pure OceanBase mode without fallbackMongo across all 20 repo operations', async () => {
    const repo = injectRepo(AIModelRepoToken);
    const systemScope = { scope: ModelScopeEnum.system } as const;
    const sampleId = createEntityId();

    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () => repo.listByScope({ scope: systemScope }),
        () => repo.listSystemModelsForDefaultCheck(),
        () => repo.listSystemModelIdentities(),
        () => repo.listSortOrdersInScope({ scope: systemScope }),
        () => repo.listSummariesByIdsInScope({ modelIds: [sampleId], scope: systemScope }),
        () => repo.listStatusSummariesByIdsInScope({ modelIds: [sampleId], scope: systemScope }),
        () => repo.listSummariesByModelNamesInScope({ models: ['gpt-4o'], scope: systemScope }),
        () => repo.listModelIdentifiersByIds({ modelIds: [sampleId] }),
        () => repo.listDisplayNamesByIds({ modelIds: [sampleId] }),
        () => repo.listSystemDeprecationConfigsByIds({ modelIds: [sampleId] }),
        () => repo.findByIdInScope({ modelId: sampleId, scope: systemScope }),
        () => repo.existsByModelNameInScope({ scope: systemScope, model: 'gpt-4o' }),
        () => repo.create({ data: buildSystemLlmInput('gpt-4o') }),
        () => repo.createMany({ items: [buildSystemLlmInput('gpt-4o')] }),
        () =>
          repo.updateConfigInScope({
            modelId: sampleId,
            scope: systemScope,
            patch: { set: { name: 'Next' }, unset: [] }
          }),
        () =>
          repo.compareAndSetModelNameInScope({
            modelId: sampleId,
            scope: systemScope,
            expectedModel: 'a',
            nextModel: 'b'
          }),
        () =>
          repo.updateActiveStatusByIdsInScope({
            modelIds: [sampleId],
            scope: systemScope,
            isActive: false
          }),
        () =>
          repo.bulkUpdateSortOrdersInScope({
            scope: systemScope,
            items: [{ modelId: sampleId, sortOrder: 1 }]
          }),
        () =>
          repo.bulkSyncSystemModels({
            operations: [{ kind: 'upsertNew', data: buildSystemLlmInput('gpt-4o') }]
          }),
        () => repo.softDeleteByIds({ modelIds: [sampleId] })
      ],
      expectedMessagePattern:
        /OceanBase AIModelRepository is not yet implemented|does not support dialect "oceanbase"|requires MongoDB runtime/i
    });
  });

  it('registers only mongo backend in Phase 1A even when FASTGPT_TEST_REQUIRED_OCEANBASE=1', () => {
    const backends = createContractBackends({
      mongoCollections: [aiModelMongoCollection],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo']);
  });
});

describe('AIModelRepository live contract (Phase 1A MongoDB)', () => {
  // Phase 1A 显式省略 oceanBaseTables / oceanBaseDdls，避免 CI 开启 SeekDB 强门禁时误报。
  const backends = createContractBackends({
    mongoCollections: [aiModelMongoCollection, aiModelCatalogMongoCollection]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(AIModelRepoToken);
      const catalogRepo = injectRepo(AIModelCatalogRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      });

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

        const displayNames = await repo.listDisplayNamesByIds({
          modelIds: [...createdIds, createdIds[0], 'not-an-object-id', ''],
          useReadReplica: true
        });
        expect(displayNames).toHaveLength(501);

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
        await expect(repo.listDisplayNamesByIds({ modelIds: [sample] })).resolves.toMatchObject([
          { _id: sample }
        ]);
      });

      it('fails fast on authoritative listByScope while preserving raw historical pricing/type and isolating narrow projections', async () => {
        const legacySttId = new Types.ObjectId();
        await ctx.insertRawRow({
          table: AI_MODEL_COLLECTION_NAME,
          row: {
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
          }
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
            isUpcomingDeprecation: true
          }
        ]);

        // 插入缺失核心必需字符串（provider 损坏为数字）的文档：
        // - 权威宽读 listByScope 必须 Fail-Fast 抛 DbRecordCorruptedError（严禁 Warn & Skip 静默丢行）
        // - 窄读 listModelIdentifiersByIds / listDisplayNamesByIds / listSortOrdersInScope / listSystemModelsForDefaultCheck 不读 provider，正常返回
        const corruptProviderId = new Types.ObjectId();
        await ctx.insertRawRow({
          table: AI_MODEL_COLLECTION_NAME,
          row: {
            _id: corruptProviderId,
            model: 'corrupt-provider-model',
            type: ModelTypeEnum.llm,
            provider: 12345,
            name: 'Corrupt Provider',
            scope: ModelScopeEnum.system,
            sortOrder: 9,
            config: 'not-an-object'
          }
        });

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
          await repo.listDisplayNamesByIds({ modelIds: [corruptProviderId.toHexString()] })
        ).toEqual([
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
        // 1) model 有效但 name 类型异常 -> listModelIdentifiersByIds 正常返回，listDisplayNamesByIds 仅跳过自身坏字段
        // 2) name 有效但 model 类型异常 -> listDisplayNamesByIds 正常返回
        // 3) isActive 为历史非布尔值 -> listSummariesByModelNamesInScope 与 listSummariesByIdsInScope 不读 isActive 正常返回，
        //    listStatusSummariesByIdsInScope 显式消费 isActive 时 Fail-Fast 抛 DbRecordCorruptedError
        const corruptNameId = new Types.ObjectId();
        const corruptModelId = new Types.ObjectId();
        const corruptActiveId = new Types.ObjectId();
        await ctx.insertRawRow({
          table: AI_MODEL_COLLECTION_NAME,
          row: {
            _id: corruptNameId,
            model: 'valid-usage-model',
            type: ModelTypeEnum.llm,
            provider: 'OpenAI',
            name: 99999,
            scope: ModelScopeEnum.system,
            config: {}
          }
        });
        await ctx.insertRawRow({
          table: AI_MODEL_COLLECTION_NAME,
          row: {
            _id: corruptModelId,
            model: 88888,
            type: ModelTypeEnum.llm,
            provider: 'OpenAI',
            name: 'Valid Deprecation Name',
            scope: ModelScopeEnum.system,
            config: {}
          }
        });
        await ctx.insertRawRow({
          table: AI_MODEL_COLLECTION_NAME,
          row: {
            _id: corruptActiveId,
            model: 'legacy-non-bool-active',
            type: ModelTypeEnum.llm,
            provider: 'OpenAI',
            name: 'Legacy Non Bool Active',
            scope: ModelScopeEnum.system,
            isActive: 'yes',
            config: {}
          }
        });

        expect(
          await repo.listModelIdentifiersByIds({ modelIds: [corruptNameId.toHexString()] })
        ).toEqual([{ _id: corruptNameId.toHexString(), model: 'valid-usage-model' }]);
        expect(
          await repo.listDisplayNamesByIds({ modelIds: [corruptModelId.toHexString()] })
        ).toEqual([{ _id: corruptModelId.toHexString(), name: 'Valid Deprecation Name' }]);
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

        // 保留原始 config（null 与缺失均不得在仓储层静默补成 {}）
        await ctx.clearAll();
        const nullConfigId = new Types.ObjectId();
        const missingConfigId = new Types.ObjectId();
        await ctx.insertRawRow({
          table: AI_MODEL_COLLECTION_NAME,
          row: {
            _id: nullConfigId,
            model: 'rerank-null-config',
            type: ModelTypeEnum.rerank,
            provider: 'OpenAI',
            name: 'Rerank Null Config',
            scope: ModelScopeEnum.system,
            isActive: true,
            config: null
          }
        });
        await ctx.insertRawRow({
          table: AI_MODEL_COLLECTION_NAME,
          row: {
            _id: missingConfigId,
            model: 'rerank-missing-config',
            type: ModelTypeEnum.rerank,
            provider: 'OpenAI',
            name: 'Rerank Missing Config',
            scope: ModelScopeEnum.system,
            isActive: true
          }
        });
        const rawConfigRows = await repo.listByScope({ scope: { scope: ModelScopeEnum.system } });
        expect(
          rawConfigRows.find((row) => row._id === nullConfigId.toHexString())?.config
        ).toBeNull();
        expect(
          rawConfigRows.find((row) => row._id === missingConfigId.toHexString())?.config
        ).toBeUndefined();

        // 完整读取保留 6 个顶层可选字段的显式 null 与缺省差异；窄读视图各自维持原归约契约
        await ctx.clearAll();
        const explicitNullFieldsId = new Types.ObjectId();
        const omittedFieldsId = new Types.ObjectId();
        await ctx.insertRawRow({
          table: AI_MODEL_COLLECTION_NAME,
          row: {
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
          }
        });
        await ctx.insertRawRow({
          table: AI_MODEL_COLLECTION_NAME,
          row: {
            _id: omittedFieldsId,
            model: 'rerank-omitted-fields',
            type: ModelTypeEnum.rerank,
            provider: 'OpenAI',
            name: 'Rerank Omitted Fields',
            scope: ModelScopeEnum.system,
            config: {}
          }
        });
        const fullRows = await repo.listByScope({ scope: { scope: ModelScopeEnum.system } });
        const explicitNullRow = fullRows.find(
          (row) => row._id === explicitNullFieldsId.toHexString()
        );
        const omittedRow = fullRows.find((row) => row._id === omittedFieldsId.toHexString());
        expect(explicitNullRow).toMatchObject({
          sortOrder: null,
          isActive: null,
          isUpcomingDeprecation: null,
          requestUrl: null,
          requestAuth: null,
          testMode: null
        });
        for (const key of [
          'sortOrder',
          'isActive',
          'isUpcomingDeprecation',
          'requestUrl',
          'requestAuth',
          'testMode'
        ] as const) {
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
        expect(
          (
            await repo.listSystemDeprecationConfigsByIds({
              modelIds: [explicitNullFieldsId.toHexString()]
            })
          )[0]?.isUpcomingDeprecation
        ).toBeUndefined();
      });

      it('distinguishes explicit null tmbId/teamId from omitted fields across create, bulkSyncSystemModels, and reads', async () => {
        const explicitNullModel = await repo.create({
          data: buildSystemLlmInput('explicit-null-owner', {
            tmbId: null,
            teamId: null
          })
        });
        const omittedOwnerModel = await repo.create({
          data: buildSystemLlmInput('omitted-owner')
        });

        expect(explicitNullModel.tmbId).toBeNull();
        expect(explicitNullModel.teamId).toBeNull();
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
        expect(dtoByModel.get('explicit-null-owner')?.tmbId).toBeNull();
        expect(dtoByModel.get('explicit-null-owner')?.teamId).toBeNull();
        expect(dtoByModel.get('synced-null-owner')?.tmbId).toBeNull();
        expect(dtoByModel.get('synced-null-owner')?.teamId).toBeNull();
        expect(dtoByModel.get('omitted-owner')?.tmbId).toBeUndefined();
        expect(dtoByModel.get('omitted-owner')?.teamId).toBeUndefined();
        expect(dtoByModel.get('synced-omitted-owner')?.tmbId).toBeUndefined();
        expect(dtoByModel.get('synced-omitted-owner')?.teamId).toBeUndefined();
      });

      it('supports scope-bounded lookup, config replacement with $unset, CAS rename, and bulkSyncSystemModels with tx rollback', async () => {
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

        // compareAndSetModelNameInScope：期望旧名匹配才更新；不匹配或非法 ID 返回 false；冲突抛 DbUniqueConflictError
        expect(
          await repo.compareAndSetModelNameInScope({
            modelId: 'bad-id',
            scope: systemScope,
            expectedModel: 'model-a',
            nextModel: 'model-c'
          })
        ).toBe(false);
        expect(
          await repo.compareAndSetModelNameInScope({
            modelId: first._id,
            scope: systemScope,
            expectedModel: 'stale-name',
            nextModel: 'model-c'
          })
        ).toBe(false);
        await expect(
          repo.compareAndSetModelNameInScope({
            modelId: first._id,
            scope: systemScope,
            expectedModel: 'model-a',
            nextModel: 'model-b'
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);
        expect(
          await repo.compareAndSetModelNameInScope({
            modelId: first._id,
            scope: systemScope,
            expectedModel: 'model-a',
            nextModel: 'model-a-renamed'
          })
        ).toBe(true);

        // bulkSyncSystemModels + catalogRepo 跨仓储事务提交与原子回滚
        await runInTransaction(
          async (tx) => {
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
            await catalogRepo.incrementRevision({ scope: systemScope, tx });
          },
          {
            repos: [AIModelRepoToken, AIModelCatalogRepoToken],
            readConsistency: 'snapshot',
            writeDurability: 'majority'
          }
        );

        expect(
          (await repo.findByIdInScope({ modelId: second._id, scope: systemScope }))?.name
        ).toBe('Synced B');
        expect(await repo.existsByModelNameInScope({ scope: systemScope, model: 'model-c' })).toBe(
          true
        );
        expect(await catalogRepo.readRevision({ scope: systemScope })).toBe(1);

        // 事务异常中止时模型同步与目录修订号必须一起回滚
        await expect(
          runInTransaction(
            async (tx) => {
              await repo.bulkSyncSystemModels({
                operations: [{ kind: 'upsertNew', data: buildSystemLlmInput('model-rollback') }],
                tx
              });
              await catalogRepo.incrementRevision({ scope: systemScope, tx });
              throw new Error('abort bulk sync tx');
            },
            {
              repos: [AIModelRepoToken, AIModelCatalogRepoToken],
              readConsistency: 'snapshot',
              writeDurability: 'majority'
            }
          )
        ).rejects.toThrow('abort bulk sync tx');

        expect(
          await repo.existsByModelNameInScope({ scope: systemScope, model: 'model-rollback' })
        ).toBe(false);
        expect(await catalogRepo.readRevision({ scope: systemScope })).toBe(1);
      });
    });
  }
});

describe('AIModelRepository legacy index upgrade, explain plans, nativeTx & hybrid mode', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('builds new unique indexes alongside legacy indexes before index cleanup', async () => {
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

      const replacementIndexes = ['fg_ai_model_member_name', 'fg_ai_model_system_name'];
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

      const { explain: displayNamesByIdsPlan } = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listDisplayNamesByIds({ modelIds: [sysModels[0]._id, sysModels[1]._id] })
      });
      expect(displayNamesByIdsPlan.hasCollscan).toBe(false);
      expect(displayNamesByIdsPlan.usesIndex('_id_')).toBe(true);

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

  it('routes to fallbackMongo in OceanBase hybrid mode and rejects OceanBase or log-datasource transactions across all methods', async () => {
    await runPhase1AHybridVerification({
      collections: [aiModelMongoCollection],
      verify: async ({ getOceanBaseTxCalls, assertRejectsOceanBaseTx }) => {
        const repo = injectRepo(AIModelRepoToken);
        const systemScope = { scope: ModelScopeEnum.system } as const;

        const created = await runInTransaction(
          async (mongoTx) =>
            repo.create({
              data: buildSystemLlmInput('hybrid-llm'),
              tx: mongoTx
            }),
          { dialect: 'mongo' }
        );
        expect(getOceanBaseTxCalls()).toBe(0);
        expect(
          await repo.findByIdInScope({ modelId: created._id, scope: systemScope })
        ).toMatchObject({
          _id: created._id,
          model: 'hybrid-llm'
        });

        // 混合模式下默认事务为 oceanbase 方言：全部 20 个方法（含空数组早退路径）均必须 fail-closed 拒绝
        await assertRejectsOceanBaseTx((obTx) =>
          repo.listByScope({ scope: systemScope, tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.listSystemModelsForDefaultCheck({ tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) => repo.listSystemModelIdentities({ tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) =>
          repo.listSortOrdersInScope({ scope: systemScope, tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.listSummariesByIdsInScope({ modelIds: [], scope: systemScope, tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.listStatusSummariesByIdsInScope({ modelIds: [], scope: systemScope, tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.listSummariesByModelNamesInScope({ models: [], scope: systemScope, tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.listModelIdentifiersByIds({ modelIds: [], tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.listDisplayNamesByIds({ modelIds: [], tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.listSystemDeprecationConfigsByIds({ modelIds: [], tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.findByIdInScope({ modelId: 'invalid', scope: systemScope, tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.existsByModelNameInScope({ scope: systemScope, model: 'hybrid-llm', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.create({ data: buildSystemLlmInput('ob-fail'), tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) => repo.createMany({ items: [], tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) =>
          repo.updateConfigInScope({
            modelId: 'invalid',
            scope: systemScope,
            patch: { set: {}, unset: [] },
            tx: obTx
          })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.compareAndSetModelNameInScope({
            modelId: 'invalid',
            scope: systemScope,
            expectedModel: 'a',
            nextModel: 'b',
            tx: obTx
          })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.updateActiveStatusByIdsInScope({
            modelIds: [],
            scope: systemScope,
            isActive: false,
            tx: obTx
          })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.bulkUpdateSortOrdersInScope({ scope: systemScope, items: [], tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.bulkSyncSystemModels({ operations: [], tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) => repo.softDeleteByIds({ modelIds: [], tx: obTx }));

        // log 数据源事务传入主库仓储同样必须 fail-closed 拒绝（含空输入早退路径）
        const expectRejectsLogTx = async (
          fn: (logTx: Parameters<Parameters<typeof runInTransaction>[0]>[0]) => Promise<unknown>
        ) => {
          await expect(
            runInTransaction(fn, { dialect: 'mongo', datasource: 'log' })
          ).rejects.toThrow(/datasource mismatch/i);
        };
        await expectRejectsLogTx((logTx) => repo.listByScope({ scope: systemScope, tx: logTx }));
        await expectRejectsLogTx((logTx) => repo.createMany({ items: [], tx: logTx }));
        await expectRejectsLogTx((logTx) => repo.softDeleteByIds({ modelIds: [], tx: logTx }));
        await expectRejectsLogTx((logTx) =>
          repo.bulkSyncSystemModels({ operations: [], tx: logTx })
        );

        // 混合模式 { dialect: 'mongo' } 回滚完整生效且不触达 OceanBase runner
        const obCallsBeforeRollback = getOceanBaseTxCalls();
        await expect(
          runInTransaction(
            async (mongoTx) => {
              await repo.softDeleteByIds({ modelIds: [created._id], tx: mongoTx });
              throw new Error('abort hybrid aiModel tx');
            },
            { dialect: 'mongo' }
          )
        ).rejects.toThrow('abort hybrid aiModel tx');
        expect(
          await repo.findByIdInScope({ modelId: created._id, scope: systemScope })
        ).not.toBeNull();
        expect(getOceanBaseTxCalls()).toBe(obCallsBeforeRollback);
      }
    });
  });
});
