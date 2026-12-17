import { Schema, Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbRecordCorruptedError } from '@fastgpt/dal/db/errors';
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
import { AIModelCatalogRepoToken } from '@fastgpt/dal/db/repos/aiModelCatalog/repo';
import {
  AIModelCatalogDomainReadSchema,
  AIModelCatalogScopeSchema
} from '@fastgpt/dal/db/repos/aiModelCatalog/repo.type';
import {
  AI_MODEL_CATALOG_COLLECTION_NAME,
  aiModelCatalogMongoCollection
} from '../../../../db/repos/aiModelCatalog/mongo/schema';

describe('AIModelCatalogRepository Phase 1A purity, schema & OceanBase guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('preserves physical collection options, partial unique indexes, and normalization schemas', () => {
    expect(aiModelCatalogMongoCollection.name).toBe('ai_default_models');
    expect(aiModelCatalogMongoCollection.datasource).toBe('main');
    expect(aiModelCatalogMongoCollection.schema.get('versionKey')).toBe('__v');
    expect(aiModelCatalogMongoCollection.indexes).toMatchObject([
      {
        key: { scope: 1 },
        options: {
          unique: true,
          partialFilterExpression: { scope: ModelScopeEnum.system }
        }
      },
      {
        key: { scope: 1, teamId: 1 },
        options: {
          unique: true,
          partialFilterExpression: { scope: ModelScopeEnum.team, teamId: { $exists: true } }
        }
      },
      {
        key: { scope: 1, teamId: 1, _id: 1 },
        options: {
          name: 'fg_ai_model_catalog_pending_scan',
          partialFilterExpression: { pendingIssueScans: { $exists: true } }
        }
      }
    ]);
    for (const idx of aiModelCatalogMongoCollection.indexes.slice(0, 2)) {
      expect(idx.options?.name).toBeUndefined();
    }

    const oid = new Types.ObjectId();
    const teamOid = new Types.ObjectId();
    expect(
      AIModelCatalogDomainReadSchema.parse({
        _id: oid,
        scope: ModelScopeEnum.system,
        teamId: null,
        defaultModelIds: null,
        catalogRevision: undefined
      })
    ).toEqual({
      _id: oid.toHexString(),
      scope: ModelScopeEnum.system,
      teamId: undefined,
      defaultModelIds: {},
      catalogRevision: 0
    });
    expect(
      AIModelCatalogDomainReadSchema.parse({
        _id: oid,
        scope: ModelScopeEnum.team,
        teamId: teamOid,
        defaultModelIds: { llm: createEntityId() },
        catalogRevision: 4
      })
    ).toMatchObject({
      _id: oid.toHexString(),
      scope: ModelScopeEnum.team,
      teamId: teamOid.toHexString(),
      catalogRevision: 4
    });

    expect(() =>
      AIModelCatalogDomainReadSchema.parse({
        _id: oid,
        scope: 'invalid-scope'
      })
    ).toThrow();
    expect(() =>
      AIModelCatalogDomainReadSchema.parse({
        _id: oid,
        scope: ModelScopeEnum.system,
        catalogRevision: -1
      })
    ).toThrow();
    expect(() =>
      AIModelCatalogDomainReadSchema.parse({
        _id: oid,
        scope: ModelScopeEnum.system,
        catalogRevision: 1.5
      })
    ).toThrow();

    // Scope 校验：团队目录强制携带合法 24-hex teamId，并统一规整为小写
    const upperTeamId = teamOid.toHexString().toUpperCase();
    expect(
      AIModelCatalogScopeSchema.parse({ scope: ModelScopeEnum.team, teamId: upperTeamId })
    ).toEqual({
      scope: ModelScopeEnum.team,
      teamId: teamOid.toHexString()
    });
    expect(
      AIModelCatalogScopeSchema.safeParse({ scope: ModelScopeEnum.team, teamId: 'bad-id' }).success
    ).toBe(false);
    expect(AIModelCatalogScopeSchema.safeParse({ scope: ModelScopeEnum.team }).success).toBe(false);
  });

  it('fails closed in pure OceanBase mode without fallbackMongo across all repo operations', async () => {
    const repo = injectRepo(AIModelCatalogRepoToken);
    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () => repo.incrementRevision({ scope: { scope: ModelScopeEnum.system } }),
        () => repo.readRevision({ scope: { scope: ModelScopeEnum.system } }),
        () => repo.findByScope({ scope: { scope: ModelScopeEnum.system } }),
        () => repo.findSystemDefaultModelIds(),
        () => repo.upsertSystemDefaultModelIds({ defaultModelIds: {} })
      ],
      expectedMessagePattern:
        /OceanBase AIModelCatalogRepository is not yet implemented|does not support dialect "oceanbase"|requires MongoDB runtime/i
    });
  });

  it('registers only mongo backend in Phase 1A even when FASTGPT_TEST_REQUIRED_OCEANBASE=1', () => {
    const backends = createContractBackends({
      mongoCollections: [aiModelCatalogMongoCollection],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo']);
  });
});

