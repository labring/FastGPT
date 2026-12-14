import { mongo, Schema, Types, type Model } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '../../../../db/mongo/query';
import {
  SystemPluginToolTagCollectionName,
  systemPluginToolTagMongoCollection,
  type SystemPluginToolTagMongoDoc
} from '../../../../db/repos/systemPluginToolTag/mongo/schema';
import { SystemPluginToolTagRepoToken } from '@fastgpt/dal/db/repos/systemPluginToolTag/repo';
import { getDbRuntime } from '@fastgpt/dal/db/runtime';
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

const legacySystemPluginToolTagIndexes = [
  { key: { tagId: 1 }, options: { unique: true } },
  { key: { tagOrder: 1 } }
] as const;

describe.each(createContractBackends({ mongoCollections: [systemPluginToolTagMongoCollection] }))(
  'SystemPluginToolTagRepository contract (%s backend)',
  (backend) => {
    const repo = injectRepo(SystemPluginToolTagRepoToken);
    let ctx: ContractBackendContext;

    beforeAll(async () => {
      ctx = await backend.setup();
    });

    afterAll(async () => {
      await backend.teardown();
    });

    beforeEach(async () => {
      await ctx.clearAll();
    });

    it('creates, lists ordered by (tagOrder, _id), updates name/order, upserts, and deletes cleanly', async () => {
      expect(await repo.findMinTagOrder()).toBeNull();

      const first = await repo.create({
        data: {
          tagId: 'search',
          tagName: { en: 'Search', 'zh-CN': '搜索', 'zh-Hant': '搜尋' },
          tagOrder: 10,
          isSystem: true
        }
      });
      const second = await repo.create({
        data: {
          tagId: 'custom',
          tagName: 'Custom Tag',
          tagOrder: 5
        }
      });

      expect(first.isSystem).toBe(true);
      expect(second.isSystem).toBe(false);
      expect(await repo.findMinTagOrder()).toBe(5);

      // 重复 tagId 映射到 DbUniqueConflictError
      await expect(
        repo.create({
          data: {
            tagId: 'search',
            tagName: 'Duplicate',
            tagOrder: 0
          }
        })
      ).rejects.toBeInstanceOf(DbUniqueConflictError);

      const listed = await repo.listAll({ useReadReplica: true });
      expect(listed.map((item) => item.tagId)).toEqual(['custom', 'search']);

      // 更新名称（含不存在与空 tagId 边界）
      expect(
        await repo.updateNameByTagId({
          tagId: 'custom',
          data: { tagName: '  Renamed Tag  ' }
        })
      ).toEqual({ matchedCount: 1, modifiedCount: 1 });
      expect(
        await repo.updateNameByTagId({
          tagId: 'non-existent',
          data: { tagName: 'Ghost' }
        })
      ).toEqual({ matchedCount: 0, modifiedCount: 0 });
      expect(
        await repo.updateNameByTagId({
          tagId: '',
          data: { tagName: 'Empty' }
        })
      ).toEqual({ matchedCount: 0, modifiedCount: 0 });

      // 批量更新顺序（同批重复 tagId 以最后一项为准）
      await repo.updateOrders({
        data: {
          tags: [
            { tagId: 'search', tagOrder: 100 },
            { tagId: 'search', tagOrder: -2 },
            { tagId: 'custom', tagOrder: 3 }
          ]
        }
      });
      expect(await repo.findMinTagOrder()).toBe(-2);
      const afterReorder = await repo.listAll();
      expect(afterReorder.map((item) => ({ tagId: item.tagId, tagOrder: item.tagOrder }))).toEqual([
        { tagId: 'search', tagOrder: -2 },
        { tagId: 'custom', tagOrder: 3 }
      ]);
      expect(afterReorder.find((item) => item.tagId === 'custom')?.tagName).toBe('Renamed Tag');

      // 批量幂等 upsert（更新已有并插入新项）
      await repo.upsertMany({
        data: {
          tags: [
            {
              tagId: 'search',
              tagName: { en: 'Web Search', 'zh-CN': '联网搜索' },
              tagOrder: 0,
              isSystem: true
            },
            {
              tagId: 'finance',
              tagName: { en: 'Finance', 'zh-CN': '金融' },
              tagOrder: 1,
              isSystem: true
            }
          ]
        }
      });
      const afterUpsert = await repo.listAll();
      expect(afterUpsert.map((item) => item.tagId)).toEqual(['search', 'finance', 'custom']);
      expect(afterUpsert[0]?.tagName).toEqual({ en: 'Web Search', 'zh-CN': '联网搜索' });

      // 删除标签
      expect(await repo.deleteByTagId({ tagId: 'custom' })).toBe(1);
      expect(await repo.deleteByTagId({ tagId: 'custom' })).toBe(0);
      expect(await repo.deleteByTagId({ tagId: '' })).toBe(0);
    });

    it('normalizes legacy null/missing tagOrder, isSystem, partial i18n tagName, and keeps findMinTagOrder symmetric', async () => {
      // 插入带缺失/null tagOrder、部分语言 tagName、空 tagId 的历史脏文档
      await ctx.insertRawRow({
        table: SystemPluginToolTagCollectionName,
        row: {
          _id: new Types.ObjectId(),
          tagId: 'legacy-null-order',
          tagName: { 'zh-CN': '历史标签', 'zh-Hant': null },
          tagOrder: null,
          isSystem: null
        }
      });
      await ctx.insertRawRow({
        table: SystemPluginToolTagCollectionName,
        row: {
          _id: new Types.ObjectId(),
          tagId: 'positive-order',
          tagName: 'Positive',
          tagOrder: 5,
          isSystem: true
        }
      });
      await ctx.insertRawRow({
        table: SystemPluginToolTagCollectionName,
        row: {
          _id: new Types.ObjectId(),
          tagId: '',
          tagName: 'Corrupted Empty TagId',
          tagOrder: 1
        }
      });

      const list = await repo.listAll();
      expect(list.map((item) => item.tagId)).toEqual(['legacy-null-order', 'positive-order']);
      expect(list[0]).toMatchObject({
        tagId: 'legacy-null-order',
        tagName: { en: '', 'zh-CN': '历史标签' },
        tagOrder: 0,
        isSystem: false
      });
      // ReadSchema 将 null tagOrder 归约为 0，findMinTagOrder 须保持对称返回 0 而非 5
      expect(await repo.findMinTagOrder()).toBe(0);

      // 插入负排序后，findMinTagOrder 应返回 -4
      await repo.create({
        data: {
          tagId: 'negative-order',
          tagName: 'Negative',
          tagOrder: -4
        }
      });
      expect(await repo.findMinTagOrder()).toBe(-4);
    });

    it('normalizes BSON Decimal128 tagOrder symmetrically across listAll and findMinTagOrder', async () => {
      if (ctx.dialect !== 'mongo') {
        return;
      }

      const { Decimal128 } = mongo.BSON;
      await ctx.insertRawRow({
        table: SystemPluginToolTagCollectionName,
        row: {
          _id: new Types.ObjectId(),
          tagId: 'decimal-min-tag',
          tagName: 'Decimal Min',
          tagOrder: Decimal128.fromString('-3.5'),
          isSystem: true
        }
      });
      await ctx.insertRawRow({
        table: SystemPluginToolTagCollectionName,
        row: {
          _id: new Types.ObjectId(),
          tagId: 'decimal-overflow-tag',
          tagName: 'Decimal Overflow',
          tagOrder: Decimal128.fromString('-1E+400'),
          isSystem: false
        }
      });
      await repo.create({
        data: {
          tagId: 'regular-tag',
          tagName: 'Regular',
          tagOrder: 5
        }
      });

      const list = await repo.listAll();
      expect(list.map((item) => ({ tagId: item.tagId, tagOrder: item.tagOrder }))).toEqual([
        { tagId: 'decimal-min-tag', tagOrder: -3.5 },
        { tagId: 'regular-tag', tagOrder: 5 }
      ]);
      expect(await repo.findMinTagOrder()).toBe(-3.5);
    });

    it('preserves English fallback when zh-CN is missing while honoring explicit empty translations and omitting null optional locales', async () => {
      await ctx.insertRawRow({
        table: SystemPluginToolTagCollectionName,
        row: {
          _id: new Types.ObjectId(),
          tagId: 'en-only',
          tagName: { en: 'Search' },
          tagOrder: 1,
          isSystem: true
        }
      });
      await ctx.insertRawRow({
        table: SystemPluginToolTagCollectionName,
        row: {
          _id: new Types.ObjectId(),
          tagId: 'explicit-empty-zh',
          tagName: { en: 'Search', 'zh-CN': '' },
          tagOrder: 2,
          isSystem: true
        }
      });
      await ctx.insertRawRow({
        table: SystemPluginToolTagCollectionName,
        row: {
          _id: new Types.ObjectId(),
          tagId: 'null-optional-locales',
          tagName: { en: 'Tools', 'zh-CN': '工具', 'ko-KR': null, 'tr-TR': null, ar: null },
          tagOrder: 3,
          isSystem: true
        }
      });
      await ctx.insertRawRow({
        table: SystemPluginToolTagCollectionName,
        row: {
          _id: new Types.ObjectId(),
          tagId: 'valid-optional-locales',
          tagName: {
            en: 'Tools',
            'zh-CN': '工具',
            'zh-Hant': '工具',
            'ko-KR': '도구',
            'tr-TR': 'Araçlar',
            ar: 'أدوات'
          },
          tagOrder: 4,
          isSystem: true
        }
      });

      const list = await repo.listAll();
      const byId = new Map(list.map((item) => [item.tagId, item]));

      const enOnly = byId.get('en-only');
      expect(enOnly?.tagName).toEqual({ en: 'Search', 'zh-CN': 'Search' });

      const explicitEmpty = byId.get('explicit-empty-zh');
      expect(explicitEmpty?.tagName).toEqual({ en: 'Search', 'zh-CN': '' });

      const nullOptionals = byId.get('null-optional-locales');
      expect(nullOptionals?.tagName).toEqual({ en: 'Tools', 'zh-CN': '工具' });
      expect(typeof nullOptionals?.tagName === 'object' && 'ko-KR' in nullOptionals.tagName).toBe(
        false
      );
      expect(typeof nullOptionals?.tagName === 'object' && 'tr-TR' in nullOptionals.tagName).toBe(
        false
      );
      expect(typeof nullOptionals?.tagName === 'object' && 'ar' in nullOptionals.tagName).toBe(
        false
      );

      const validOptionals = byId.get('valid-optional-locales');
      expect(validOptionals?.tagName).toEqual({
        en: 'Tools',
        'zh-CN': '工具',
        'zh-Hant': '工具',
        'ko-KR': '도구',
        'tr-TR': 'Araçlar',
        ar: 'أدوات'
      });
    });

    it('handles chunk boundaries (> 500) for upsertMany, updateOrders, and listAll without truncation', async () => {
      const count = DEFAULT_MONGO_INSERT_CHUNK_SIZE + 5;
      const bulkTags = Array.from({ length: count }, (_, idx) => ({
        tagId: `tag-${idx}`,
        tagName: `Tag ${idx}`,
        tagOrder: count - idx,
        isSystem: idx % 2 === 0
      }));

      await repo.upsertMany({ data: { tags: bulkTags } });
      const allBefore = await repo.listAll();
      expect(allBefore).toHaveLength(count);
      expect(allBefore[0]?.tagId).toBe(`tag-${count - 1}`);

      await repo.updateOrders({
        data: {
          tags: bulkTags.map((item, idx) => ({ tagId: item.tagId, tagOrder: idx }))
        }
      });
      const allAfter = await repo.listAll();
      expect(allAfter).toHaveLength(count);
      expect(allAfter[0]?.tagId).toBe('tag-0');
      expect(allAfter[count - 1]?.tagId).toBe(`tag-${count - 1}`);
    });

    it('commits and rolls back transactions cleanly and serializes findMinTagOrder inside active tx', async () => {
      await runInTransaction(
        async (tx) => {
          await repo.create({
            data: { tagId: 'tx-committed', tagName: 'Committed', tagOrder: 2 },
            tx
          });
          expect(await repo.findMinTagOrder({ tx })).toBe(2);
        },
        { repos: [SystemPluginToolTagRepoToken] }
      );
      expect((await repo.listAll()).map((item) => item.tagId)).toEqual(['tx-committed']);

      await expect(
        runInTransaction(
          async (tx) => {
            await repo.create({
              data: { tagId: 'tx-rolled-back', tagName: 'RolledBack', tagOrder: -10 },
              tx
            });
            throw new Error('force rollback');
          },
          { repos: [SystemPluginToolTagRepoToken] }
        )
      ).rejects.toThrow('force rollback');

      expect((await repo.listAll()).map((item) => item.tagId)).toEqual(['tx-committed']);
      expect(await repo.findMinTagOrder()).toBe(2);
    });
  }
);

