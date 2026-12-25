import { sql, type CompiledQuery, type Kysely } from 'kysely';
import { Schema, Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbTransactionConflictError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  createOceanBaseExplainCapture,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { AIModelCatalogRepoToken } from '@fastgpt/dal/db/repos/aiModelCatalog/repo';
import {
  AIModelCatalogDomainReadSchema,
  AIModelCatalogScopeSchema
} from '@fastgpt/dal/db/repos/aiModelCatalog/repo.type';
import {
  AI_MODEL_CATALOG_COLLECTION_NAME,
  aiModelCatalogMongoCollection,
  type AIModelCatalogMongoDoc
} from '../../../../db/repos/aiModelCatalog/mongo/schema';
import {
  AIModelCatalogPendingScanTableName,
  AIModelCatalogTableName,
  AI_MODEL_CATALOG_OCEANBASE_DDL,
  AI_MODEL_CATALOG_PENDING_SCAN_OCEANBASE_DDL,
  type AIModelCatalogDatabase
} from '../../../../db/repos/aiModelCatalog/oceanbase/table';
import { getOceanBaseExecutor } from '../../../../db/oceanbase/base';

describe('AIModelCatalogRepository purity, schema & OceanBase L0 contracts', () => {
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
      },
      {
        key: { scope: 1, teamId: 1, _id: 1 },
        options: {
          name: 'fg_ai_model_catalog_pending_cleanup',
          partialFilterExpression: { pendingChannelCleanups: { $exists: true } }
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

  it('short-circuits empty inputs, uses FOR UPDATE inside tx, and rejects foreign tx under oceanbase dialect', async () => {
    const executedSql: string[] = [];
    const { db } = createMockOceanBaseKysely((compiled) => {
      executedSql.push(compiled.sql);
      if (/for update/i.test(compiled.sql)) {
        return { rows: [{ _id: createEntityId(), catalog_revision: 4 }] };
      }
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
    const activeObTx = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'main',
      nativeTx: {}
    });
    const logObTx = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'log',
      nativeTx: {}
    });

    try {
      const repo = injectRepo(AIModelCatalogRepoToken);
      const systemScope = { scope: ModelScopeEnum.system } as const;

      await repo.acknowledgeIssueScans({ scope: systemScope, revisions: [] });
      expect(executedSql).toHaveLength(0);

      expect(await repo.incrementRevision({ scope: systemScope, tx: activeObTx.session })).toBe(5);
      expect(executedSql.some((s) => /for update/i.test(s))).toBe(true);

      await expect(
        repo.incrementRevision({ scope: systemScope, tx: foreignMongoTx.session })
      ).rejects.toThrow(DbConfigurationError);
      await expect(repo.readRevision({ scope: systemScope, tx: logObTx.session })).rejects.toThrow(
        DbConfigurationError
      );
      await expect(
        repo.findByScope({ scope: systemScope, tx: foreignMongoTx.session })
      ).rejects.toThrow(DbConfigurationError);
      await expect(repo.findSystemDefaultModelIds({ tx: logObTx.session })).rejects.toThrow(
        DbConfigurationError
      );
      await expect(
        repo.upsertSystemDefaultModelIds({ defaultModelIds: {}, tx: foreignMongoTx.session })
      ).rejects.toThrow(DbConfigurationError);
    } finally {
      foreignMongoTx.dispose();
      activeObTx.dispose();
      logObTx.dispose();
    }
  });

  it('chunks acknowledgeIssueScans DELETE batches and only acknowledges requested revisions', async () => {
    const catalogId = createEntityId();
    const lockQueries: CompiledQuery[] = [];
    const deleteQueries: CompiledQuery[] = [];
    const { db } = createMockOceanBaseKysely((compiled) => {
      const normalized = compiled.sql.trimStart().toLowerCase();
      if (normalized.includes('for update')) {
        lockQueries.push(compiled);
        return { rows: [{ _id: catalogId }] };
      }
      if (normalized.startsWith('delete')) {
        deleteQueries.push(compiled);
        return { rows: [], numAffectedRows: 0n };
      }
      return { rows: [] };
    });
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: ({ nativeTx }) => (nativeTx as typeof db | undefined) ?? db,
      transactionRunner: async ({ execute }) => execute(db)
    });
    try {
      const repo = injectRepo(AIModelCatalogRepoToken);
      const requested = Array.from({ length: 5001 }, (_, i) => i + 1);
      await repo.acknowledgeIssueScans({
        scope: { scope: ModelScopeEnum.system },
        revisions: [...requested.slice(0, 500), ...requested, 6000]
      });

      // 5,001 个修订号曾生成单条 5,002 参数 DELETE 并长期持目录行锁；现按 400 分批，单批仅锁一次目录行。
      expect(lockQueries).toHaveLength(13);
      expect(deleteQueries).toHaveLength(13);
      const revisionChunks = deleteQueries.map((query) =>
        query.parameters.filter((value): value is number => typeof value === 'number')
      );
      expect(revisionChunks.map((chunk) => chunk.length)).toEqual([
        ...Array.from({ length: 12 }, () => 400),
        202
      ]);
      expect(revisionChunks.flat()).toEqual([...requested, 6000]);
      for (const query of deleteQueries) {
        expect(query.sql).toMatch(/`revision`\s+in\s*\(/i);
        expect(query.parameters.length).toBeLessThanOrEqual(401);
        expect(query.parameters.filter((value) => value === catalogId)).toHaveLength(1);
      }
      expect(deleteQueries.some((query) => query.parameters.includes(5002))).toBe(false);
    } finally {
      await closeDbRuntime();
    }
  });
});