describe('AIModelCatalogRepository live contract (Phase 1A MongoDB)', () => {
  // Phase 1A 显式省略 oceanBaseTables / oceanBaseDdls，避免 CI 开启 SeekDB 强门禁时误报。
  const backends = createContractBackends({
    mongoCollections: [aiModelCatalogMongoCollection]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(AIModelCatalogRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('only acknowledges completed revisions and removes the last pending field', async () => {
        const scope = { scope: ModelScopeEnum.system } as const;
        await ctx.insertRawRow({
          table: AI_MODEL_CATALOG_COLLECTION_NAME,
          row: {
            _id: new Types.ObjectId(),
            ...scope,
            pendingIssueScans: [
              { revision: 1, changes: [] },
              { revision: 3, dueAt: 100, changes: [] },
              { revision: 4, dueAt: 200, changes: [] }
            ]
          }
        });
        await repo.acknowledgeIssueScans({ scope, revisions: [3] });
        expect(await repo.listPendingIssueScans(scope)).toEqual([
          { revision: 1, changes: [] },
          { revision: 4, dueAt: 200, changes: [] }
        ]);
        await repo.acknowledgeIssueScans({ scope, revisions: [1, 4] });
        expect(await repo.listPendingIssueScans(scope)).toEqual([]);
        expect(await Array.fromAsync(repo.iterateScopesWithPendingIssueScans())).toEqual([]);
      });

      it('isolates system and team revisions, initializes defaults, and handles legacy missing fields', async () => {
        const teamA = createEntityId();
        const teamB = createEntityId();

        expect(await repo.readRevision({ scope: { scope: ModelScopeEnum.system } })).toBe(0);
        expect(
          await repo.readRevision({ scope: { scope: ModelScopeEnum.team, teamId: teamA } })
        ).toBe(0);
        expect(await repo.findByScope({ scope: { scope: ModelScopeEnum.system } })).toBeNull();
        expect(await repo.findSystemDefaultModelIds()).toEqual({});

        // 历史缺失 catalogRevision 的目录文档应安全按 0 读取并正常累加至 1
        await ctx.insertRawRow({
          table: AI_MODEL_CATALOG_COLLECTION_NAME,
          row: {
            _id: new Types.ObjectId(),
            scope: ModelScopeEnum.team,
            teamId: new Types.ObjectId(teamB),
            defaultModelIds: {}
          }
        });
        expect(
          await repo.readRevision({ scope: { scope: ModelScopeEnum.team, teamId: teamB } })
        ).toBe(0);

        await repo.incrementRevision({ scope: { scope: ModelScopeEnum.system } });
        await repo.incrementRevision({ scope: { scope: ModelScopeEnum.system } });
        await repo.incrementRevision({ scope: { scope: ModelScopeEnum.team, teamId: teamA } });
        await repo.incrementRevision({ scope: { scope: ModelScopeEnum.team, teamId: teamB } });

        expect(await repo.readRevision({ scope: { scope: ModelScopeEnum.system } })).toBe(2);
        expect(
          await repo.readRevision({ scope: { scope: ModelScopeEnum.team, teamId: teamA } })
        ).toBe(1);
        expect(
          await repo.readRevision({ scope: { scope: ModelScopeEnum.team, teamId: teamB } })
        ).toBe(1);

        const sysDoc = await repo.findByScope({ scope: { scope: ModelScopeEnum.system } });
        expect(sysDoc).toMatchObject({
          scope: ModelScopeEnum.system,
          defaultModelIds: {},
          catalogRevision: 2
        });
        expect(sysDoc?.teamId).toBeUndefined();

        const teamADoc = await repo.findByScope({
          scope: { scope: ModelScopeEnum.team, teamId: teamA }
        });
        expect(teamADoc).toMatchObject({
          scope: ModelScopeEnum.team,
          teamId: teamA,
          defaultModelIds: {},
          catalogRevision: 1
        });
      });

      it('upserts and clears system defaultModelIds without mutating catalogRevision or writing nulls', async () => {
        const llmId = createEntityId();
        const embeddingId = createEntityId();

        await repo.incrementRevision({ scope: { scope: ModelScopeEnum.system } });
        await repo.upsertSystemDefaultModelIds({
          defaultModelIds: {
            llm: llmId,
            embedding: embeddingId,
            tts: undefined
          }
        });

        expect(await repo.findSystemDefaultModelIds({ useReadReplica: true })).toEqual({
          llm: llmId,
          embedding: embeddingId
        });
        // upsertSystemDefaultModelIds 不应自行递增 catalogRevision
        expect(await repo.readRevision({ scope: { scope: ModelScopeEnum.system } })).toBe(1);

        const fullDoc = await repo.findByScope({ scope: { scope: ModelScopeEnum.system } });
        expect(fullDoc?.defaultModelIds).toEqual({
          llm: llmId,
          embedding: embeddingId
        });
        expect(Object.prototype.hasOwnProperty.call(fullDoc?.defaultModelIds ?? {}, 'tts')).toBe(
          false
        );

        await repo.upsertSystemDefaultModelIds({ defaultModelIds: {} });
        expect(await repo.findSystemDefaultModelIds()).toEqual({});
        expect(await repo.readRevision({ scope: { scope: ModelScopeEnum.system } })).toBe(1);
      });

      it('normalizes legacy BSON null slots in defaultModelIds on read while keeping upsert validation strict', async () => {
        const llmId = createEntityId();
        await ctx.insertRawRow({
          table: AI_MODEL_CATALOG_COLLECTION_NAME,
          row: {
            _id: new Types.ObjectId(),
            scope: ModelScopeEnum.system,
            defaultModelIds: {
              llm: llmId,
              embedding: null,
              tts: null,
              stt: null,
              rerank: null,
              datasetTextLLM: null,
              datasetImageLLM: null,
              chatTitleLLM: null
            },
            catalogRevision: 4
          }
        });

        const loaded = await repo.findByScope({ scope: { scope: ModelScopeEnum.system } });
        expect(loaded?.defaultModelIds).toEqual({ llm: llmId });
        expect(
          Object.prototype.hasOwnProperty.call(loaded?.defaultModelIds ?? {}, 'embedding')
        ).toBe(false);
        const defaultIds = await repo.findSystemDefaultModelIds();
        expect(defaultIds).toEqual({ llm: llmId });
        expect(Object.prototype.hasOwnProperty.call(defaultIds, 'embedding')).toBe(false);

        await expect(
          Reflect.apply(repo.upsertSystemDefaultModelIds, repo, [
            { defaultModelIds: { embedding: null } }
          ])
        ).rejects.toMatchObject({
          name: 'ZodError',
          issues: expect.arrayContaining([
            expect.objectContaining({ code: 'invalid_type', path: ['embedding'] })
          ])
        });
      });

      it('isolates narrow projection reads from unrelated corrupted fields while failing fast on corrupted projected fields', async () => {
        const teamCorruptDefaults = createEntityId();
        await ctx.insertRawRow({
          table: AI_MODEL_CATALOG_COLLECTION_NAME,
          row: {
            _id: new Types.ObjectId(),
            scope: ModelScopeEnum.team,
            teamId: new Types.ObjectId(teamCorruptDefaults),
            defaultModelIds: { llm: 12345 },
            catalogRevision: 7
          }
        });

        // 完整读 findByScope 必须 Fail-Fast 抛 DbRecordCorruptedError
        await expect(
          repo.findByScope({
            scope: { scope: ModelScopeEnum.team, teamId: teamCorruptDefaults }
          })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);
        // 窄投影 readRevision 仅读取 catalogRevision，不受损坏 defaultModelIds 阻断
        expect(
          await repo.readRevision({
            scope: { scope: ModelScopeEnum.team, teamId: teamCorruptDefaults }
          })
        ).toBe(7);

        // 系统文档 catalogRevision 损坏时：readRevision 抛 DbRecordCorruptedError，但 findSystemDefaultModelIds 窄投影不受阻断
        const validLlmId = createEntityId();
        await ctx.insertRawRow({
          table: AI_MODEL_CATALOG_COLLECTION_NAME,
          row: {
            _id: new Types.ObjectId(),
            scope: ModelScopeEnum.system,
            defaultModelIds: { llm: validLlmId },
            catalogRevision: -3
          }
        });
        await expect(
          repo.readRevision({ scope: { scope: ModelScopeEnum.system } })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);
        expect(await repo.findSystemDefaultModelIds()).toEqual({ llm: validLlmId });
      });

      it('commits, rolls back, and converges concurrent revision increments under snapshot/majority transactions', async () => {
        const teamId = createEntityId();
        const llmId = createEntityId();
        const hooks: string[] = [];

        // 并发首次初始化系统目录修订号（无事务态内置冲突重试收敛）
        await Promise.all([
          repo.incrementRevision({ scope: { scope: ModelScopeEnum.system } }),
          repo.incrementRevision({ scope: { scope: ModelScopeEnum.system } })
        ]);
        expect(await repo.readRevision({ scope: { scope: ModelScopeEnum.system } })).toBe(2);

        // 并发快照事务首次初始化团队目录修订号（冲突时由 runInTransaction 重试收敛）
        await Promise.all([
          runInTransaction(
            async (tx) => {
              await repo.incrementRevision({
                scope: { scope: ModelScopeEnum.team, teamId },
                tx
              });
            },
            {
              repos: [AIModelCatalogRepoToken],
              readConsistency: 'snapshot',
              writeDurability: 'majority'
            }
          ),
          runInTransaction(
            async (tx) => {
              await repo.incrementRevision({
                scope: { scope: ModelScopeEnum.team, teamId },
                tx
              });
            },
            {
              repos: [AIModelCatalogRepoToken],
              readConsistency: 'snapshot',
              writeDurability: 'majority'
            }
          )
        ]);
        expect(await repo.readRevision({ scope: { scope: ModelScopeEnum.team, teamId } })).toBe(2);

        // 事务内写后读与 afterCommit
        await runInTransaction(
          async (tx) => {
            await repo.upsertSystemDefaultModelIds({ defaultModelIds: { llm: llmId }, tx });
            await repo.incrementRevision({ scope: { scope: ModelScopeEnum.system }, tx });
            expect(await repo.readRevision({ scope: { scope: ModelScopeEnum.system }, tx })).toBe(
              3
            );
            expect(await repo.findSystemDefaultModelIds({ tx })).toEqual({ llm: llmId });
            tx.afterCommit(() => {
              hooks.push('committed');
            });
          },
          {
            repos: [AIModelCatalogRepoToken],
            readConsistency: 'snapshot',
            writeDurability: 'majority'
          }
        );
        expect(hooks).toEqual(['committed']);
        expect(await repo.readRevision({ scope: { scope: ModelScopeEnum.system } })).toBe(3);

        // 事务异常中止应完整回滚默认槽位与修订号，且不触发 afterCommit
        const abortedHook = vi.fn();
        await expect(
          runInTransaction(
            async (tx) => {
              await repo.upsertSystemDefaultModelIds({ defaultModelIds: {}, tx });
              await repo.incrementRevision({ scope: { scope: ModelScopeEnum.system }, tx });
              tx.afterCommit(abortedHook);
              throw new Error('abort catalog tx');
            },
            {
              repos: [AIModelCatalogRepoToken],
              readConsistency: 'snapshot',
              writeDurability: 'majority'
            }
          )
        ).rejects.toThrow('abort catalog tx');

        expect(abortedHook).not.toHaveBeenCalled();
        expect(await repo.readRevision({ scope: { scope: ModelScopeEnum.system } })).toBe(3);
        expect(await repo.findSystemDefaultModelIds()).toEqual({ llm: llmId });
      });
    });
  }
});

