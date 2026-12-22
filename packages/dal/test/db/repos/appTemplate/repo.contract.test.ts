import { Schema, Types, type Model, type PipelineStage } from 'mongoose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UserTagsSchema } from '@fastgpt/global/support/user/type';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbRecordCorruptedError } from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { unwrapMongoSession } from '@fastgpt/dal/db/mongo/session';
import { closeDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  assertPhase1APureOceanBaseFailClosed,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMongoTestHarness,
  inspectMongoExplainResult,
  runPhase1AHybridVerification
} from '@fastgpt/dal/testing';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { AppTemplateRepoToken } from '@fastgpt/dal/db/repos/appTemplate/repo';
import {
  AppTemplateCollectionName,
  appTemplateMongoCollection,
  type AppTemplateDoc
} from '../../../../db/repos/appTemplate/mongo/schema';

/** 读取重载 spy 调用参数中的 options.session，兼容 Mongoose 重载未声明可选参数索引。 */
const readCallSession = (value: unknown): unknown => {
  if (typeof value === 'object' && value !== null && 'session' in value) {
    return value.session;
  }
  return undefined;
};

describe('AppTemplateRepository Phase 1A dialect, legacy schema, index & contract guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('fails closed with DbConfigurationError under pure oceanbase dialect across all methods', async () => {
    const repo = injectRepo(AppTemplateRepoToken);

    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () => repo.listAll(),
        () => repo.listTemplateIds(),
        () => repo.countByTag({ tag: 'agent' }),
        () => repo.findByTemplateId({ templateId: 'commercial-x' }),
        () => repo.findMetaByTemplateId({ templateId: 'commercial-x' }),
        () =>
          repo.create({
            templateId: 'commercial-x',
            name: 'Template X',
            type: 'advanced',
            workflow: { nodes: [], edges: [] }
          }),
        () => repo.upsertByTemplateId({ templateId: 'commercial-x', isActive: true }),
        () => repo.updateOrders({ items: [] }),
        () => repo.updateQuickTemplateFlags({ updates: [] }),
        () => repo.deleteByTemplateId({ templateId: 'commercial-x' }),
        () => repo.deleteByTag({ tag: 'agent' })
      ],
      expectedMessagePattern: /AppTemplateRepository/
    });
  });

  it('registers only mongo backend in Phase 1A even when FASTGPT_TEST_REQUIRED_OCEANBASE=1', () => {
    const backends = createContractBackends({
      mongoCollections: [appTemplateMongoCollection],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo']);
  });

  it('upgrades legacy index in place, preserves historical data tolerance, uses IXSCAN and forwards nativeTx', async () => {
    const harness = await createMongoTestHarness({ collections: [] });

    try {
      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) {
        return;
      }

      // 1. 按旧 templateSchema.ts 精确构造两参数模型与存量数据
      const LegacyAppTemplateSchema = new Schema({
        templateId: {
          type: String,
          required: true
        },
        name: String,
        intro: String,
        avatar: String,
        author: String,
        tags: {
          type: [String],
          default: undefined
        },
        type: String,
        isActive: Boolean,
        isPromoted: Boolean,
        promoteTags: {
          type: [String],
          enum: UserTagsSchema.enum
        },
        hideTags: {
          type: [String],
          enum: UserTagsSchema.enum
        },
        recommendText: String,
        userGuide: Object,
        isQuickTemplate: Boolean,
        order: {
          type: Number,
          default: -1
        },
        workflow: Object,
        experienceUrl: String
      });

      const legacyConnection = harness.client.connection.useDb(harness.client.connection.name, {
        noListener: true
      });
      const legacyModel = legacyConnection.model('app_templates', LegacyAppTemplateSchema);
      expect(legacyModel.collection.name).toBe('app_templates');
      expect(legacyModel.collection.name).toBe(appTemplateMongoCollection.name);

      await legacyModel.create({
        _id: new Types.ObjectId(createEntityId()),
        templateId: 'commercial-legacy-1',
        name: 'Legacy Commercial',
        intro: 'Legacy intro',
        avatar: '/legacy.png',
        tags: ['chat'],
        type: 'advanced',
        isActive: true,
        promoteTags: ['wecom'],
        userGuide: { type: 'markdown', content: '# Legacy Guide' },
        workflow: { nodes: [], edges: [] }
      });

      // 写入历史空值/缺失字段及未知旧枚举标签数据、仅存 order 的社区模板覆写记录
      await db.collection(AppTemplateCollectionName).insertMany([
        {
          _id: new Types.ObjectId(createEntityId()),
          templateId: 'commercial-legacy-nulls',
          name: 'Legacy Nulls',
          intro: null,
          avatar: null,
          tags: null,
          type: 'simple',
          promoteTags: ['wecom', 'legacy_removed_tag'],
          hideTags: null,
          userGuide: {},
          order: null,
          workflow: { nodes: [], edges: [] }
        },
        {
          _id: new Types.ObjectId(createEntityId()),
          templateId: 'community-legacy-override',
          order: 2,
          isPromoted: true
        }
      ]);

      // 2. 原位索引同步与零漂移校验（templateId_1 原样保留）
      const { report: syncReport, liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: appTemplateMongoCollection,
        legacyIndexes: [{ key: { templateId: 1 } }],
        expectedCreatedIndexNames: ['fg_app_templates_tags']
      });
      expect(syncReport.created.map((item) => item.indexName)).toEqual(['fg_app_templates_tags']);
      expect(syncReport.skippedExisting.map((item) => item.matchedLiveName)).toEqual([
        'templateId_1'
      ]);

      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [appTemplateMongoCollection]
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);
      expect(liveIndexes.find((idx) => idx.name === 'templateId_1')?.key).toEqual({
        templateId: 1
      });
      expect(liveIndexes.find((idx) => idx.name === 'fg_app_templates_tags')?.key).toEqual({
        tags: 1
      });

      // 3. 验证历史脏容忍与缺省语义读出
      const repo = injectRepo(AppTemplateRepoToken);
      const legacyCommercial = await repo.findByTemplateId({ templateId: 'commercial-legacy-1' });
      expect(legacyCommercial).toMatchObject({
        templateId: 'commercial-legacy-1',
        name: 'Legacy Commercial',
        order: -1,
        tags: ['chat'],
        promoteTags: ['wecom'],
        userGuide: { type: 'markdown', content: '# Legacy Guide' }
      });

      const legacyNulls = await repo.findByTemplateId({ templateId: 'commercial-legacy-nulls' });
      expect(legacyNulls).toBeDefined();
      expect(legacyNulls?.intro).toBeUndefined();
      expect(legacyNulls?.avatar).toBeUndefined();
      expect(legacyNulls?.tags).toBeUndefined();
      expect(legacyNulls?.order).toBeUndefined();
      expect(legacyNulls?.hideTags).toBeUndefined();
      expect(legacyNulls?.userGuide).toBeUndefined();
      expect(legacyNulls?.promoteTags).toEqual(['wecom']);

      const communityOverride = await repo.findByTemplateId({
        templateId: 'community-legacy-override'
      });
      expect(communityOverride).toMatchObject({
        templateId: 'community-legacy-override',
        order: 2,
        isPromoted: true
      });
      expect(communityOverride?.name).toBeUndefined();
      expect(communityOverride?.workflow).toBeUndefined();

      // 历史形态：仅 tags 为数组且包含目标标签的文档被统计；tags 为 null/缺失的旧文档不匹配也不报错
      expect(await repo.countByTag({ tag: 'chat' })).toEqual({ templateCount: 1, tagCount: 1 });
      expect(await repo.countByTag({ tag: 'missing-legacy-tag' })).toEqual({
        templateCount: 0,
        tagCount: 0
      });

      // 4. 验证 create 保留 tags 缺省（不写入 BSON 字段）与 order 默认 -1，并可被旧模型读回
      const createdNoTags = await repo.create({
        templateId: 'commercial-created-notags',
        name: 'Created No Tags',
        type: 'advanced',
        experienceUrl: 'https://demo.example.com',
        workflow: { nodes: [], edges: [] }
      });
      expect(createdNoTags.order).toBe(-1);
      expect(createdNoTags.tags).toBeUndefined();

      const rawCreatedNoTags = await db
        .collection(AppTemplateCollectionName)
        .findOne({ templateId: 'commercial-created-notags' });
      expect(rawCreatedNoTags).not.toBeNull();
      expect(Object.hasOwn(rawCreatedNoTags ?? {}, 'tags')).toBe(false);

      const oldModelReadBack = await legacyModel
        .findOne({ templateId: 'commercial-created-notags' })
        .lean();
      expect(oldModelReadBack).toMatchObject({
        templateId: 'commercial-created-notags',
        name: 'Created No Tags',
        order: -1,
        experienceUrl: 'https://demo.example.com'
      });

      // 5. 验证 upsertByTemplateId 的社区内容字段 $unset 与商业模板 null 清理
      const insertedViaUpsert = await repo.upsertByTemplateId({
        templateId: 'community-inserted-upsert',
        isActive: true,
        unsetFields: ['name', 'workflow']
      });
      expect(insertedViaUpsert).toBeNull();

      await repo.create({
        templateId: 'community-dirty-seeded',
        name: 'Should Be Unset',
        tags: ['stale'],
        type: 'workflow',
        workflow: { nodes: [], edges: [] }
      });
      const prevDirty = await repo.upsertByTemplateId({
        templateId: 'community-dirty-seeded',
        name: 'Ignored Name',
        isActive: false,
        recommendText: 'Featured',
        unsetFields: ['name', 'intro', 'avatar', 'author', 'tags', 'type', 'userGuide', 'workflow']
      });
      expect(prevDirty).toMatchObject({
        templateId: 'community-dirty-seeded',
        name: 'Should Be Unset'
      });
      const rawStripped = await db
        .collection(AppTemplateCollectionName)
        .findOne({ templateId: 'community-dirty-seeded' });
      expect(rawStripped).toMatchObject({
        templateId: 'community-dirty-seeded',
        isActive: false,
        recommendText: 'Featured'
      });
      expect(Object.hasOwn(rawStripped ?? {}, 'name')).toBe(false);
      expect(Object.hasOwn(rawStripped ?? {}, 'tags')).toBe(false);
      expect(Object.hasOwn(rawStripped ?? {}, 'workflow')).toBe(false);

      const prevCommercial = await repo.upsertByTemplateId({
        templateId: 'commercial-legacy-1',
        userGuide: null,
        intro: 'Updated intro',
        avatar: '/updated.png'
      });
      expect(prevCommercial).toMatchObject({
        templateId: 'commercial-legacy-1',
        name: 'Legacy Commercial',
        avatar: '/legacy.png'
      });
      const updatedCommercial = await repo.findByTemplateId({ templateId: 'commercial-legacy-1' });
      expect(updatedCommercial?.intro).toBe('Updated intro');
      expect(updatedCommercial?.avatar).toBe('/updated.png');
      expect(updatedCommercial?.userGuide).toBeUndefined();

      // 6. 验证 updateOrders 与 updateQuickTemplateFlags（含空批量与 upsert 开关）
      await repo.updateOrders({ items: [] });
      await repo.updateOrders({
        items: [
          {
            templateId: 'community-new-ordered',
            order: 0,
            unsetFields: ['name', 'workflow']
          },
          { templateId: 'commercial-created-notags', order: 1 }
        ]
      });
      expect((await repo.findByTemplateId({ templateId: 'community-new-ordered' }))?.order).toBe(0);
      expect(
        (await repo.findByTemplateId({ templateId: 'commercial-created-notags' }))?.order
      ).toBe(1);

      await repo.updateQuickTemplateFlags({ updates: [] });
      await repo.updateQuickTemplateFlags({
        updates: [
          { templateId: 'commercial-legacy-1', isQuickTemplate: true, upsert: false },
          { templateId: 'non-existent-no-upsert', isQuickTemplate: true, upsert: false },
          {
            templateId: 'community-quick-new',
            isQuickTemplate: true,
            upsert: true,
            unsetFields: ['name', 'workflow']
          }
        ]
      });
      expect(await repo.findByTemplateId({ templateId: 'non-existent-no-upsert' })).toBeNull();
      expect(
        (await repo.findByTemplateId({ templateId: 'community-quick-new' }))?.isQuickTemplate
      ).toBe(true);
      expect((await repo.listTemplateIds()).includes('community-quick-new')).toBe(true);

      // 7. 验证 countByTag 与 deleteByTag 统计口径一致，且 deleteByTag 不误伤 tags: null 或缺失 tags 的记录
      await repo.create({
        templateId: 'commercial-tag-delete',
        name: 'Delete Me By Tag',
        tags: ['target-tag', 'other'],
        type: 'advanced',
        workflow: { nodes: [], edges: [] }
      });
      await repo.create({
        templateId: 'commercial-tag-delete-2',
        name: 'Delete Me By Tag 2',
        tags: ['target-tag'],
        type: 'advanced',
        workflow: { nodes: [], edges: [] }
      });
      expect(await repo.countByTag({ tag: 'no-such-tag' })).toEqual({
        templateCount: 0,
        tagCount: 0
      });
      expect(await repo.countByTag({ tag: 'target-tag' })).toEqual({
        templateCount: 2,
        tagCount: 3
      });
      expect(await repo.deleteByTag({ tag: 'target-tag' })).toBe(2);
      expect(await repo.findByTemplateId({ templateId: 'commercial-tag-delete' })).toBeNull();
      expect(await repo.findByTemplateId({ templateId: 'commercial-tag-delete-2' })).toBeNull();
      expect(await repo.findByTemplateId({ templateId: 'commercial-legacy-nulls' })).not.toBeNull();
      expect(
        await repo.findByTemplateId({ templateId: 'commercial-created-notags' })
      ).not.toBeNull();

      // 8. 验证脏数据在 listAll / listTemplateIds Warn&Skip，在单条读取 fail-fast
      await db.collection(AppTemplateCollectionName).insertMany([
        {
          _id: new Types.ObjectId(createEntityId()),
          templateId: 12345,
          name: 'Bad templateId'
        },
        {
          _id: new Types.ObjectId(createEntityId()),
          templateId: 'commercial-bad-workflow',
          name: 'Bad workflow',
          workflow: 'not-an-object'
        }
      ]);
      const allSafe = await repo.listAll();
      expect(allSafe.some((row) => row.templateId === 'commercial-bad-workflow')).toBe(false);
      await expect(
        repo.findByTemplateId({ templateId: 'commercial-bad-workflow' })
      ).rejects.toThrow(DbRecordCorruptedError);
      await db
        .collection(AppTemplateCollectionName)
        .deleteMany({ templateId: { $in: [12345, 'commercial-bad-workflow'] } });

      // 8b. 写入 1001 条模板（超出 1000 默认批大小）与批边界坏数据，验证分批游标全量读取与跨批排序不截断
      const bulkTemplates = Array.from({ length: 1001 }, (_, idx) => ({
        _id: new Types.ObjectId(),
        templateId: `commercial-bulk-${idx}`,
        name: `Bulk ${idx}`,
        type: 'advanced',
        order: idx === 1000 ? -100 : 200 + idx,
        workflow: { nodes: [], edges: [] }
      }));
      await db.collection(AppTemplateCollectionName).insertMany(bulkTemplates);
      const bulkAll = await repo.listAll();
      const bulkIds = await repo.listTemplateIds();
      const bulkOrdered = bulkAll.filter((row) => row.templateId.startsWith('commercial-bulk-'));
      expect(bulkOrdered).toHaveLength(1001);
      expect(bulkOrdered[0]?.templateId).toBe('commercial-bulk-1000');
      expect(bulkIds.filter((id) => id.startsWith('commercial-bulk-'))).toHaveLength(1001);
      expect(bulkIds).toContain('commercial-bulk-1000');

      const tinyBatched = await repo.listAll({ batchSize: 2 });
      expect(tinyBatched.length).toBe(bulkAll.length);

      await db
        .collection(AppTemplateCollectionName)
        .deleteMany({ templateId: { $regex: '^commercial-bulk-' } });

      // 9. 写入样本数据后验证显式投影、readPreference 与 explain 索引命中（IXSCAN）
      const extraTemplates = Array.from({ length: 24 }, (_, idx) => ({
        _id: new Types.ObjectId(),
        templateId: `commercial-sample-${idx}`,
        name: `Sample ${idx}`,
        type: 'advanced',
        order: 100 + idx,
        workflow: { nodes: [], edges: [] }
      }));
      const taggedSamples = Array.from({ length: 5 }, (_, idx) => ({
        _id: new Types.ObjectId(),
        templateId: `commercial-tag-sample-${idx}`,
        name: `Tag Sample ${idx}`,
        tags: ['explain-tag', `extra-tag-${idx}`],
        type: 'advanced',
        workflow: { nodes: [], edges: [] }
      }));
      await db
        .collection(AppTemplateCollectionName)
        .insertMany([...extraTemplates, ...taggedSamples]);

      const model = getDbRuntime().bindMongoModel<AppTemplateDoc, Model<AppTemplateDoc>>(
        appTemplateMongoCollection
      );

      const findSpy = vi.spyOn(model, 'find');
      const findOneSpy = vi.spyOn(model, 'findOne');
      try {
        await repo.listAll();
        const primaryListQuery = findSpy.mock.results[0];
        if (primaryListQuery?.type === 'return') {
          expect(primaryListQuery.value.getOptions().readPreference).toBe('primary');
        }

        await repo.listAll({ useReadReplica: true });
        const replicaListQuery = findSpy.mock.results[1];
        if (replicaListQuery?.type === 'return') {
          expect(replicaListQuery.value.getOptions().readPreference).toBe('secondaryPreferred');
        }

        await repo.listTemplateIds();
        const idQuery = findSpy.mock.results[2];
        if (idQuery?.type === 'return') {
          expect(idQuery.value.projection()).toEqual({ _id: 1, templateId: 1 });
        }

        await repo.findMetaByTemplateId({ templateId: 'commercial-sample-0' });
        const metaQuery = findOneSpy.mock.results[0];
        if (metaQuery?.type === 'return') {
          expect(metaQuery.value.projection()).toEqual({
            _id: 1,
            templateId: 1,
            name: 1,
            avatar: 1
          });
        }
      } finally {
        findSpy.mockRestore();
        findOneSpy.mockRestore();
      }

      const byIdPlan = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.findByTemplateId({ templateId: 'commercial-sample-5' })
      });
      expect(byIdPlan.explain.hasCollscan).toBe(false);
      expect(byIdPlan.explain.usesIndex('templateId_1')).toBe(true);

      const metaPlan = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.findMetaByTemplateId({ templateId: 'commercial-sample-5' })
      });
      expect(metaPlan.explain.hasCollscan).toBe(false);
      expect(metaPlan.explain.usesIndex('templateId_1')).toBe(true);

      const upsertPlan = await captureAndExplainMongoQuery({
        model,
        method: 'findOneAndUpdate',
        run: () =>
          repo.upsertByTemplateId({
            templateId: 'commercial-sample-5',
            intro: 'explain upsert'
          })
      });
      expect(upsertPlan.explain.hasCollscan).toBe(false);
      expect(upsertPlan.explain.usesIndex('templateId_1')).toBe(true);

      const deleteExplainFilter = await (async () => {
        const findOneAndDeleteSpy = vi.spyOn(model, 'findOneAndDelete');
        try {
          const deletedMeta = await repo.deleteByTemplateId({ templateId: 'commercial-sample-5' });
          expect(deletedMeta).toMatchObject({
            templateId: 'commercial-sample-5',
            name: 'Sample 5'
          });
          return findOneAndDeleteSpy.mock.calls[0]?.[0];
        } finally {
          findOneAndDeleteSpy.mockRestore();
        }
      })();
      expect(deleteExplainFilter).toEqual({ templateId: 'commercial-sample-5' });
      const deleteRawExplain = await model
        .find(deleteExplainFilter ?? {}, { _id: 1 })
        .explain('executionStats');
      const deleteExplain = inspectMongoExplainResult(deleteRawExplain);
      expect(deleteExplain.hasCollscan).toBe(false);
      expect(deleteExplain.usesIndex('templateId_1')).toBe(true);
      expect(await repo.deleteByTemplateId({ templateId: 'commercial-sample-5' })).toBeNull();

      const aggregateSpy = vi.spyOn(model, 'aggregate');
      let countPipeline: PipelineStage[] | undefined;
      try {
        expect(await repo.countByTag({ tag: 'explain-tag' })).toEqual({
          templateCount: 5,
          tagCount: 10
        });
        countPipeline = aggregateSpy.mock.calls[0]?.[0];
      } finally {
        aggregateSpy.mockRestore();
      }
      expect(countPipeline).toBeDefined();
      const countRawExplain = await model.aggregate(countPipeline!).explain('executionStats');
      const countExplain = inspectMongoExplainResult(countRawExplain);
      expect(countExplain.hasCollscan).toBe(false);
      expect(countExplain.usesIndex('fg_app_templates_tags')).toBe(true);

      // 10. 验证事务内 nativeTx (.session) 透传与回滚语义
      const findTxSpy = vi.spyOn(model, 'find');
      const findOneTxSpy = vi.spyOn(model, 'findOne');
      const createTxSpy = vi.spyOn(model, 'create');
      const findOneAndUpdateTxSpy = vi.spyOn(model, 'findOneAndUpdate');
      const bulkWriteTxSpy = vi.spyOn(model, 'bulkWrite');
      const findOneAndDeleteTxSpy = vi.spyOn(model, 'findOneAndDelete');
      const deleteManyTxSpy = vi.spyOn(model, 'deleteMany');

      try {
        await runInTransaction(
          async (tx) => {
            const expectedSession = unwrapMongoSession(tx, 'main');
            expect(expectedSession).toBeDefined();

            await repo.create({
              templateId: 'commercial-tx-1',
              name: 'Tx Template',
              tags: ['tx-tag'],
              type: 'advanced',
              workflow: { nodes: [], edges: [] },
              tx
            });
            await repo.upsertByTemplateId({
              templateId: 'commercial-tx-1',
              intro: 'In tx',
              tx
            });
            await repo.updateOrders({
              items: [{ templateId: 'commercial-tx-1', order: 0 }],
              tx
            });
            await repo.updateQuickTemplateFlags({
              updates: [{ templateId: 'commercial-tx-1', isQuickTemplate: true }],
              tx
            });
            await repo.findByTemplateId({ templateId: 'commercial-tx-1', tx });
            await repo.findMetaByTemplateId({ templateId: 'commercial-tx-1', tx });
            await repo.listAll({ tx });
            await repo.listTemplateIds({ tx });
            await repo.deleteByTag({ tag: 'tx-tag', tx });
            await repo.deleteByTemplateId({ templateId: 'commercial-tx-1', tx });

            expect(readCallSession(createTxSpy.mock.calls[0]?.at(1))).toBe(expectedSession);
            expect(readCallSession(findOneAndUpdateTxSpy.mock.calls[0]?.at(2))).toBe(
              expectedSession
            );
            expect(readCallSession(bulkWriteTxSpy.mock.calls[0]?.at(1))).toBe(expectedSession);
            expect(readCallSession(bulkWriteTxSpy.mock.calls[1]?.at(1))).toBe(expectedSession);
            expect(readCallSession(findOneTxSpy.mock.calls[0]?.at(2))).toBe(expectedSession);
            expect(readCallSession(findOneTxSpy.mock.calls[1]?.at(2))).toBe(expectedSession);
            expect(readCallSession(findTxSpy.mock.calls[0]?.at(2))).toBe(expectedSession);
            expect(readCallSession(findTxSpy.mock.calls[1]?.at(2))).toBe(expectedSession);
            expect(readCallSession(deleteManyTxSpy.mock.calls[0]?.at(1))).toBe(expectedSession);
            expect(readCallSession(findOneAndDeleteTxSpy.mock.calls[0]?.at(1))).toBe(
              expectedSession
            );
          },
          { repos: [AppTemplateRepoToken] }
        );
      } finally {
        findTxSpy.mockRestore();
        findOneTxSpy.mockRestore();
        createTxSpy.mockRestore();
        findOneAndUpdateTxSpy.mockRestore();
        bulkWriteTxSpy.mockRestore();
        findOneAndDeleteTxSpy.mockRestore();
        deleteManyTxSpy.mockRestore();
      }

      await expect(
        runInTransaction(
          async (tx) => {
            await repo.create({
              templateId: 'commercial-rollback',
              name: 'Should Rollback',
              type: 'advanced',
              workflow: { nodes: [], edges: [] },
              tx
            });
            throw new Error('force rollback');
          },
          { repos: [AppTemplateRepoToken] }
        )
      ).rejects.toThrow('force rollback');
      expect(await repo.findByTemplateId({ templateId: 'commercial-rollback' })).toBeNull();
    } finally {
      await harness.close();
    }
  });

  it('routes to fallbackMongo in OceanBase hybrid mode and rejects OceanBase/log DbSessions', async () => {
    await runPhase1AHybridVerification({
      collections: [appTemplateMongoCollection],
      verify: async ({ getOceanBaseTxCalls, assertRejectsOceanBaseTx }) => {
        const repo = injectRepo(AppTemplateRepoToken);

        const created = await runInTransaction(
          async (mongoTx) =>
            repo.create({
              templateId: 'commercial-hybrid',
              name: 'Hybrid Template',
              tags: ['hybrid-tag'],
              type: 'advanced',
              workflow: { nodes: [], edges: [] },
              tx: mongoTx
            }),
          { repos: [AppTemplateRepoToken] }
        );
        expect(created.templateId).toBe('commercial-hybrid');
        expect(getOceanBaseTxCalls()).toBe(0);

        await expect(
          runInTransaction(
            async (mongoTx) => {
              await repo.deleteByTemplateId({ templateId: 'commercial-hybrid', tx: mongoTx });
              throw new Error('simulated hybrid rollback');
            },
            { repos: [AppTemplateRepoToken] }
          )
        ).rejects.toThrow('simulated hybrid rollback');
        expect(await repo.findByTemplateId({ templateId: 'commercial-hybrid' })).not.toBeNull();
        expect(getOceanBaseTxCalls()).toBe(0);

        await assertRejectsOceanBaseTx((obTx) => repo.listAll({ tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) => repo.listTemplateIds({ tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) => repo.countByTag({ tag: 'hybrid-tag', tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) => repo.countByTag({ tag: '', tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) =>
          repo.findByTemplateId({ templateId: 'commercial-hybrid', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.findMetaByTemplateId({ templateId: 'commercial-hybrid', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.create({
            templateId: 'commercial-ob-reject',
            name: 'OB Reject',
            type: 'advanced',
            workflow: { nodes: [], edges: [] },
            tx: obTx
          })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.upsertByTemplateId({ templateId: 'commercial-hybrid', isActive: false, tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) => repo.updateOrders({ items: [], tx: obTx }));
        await assertRejectsOceanBaseTx((obTx) =>
          repo.updateQuickTemplateFlags({ updates: [], tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) =>
          repo.deleteByTemplateId({ templateId: 'commercial-hybrid', tx: obTx })
        );
        await assertRejectsOceanBaseTx((obTx) => repo.deleteByTag({ tag: 'hybrid-tag', tx: obTx }));

        const expectRejectsLogTx = async (
          fn: (logTx: Parameters<Parameters<typeof runInTransaction>[0]>[0]) => Promise<unknown>
        ) => {
          await expect(
            runInTransaction(fn, { dialect: 'mongo', datasource: 'log' })
          ).rejects.toThrow(/datasource mismatch/i);
        };

        await expectRejectsLogTx((logTx) => repo.listAll({ tx: logTx }));
        await expectRejectsLogTx((logTx) => repo.listTemplateIds({ tx: logTx }));
        await expectRejectsLogTx((logTx) => repo.countByTag({ tag: 'hybrid-tag', tx: logTx }));
        await expectRejectsLogTx((logTx) => repo.countByTag({ tag: '', tx: logTx }));
        await expectRejectsLogTx((logTx) =>
          repo.findByTemplateId({ templateId: 'commercial-hybrid', tx: logTx })
        );
        await expectRejectsLogTx((logTx) =>
          repo.findMetaByTemplateId({ templateId: 'commercial-hybrid', tx: logTx })
        );
        await expectRejectsLogTx((logTx) =>
          repo.create({
            templateId: 'commercial-log-reject',
            name: 'Log Reject',
            type: 'advanced',
            workflow: { nodes: [], edges: [] },
            tx: logTx
          })
        );
        await expectRejectsLogTx((logTx) =>
          repo.upsertByTemplateId({ templateId: 'commercial-hybrid', isActive: false, tx: logTx })
        );
        await expectRejectsLogTx((logTx) => repo.updateOrders({ items: [], tx: logTx }));
        await expectRejectsLogTx((logTx) =>
          repo.updateQuickTemplateFlags({ updates: [], tx: logTx })
        );
        await expectRejectsLogTx((logTx) =>
          repo.deleteByTemplateId({ templateId: 'commercial-hybrid', tx: logTx })
        );
        await expectRejectsLogTx((logTx) => repo.deleteByTag({ tag: 'hybrid-tag', tx: logTx }));
      }
    });
  });
});