describe('AIModelCatalogRepository live contract (dual-engine MongoDB & OceanBase)', () => {
  const backends = createContractBackends({
    mongoCollections: [aiModelCatalogMongoCollection],
    oceanBaseTables: [AIModelCatalogTableName, AIModelCatalogPendingScanTableName],
    oceanBaseDdls: [AI_MODEL_CATALOG_OCEANBASE_DDL, AI_MODEL_CATALOG_PENDING_SCAN_OCEANBASE_DDL]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(AIModelCatalogRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      }, 90_000);

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('appends, iterates, and acknowledges pendingIssueScans cleanly', async () => {
        const scope = { scope: ModelScopeEnum.system } as const;
        const pendingScans = [
          { revision: 1, changes: [] },
          { revision: 3, dueAt: 100, changes: [] },
          { revision: 4, dueAt: 200, changes: [] }
        ];
        const seededCatalogId = createEntityId();
        if (ctx.dialect === 'mongo') {
          await ctx.insertRawRow({
            table: AI_MODEL_CATALOG_COLLECTION_NAME,
            row: {
              _id: new Types.ObjectId(),
              ...scope,
              pendingIssueScans: pendingScans
            }
          });
        } else {
          await ctx.insertRawRow({
            table: AIModelCatalogTableName,
            row: {
              _id: seededCatalogId,
              ...scope,
              default_model_ids: JSON.stringify({}),
              catalog_revision: 0
            }
          });
          for (const pending of pendingScans) {
            await ctx.insertRawRow({
              table: AIModelCatalogPendingScanTableName,
              row: {
                catalog_id: seededCatalogId,
                revision: pending.revision,
                changes: JSON.stringify(pending.changes),
                created_at_ms: 'createdAt' in pending ? pending.createdAt : null,
                due_at_ms: 'dueAt' in pending ? pending.dueAt : null
              }
            });
          }
        }
        expect(await Array.fromAsync(repo.iterateScopesWithPendingIssueScans())).toEqual([scope]);

        await repo.acknowledgeIssueScans({ scope, revisions: [3] });
        expect(await repo.listPendingIssueScans(scope)).toEqual([
          { revision: 1, changes: [] },
          { revision: 4, dueAt: 200, changes: [] }
        ]);
        await repo.acknowledgeIssueScans({ scope, revisions: [1, 4] });
        expect(await repo.listPendingIssueScans(scope)).toEqual([]);
        expect(await Array.fromAsync(repo.iterateScopesWithPendingIssueScans())).toEqual([]);

        const teamId = createEntityId();
        const teamScope = { scope: ModelScopeEnum.team, teamId } as const;
        await runInTransaction(
          async (tx) => {
            await repo.incrementRevision({ scope: teamScope, tx });
            await repo.appendPendingIssueScan({
              scope: teamScope,
              batch: { revision: 1, dueAt: 500, changes: [] },
              tx
            });
          },
          { repos: [AIModelCatalogRepoToken] }
        );
        expect(await repo.listPendingIssueScans(teamScope)).toEqual([
          { revision: 1, dueAt: 500, changes: [] }
        ]);
        expect(await Array.fromAsync(repo.iterateScopesWithPendingIssueScans())).toEqual([
          teamScope
        ]);
      });

      if (backend.dialect === 'mongo') {
        it('appends, deduplicates, converges concurrently, iterates, and acknowledges pendingChannelCleanups cleanly', async () => {
          const systemScope = { scope: ModelScopeEnum.system } as const;
          const teamId = createEntityId();
          const teamScope = { scope: ModelScopeEnum.team, teamId } as const;
          const otherTeamId = createEntityId();
          const otherTeamScope = { scope: ModelScopeEnum.team, teamId: otherTeamId } as const;
          const groupA = `fastgpt:tmb:${createEntityId()}`;
          const groupB = `fastgpt:tmb:${createEntityId()}`;
          const groupDollar = '$literal-group-id';
          const otherGroup = `fastgpt:tmb:${createEntityId()}`;
          const t1 = 1_700_000_001_000;
          const t2 = 1_700_000_002_000;
          const t3 = 1_700_000_003_000;

          // 1. 首行 txOpts 校验：即使传入空 entries，外方言事务仍须 fail-closed 拒绝
          const foreignObTx = createManagedDbSession({
            dialect: 'oceanbase',
            datasource: 'main',
            nativeTx: {}
          });
          try {
            await expect(
              repo.appendPendingChannelCleanups!({
                scope: teamScope,
                entries: [],
                tx: foreignObTx.session
              })
            ).rejects.toThrow(DbConfigurationError);
            await expect(
              repo.acknowledgeChannelCleanups!({
                scope: teamScope,
                entries: [],
                tx: foreignObTx.session
              })
            ).rejects.toThrow(DbConfigurationError);
          } finally {
            foreignObTx.dispose();
          }

          // 1b. 非法 teamId 与非法条目校验：全部写/读方法均应按契约抛 ZodError
          const invalidTeamScope = { scope: ModelScopeEnum.team, teamId: 'bad-team-id' } as const;
          await expect(
            repo.appendPendingChannelCleanups!({
              scope: invalidTeamScope,
              entries: [{ groupId: groupA, createdAt: t1 }]
            })
          ).rejects.toMatchObject({
            name: 'ZodError',
            issues: expect.arrayContaining([expect.objectContaining({ path: ['teamId'] })])
          });
          await expect(
            repo.appendPendingChannelCleanups!({
              scope: teamScope,
              entries: [{ groupId: '   ', createdAt: t1 }]
            })
          ).rejects.toMatchObject({ name: 'ZodError' });
          await expect(
            repo.appendPendingChannelCleanups!({
              scope: teamScope,
              entries: [{ groupId: groupA, createdAt: 0 }]
            })
          ).rejects.toMatchObject({ name: 'ZodError' });
          await expect(repo.listPendingChannelCleanups!(invalidTeamScope)).rejects.toMatchObject({
            name: 'ZodError',
            issues: expect.arrayContaining([expect.objectContaining({ path: ['teamId'] })])
          });
          await expect(
            repo.getPendingChannelCleanup!({ scope: invalidTeamScope, groupId: groupA })
          ).rejects.toMatchObject({
            name: 'ZodError',
            issues: expect.arrayContaining([expect.objectContaining({ path: ['teamId'] })])
          });
          await expect(
            repo.acknowledgeChannelCleanups!({
              scope: invalidTeamScope,
              entries: [{ groupId: groupA, maxCreatedAt: t1 }]
            })
          ).rejects.toMatchObject({
            name: 'ZodError',
            issues: expect.arrayContaining([expect.objectContaining({ path: ['teamId'] })])
          });

          // 2. 空数组应早退且不创建目录文档
          await repo.appendPendingChannelCleanups!({ scope: teamScope, entries: [] });
          expect(await repo.findByScope({ scope: teamScope })).toBeNull();
          expect(await repo.listPendingChannelCleanups!(teamScope)).toEqual([]);

          // 3. 非事务并发首次 upsert 应自动收敛、同 groupId 去重并保留最大 createdAt（单调不回退）
          await Promise.all([
            repo.appendPendingChannelCleanups!({
              scope: teamScope,
              entries: [
                { groupId: ` ${groupA} `, createdAt: t1 },
                { groupId: groupA, createdAt: t2 },
                { groupId: groupB, createdAt: t1 }
              ]
            }),
            repo.appendPendingChannelCleanups!({
              scope: teamScope,
              entries: [
                { groupId: groupB, createdAt: t2 },
                { groupId: groupDollar, createdAt: t1 }
              ]
            })
          ]);
          // 迟到的旧时间戳写入不能覆盖已推进的 createdAt
          await repo.appendPendingChannelCleanups!({
            scope: teamScope,
            entries: [{ groupId: groupA, createdAt: t1 }]
          });
          const sortEntries = <T extends { groupId: string }>(items: readonly T[]) =>
            [...items].sort((a, b) => a.groupId.localeCompare(b.groupId));
          expect(sortEntries(await repo.listPendingChannelCleanups!(teamScope))).toEqual(
            sortEntries([
              { groupId: groupA, createdAt: t2 },
              { groupId: groupB, createdAt: t2 },
              { groupId: groupDollar, createdAt: t1 }
            ])
          );
          expect(
            await repo.getPendingChannelCleanup!({ scope: teamScope, groupId: ` ${groupA} ` })
          ).toEqual({ groupId: groupA, createdAt: t2 });
          expect(
            await repo.getPendingChannelCleanup!({ scope: teamScope, groupId: groupDollar })
          ).toEqual({ groupId: groupDollar, createdAt: t1 });
          expect(
            await repo.getPendingChannelCleanup!({ scope: teamScope, groupId: otherGroup })
          ).toBeNull();
          expect(
            await repo.getPendingChannelCleanup!({ scope: teamScope, groupId: '   ' })
          ).toBeNull();

          // 4. 事务内并发首次 upsert 应通过冲突重试收敛，且事务回滚不留脏记录
          await Promise.all([
            runInTransaction(
              async (tx) => {
                await repo.appendPendingChannelCleanups!({
                  scope: otherTeamScope,
                  entries: [{ groupId: otherGroup, createdAt: t1 }],
                  tx
                });
              },
              { repos: [AIModelCatalogRepoToken] }
            ),
            runInTransaction(
              async (tx) => {
                await repo.appendPendingChannelCleanups!({
                  scope: otherTeamScope,
                  entries: [{ groupId: otherGroup, createdAt: t2 }],
                  tx
                });
              },
              { repos: [AIModelCatalogRepoToken] }
            )
          ]);
          expect(await repo.listPendingChannelCleanups!(otherTeamScope)).toEqual([
            { groupId: otherGroup, createdAt: t2 }
          ]);

          const rolledBackTeamScope = {
            scope: ModelScopeEnum.team,
            teamId: createEntityId()
          } as const;
          await expect(
            runInTransaction(
              async (tx) => {
                await repo.appendPendingChannelCleanups!({
                  scope: rolledBackTeamScope,
                  entries: [{ groupId: groupA, createdAt: t1 }],
                  tx
                });
                throw new Error('rollback pending cleanup');
              },
              { repos: [AIModelCatalogRepoToken] }
            )
          ).rejects.toThrow('rollback pending cleanup');
          expect(await repo.listPendingChannelCleanups!(rolledBackTeamScope)).toEqual([]);
          expect(await repo.findByScope({ scope: rolledBackTeamScope })).toBeNull();

          await repo.appendPendingChannelCleanups!({
            scope: systemScope,
            entries: [{ groupId: 'fastgpt:system:1', createdAt: t1 }]
          });

          const scopesWithCleanups = await Array.fromAsync(
            repo.iterateScopesWithPendingChannelCleanups!()
          );
          expect(scopesWithCleanups).toEqual(
            expect.arrayContaining([systemScope, teamScope, otherTeamScope])
          );
          expect(scopesWithCleanups).toHaveLength(3);

          // 5. acknowledgeChannelCleanups：支持事务回滚；按 maxCreatedAt 保护二次离职；清空最后一项后 $$REMOVE 释放部分索引
          await expect(
            runInTransaction(
              async (tx) => {
                await repo.acknowledgeChannelCleanups!({
                  scope: teamScope,
                  entries: [{ groupId: groupA, maxCreatedAt: t2 }],
                  tx
                });
                throw new Error('rollback ack cleanup');
              },
              { repos: [AIModelCatalogRepoToken] }
            )
          ).rejects.toThrow('rollback ack cleanup');
          expect(
            await repo.getPendingChannelCleanup!({ scope: teamScope, groupId: groupA })
          ).toEqual({ groupId: groupA, createdAt: t2 });

          // 二次离职推进 createdAt 到 t3 后，旧任务的 maxCreatedAt = t2 绝不能抹掉 t3
          await repo.appendPendingChannelCleanups!({
            scope: teamScope,
            entries: [{ groupId: groupA, createdAt: t3 }]
          });
          await repo.acknowledgeChannelCleanups!({
            scope: teamScope,
            entries: [{ groupId: groupA, maxCreatedAt: t2 }]
          });
          expect(
            await repo.getPendingChannelCleanup!({ scope: teamScope, groupId: groupA })
          ).toEqual({ groupId: groupA, createdAt: t3 });

          await repo.acknowledgeChannelCleanups!({ scope: teamScope, entries: [] });
          await repo.acknowledgeChannelCleanups!({
            scope: teamScope,
            entries: [
              { groupId: groupA, maxCreatedAt: t3 },
              { groupId: groupDollar, maxCreatedAt: t1 }
            ]
          });
          expect(await repo.listPendingChannelCleanups!(teamScope)).toEqual([
            { groupId: groupB, createdAt: t2 }
          ]);
          expect(await repo.listPendingChannelCleanups!(otherTeamScope)).toEqual([
            { groupId: otherGroup, createdAt: t2 }
          ]);

          await repo.acknowledgeChannelCleanups!({
            scope: teamScope,
            entries: [{ groupId: groupB, maxCreatedAt: t2 }]
          });
          expect(await repo.listPendingChannelCleanups!(teamScope)).toEqual([]);
          expect(
            await repo.getPendingChannelCleanup!({ scope: teamScope, groupId: groupB })
          ).toBeNull();

          const rawModel = getDbRuntime('mongo').bindMongoModel<
            AIModelCatalogMongoDoc,
            Model<AIModelCatalogMongoDoc>
          >(aiModelCatalogMongoCollection);
          const rawTeamDoc = await rawModel.collection.findOne({
            scope: ModelScopeEnum.team,
            teamId: new Types.ObjectId(teamId)
          });
          expect(rawTeamDoc).not.toBeNull();
          expect(
            Object.prototype.hasOwnProperty.call(rawTeamDoc ?? {}, 'pendingChannelCleanups')
          ).toBe(false);

          // 5b. 损坏的团队作用域文档（缺少 teamId）在 iterateScopesWithPendingChannelCleanups 中应安全跳过而不拖垮遍历
          await ctx.insertRawRow({
            table: AI_MODEL_CATALOG_COLLECTION_NAME,
            row: {
              _id: new Types.ObjectId(),
              scope: ModelScopeEnum.team,
              defaultModelIds: {},
              catalogRevision: 0,
              pendingChannelCleanups: [{ groupId: 'fastgpt:tmb:orphan', createdAt: t1 }]
            }
          });

          const remainingScopes = await Array.fromAsync(
            repo.iterateScopesWithPendingChannelCleanups!()
          );
          expect(remainingScopes).toEqual(expect.arrayContaining([systemScope, otherTeamScope]));
          expect(remainingScopes).toHaveLength(2);

          // 6. 损坏结构写保护与只读失败：单对象、null、标量、含非法元素的数组均拒绝覆写（事务内外均抛 DbRecordCorruptedError 且原值零字节改动）
          const corruptCases: Array<{ label: string; value: unknown }> = [
            { label: 'single-object', value: { groupId: 'fastgpt:tmb:orig', createdAt: t1 } },
            { label: 'null', value: null },
            { label: 'scalar', value: 'corrupt-scalar' },
            {
              label: 'malformed-array-element',
              value: [{ groupId: 'fastgpt:tmb:orig', createdAt: 1.5 }]
            }
          ];
          for (const { value: corruptValue } of corruptCases) {
            const corruptTeamId = createEntityId();
            const corruptScope = { scope: ModelScopeEnum.team, teamId: corruptTeamId } as const;
            await ctx.insertRawRow({
              table: AI_MODEL_CATALOG_COLLECTION_NAME,
              row: {
                _id: new Types.ObjectId(),
                scope: ModelScopeEnum.team,
                teamId: new Types.ObjectId(corruptTeamId),
                defaultModelIds: {},
                catalogRevision: 0,
                pendingChannelCleanups: corruptValue
              }
            });

            await expect(repo.listPendingChannelCleanups!(corruptScope)).rejects.toThrow(
              DbRecordCorruptedError
            );
            await expect(
              repo.appendPendingChannelCleanups!({
                scope: corruptScope,
                entries: [{ groupId: groupA, createdAt: t2 }]
              })
            ).rejects.toMatchObject({ code: 'DB_RECORD_CORRUPTED' });
            await expect(
              runInTransaction(
                async (tx) => {
                  await repo.appendPendingChannelCleanups!({
                    scope: corruptScope,
                    entries: [{ groupId: groupA, createdAt: t2 }],
                    tx
                  });
                },
                { repos: [AIModelCatalogRepoToken] }
              )
            ).rejects.toMatchObject({ code: 'DB_RECORD_CORRUPTED' });

            if (!Array.isArray(corruptValue)) {
              expect(
                await repo.getPendingChannelCleanup!({
                  scope: corruptScope,
                  groupId: 'fastgpt:tmb:orig'
                })
              ).toBeNull();
              await repo.acknowledgeChannelCleanups!({
                scope: corruptScope,
                entries: [{ groupId: 'fastgpt:tmb:orig', maxCreatedAt: t2 }]
              });
            }

            const rawCorruptDoc = await rawModel.collection.findOne({
              scope: ModelScopeEnum.team,
              teamId: new Types.ObjectId(corruptTeamId)
            });
            expect(rawCorruptDoc?.pendingChannelCleanups).toEqual(corruptValue);
          }

          // 6b. 存量文档缺省 pendingChannelCleanups 字段（$exists: false）可正常初始化并合并
          const existingNoFieldTeamId = createEntityId();
          const existingNoFieldScope = {
            scope: ModelScopeEnum.team,
            teamId: existingNoFieldTeamId
          } as const;
          await repo.incrementRevision({ scope: existingNoFieldScope });
          await repo.appendPendingChannelCleanups!({
            scope: existingNoFieldScope,
            entries: [{ groupId: groupA, createdAt: t1 }]
          });
          expect(await repo.listPendingChannelCleanups!(existingNoFieldScope)).toEqual([
            { groupId: groupA, createdAt: t1 }
          ]);

          // 6c. DAL §4.2：活跃事务内 insertOne 命中 { scope, teamId } 唯一键冲突时严禁发起任何无 session 回查，
          // 必须立即抛出 DbTransactionConflictError 交由外层 runInTransaction 重开事务收敛。
          const racedTxTeamId = createEntityId();
          const racedTxScope = { scope: ModelScopeEnum.team, teamId: racedTxTeamId } as const;
          const originalInsertOne = rawModel.collection.insertOne.bind(rawModel.collection);
          let injectedRace = false;
          let conflictErrors = 0;
          const insertSpy = vi
            .spyOn(rawModel.collection, 'insertOne')
            .mockImplementation(async (doc, options) => {
              if (!injectedRace && options?.session) {
                injectedRace = true;
                // 在同一会话内先写入相同 (scope, teamId) 触发真实 MongoDB E11000（code=11000），
                // 确保精确命中 isUniqueConflictOnFields 分支而非 WriteConflict(112)。
                await originalInsertOne(
                  {
                    scope: ModelScopeEnum.team,
                    teamId: new Types.ObjectId(racedTxTeamId),
                    defaultModelIds: {},
                    catalogRevision: 0,
                    pendingChannelCleanups: [{ groupId: groupB, createdAt: t1 }]
                  },
                  options
                );
              }
              return originalInsertOne(doc, options);
            });
          const findOneSpy = vi.spyOn(rawModel, 'findOne');
          try {
            await runInTransaction(
              async (tx) => {
                try {
                  await repo.appendPendingChannelCleanups!({
                    scope: racedTxScope,
                    entries: [{ groupId: groupA, createdAt: t2 }],
                    tx
                  });
                } catch (err) {
                  if (err instanceof DbTransactionConflictError) {
                    conflictErrors += 1;
                  }
                  throw err;
                }
              },
              { repos: [AIModelCatalogRepoToken] }
            );
            expect(injectedRace).toBe(true);
            expect(conflictErrors).toBe(1);
            const outOfSessionFindOnes = findOneSpy.mock.calls.filter((call) => {
              const args: readonly unknown[] = call;
              const options = args[2];
              return !(
                typeof options === 'object' &&
                options !== null &&
                'session' in options &&
                Boolean(options.session)
              );
            });
            expect(outOfSessionFindOnes).toHaveLength(0);
          } finally {
            insertSpy.mockRestore();
            findOneSpy.mockRestore();
          }
          expect(await repo.listPendingChannelCleanups!(racedTxScope)).toEqual([
            { groupId: groupA, createdAt: t2 }
          ]);
        });
      }

      it('acknowledges pending scans across multiple bounded batches without deleting concurrent additions', async () => {
        const scope = { scope: ModelScopeEnum.system } as const;
        const otherTeamId = createEntityId();
        const otherScope = { scope: ModelScopeEnum.team, teamId: otherTeamId } as const;
        const seededCatalogId = createEntityId();
        const otherCatalogId = createEntityId();
        const requested = Array.from({ length: 900 }, (_, i) => i + 1);
        const concurrentRevision = 901;
        const pendingBatches = [...requested, concurrentRevision].map((revision) => ({
          revision,
          changes: []
        }));

        if (ctx.dialect === 'mongo') {
          await ctx.insertRawRow({
            table: AI_MODEL_CATALOG_COLLECTION_NAME,
            row: {
              _id: new Types.ObjectId(),
              ...scope,
              defaultModelIds: {},
              catalogRevision: concurrentRevision,
              pendingIssueScans: pendingBatches
            }
          });
          await ctx.insertRawRow({
            table: AI_MODEL_CATALOG_COLLECTION_NAME,
            row: {
              _id: new Types.ObjectId(),
              ...otherScope,
              teamId: new Types.ObjectId(otherTeamId),
              defaultModelIds: {},
              catalogRevision: 1,
              pendingIssueScans: [{ revision: 1, changes: [] }]
            }
          });
        } else {
          await ctx.insertRawRow({
            table: AIModelCatalogTableName,
            row: {
              _id: seededCatalogId,
              ...scope,
              default_model_ids: JSON.stringify({}),
              catalog_revision: concurrentRevision
            }
          });
          await ctx.insertRawRow({
            table: AIModelCatalogTableName,
            row: {
              _id: otherCatalogId,
              scope: ModelScopeEnum.team,
              team_id: otherTeamId,
              default_model_ids: JSON.stringify({}),
              catalog_revision: 1
            }
          });
          const obDb = getOceanBaseExecutor<AIModelCatalogDatabase>();
          const rows = pendingBatches.map((pending) => ({
            catalog_id: seededCatalogId,
            revision: pending.revision,
            changes: JSON.stringify([]),
            created_at_ms: null,
            due_at_ms: null
          }));
          for (let offset = 0; offset < rows.length; offset += 400) {
            const chunk = rows.slice(offset, offset + 400);
            if (chunk.length > 0) {
              await obDb.insertInto(AIModelCatalogPendingScanTableName).values(chunk).execute();
            }
          }
          await ctx.insertRawRow({
            table: AIModelCatalogPendingScanTableName,
            row: {
              catalog_id: otherCatalogId,
              revision: 1,
              changes: JSON.stringify([]),
              created_at_ms: null,
              due_at_ms: null
            }
          });
        }

        await repo.acknowledgeIssueScans({ scope, revisions: requested });
        await expect(repo.listPendingIssueScans(scope)).resolves.toEqual([
          { revision: concurrentRevision, changes: [] }
        ]);
        await expect(repo.listPendingIssueScans(otherScope)).resolves.toEqual([
          { revision: 1, changes: [] }
        ]);

        // 中断后重试重复确认已扫描批次保持幂等，且在途新增的未确认修订号不被误删。
        await repo.acknowledgeIssueScans({
          scope,
          revisions: [...requested.slice(0, 400), ...requested]
        });
        await expect(repo.listPendingIssueScans(scope)).resolves.toEqual([
          { revision: concurrentRevision, changes: [] }
        ]);
        await repo.acknowledgeIssueScans({ scope, revisions: [concurrentRevision] });
        await expect(repo.listPendingIssueScans(scope)).resolves.toEqual([]);
        await expect(repo.listPendingIssueScans(otherScope)).resolves.toEqual([
          { revision: 1, changes: [] }
        ]);
      });

      it('preserves corrupt pending scan values on append and exposes corruption on read', async () => {
        const scope = { scope: ModelScopeEnum.system } as const;
        const corruptBatch = { revision: 5, changes: { corrupt: true } };
        const seededCatalogId = createEntityId();

        if (ctx.dialect === 'mongo') {
          await ctx.insertRawRow({
            table: AI_MODEL_CATALOG_COLLECTION_NAME,
            row: {
              _id: new Types.ObjectId(),
              ...scope,
              defaultModelIds: {},
              catalogRevision: 5,
              pendingIssueScans: [corruptBatch]
            }
          });
        } else {
          await ctx.insertRawRow({
            table: AIModelCatalogTableName,
            row: {
              _id: seededCatalogId,
              ...scope,
              default_model_ids: JSON.stringify({}),
              catalog_revision: 5
            }
          });
          await ctx.insertRawRow({
            table: AIModelCatalogPendingScanTableName,
            row: {
              catalog_id: seededCatalogId,
              revision: 5,
              changes: JSON.stringify(corruptBatch.changes),
              created_at_ms: null,
              due_at_ms: null
            }
          });
        }

        await runInTransaction(
          (tx) =>
            repo.appendPendingIssueScan({
              scope,
              batch: { revision: 6, changes: [] },
              tx
            }),
          { repos: [AIModelCatalogRepoToken] }
        );

        await expect(repo.listPendingIssueScans(scope)).rejects.toMatchObject({
          name: 'ZodError'
        });

        if (ctx.dialect === 'mongo') {
          const rawDoc = await getDbRuntime('mongo')
            .bindMongoModel<
              AIModelCatalogMongoDoc,
              Model<AIModelCatalogMongoDoc>
            >(aiModelCatalogMongoCollection)
            .collection.findOne({ scope: ModelScopeEnum.system });
          expect(rawDoc?.pendingIssueScans?.[0]).toEqual(corruptBatch);
          expect(rawDoc?.pendingIssueScans?.[1]).toEqual({ revision: 6, changes: [] });
        } else {
          const rawRows = await getOceanBaseExecutor<AIModelCatalogDatabase>()
            .selectFrom(AIModelCatalogPendingScanTableName)
            .select(['revision', 'changes'])
            .where('catalog_id', '=', seededCatalogId)
            .orderBy('revision', 'asc')
            .execute();
          expect(rawRows).toEqual([
            { revision: 5, changes: corruptBatch.changes },
            { revision: 6, changes: [] }
          ]);
        }
      });

      if (backend.dialect === 'oceanbase') {
        it('maps duplicate pending scan revision conflicts to the child table primary key', async () => {
          const scope = { scope: ModelScopeEnum.system } as const;
          const seededCatalogId = createEntityId();
          await ctx.insertRawRow({
            table: AIModelCatalogTableName,
            row: {
              _id: seededCatalogId,
              ...scope,
              default_model_ids: JSON.stringify({}),
              catalog_revision: 1
            }
          });
          await ctx.insertRawRow({
            table: AIModelCatalogPendingScanTableName,
            row: {
              catalog_id: seededCatalogId,
              revision: 1,
              changes: JSON.stringify([]),
              created_at_ms: null,
              due_at_ms: null
            }
          });

          let thrown: unknown;
          try {
            await runInTransaction(
              (tx) =>
                repo.appendPendingIssueScan({
                  scope,
                  batch: { revision: 1, dueAt: 999, changes: [] },
                  tx
                }),
              { repos: [AIModelCatalogRepoToken] }
            );
          } catch (error) {
            thrown = error;
          }

          expect(thrown).toBeInstanceOf(DbUniqueConflictError);
          expect(thrown).toMatchObject({
            table: AIModelCatalogPendingScanTableName,
            constraint: 'PRIMARY'
          });
          expect(await repo.listPendingIssueScans(scope)).toEqual([{ revision: 1, changes: [] }]);
        });
      }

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
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: AI_MODEL_CATALOG_COLLECTION_NAME,
                row: {
                  _id: new Types.ObjectId(),
                  scope: ModelScopeEnum.team,
                  teamId: new Types.ObjectId(teamB),
                  defaultModelIds: {}
                }
              }
            : {
                table: AIModelCatalogTableName,
                row: {
                  _id: createEntityId(),
                  scope: ModelScopeEnum.team,
                  team_id: teamB,
                  default_model_ids: JSON.stringify({}),
                  catalog_revision: null
                }
              }
        );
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

      it('round-trips defaultModelIds JSON under NO_BACKSLASH_ESCAPES', async () => {
        const scope = { scope: ModelScopeEnum.system } as const;
        const values = {
          llm: 'llm\\"quoted\\slash ',
          embedding: 'embedding\\path\\"value'
        };
        const runFlow = async (tx: DbSession) => {
          await repo.upsertSystemDefaultModelIds({ defaultModelIds: values, tx });
          expect(await repo.findSystemDefaultModelIds({ tx })).toEqual(values);
          expect((await repo.findByScope({ scope, tx }))?.defaultModelIds).toEqual(values);
        };

        if (ctx.dialect === 'mongo') {
          await runInTransaction((tx) => runFlow(tx), {
            repos: [AIModelCatalogRepoToken]
          });
        } else {
          await runInTransaction(
            async (tx) => {
              const obDb = getOceanBaseExecutor<AIModelCatalogDatabase>({ tx });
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
            { repos: [AIModelCatalogRepoToken] }
          );
        }
      });

      it('normalizes legacy BSON null slots in defaultModelIds on read while keeping upsert validation strict', async () => {
        const llmId = createEntityId();
        const rawDefaults = {
          llm: llmId,
          embedding: null,
          tts: null,
          stt: null,
          rerank: null,
          datasetTextLLM: null,
          datasetImageLLM: null,
          chatTitleLLM: null
        };
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: AI_MODEL_CATALOG_COLLECTION_NAME,
                row: {
                  _id: new Types.ObjectId(),
                  scope: ModelScopeEnum.system,
                  defaultModelIds: rawDefaults,
                  catalogRevision: 4
                }
              }
            : {
                table: AIModelCatalogTableName,
                row: {
                  _id: createEntityId(),
                  scope: ModelScopeEnum.system,
                  default_model_ids: JSON.stringify(rawDefaults),
                  catalog_revision: 4
                }
              }
        );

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
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: AI_MODEL_CATALOG_COLLECTION_NAME,
                row: {
                  _id: new Types.ObjectId(),
                  scope: ModelScopeEnum.team,
                  teamId: new Types.ObjectId(teamCorruptDefaults),
                  defaultModelIds: { llm: 12345 },
                  catalogRevision: 7
                }
              }
            : {
                table: AIModelCatalogTableName,
                row: {
                  _id: createEntityId(),
                  scope: ModelScopeEnum.team,
                  team_id: teamCorruptDefaults,
                  default_model_ids: JSON.stringify({ llm: 12345 }),
                  catalog_revision: 7
                }
              }
        );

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
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: AI_MODEL_CATALOG_COLLECTION_NAME,
                row: {
                  _id: new Types.ObjectId(),
                  scope: ModelScopeEnum.system,
                  defaultModelIds: { llm: validLlmId },
                  catalogRevision: -3
                }
              }
            : {
                table: AIModelCatalogTableName,
                row: {
                  _id: createEntityId(),
                  scope: ModelScopeEnum.system,
                  default_model_ids: JSON.stringify({ llm: validLlmId }),
                  catalog_revision: -3
                }
              }
        );
        await expect(
          repo.readRevision({ scope: { scope: ModelScopeEnum.system } })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);
        expect(await repo.findSystemDefaultModelIds()).toEqual({ llm: validLlmId });
      });

      it('commits, rolls back, and converges concurrent revision increments under transactions', async () => {
        const teamId = createEntityId();
        const llmId = createEntityId();
        const hooks: string[] = [];
        const txOptions = {
          repos: [AIModelCatalogRepoToken],
          readConsistency: 'snapshot' as const,
          writeDurability: 'majority' as const
        };

        // 并发首次初始化系统目录修订号（无事务态内置冲突重试收敛）
        await Promise.all([
          repo.incrementRevision({ scope: { scope: ModelScopeEnum.system } }),
          repo.incrementRevision({ scope: { scope: ModelScopeEnum.system } })
        ]);
        expect(await repo.readRevision({ scope: { scope: ModelScopeEnum.system } })).toBe(2);

        // 并发快照事务首次初始化团队目录修订号（冲突时由 runInTransaction 重试收敛）
        await Promise.all([
          runInTransaction(async (tx) => {
            await repo.incrementRevision({
              scope: { scope: ModelScopeEnum.team, teamId },
              tx
            });
          }, txOptions),
          runInTransaction(async (tx) => {
            await repo.incrementRevision({
              scope: { scope: ModelScopeEnum.team, teamId },
              tx
            });
          }, txOptions)
        ]);
        expect(await repo.readRevision({ scope: { scope: ModelScopeEnum.team, teamId } })).toBe(2);

        // 事务内写后读与 afterCommit
        await runInTransaction(async (tx) => {
          await repo.upsertSystemDefaultModelIds({ defaultModelIds: { llm: llmId }, tx });
          await repo.incrementRevision({ scope: { scope: ModelScopeEnum.system }, tx });
          expect(await repo.readRevision({ scope: { scope: ModelScopeEnum.system }, tx })).toBe(3);
          expect(await repo.findSystemDefaultModelIds({ tx })).toEqual({ llm: llmId });
          tx.afterCommit(() => {
            hooks.push('committed');
          });
        }, txOptions);
        expect(hooks).toEqual(['committed']);
        expect(await repo.readRevision({ scope: { scope: ModelScopeEnum.system } })).toBe(3);

        // 事务异常中止应完整回滚默认槽位与修订号，且不触发 afterCommit
        const abortedHook = vi.fn();
        await expect(
          runInTransaction(async (tx) => {
            await repo.upsertSystemDefaultModelIds({ defaultModelIds: {}, tx });
            await repo.incrementRevision({ scope: { scope: ModelScopeEnum.system }, tx });
            tx.afterCommit(abortedHook);
            throw new Error('abort catalog tx');
          }, txOptions)
        ).rejects.toThrow('abort catalog tx');

        expect(abortedHook).not.toHaveBeenCalled();
        expect(await repo.readRevision({ scope: { scope: ModelScopeEnum.system } })).toBe(3);
        expect(await repo.findSystemDefaultModelIds()).toEqual({ llm: llmId });
      });

      if (backend.dialect === 'oceanbase') {
        it('hits expected indexes without TABLE FULL SCAN for catalog reads, pending-scan pages and append lock', async () => {
          const obDb = getOceanBaseExecutor<AIModelCatalogDatabase>();
          const totalPendingScopes = 105;
          const catalogRows = Array.from({ length: 130 }, (_, i) => {
            const id = (i + 1).toString(16).padStart(24, '0');
            const isSystem = i === 0;
            const teamId = isSystem ? null : (i + 1000).toString(16).padStart(24, '0');
            return {
              _id: id,
              scope: isSystem ? ModelScopeEnum.system : ModelScopeEnum.team,
              team_id: teamId,
              default_model_ids: JSON.stringify({
                llm: (i + 1).toString(16).padStart(24, '0')
              }),
              catalog_revision: i + 1
            };
          });
          const scanRows: Array<{
            catalog_id: string;
            revision: number;
            changes: string;
            created_at_ms: number | null;
            due_at_ms: number | null;
          }> = [];
          for (let i = 0; i < totalPendingScopes; i++) {
            const catalogId = (i + 1).toString(16).padStart(24, '0');
            scanRows.push({
              catalog_id: catalogId,
              revision: 1,
              changes: JSON.stringify([]),
              created_at_ms: null,
              due_at_ms: null
            });
            if (i % 2 === 0) {
              scanRows.push({
                catalog_id: catalogId,
                revision: 2,
                changes: JSON.stringify([]),
                created_at_ms: 1000,
                due_at_ms: 2000
              });
            }
          }
          await obDb.insertInto(AIModelCatalogTableName).values(catalogRows).execute();
          for (const chunk of [scanRows.slice(0, 100), scanRows.slice(100)]) {
            if (chunk.length > 0) {
              await obDb.insertInto(AIModelCatalogPendingScanTableName).values(chunk).execute();
            }
          }
          await sql`ANALYZE TABLE ai_default_models`.execute(obDb);
          await sql`ANALYZE TABLE ai_default_model_pending_scans`.execute(obDb);

          const systemScope = { scope: ModelScopeEnum.system } as const;
          const firstTeamScope = {
            scope: ModelScopeEnum.team,
            teamId: (1001).toString(16).padStart(24, '0')
          } as const;
          const capture = createOceanBaseExplainCapture({
            executor: obDb,
            repoToken: AIModelCatalogRepoToken
          });
          const nonTxCaptured = await capture.captureNonTx(async () => {
            const scopes = [];
            for await (const scope of repo.iterateScopesWithPendingIssueScans()) {
              scopes.push(scope);
            }
            expect(scopes).toHaveLength(totalPendingScopes);
            expect(scopes[0]).toEqual(systemScope);
            expect(scopes[100]).toEqual({
              scope: ModelScopeEnum.team,
              teamId: (1100).toString(16).padStart(24, '0')
            });
            expect(await repo.readRevision({ scope: systemScope })).toBe(1);
            expect((await repo.findByScope({ scope: systemScope }))?.catalogRevision).toBe(1);
            expect(await repo.findSystemDefaultModelIds()).toEqual({
              llm: (1).toString(16).padStart(24, '0')
            });
            expect(await repo.listPendingIssueScans(systemScope)).toEqual([
              { revision: 1, changes: [] },
              { revision: 2, createdAt: 1000, dueAt: 2000, changes: [] }
            ]);
            expect(await repo.listPendingIssueScans(firstTeamScope)).toEqual([
              { revision: 1, changes: [] }
            ]);
          });
          const pageQueries = nonTxCaptured.filter((query) => /\bexists\b/i.test(query.sql));
          expect(pageQueries.length).toBeGreaterThanOrEqual(2);
          expect(new Set(pageQueries.map((query) => JSON.stringify(query.parameters))).size).toBe(
            2
          );
          expect(
            pageQueries.some((query) =>
              query.parameters.includes((100).toString(16).padStart(24, '0'))
            )
          ).toBe(true);

          const txCaptured = await capture.captureRolledBackTx(async (tx) => {
            expect(await repo.incrementRevision({ scope: systemScope, tx })).toBe(2);
            await repo.appendPendingIssueScan({
              scope: systemScope,
              batch: { revision: 3, changes: [] },
              tx
            });
          });
          const ackQueries: CompiledQuery[] = [];
          const obRuntime = getDbRuntime();
          const originalGetTransactionRunner = obRuntime.getTransactionRunner.bind(obRuntime);
          const txRunnerSpy = vi.spyOn(obRuntime, 'getTransactionRunner').mockImplementation(() => {
            const originalRunner = originalGetTransactionRunner();
            return async (params) =>
              originalRunner({
                ...params,
                execute: async (nativeTx) => {
                  const txDb = nativeTx as Kysely<AIModelCatalogDatabase>;
                  const executor = txDb.getExecutor();
                  const originalExecuteQuery = executor.executeQuery.bind(executor);
                  const execSpy = vi
                    .spyOn(executor, 'executeQuery')
                    .mockImplementation(async (compiledQuery, queryId) => {
                      ackQueries.push(compiledQuery);
                      return originalExecuteQuery(compiledQuery, queryId);
                    });
                  try {
                    return await params.execute(nativeTx);
                  } finally {
                    execSpy.mockRestore();
                  }
                }
              });
          });
          try {
            await repo.acknowledgeIssueScans({ scope: systemScope, revisions: [1] });
          } finally {
            txRunnerSpy.mockRestore();
          }
          await expect(repo.listPendingIssueScans(systemScope)).resolves.toEqual([
            { revision: 2, createdAt: 1000, dueAt: 2000, changes: [] }
          ]);

          const plans = await capture.explainQueries([
            ...nonTxCaptured,
            ...txCaptured,
            ...ackQueries
          ]);
          for (const { sql: querySql, plan } of plans) {
            expect(plan, querySql).not.toMatch(/TABLE FULL SCAN/i);
            expect(plan, querySql).toMatch(
              /PRIMARY|fg_ai_model_cat_scope_key|range_key\(\[ai_default_(?:models|model_pending_scans)\./i
            );
          }
          const ackDeleteEntry = plans.find(({ sql: querySql }) =>
            /^\s*delete\s+from\s+`?ai_default_model_pending_scans`?/i.test(querySql)
          );
          expect(ackDeleteEntry).toBeDefined();
          expect(ackDeleteEntry!.sql).toMatch(/`revision`\s+in\s*\(/i);
          expect(ackDeleteEntry!.plan).not.toMatch(/TABLE FULL SCAN/i);
          expect(ackDeleteEntry!.plan).toMatch(
            /PRIMARY|fg_ai_model_cat_scope_key|range_key\(\[ai_default_model_pending_scans\./i
          );
          const pagePlans = plans.filter(({ sql: querySql }) => /\bexists\b/i.test(querySql));
          expect(pagePlans).toHaveLength(pageQueries.length);
          for (const { sql: querySql, plan } of pagePlans) {
            expect(plan, querySql).toMatch(/ai_default_models/i);
            expect(plan, querySql).toMatch(/ai_default_model_pending_scans/i);
          }
        }, 120_000);
      }
    });
  }
});