describe('SystemPluginToolTagRepository MongoDB index, explain, and Phase 1A runtime guardrails', () => {
  it('preserves legacy physical collection name and indexes in-place with zero drift', async () => {
    const harness = await createMongoTestHarness({ collections: [] });
    try {
      const legacyModel = harness.client.model(
        SystemPluginToolTagCollectionName,
        new Schema({ tagId: String, tagName: Schema.Types.Mixed, tagOrder: Number })
      );
      expect(legacyModel.collection.name).toBe(SystemPluginToolTagCollectionName);

      const { liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: systemPluginToolTagMongoCollection,
        legacyIndexes: legacySystemPluginToolTagIndexes,
        expectedCreatedIndexNames: []
      });

      expect(liveIndexes.map((idx) => idx.name).sort()).toEqual(['_id_', 'tagId_1', 'tagOrder_1']);
    } finally {
      await harness.close();
    }
  });

  it('uses IXSCAN on tagOrder_1 and tagId_1 without COLLSCAN on core queries', async () => {
    const harness = await createMongoTestHarness({
      collections: [systemPluginToolTagMongoCollection]
    });
    try {
      const repo = injectRepo(SystemPluginToolTagRepoToken);
      const model = getDbRuntime('mongo').bindMongoModel<
        SystemPluginToolTagMongoDoc,
        Model<SystemPluginToolTagMongoDoc>
      >(systemPluginToolTagMongoCollection);

      await repo.create({
        data: { tagId: 'search', tagName: 'Search', tagOrder: 1 }
      });

      const minOrderExplain = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.findMinTagOrder()
      });
      expect(minOrderExplain.explain.usesIndex('tagOrder_1')).toBe(true);
      expect(minOrderExplain.explain.hasCollscan).toBe(false);
      expect(minOrderExplain.explain.hasSort).toBe(false);

      const updateExplain = await captureAndExplainMongoQuery({
        model,
        method: 'updateOne',
        run: () => repo.updateNameByTagId({ tagId: 'search', data: { tagName: 'Updated' } })
      });
      expect(updateExplain.explain.usesIndex('tagId_1')).toBe(true);
      expect(updateExplain.explain.hasCollscan).toBe(false);
    } finally {
      await harness.close();
    }
  });

  it('supports hybrid OceanBase+Mongo tx isolation and rejects foreign OceanBase sessions even on early returns', async () => {
    await runPhase1AHybridVerification({
      collections: [systemPluginToolTagMongoCollection],
      verify: async ({ harness, assertRejectsOceanBaseTx }) => {
        const repo = injectRepo(SystemPluginToolTagRepoToken);

        await runInTransaction(
          async (tx) => {
            await repo.create({
              data: { tagId: 'hybrid-tag', tagName: 'Hybrid', tagOrder: 0 },
              tx
            });
          },
          { repos: [SystemPluginToolTagRepoToken] }
        );
        expect((await repo.listAll()).map((item) => item.tagId)).toEqual(['hybrid-tag']);

        await assertRejectsOceanBaseTx((obTx) => repo.listAll({ tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) => repo.deleteByTagId({ tagId: '', tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) =>
          repo.updateOrders({ data: { tags: [] }, tx: obTx })
        );

        const activeSession = await harness.client.startSession();
        try {
          await expect(
            activeSession.withTransaction(async () => {
              const managed = createManagedDbSession({
                dialect: 'mongo',
                datasource: 'main',
                nativeTx: activeSession
              });
              try {
                await repo.create({
                  data: { tagId: 'aborted-tag', tagName: 'Aborted', tagOrder: -1 },
                  tx: managed.session
                });
                throw new Error('abort native session');
              } finally {
                managed.dispose('aborted');
              }
            })
          ).rejects.toThrow('abort native session');
          expect((await repo.listAll()).map((item) => item.tagId)).toEqual(['hybrid-tag']);
        } finally {
          await activeSession.endSession();
        }
      }
    });
  });

  it('fails closed across all operations in Phase 1A pure OceanBase mode', async () => {
    const repo = injectRepo(SystemPluginToolTagRepoToken);

    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () => repo.listAll(),
        () => repo.findMinTagOrder(),
        () => repo.create({ data: { tagId: 'a', tagName: 'A' } }),
        () => repo.updateNameByTagId({ tagId: 'a', data: { tagName: 'B' } }),
        () => repo.updateOrders({ data: { tags: [{ tagId: 'a', tagOrder: 1 }] } }),
        () => repo.upsertMany({ data: { tags: [{ tagId: 'a', tagName: 'A', tagOrder: 0 }] } }),
        () => repo.deleteByTagId({ tagId: 'a' })
      ]
    });
  });
});