describe('AIModelCatalogRepository linearizable barrier, legacy index upgrade, explain plans, nativeTx & hybrid mode', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('enforces linearizable primary read outside tx, omits per-command readConcern inside tx, preserves legacy indexes in place, and hits IXSCAN', async () => {
    const harness = await createMongoTestHarness({ collections: [] });

    try {
      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) return;

      // 1. 复现 $MERGE_BASE 两参 model()（禁止第 3 参），确认物理集合名与索引完全一致
      const legacySchema = new Schema({
        scope: { type: String, enum: Object.values(ModelScopeEnum), required: true },
        teamId: { type: Schema.Types.ObjectId, ref: 'teams' },
        defaultModelIds: { type: Schema.Types.Mixed, required: true, default: () => ({}) },
        catalogRevision: { type: Number, required: true, default: 0 }
      });
      const legacyConnection = harness.client.connection.useDb(harness.client.connection.name, {
        noListener: true
      });
      const legacyModel = legacyConnection.model('ai_default_models', legacySchema);
      expect(legacyModel.collection.name).toBe(aiModelCatalogMongoCollection.name);

      const { report } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: aiModelCatalogMongoCollection,
        legacyIndexes: [
          {
            key: { scope: 1 },
            options: { unique: true, partialFilterExpression: { scope: ModelScopeEnum.system } }
          },
          {
            key: { scope: 1, teamId: 1 },
            options: {
              unique: true,
              partialFilterExpression: { scope: ModelScopeEnum.team, teamId: { $exists: true } }
            }
          }
        ],
        expectedCreatedIndexNames: ['fg_ai_model_catalog_pending_scan']
      });
      expect(report.created.map(({ indexName }) => indexName)).toEqual([
        'fg_ai_model_catalog_pending_scan'
      ]);
      expect(report.errors).toEqual([]);
      expect(report.optionDriftWarnings).toEqual([]);
      expect(report.skippedExisting.map((item) => item.matchedLiveName).sort()).toEqual([
        'scope_1',
        'scope_1_teamId_1'
      ]);

      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [aiModelCatalogMongoCollection]
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);

      // 2. 写入样本数据并校验 readRevision 线性化主库读选项（非事务携带 linearizable+10s，事务内不叠加）
      const repo = injectRepo(AIModelCatalogRepoToken);
      const teamId = createEntityId();
      await repo.incrementRevision({ scope: { scope: ModelScopeEnum.system } });
      await repo.incrementRevision({ scope: { scope: ModelScopeEnum.team, teamId } });

      const model = harness.getModel(aiModelCatalogMongoCollection);
      const findOneSpy = vi.spyOn(model.collection, 'findOne');
      try {
        expect(await repo.readRevision({ scope: { scope: ModelScopeEnum.system } })).toBe(1);
        const nonTxOptions = findOneSpy.mock.calls[0]?.[1];
        const nonTxPref =
          typeof nonTxOptions?.readPreference === 'string'
            ? nonTxOptions.readPreference
            : nonTxOptions?.readPreference?.mode;
        expect(nonTxPref).toBe('primary');
        expect(nonTxOptions?.readConcern).toEqual({ level: 'linearizable' });
        expect(nonTxOptions?.maxTimeMS).toBe(10_000);

        findOneSpy.mockClear();
        await runInTransaction(
          async (tx) => {
            expect(await repo.readRevision({ scope: { scope: ModelScopeEnum.system }, tx })).toBe(
              1
            );
          },
          { repos: [AIModelCatalogRepoToken] }
        );
        const inTxOptions = findOneSpy.mock.calls[0]?.[1];
        expect(inTxOptions?.session).toBeDefined();
        expect(inTxOptions?.readConcern).toBeUndefined();
        expect(inTxOptions?.maxTimeMS).toBeUndefined();
      } finally {
        findOneSpy.mockRestore();
      }

      // 3. Explain 校验真实仓储查询全部命中部分唯一索引，无 COLLSCAN
      const { explain: systemRevPlan } = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.readRevision({ scope: { scope: ModelScopeEnum.system } })
      });
      expect(systemRevPlan.hasCollscan).toBe(false);
      expect(systemRevPlan.usesIndex('scope_1')).toBe(true);

      const { explain: teamScopePlan } = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.findByScope({ scope: { scope: ModelScopeEnum.team, teamId } })
      });
      expect(teamScopePlan.hasCollscan).toBe(false);
      expect(teamScopePlan.usesIndex('scope_1_teamId_1')).toBe(true);

      const { explain: defaultsPlan } = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.findSystemDefaultModelIds()
      });
      expect(defaultsPlan.hasCollscan).toBe(false);
      expect(defaultsPlan.usesIndex('scope_1')).toBe(true);

      // 4. NativeTx 桥接校验：拒绝已释放 session，真实 ClientSession 正常提交与回滚
      const nativeSession = await harness.client.startSession();
      try {
        const { session: disposedTx, dispose } = createManagedDbSession({
          dialect: 'mongo',
          datasource: 'main',
          nativeTx: nativeSession
        });
        dispose('aborted');
        await expect(
          repo.incrementRevision({ scope: { scope: ModelScopeEnum.system }, tx: disposedTx })
        ).rejects.toThrow();

        await nativeSession.withTransaction(async () => {
          const { session: bridgedTx } = createManagedDbSession({
            dialect: 'mongo',
            datasource: 'main',
            nativeTx: nativeSession
          });
          await repo.incrementRevision({ scope: { scope: ModelScopeEnum.system }, tx: bridgedTx });
        });
        expect(await repo.readRevision({ scope: { scope: ModelScopeEnum.system } })).toBe(2);
      } finally {
        await nativeSession.endSession();
      }
    } finally {
      await harness.close();
    }
  });

  it('routes to fallbackMongo in OceanBase hybrid mode and rejects OceanBase or log-datasource transactions', async () => {
    await runPhase1AHybridVerification({
      collections: [aiModelCatalogMongoCollection],
      verify: async ({ getOceanBaseTxCalls, assertRejectsOceanBaseTx }) => {
        const repo = injectRepo(AIModelCatalogRepoToken);
        const systemScope = { scope: ModelScopeEnum.system } as const;
        const llmId = createEntityId();

        await runInTransaction(
          async (mongoTx) => {
            await repo.upsertSystemDefaultModelIds({
              defaultModelIds: { llm: llmId },
              tx: mongoTx
            });
            await repo.incrementRevision({ scope: systemScope, tx: mongoTx });
          },
          { dialect: 'mongo' }
        );

        expect(getOceanBaseTxCalls()).toBe(0);
        expect(await repo.readRevision({ scope: systemScope })).toBe(1);
        expect(await repo.findSystemDefaultModelIds()).toEqual({ llm: llmId });

        // 混合模式下默认事务为 oceanbase 方言：全部 5 个方法必须 fail-closed 拒绝
        await assertRejectsOceanBaseTx((obTx) =>
          repo.incrementRevision({ scope: systemScope, tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.readRevision({ scope: systemScope, tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.findByScope({ scope: systemScope, tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) => repo.findSystemDefaultModelIds({ tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) =>
          repo.upsertSystemDefaultModelIds({ defaultModelIds: {}, tx: obTx })
        );

        // log 数据源事务传入主库仓储同样必须 fail-closed 拒绝
        const expectRejectsLogTx = async (
          fn: (logTx: Parameters<Parameters<typeof runInTransaction>[0]>[0]) => Promise<unknown>
        ) => {
          await expect(
            runInTransaction(fn, { dialect: 'mongo', datasource: 'log' })
          ).rejects.toThrow(/datasource mismatch/i);
        };
        await expectRejectsLogTx((logTx) =>
          repo.incrementRevision({ scope: systemScope, tx: logTx })
        );
        await expectRejectsLogTx((logTx) => repo.readRevision({ scope: systemScope, tx: logTx }));
        await expectRejectsLogTx((logTx) => repo.findByScope({ scope: systemScope, tx: logTx }));
        await expectRejectsLogTx((logTx) => repo.findSystemDefaultModelIds({ tx: logTx }));
        await expectRejectsLogTx((logTx) =>
          repo.upsertSystemDefaultModelIds({ defaultModelIds: {}, tx: logTx })
        );

        // 混合模式 { dialect: 'mongo' } 回滚生效且不触发 OceanBase runner
        const obCallsBeforeRollback = getOceanBaseTxCalls();
        await expect(
          runInTransaction(
            async (mongoTx) => {
              await repo.incrementRevision({ scope: systemScope, tx: mongoTx });
              throw new Error('abort hybrid catalog tx');
            },
            { dialect: 'mongo' }
          )
        ).rejects.toThrow('abort hybrid catalog tx');
        expect(await repo.readRevision({ scope: systemScope })).toBe(1);
        expect(getOceanBaseTxCalls()).toBe(obCallsBeforeRollback);
      }
    });
  });
});