describe('AIModelCatalogRepository linearizable barrier, legacy index upgrade, explain plans & nativeTx (MongoDB)', () => {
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
        expectedCreatedIndexNames: [
          'fg_ai_model_catalog_pending_scan',
          'fg_ai_model_catalog_pending_cleanup'
        ]
      });
      expect(report.created.map(({ indexName }) => indexName).sort()).toEqual(
        ['fg_ai_model_catalog_pending_scan', 'fg_ai_model_catalog_pending_cleanup'].sort()
      );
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

      const pendingGroupId = `fastgpt:tmb:${createEntityId()}`;
      const pendingCreatedAt = 1_700_000_010_000;
      await repo.appendPendingChannelCleanups!({
        scope: { scope: ModelScopeEnum.team, teamId },
        entries: [{ groupId: pendingGroupId, createdAt: pendingCreatedAt }]
      });
      const { explain: pendingCleanupPlan } = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => Array.fromAsync(repo.iterateScopesWithPendingChannelCleanups!())
      });
      expect(pendingCleanupPlan.hasCollscan).toBe(false);
      expect(pendingCleanupPlan.usesIndex('fg_ai_model_catalog_pending_cleanup')).toBe(true);

      let matchedPending: { groupId: string; createdAt: number } | null = null;
      const { explain: getPendingPlan } = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: async () => {
          matchedPending = await repo.getPendingChannelCleanup!({
            scope: { scope: ModelScopeEnum.team, teamId },
            groupId: pendingGroupId
          });
        }
      });
      expect(matchedPending).toEqual({ groupId: pendingGroupId, createdAt: pendingCreatedAt });
      expect(getPendingPlan.hasCollscan).toBe(false);
      expect(
        getPendingPlan.usesIndex('scope_1_teamId_1') ||
          getPendingPlan.usesIndex('fg_ai_model_catalog_pending_cleanup')
      ).toBe(true);

      const { explain: ackCleanupPlan } = await captureAndExplainMongoQuery({
        model,
        method: 'updateOne',
        run: () =>
          repo.acknowledgeChannelCleanups!({
            scope: { scope: ModelScopeEnum.team, teamId },
            entries: [{ groupId: pendingGroupId, maxCreatedAt: pendingCreatedAt }]
          })
      });
      expect(ackCleanupPlan.hasCollscan).toBe(false);
      expect(
        ackCleanupPlan.usesIndex('scope_1_teamId_1') ||
          ackCleanupPlan.usesIndex('fg_ai_model_catalog_pending_cleanup')
      ).toBe(true);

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
});
