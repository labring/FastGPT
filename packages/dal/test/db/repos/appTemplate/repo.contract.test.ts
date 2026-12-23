import { sql } from 'kysely';
import { Schema, Types, type Model } from 'mongoose';
import {
  afterAll,
  afterEach,
  assert,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from 'vitest';
import { UserTagsEnum, UserTagsSchema } from '@fastgpt/global/support/user/type';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { WorkflowTemplateBasicTypeSchema } from '@fastgpt/global/core/workflow/type';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbBoundedDeleteBudgetError,
  DbConfigurationError,
  DbRecordCorruptedError
} from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { unwrapMongoSession } from '@fastgpt/dal/db/mongo/session';
import { getOceanBaseExecutor } from '@fastgpt/dal/db/oceanbase/base';
import { coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  createOceanBaseExplainCapture,
  inspectMongoExplainResult,
  withOceanBaseQueryInterceptor,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { AppTemplateRepoToken } from '@fastgpt/dal/db/repos/appTemplate/repo';
import {
  CreateAppTemplateWriteSchema,
  type AppTemplateRecord
} from '@fastgpt/dal/db/repos/appTemplate/repo.type';
import {
  AppTemplateCollectionName,
  appTemplateMongoCollection,
  type AppTemplateDoc
} from '../../../../db/repos/appTemplate/mongo/schema';
import {
  APP_TEMPLATE_OCEANBASE_DDL,
  APP_TEMPLATE_TAG_OCEANBASE_DDL,
  AppTemplateTableName,
  AppTemplateTagTableName
} from '../../../../db/repos/appTemplate/oceanbase/table';

describe('AppTemplateRepository OceanBase DDL & L0 SQL behavior', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('declares parent + app_template_tags OceanBase DDLs and registers dual backends', () => {
    expect(APP_TEMPLATE_OCEANBASE_DDL).toContain('CREATE TABLE IF NOT EXISTS `app_templates`');
    expect(APP_TEMPLATE_OCEANBASE_DDL).toContain('`template_id` MEDIUMTEXT NOT NULL');
    expect(APP_TEMPLATE_OCEANBASE_DDL).toContain(
      '`template_id_hash` CHAR(64) GENERATED ALWAYS AS (SHA2(`template_id`, 256)) STORED NOT NULL'
    );
    expect(APP_TEMPLATE_OCEANBASE_DDL).toContain('`type` MEDIUMTEXT NULL');
    expect(APP_TEMPLATE_OCEANBASE_DDL).toContain('`has_tags` TINYINT(1) NOT NULL DEFAULT 0');
    expect(APP_TEMPLATE_OCEANBASE_DDL).toContain(
      'KEY `fg_app_tpl_template_id_hash` (`template_id_hash`)'
    );
    expect(APP_TEMPLATE_OCEANBASE_DDL).not.toContain('UNIQUE KEY `fg_app_tpl_template_id_hash`');
    expect(APP_TEMPLATE_OCEANBASE_DDL).toContain('DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;');

    expect(APP_TEMPLATE_TAG_OCEANBASE_DDL).toContain(
      'CREATE TABLE IF NOT EXISTS `app_template_tags`'
    );
    expect(APP_TEMPLATE_TAG_OCEANBASE_DDL).toContain('`tag` MEDIUMTEXT NOT NULL');
    expect(APP_TEMPLATE_TAG_OCEANBASE_DDL).toContain(
      '`tag_hash` CHAR(64) GENERATED ALWAYS AS (SHA2(`tag`, 256)) STORED NOT NULL'
    );
    expect(APP_TEMPLATE_TAG_OCEANBASE_DDL).toContain(
      'PRIMARY KEY (`template_row_id`, `tag_order`)'
    );
    expect(APP_TEMPLATE_TAG_OCEANBASE_DDL).toContain(
      'KEY `fg_app_tpl_tags_tag_hash` (`tag_hash`, `template_row_id`)'
    );

    const backends = createContractBackends({
      mongoCollections: [appTemplateMongoCollection],
      oceanBaseTables: [AppTemplateTableName, AppTemplateTagTableName],
      oceanBaseDdls: coreOceanBaseDdls,
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });
    expect(backends.map((entry) => entry.name)).toEqual(['mongo', 'oceanbase']);
  });

  it('compiles OceanBase Kysely queries and rejects cross-dialect / log DbSessions across all methods', async () => {
    const id1 = createEntityId();

    const { db, queries } = createMockOceanBaseKysely((q) => {
      if (q.sql.startsWith('select')) {
        if (q.sql.toLowerCase().includes('count(*)')) {
          return { rows: [{ template_count: '1', tag_count: '2' }] };
        }
        return {
          rows: [
            {
              _id: id1,
              template_id: 'tpl-1',
              name: 'Template 1',
              intro: null,
              avatar: null,
              author: null,
              has_tags: 1,
              type: 'advanced',
              is_active: 1,
              is_promoted: null,
              promote_tags: null,
              hide_tags: null,
              recommend_text: null,
              experience_url: null,
              user_guide: null,
              is_quick_template: 0,
              sort_order: -1,
              workflow: { nodes: [], edges: [] },
              tag: 'agent'
            }
          ]
        };
      }
      return { rows: [], numAffectedRows: 1n };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db,
      transactionRunner: async ({ execute }) => execute(db)
    });

    const repo = injectRepo(AppTemplateRepoToken);
    const found = await repo.findByTemplateId({ templateId: 'tpl-1' });
    expect(found?.tags).toEqual(['agent']);
    expect(found?.isActive).toBe(true);
    expect(found?.isQuickTemplate).toBe(false);
    expect(queries).toHaveLength(1);
    expect(queries[0]?.sql.toLowerCase()).toContain('left join `app_template_tags`');
    expect(queries[0]?.sql.toLowerCase()).toContain('`template_id_hash` = ?');

    expect(await repo.countByTag({ tag: 'agent' })).toEqual({ templateCount: 1, tagCount: 2 });
    const countQuery = queries.find((q) => q.sql.toLowerCase().includes('count(*)'));
    expect(countQuery?.sql.toLowerCase()).toContain('distinct');
    expect(countQuery?.sql.toLowerCase()).toContain('`tag_hash` = ?');

    const foreignMongoSession = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    }).session;
    const logSession = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'log',
      nativeTx: {}
    }).session;

    await expect(repo.listAll({ tx: foreignMongoSession })).rejects.toThrow(
      /DbSession dialect mismatch/
    );
    await expect(repo.listTemplateIds({ tx: foreignMongoSession })).rejects.toThrow(
      /DbSession dialect mismatch/
    );
    await expect(repo.countByTag({ tag: 'agent', tx: foreignMongoSession })).rejects.toThrow(
      /DbSession dialect mismatch/
    );
    await expect(repo.countByTag({ tag: '', tx: foreignMongoSession })).rejects.toThrow(
      /DbSession dialect mismatch/
    );
    await expect(
      repo.findByTemplateId({ templateId: 'tpl-1', tx: foreignMongoSession })
    ).rejects.toThrow(/DbSession dialect mismatch/);
    await expect(
      repo.findMetaByTemplateId({ templateId: 'tpl-1', tx: foreignMongoSession })
    ).rejects.toThrow(/DbSession dialect mismatch/);
    await expect(
      repo.create({
        templateId: 'tpl-new',
        name: 'T',
        type: 'advanced',
        workflow: { nodes: [], edges: [] },
        tx: foreignMongoSession
      })
    ).rejects.toThrow(/DbSession dialect mismatch/);
    await expect(
      repo.upsertByTemplateId({ templateId: 'tpl-1', isActive: false, tx: foreignMongoSession })
    ).rejects.toThrow(/DbSession dialect mismatch/);
    await expect(repo.updateOrders({ items: [], tx: foreignMongoSession })).rejects.toThrow(
      /DbSession dialect mismatch/
    );
    await expect(
      repo.updateQuickTemplateFlags({ updates: [], tx: foreignMongoSession })
    ).rejects.toThrow(/DbSession dialect mismatch/);
    await expect(
      repo.deleteByTemplateId({ templateId: 'tpl-1', tx: foreignMongoSession })
    ).rejects.toThrow(/DbSession dialect mismatch/);
    await expect(repo.deleteByTag({ tag: 'agent', tx: foreignMongoSession })).rejects.toThrow(
      /DbSession dialect mismatch/
    );

    await expect(repo.listAll({ tx: logSession })).rejects.toThrow(/datasource mismatch/i);
    await expect(repo.listTemplateIds({ tx: logSession })).rejects.toThrow(/datasource mismatch/i);
    await expect(repo.countByTag({ tag: 'agent', tx: logSession })).rejects.toThrow(
      /datasource mismatch/i
    );
    await expect(repo.countByTag({ tag: '', tx: logSession })).rejects.toThrow(
      /datasource mismatch/i
    );
    await expect(repo.findByTemplateId({ templateId: 'tpl-1', tx: logSession })).rejects.toThrow(
      /datasource mismatch/i
    );
    await expect(
      repo.findMetaByTemplateId({ templateId: 'tpl-1', tx: logSession })
    ).rejects.toThrow(/datasource mismatch/i);
    await expect(
      repo.create({
        templateId: 'tpl-new',
        name: 'T',
        type: 'advanced',
        workflow: { nodes: [], edges: [] },
        tx: logSession
      })
    ).rejects.toThrow(/datasource mismatch/i);
    await expect(
      repo.upsertByTemplateId({ templateId: 'tpl-1', isActive: false, tx: logSession })
    ).rejects.toThrow(/datasource mismatch/i);
    await expect(repo.updateOrders({ items: [], tx: logSession })).rejects.toThrow(
      /datasource mismatch/i
    );
    await expect(repo.updateQuickTemplateFlags({ updates: [], tx: logSession })).rejects.toThrow(
      /datasource mismatch/i
    );
    await expect(repo.deleteByTemplateId({ templateId: 'tpl-1', tx: logSession })).rejects.toThrow(
      /datasource mismatch/i
    );
    await expect(repo.deleteByTag({ tag: 'agent', tx: logSession })).rejects.toThrow(
      /datasource mismatch/i
    );

    const cachedRepo = AppTemplateRepoToken.resolveFactory('oceanbase')(getDbRuntime('oceanbase'));
    await closeDbRuntime();
    await expect(cachedRepo.listAll()).rejects.toThrow(DbConfigurationError);
  });
});

describe('AppTemplateRepository dual-engine live contract (MongoDB + OceanBase/SeekDB)', () => {
  const backends = createContractBackends({
    mongoCollections: [appTemplateMongoCollection],
    oceanBaseTables: [AppTemplateTableName, AppTemplateTagTableName],
    oceanBaseDdls: [APP_TEMPLATE_OCEANBASE_DDL, APP_TEMPLATE_TAG_OCEANBASE_DDL]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(AppTemplateRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      }, 120_000);

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      }, 60_000);

      it('supports create, tags vs undefined semantics, unsetFields, order/quick-template updates, and cascade deletes', async () => {
        const noTags = await repo.create({
          templateId: 'tpl-no-tags',
          name: 'No Tags',
          intro: null,
          avatar: '/imgs/no-tags.png',
          type: 'advanced',
          workflow: { nodes: [], edges: [] }
        });
        expect(noTags.order).toBe(-1);
        expect(noTags.tags).toBeUndefined();
        expect(noTags.promoteTags).toEqual([]);
        expect(noTags.hideTags).toEqual([]);
        expect(await repo.findByTemplateId({ templateId: 'tpl-no-tags' })).toMatchObject({
          order: -1,
          promoteTags: [],
          hideTags: []
        });

        const emptyTags = await repo.create({
          templateId: 'tpl-empty-tags',
          name: 'Empty Tags',
          tags: [],
          type: 'simple',
          promoteTags: [UserTagsEnum.wecom],
          userGuide: { type: 'markdown', content: 'Guide' },
          order: 5,
          workflow: { nodes: [], edges: [] }
        });
        expect(emptyTags.tags).toEqual([]);

        const withTags = await repo.create({
          templateId: 'tpl-with-tags',
          name: 'With Tags',
          tags: ['writing', 'coding', 'writing'],
          type: 'advanced',
          order: 1,
          workflow: { nodes: [], edges: [] }
        });
        expect(withTags.tags).toEqual(['writing', 'coding', 'writing']);
        expect(await repo.countByTag({ tag: 'writing' })).toEqual({
          templateCount: 1,
          tagCount: 3
        });
        expect(await repo.countByTag({ tag: 'missing-tag' })).toEqual({
          templateCount: 0,
          tagCount: 0
        });

        const duplicateCreated = await repo.create({
          templateId: 'tpl-with-tags',
          name: 'Duplicate',
          type: 'advanced',
          workflow: { nodes: [], edges: [] }
        });
        expect(duplicateCreated._id).not.toBe(withTags._id);
        expect(duplicateCreated.templateId).toBe('tpl-with-tags');
        expect(duplicateCreated.promoteTags).toEqual([]);
        expect(duplicateCreated.hideTags).toEqual([]);
        expect(duplicateCreated.order).toBe(-1);
        expect(await repo.deleteByTemplateId({ templateId: 'tpl-with-tags' })).not.toBeNull();
        expect(await repo.deleteByTemplateId({ templateId: 'tpl-with-tags' })).not.toBeNull();
        const restoredWithTags = await repo.create({
          templateId: 'tpl-with-tags',
          name: 'With Tags',
          tags: ['writing', 'coding', 'writing'],
          type: 'advanced',
          order: 1,
          workflow: { nodes: [], edges: [] }
        });
        expect(restoredWithTags.tags).toEqual(['writing', 'coding', 'writing']);

        const listed = await repo.listAll({ batchSize: 1 });
        expect(listed.map((r) => r.templateId)).toEqual([
          'tpl-no-tags',
          'tpl-with-tags',
          'tpl-empty-tags'
        ]);
        expect(listed[0]?.tags).toBeUndefined();
        expect(listed[1]?.tags).toEqual(['writing', 'coding', 'writing']);
        expect(listed[2]?.tags).toEqual([]);

        // upsertByTemplateId：新建返回 null；更新返回旧元信息并正确处理 unsetFields + userGuide: null
        const firstUpsertMeta = await repo.upsertByTemplateId({
          templateId: 'community-1',
          name: 'Community',
          isActive: true,
          unsetFields: ['name', 'workflow', 'tags']
        });
        expect(firstUpsertMeta).toBeNull();
        const firstUpsertDoc = await repo.findByTemplateId({ templateId: 'community-1' });
        expect(firstUpsertDoc).toMatchObject({
          templateId: 'community-1',
          isActive: true,
          order: -1,
          promoteTags: [],
          hideTags: []
        });
        expect(firstUpsertDoc?.tags).toBeUndefined();

        const beforeMeta = await repo.upsertByTemplateId({
          templateId: 'tpl-empty-tags',
          name: 'Updated Name',
          tags: ['new-tag'],
          userGuide: null,
          unsetFields: ['intro', 'workflow']
        });
        expect(beforeMeta).toEqual({
          _id: emptyTags._id,
          templateId: 'tpl-empty-tags',
          name: 'Empty Tags',
          avatar: undefined
        });

        const updatedEmpty = await repo.findByTemplateId({ templateId: 'tpl-empty-tags' });
        expect(updatedEmpty?.name).toBe('Updated Name');
        expect(updatedEmpty?.tags).toEqual(['new-tag']);
        expect(updatedEmpty?.userGuide).toBeUndefined();
        expect(updatedEmpty?.workflow).toBeUndefined();
        expect(updatedEmpty?.order).toBe(5);
        expect(await repo.countByTag({ tag: 'new-tag' })).toEqual({
          templateCount: 1,
          tagCount: 1
        });

        await repo.updateOrders({
          items: [
            { templateId: 'tpl-no-tags', order: 20 },
            { templateId: 'tpl-empty-tags', order: 2, unsetFields: ['tags'] },
            { templateId: 'community-order-only', order: -10, unsetFields: ['name', 'tags'] }
          ]
        });
        const afterOrderUpdate = await repo.findByTemplateId({ templateId: 'tpl-empty-tags' });
        expect(afterOrderUpdate?.order).toBe(2);
        expect(afterOrderUpdate?.tags).toBeUndefined();
        expect(await repo.countByTag({ tag: 'new-tag' })).toEqual({
          templateCount: 0,
          tagCount: 0
        });

        await repo.updateQuickTemplateFlags({
          updates: [
            { templateId: 'tpl-no-tags', isQuickTemplate: true },
            { templateId: 'non-existent-no-upsert', isQuickTemplate: true, upsert: false },
            {
              templateId: 'community-quick-upsert',
              isQuickTemplate: true,
              upsert: true,
              unsetFields: ['tags']
            }
          ]
        });
        expect((await repo.findByTemplateId({ templateId: 'tpl-no-tags' }))?.isQuickTemplate).toBe(
          true
        );
        expect(await repo.findByTemplateId({ templateId: 'non-existent-no-upsert' })).toBeNull();
        expect(await repo.findByTemplateId({ templateId: 'community-quick-upsert' })).toMatchObject(
          {
            isQuickTemplate: true,
            order: -1,
            promoteTags: [],
            hideTags: []
          }
        );
        expect(await repo.findByTemplateId({ templateId: 'community-order-only' })).toMatchObject({
          order: -10,
          promoteTags: [],
          hideTags: []
        });

        const deletedMeta = await repo.deleteByTemplateId({ templateId: 'tpl-no-tags' });
        expect(deletedMeta?._id).toBe(noTags._id);
        expect(await repo.findByTemplateId({ templateId: 'tpl-no-tags' })).toBeNull();

        expect(await repo.deleteByTag({ tag: 'writing' })).toBe(1);
        expect(await repo.findByTemplateId({ templateId: 'tpl-with-tags' })).toBeNull();
        expect(await repo.findMetaByTemplateId({ templateId: 'community-1' })).not.toBeNull();
        expect(await repo.countByTag({ tag: 'writing' })).toEqual({
          templateCount: 0,
          tagCount: 0
        });
      });

      it('minimizes empty plain objects in create workflow (1:1 with Mongoose) while preserving them in upsertByTemplateId', async () => {
        const emptyChatConfigWorkflow = {
          nodes: [],
          edges: [],
          chatConfig: {}
        };
        const nestedEmptyConfigWorkflow = {
          nodes: [],
          edges: [],
          chatConfig: {
            welcomeText: 'hello',
            welcomeConfig: {},
            fileSelectConfig: {}
          }
        };

        const createdEmpty = await repo.create({
          templateId: 'tpl-min-empty',
          name: 'Min Empty',
          type: 'advanced',
          workflow: emptyChatConfigWorkflow
        });
        expect(createdEmpty.workflow).toEqual({ nodes: [], edges: [] });
        expect(await repo.findByTemplateId({ templateId: 'tpl-min-empty' })).toMatchObject({
          workflow: { nodes: [], edges: [] }
        });

        const createdNested = await repo.create({
          templateId: 'tpl-min-nested',
          name: 'Min Nested',
          type: 'advanced',
          workflow: nestedEmptyConfigWorkflow
        });
        expect(createdNested.workflow).toEqual({
          nodes: [],
          edges: [],
          chatConfig: { welcomeText: 'hello' }
        });
        expect(await repo.findByTemplateId({ templateId: 'tpl-min-nested' })).toMatchObject({
          workflow: {
            nodes: [],
            edges: [],
            chatConfig: { welcomeText: 'hello' }
          }
        });

        const listed = await repo.listAll({ batchSize: 10 });
        const byId = new Map(listed.map((row) => [row.templateId, row]));
        expect(byId.get('tpl-min-empty')?.workflow).toEqual({ nodes: [], edges: [] });
        expect(byId.get('tpl-min-nested')?.workflow).toEqual({
          nodes: [],
          edges: [],
          chatConfig: { welcomeText: 'hello' }
        });

        // upsertByTemplateId 对齐 Mongo findOneAndUpdate：更新与新建均保留空纯对象不裁剪
        await repo.upsertByTemplateId({
          templateId: 'tpl-min-empty',
          workflow: emptyChatConfigWorkflow
        });
        expect((await repo.findByTemplateId({ templateId: 'tpl-min-empty' }))?.workflow).toEqual({
          nodes: [],
          edges: [],
          chatConfig: {}
        });

        await repo.upsertByTemplateId({
          templateId: 'tpl-min-nested',
          workflow: nestedEmptyConfigWorkflow
        });
        expect((await repo.findByTemplateId({ templateId: 'tpl-min-nested' }))?.workflow).toEqual({
          nodes: [],
          edges: [],
          chatConfig: {
            welcomeText: 'hello',
            welcomeConfig: {},
            fileSelectConfig: {}
          }
        });

        await repo.upsertByTemplateId({
          templateId: 'tpl-min-upsert-insert',
          name: 'Upsert Insert',
          type: 'advanced',
          workflow: nestedEmptyConfigWorkflow
        });
        expect(
          (await repo.findByTemplateId({ templateId: 'tpl-min-upsert-insert' }))?.workflow
        ).toEqual({
          nodes: [],
          edges: [],
          chatConfig: {
            welcomeText: 'hello',
            welcomeConfig: {},
            fileSelectConfig: {}
          }
        });

        // 全空纯对象 workflow（{} 与 { chatConfig: {} }）在 create 后对齐 Mongoose minimize: true 返回 undefined，
        // 而 upsertByTemplateId 更新与新建均保留原空对象。
        const allEmptyWorkflow = CreateAppTemplateWriteSchema.shape.workflow.parse({});
        const nestedAllEmptyWorkflow = CreateAppTemplateWriteSchema.shape.workflow.parse({
          chatConfig: {}
        });

        const allEmptyCreated = await repo.create({
          templateId: 'tpl-min-all-empty',
          name: 'Min All Empty',
          type: 'advanced',
          workflow: allEmptyWorkflow
        });
        expect(allEmptyCreated.workflow).toBeUndefined();
        expect(
          (await repo.findByTemplateId({ templateId: 'tpl-min-all-empty' }))?.workflow
        ).toBeUndefined();

        const nestedAllEmptyCreated = await repo.create({
          templateId: 'tpl-min-nested-all-empty',
          name: 'Min Nested All Empty',
          type: 'advanced',
          workflow: nestedAllEmptyWorkflow
        });
        expect(nestedAllEmptyCreated.workflow).toBeUndefined();
        expect(
          (await repo.findByTemplateId({ templateId: 'tpl-min-nested-all-empty' }))?.workflow
        ).toBeUndefined();

        const listedAfterAllEmpty = new Map(
          (await repo.listAll({ batchSize: 10 })).map((row) => [row.templateId, row])
        );
        expect(listedAfterAllEmpty.get('tpl-min-all-empty')?.workflow).toBeUndefined();
        expect(listedAfterAllEmpty.get('tpl-min-nested-all-empty')?.workflow).toBeUndefined();

        await repo.upsertByTemplateId({
          templateId: 'tpl-min-all-empty',
          workflow: allEmptyWorkflow
        });
        expect(
          (await repo.findByTemplateId({ templateId: 'tpl-min-all-empty' }))?.workflow
        ).toEqual({});

        await repo.upsertByTemplateId({
          templateId: 'tpl-min-nested-all-empty',
          workflow: nestedAllEmptyWorkflow
        });
        expect(
          (await repo.findByTemplateId({ templateId: 'tpl-min-nested-all-empty' }))?.workflow
        ).toEqual({ chatConfig: {} });

        // 数组嵌套空纯对象：使用通过 WorkflowTemplateBasicTypeSchema.parse 的代码节点覆盖三组样本，
        // create（返回值 / findByTemplateId / listAll）省略元素内部空对象属性并保留直接空对象元素，
        // upsertByTemplateId 更新则原样保留。
        const buildCodeNodeWorkflow = (value: unknown) =>
          WorkflowTemplateBasicTypeSchema.parse({
            nodes: [
              {
                nodeId: 'code-1',
                name: 'Code',
                flowNodeType: FlowNodeTypeEnum.code,
                inputs: [
                  {
                    key: 'customInput',
                    label: 'Custom Input',
                    renderTypeList: [FlowNodeInputTypeEnum.input],
                    value
                  }
                ],
                outputs: []
              }
            ],
            edges: []
          });

        const arrayCases = [
          {
            templateId: 'tpl-min-node-empty-obj',
            inputValue: {},
            expectCreateHasValue: false,
            expectedCreateValue: undefined,
            expectedUpsertValue: {}
          },
          {
            templateId: 'tpl-min-node-array-nested-empty',
            inputValue: [{ key: 1, nested: {} }],
            expectCreateHasValue: true,
            expectedCreateValue: [{ key: 1 }],
            expectedUpsertValue: [{ key: 1, nested: {} }]
          },
          {
            templateId: 'tpl-min-node-array-direct-empty',
            inputValue: [{}],
            expectCreateHasValue: true,
            expectedCreateValue: [{}],
            expectedUpsertValue: [{}]
          }
        ] as const;

        const assertInputValue = (
          workflow: AppTemplateRecord['workflow'],
          expectHasValue: boolean,
          expectedValue: unknown
        ) => {
          const input = workflow?.nodes?.[0]?.inputs?.[0];
          assert.isDefined(input);
          expect(Object.hasOwn(input, 'value')).toBe(expectHasValue);
          if (expectHasValue) {
            expect(input.value).toEqual(expectedValue);
          }
        };

        for (const item of arrayCases) {
          const workflow = buildCodeNodeWorkflow(item.inputValue);
          const created = await repo.create({
            templateId: item.templateId,
            name: item.templateId,
            type: 'advanced',
            workflow
          });
          assertInputValue(created.workflow, item.expectCreateHasValue, item.expectedCreateValue);
          assertInputValue(
            (await repo.findByTemplateId({ templateId: item.templateId }))?.workflow,
            item.expectCreateHasValue,
            item.expectedCreateValue
          );
        }

        const listedAfterArrayCases = new Map(
          (await repo.listAll({ batchSize: 10 })).map((row) => [row.templateId, row])
        );
        for (const item of arrayCases) {
          assertInputValue(
            listedAfterArrayCases.get(item.templateId)?.workflow,
            item.expectCreateHasValue,
            item.expectedCreateValue
          );

          await repo.upsertByTemplateId({
            templateId: item.templateId,
            workflow: buildCodeNodeWorkflow(item.inputValue)
          });
          assertInputValue(
            (await repo.findByTemplateId({ templateId: item.templateId }))?.workflow,
            true,
            item.expectedUpsertValue
          );
        }
      });

      it('commits with afterCommit and rolls back cleanly across parent + tags tables', async () => {
        const events: string[] = [];
        await runInTransaction(
          async (tx) => {
            await repo.create({
              templateId: 'tx-tpl',
              name: 'Tx Template',
              tags: ['tx-tag'],
              type: 'advanced',
              workflow: { nodes: [], edges: [] },
              tx
            });
            tx.afterCommit(() => {
              events.push('committed');
            });
          },
          { repos: [AppTemplateRepoToken] }
        );
        expect(events).toEqual(['committed']);
        expect((await repo.findByTemplateId({ templateId: 'tx-tpl' }))?.tags).toEqual(['tx-tag']);

        await expect(
          runInTransaction(
            async (tx) => {
              await repo.upsertByTemplateId({
                templateId: 'tx-tpl',
                tags: ['mutated'],
                tx
              });
              await repo.create({
                templateId: 'tx-rollback',
                name: 'Should Rollback',
                tags: ['rb-tag'],
                type: 'advanced',
                workflow: { nodes: [], edges: [] },
                tx
              });
              throw new Error('force appTemplate rollback');
            },
            { repos: [AppTemplateRepoToken] }
          )
        ).rejects.toThrow('force appTemplate rollback');

        expect((await repo.findByTemplateId({ templateId: 'tx-tpl' }))?.tags).toEqual(['tx-tag']);
        expect(await repo.findByTemplateId({ templateId: 'tx-rollback' })).toBeNull();
      });

      it('does not overwrite historical null defaults on partial updates', async () => {
        const legacyId = createEntityId();
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: AppTemplateCollectionName,
                row: {
                  _id: new Types.ObjectId(legacyId),
                  templateId: 'legacy-null-defaults',
                  name: 'Legacy',
                  type: 'advanced',
                  promoteTags: null,
                  hideTags: null,
                  order: null
                }
              }
            : {
                table: AppTemplateTableName,
                row: {
                  _id: legacyId,
                  template_id: 'legacy-null-defaults',
                  name: 'Legacy',
                  type: 'advanced',
                  has_tags: 0,
                  promote_tags: null,
                  hide_tags: null,
                  sort_order: null
                }
              }
        );

        await repo.upsertByTemplateId({
          templateId: 'legacy-null-defaults',
          isActive: false
        });
        const afterPartial = await repo.findByTemplateId({ templateId: 'legacy-null-defaults' });
        expect(afterPartial?.isActive).toBe(false);
        expect(afterPartial?.promoteTags).toBeUndefined();
        expect(afterPartial?.hideTags).toBeUndefined();
        expect(afterPartial?.order).toBeUndefined();
      });

      it('locks parent row and re-verifies tag before deleting in deleteByTag (prevents concurrent mis-delete)', async () => {
        if (ctx.dialect !== 'oceanbase') {
          return;
        }
        const target = await repo.create({
          templateId: 'concurrent-move-tpl',
          name: 'Move Me',
          tags: ['old-cat'],
          type: 'advanced',
          workflow: { nodes: [], edges: [] }
        });

        let markParentLocked!: () => void;
        const parentLocked = new Promise<void>((resolve) => {
          markParentLocked = resolve;
        });
        let markCandidateLoaded!: () => void;
        const candidateLoaded = new Promise<void>((resolve) => {
          markCandidateLoaded = resolve;
        });
        let candidateSeen = false;
        let moverNativeTx: unknown;

        const moverTx = runInTransaction(
          async (tx) => {
            moverNativeTx = tx;
            const obExecutor = getOceanBaseExecutor({ runtime: getDbRuntime(), tx });
            await sql`SELECT \`_id\` FROM \`app_templates\` WHERE \`_id\` = ${target._id} FOR UPDATE`.execute(
              obExecutor
            );
            markParentLocked();
            // 确定性屏障：等 deleteByTag 的候选子表查询真实返回后，再移出分类并提交释放父锁。
            await candidateLoaded;
            await repo.upsertByTemplateId({
              templateId: target.templateId,
              tags: ['new-cat'],
              tx
            });
          },
          { repos: [AppTemplateRepoToken] }
        );

        await parentLocked;
        const runtime = getDbRuntime();
        let deletedCount = -1;
        try {
          await withOceanBaseQueryInterceptor({
            runtime,
            txOnly: true,
            onQuery: async ({ query, execute }) => {
              const result = await execute();
              const lowerSql = query.sql.toLowerCase();
              if (
                lowerSql.includes('from `app_template_tags`') &&
                !lowerSql.includes('for update') &&
                result.rows.length > 0
              ) {
                candidateSeen = true;
                markCandidateLoaded();
              }
              return result;
            },
            run: async () => {
              const deletePromise = repo.deleteByTag({ tag: 'old-cat' }).finally(() => {
                // 若前置查询异常提前结束，立即放行避免 moverTx 挂死。
                markCandidateLoaded();
              });
              [, deletedCount] = await Promise.all([moverTx, deletePromise]);
            }
          });
        } finally {
          markCandidateLoaded();
        }

        expect(candidateSeen).toBe(true);
        expect(deletedCount).toBe(0);
        const survived = await repo.findByTemplateId({ templateId: target.templateId });
        expect(survived).not.toBeNull();
        expect(survived?.tags).toEqual(['new-cat']);
        expect(moverNativeTx).toBeDefined();
      });

      it('splits non-tx deleteByTag into short per-batch transactions while preserving outer tx atomicity and cross-page EXPLAIN plans on OceanBase', async () => {
        if (ctx.dialect !== 'oceanbase') {
          return;
        }
        const obDb = getOceanBaseExecutor({ runtime: getDbRuntime() });
        const batchTag = 'batch-split-tag';
        const survivorTag = 'batch-keep-tag';
        const parentRows = Array.from({ length: 505 }, (_, i) => ({
          _id: createEntityId(),
          template_id: `batch-tpl-${i}`,
          name: `Batch ${i}`,
          has_tags: 1,
          promote_tags: '[]',
          hide_tags: '[]',
          sort_order: i
        }));
        const tagRows = parentRows.map((p) => ({
          template_row_id: p._id,
          tag_order: 0,
          tag: batchTag
        }));
        const noiseRows = Array.from({ length: 200 }, (_, i) => ({
          _id: createEntityId(),
          template_id: `batch-noise-${i}`,
          name: `Noise ${i}`,
          has_tags: 1,
          promote_tags: '[]',
          hide_tags: '[]',
          sort_order: 1000 + i
        }));
        const noiseTagRows = noiseRows.map((p, i) => ({
          template_row_id: p._id,
          tag_order: 0,
          tag: `batch-noise-tag-${i}`
        }));
        const survivorId = createEntityId();
        await obDb.insertInto(AppTemplateTableName).values(parentRows.slice(0, 250)).execute();
        await obDb.insertInto(AppTemplateTableName).values(parentRows.slice(250)).execute();
        await obDb.insertInto(AppTemplateTableName).values(noiseRows).execute();
        await obDb
          .insertInto(AppTemplateTableName)
          .values({
            _id: survivorId,
            template_id: 'batch-survivor',
            name: 'Survivor',
            has_tags: 1,
            promote_tags: '[]',
            hide_tags: '[]',
            sort_order: 999
          })
          .execute();
        await obDb.insertInto(AppTemplateTagTableName).values(tagRows.slice(0, 250)).execute();
        await obDb.insertInto(AppTemplateTagTableName).values(tagRows.slice(250)).execute();
        await obDb.insertInto(AppTemplateTagTableName).values(noiseTagRows).execute();
        await obDb
          .insertInto(AppTemplateTagTableName)
          .values({ template_row_id: survivorId, tag_order: 0, tag: survivorTag })
          .execute();
        await sql.raw(`ANALYZE TABLE \`${AppTemplateTableName}\``).execute(obDb);
        await sql.raw(`ANALYZE TABLE \`${AppTemplateTagTableName}\``).execute(obDb);

        // 0. 在真实 505 条目标 + 201 条噪声数据上捕获跨页（首页 500 + 续页 5）EXPLAIN，回滚后数据完好。
        const { captureRolledBackTx, explainQueries } = createOceanBaseExplainCapture({
          executor: obDb,
          repoToken: AppTemplateRepoToken
        });
        const crossPageQueries = await captureRolledBackTx(async (tx) => {
          expect(await repo.deleteByTag({ tag: batchTag, tx })).toBe(505);
        });
        const crossPageExplain = await explainQueries(crossPageQueries);
        const candidateExplain = crossPageExplain.filter(
          (entry) =>
            entry.sql.trimStart().toLowerCase().startsWith('select distinct `template_row_id`') &&
            !/\bfor update\b/i.test(entry.sql)
        );
        expect(candidateExplain).toHaveLength(2);
        expect(candidateExplain[0]?.sql).not.toMatch(/`template_row_id`\s*>/);
        expect(candidateExplain[1]?.sql).toMatch(/`template_row_id`\s*>/);
        for (const entry of candidateExplain) {
          expect(entry.plan, entry.sql).toContain('app_template_tags(fg_app_tpl_tags_tag_hash)');
        }
        // 2 页 × 5 条 SQL（候选扫描、主表锁、子表复核、删子表、删主表）全部不得全表扫描。
        expect(crossPageExplain).toHaveLength(10);
        for (const entry of crossPageExplain) {
          expect(entry.plan, entry.sql).not.toMatch(/TABLE FULL SCAN/i);
        }

        // 1. 显式传入外层 tx 时：多批删除整体随外层事务回滚，505 条目标 + 201 条其他记录保持完整。
        await expect(
          runInTransaction(
            async (tx) => {
              const deletedInTx = await repo.deleteByTag({ tag: batchTag, tx });
              expect(deletedInTx).toBe(505);
              throw new Error('rollback multi-batch deleteByTag');
            },
            { repos: [AppTemplateRepoToken] }
          )
        ).rejects.toThrow('rollback multi-batch deleteByTag');
        const countAfterRollback = await obDb
          .selectFrom(AppTemplateTableName)
          .select((eb) => eb.fn.countAll<string>().as('cnt'))
          .executeTakeFirstOrThrow();
        expect(Number(countAfterRollback.cnt)).toBe(706);

        // 2. 无外层 tx 时：第 2 批抛错不回滚已提交的第 1 批（500 条已提交，剩余 5 条仍在）。
        let parentDeleteCalls = 0;
        await expect(
          withOceanBaseQueryInterceptor({
            runtime: getDbRuntime(),
            txOnly: true,
            onQuery: async ({ query, execute }) => {
              if (query.sql.trimStart().toLowerCase().startsWith('delete from `app_templates`')) {
                parentDeleteCalls += 1;
                if (parentDeleteCalls === 2) {
                  throw new Error('simulated batch 2 failure');
                }
              }
              return execute();
            },
            run: () => repo.deleteByTag({ tag: batchTag })
          })
        ).rejects.toThrow('simulated batch 2 failure');
        expect(parentDeleteCalls).toBe(2);

        const countAfterPartial = await obDb
          .selectFrom(AppTemplateTagTableName)
          .select((eb) => eb.fn.countAll<string>().as('cnt'))
          .where('tag', '=', batchTag)
          .executeTakeFirstOrThrow();
        expect(Number(countAfterPartial.cnt)).toBe(5);

        // 3. 重试无外层 tx 调用可幂等清完剩余 5 条，且不影响其他标签模板。
        expect(await repo.deleteByTag({ tag: batchTag })).toBe(5);
        const remainingTagCount = await obDb
          .selectFrom(AppTemplateTagTableName)
          .select((eb) => eb.fn.countAll<string>().as('cnt'))
          .where('tag', '=', batchTag)
          .executeTakeFirstOrThrow();
        expect(Number(remainingTagCount.cnt)).toBe(0);
        const remainingCount = await obDb
          .selectFrom(AppTemplateTableName)
          .select((eb) => eb.fn.countAll<string>().as('cnt'))
          .executeTakeFirstOrThrow();
        expect(Number(remainingCount.cnt)).toBe(201);
        const survivorTagCount = await obDb
          .selectFrom(AppTemplateTagTableName)
          .select((eb) => eb.fn.countAll<string>().as('cnt'))
          .where('tag', '=', survivorTag)
          .executeTakeFirstOrThrow();
        expect(Number(survivorTagCount.cnt)).toBe(1);
      });

      it('commits and rolls back transactional deleteByTag atomically across both engines', async () => {
        const targetA = await repo.create({
          templateId: 'budget-tpl-a',
          name: 'Budget A',
          tags: ['budget-target', 'budget-extra'],
          type: 'advanced',
          workflow: { nodes: [], edges: [] }
        });
        const targetB = await repo.create({
          templateId: 'budget-tpl-b',
          name: 'Budget B',
          tags: ['budget-target'],
          type: 'advanced',
          workflow: { nodes: [], edges: [] }
        });
        const survivor = await repo.create({
          templateId: 'budget-tpl-c',
          name: 'Budget C',
          tags: ['budget-other'],
          type: 'advanced',
          workflow: { nodes: [], edges: [] }
        });

        // 外层事务回滚：同事务兄弟写入与 deleteByTag（含同一事务预检后传入的 maxRows 约束）必须一并回滚。
        await expect(
          runInTransaction(
            async (tx) => {
              await repo.create({
                templateId: 'budget-tpl-sibling',
                name: 'Sibling',
                type: 'advanced',
                workflow: { nodes: [], edges: [] },
                tx
              });
              await repo.deleteByTag({ tag: 'budget-target', maxRows: 5, tx });
              throw new Error('force deleteByTag rollback');
            },
            { repos: [AppTemplateRepoToken] }
          )
        ).rejects.toThrow('force deleteByTag rollback');
        expect(await repo.findByTemplateId({ templateId: 'budget-tpl-a' })).toMatchObject({
          _id: targetA._id,
          tags: ['budget-target', 'budget-extra']
        });
        expect((await repo.findByTemplateId({ templateId: 'budget-tpl-b' }))?._id).toBe(
          targetB._id
        );
        expect((await repo.findByTemplateId({ templateId: 'budget-tpl-c' }))?._id).toBe(
          survivor._id
        );
        expect(await repo.findByTemplateId({ templateId: 'budget-tpl-sibling' })).toBeNull();
        expect(await repo.countByTag({ tag: 'budget-target' })).toEqual({
          templateCount: 2,
          tagCount: 3
        });

        // 预算内事务提交：删除命中 2 个父模板，保留无关标签模板。
        expect(
          await runInTransaction(
            (tx) => repo.deleteByTag({ tag: 'budget-target', maxRows: 5, tx }),
            { repos: [AppTemplateRepoToken] }
          )
        ).toBe(2);
        expect(await repo.findByTemplateId({ templateId: 'budget-tpl-a' })).toBeNull();
        expect(await repo.findByTemplateId({ templateId: 'budget-tpl-b' })).toBeNull();
        expect((await repo.findByTemplateId({ templateId: 'budget-tpl-c' }))?._id).toBe(
          survivor._id
        );
        expect(await repo.countByTag({ tag: 'budget-target' })).toEqual({
          templateCount: 0,
          tagCount: 0
        });
      });

      it('enforces OceanBase deleteByTag maxRows budget under row lock and preserves non-tx batch cleanup', async () => {
        if (ctx.dialect !== 'oceanbase') {
          return;
        }

        for (const invalidMaxRows of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
          await expect(
            runInTransaction(
              (tx) =>
                repo.deleteByTag({
                  tag: 'budget-invalid',
                  maxRows: invalidMaxRows,
                  tx
                }),
              { repos: [AppTemplateRepoToken] }
            )
          ).rejects.toBeInstanceOf(RangeError);
        }

        const targetA = await repo.create({
          templateId: 'budget-tpl-a',
          name: 'Budget A',
          tags: ['budget-target', 'budget-extra'],
          type: 'advanced',
          workflow: { nodes: [], edges: [] }
        });
        const targetB = await repo.create({
          templateId: 'budget-tpl-b',
          name: 'Budget B',
          tags: ['budget-target'],
          type: 'advanced',
          workflow: { nodes: [], edges: [] }
        });
        const survivor = await repo.create({
          templateId: 'budget-tpl-c',
          name: 'Budget C',
          tags: ['budget-other'],
          type: 'advanced',
          workflow: { nodes: [], edges: [] }
        });

        // 无 tx 传 maxRows（含空标签早退路径）必须 fail-closed 抛 RangeError，不读不写。
        await expect(
          Reflect.apply(repo.deleteByTag, repo, [{ tag: '', maxRows: 10 }])
        ).rejects.toBeInstanceOf(RangeError);
        await expect(
          Reflect.apply(repo.deleteByTag, repo, [{ tag: 'budget-target', maxRows: 10 }])
        ).rejects.toBeInstanceOf(RangeError);
        const inactiveManaged = createManagedDbSession({
          dialect: ctx.dialect,
          datasource: 'main',
          nativeTx: undefined
        });
        try {
          await expect(
            repo.deleteByTag({
              tag: 'budget-target',
              maxRows: 10,
              tx: inactiveManaged.session
            })
          ).rejects.toBeInstanceOf(RangeError);
        } finally {
          inactiveManaged.dispose('aborted');
        }

        // 命中 1 父 + 2 子 + 1 父 + 1 子 = 5 行；maxRows=4 超限应在任何删除提交前整体回滚（含同事务兄弟写入）。
        await expect(
          runInTransaction(
            async (tx) => {
              await repo.create({
                templateId: 'budget-tpl-sibling',
                name: 'Sibling',
                type: 'advanced',
                workflow: { nodes: [], edges: [] },
                tx
              });
              await repo.deleteByTag({ tag: 'budget-target', maxRows: 4, tx });
            },
            { repos: [AppTemplateRepoToken] }
          )
        ).rejects.toSatisfy(
          (error: unknown) =>
            error instanceof DbBoundedDeleteBudgetError &&
            error.maxRows === 4 &&
            error.actualRows === 5 &&
            error.code === 'DB_OPERATION_FAILED'
        );
        expect(await repo.findByTemplateId({ templateId: 'budget-tpl-a' })).toMatchObject({
          _id: targetA._id,
          tags: ['budget-target', 'budget-extra']
        });
        expect((await repo.findByTemplateId({ templateId: 'budget-tpl-b' }))?._id).toBe(
          targetB._id
        );
        expect((await repo.findByTemplateId({ templateId: 'budget-tpl-c' }))?._id).toBe(
          survivor._id
        );
        expect(await repo.findByTemplateId({ templateId: 'budget-tpl-sibling' })).toBeNull();

        // 恰好命中上限 5 行时允许提交。
        expect(
          await runInTransaction(
            (tx) => repo.deleteByTag({ tag: 'budget-target', maxRows: 5, tx }),
            { repos: [AppTemplateRepoToken] }
          )
        ).toBe(2);
        expect(await repo.findByTemplateId({ templateId: 'budget-tpl-a' })).toBeNull();
        expect(await repo.findByTemplateId({ templateId: 'budget-tpl-b' })).toBeNull();
        expect((await repo.findByTemplateId({ templateId: 'budget-tpl-c' }))?._id).toBe(
          survivor._id
        );

        // 跨页累计：501 个模板各 1 标签 = 1002 行，首页 500 模板 1000 行后续页 1 模板 2 行必须累计判超限并整体回滚。
        const obDb = getOceanBaseExecutor({ runtime: getDbRuntime() });
        const crossPageTag = 'budget-cross-page-tag';
        const parentRows = Array.from({ length: 501 }, (_, i) => ({
          _id: createEntityId(),
          template_id: `budget-cross-${i}`,
          name: `Cross ${i}`,
          has_tags: 1,
          promote_tags: '[]',
          hide_tags: '[]',
          sort_order: i
        }));
        const tagRows = parentRows.map((row) => ({
          template_row_id: row._id,
          tag_order: 0,
          tag: crossPageTag
        }));
        await obDb.insertInto(AppTemplateTableName).values(parentRows.slice(0, 250)).execute();
        await obDb.insertInto(AppTemplateTableName).values(parentRows.slice(250)).execute();
        await obDb.insertInto(AppTemplateTagTableName).values(tagRows.slice(0, 250)).execute();
        await obDb.insertInto(AppTemplateTagTableName).values(tagRows.slice(250)).execute();
        await sql.raw(`ANALYZE TABLE \`${AppTemplateTableName}\``).execute(obDb);
        await sql.raw(`ANALYZE TABLE \`${AppTemplateTagTableName}\``).execute(obDb);

        await expect(
          runInTransaction((tx) => repo.deleteByTag({ tag: crossPageTag, maxRows: 1000, tx }), {
            repos: [AppTemplateRepoToken]
          })
        ).rejects.toSatisfy(
          (error: unknown) =>
            error instanceof DbBoundedDeleteBudgetError &&
            error.maxRows === 1000 &&
            error.actualRows === 1002
        );
        expect(await repo.countByTag({ tag: crossPageTag })).toEqual({
          templateCount: 501,
          tagCount: 501
        });

        // 不传 maxRows 的无外层事务调用保持分批提交语义（可完整清理）。
        expect(await repo.deleteByTag({ tag: crossPageTag })).toBe(501);
        expect(await repo.countByTag({ tag: crossPageTag })).toEqual({
          templateCount: 0,
          tagCount: 0
        });
      });

      it('reads parent and tags in a single SQL snapshot without tearing under concurrent upsertByTemplateId', async () => {
        if (ctx.dialect !== 'oceanbase') {
          return;
        }
        const target = await repo.create({
          templateId: 'snapshot-tpl',
          name: 'old',
          tags: ['old'],
          type: 'advanced',
          order: 1,
          workflow: { nodes: [], edges: [] }
        });
        await repo.create({
          templateId: 'snapshot-multi-tag-tpl',
          name: 'multi',
          tags: ['t1', 't2', 't1'],
          type: 'advanced',
          order: 2,
          workflow: { nodes: [], edges: [] }
        });

        const runtime = getDbRuntime();
        // 1. findByTemplateId：单条 LEFT JOIN 返回后立即提交改名换标，仍不得拼出 old / [new]
        let findQueryCount = 0;
        let findMutated = false;
        let findSql = '';
        const found = await withOceanBaseQueryInterceptor({
          runtime,
          onQuery: async ({ query, execute }) => {
            const lower = query.sql.toLowerCase();
            if (lower.includes('left join `app_template_tags`')) {
              findQueryCount += 1;
              findSql = lower;
            }
            const result = await execute();
            if (!findMutated && lower.includes('left join `app_template_tags`')) {
              findMutated = true;
              await repo.upsertByTemplateId({
                templateId: target.templateId,
                name: 'new',
                tags: ['new']
              });
            }
            return result;
          },
          run: () => repo.findByTemplateId({ templateId: target.templateId })
        });
        expect(findQueryCount).toBe(1);
        expect(findSql).toContain('left join `app_template_tags`');
        expect(found?.name).toBe('old');
        expect(found?.tags).toEqual(['old']);
        const afterFind = await repo.findByTemplateId({ templateId: target.templateId });
        expect(afterFind?.name).toBe('new');
        expect(afterFind?.tags).toEqual(['new']);

        // 复位为 old / [old] 验证 listAll({ batchSize: 1 })
        await repo.upsertByTemplateId({
          templateId: target.templateId,
          name: 'old',
          tags: ['old']
        });

        let listJoinCount = 0;
        let listMutated = false;
        const listed = await withOceanBaseQueryInterceptor({
          runtime,
          onQuery: async ({ query, execute }) => {
            const lower = query.sql.toLowerCase();
            const isListJoin = lower.includes('left join `app_template_tags`');
            if (isListJoin) {
              listJoinCount += 1;
            }
            const result = await execute();
            if (!listMutated && isListJoin) {
              listMutated = true;
              await repo.upsertByTemplateId({
                templateId: target.templateId,
                name: 'new',
                tags: ['new']
              });
            }
            return result;
          },
          run: () => repo.listAll({ batchSize: 1 })
        });
        // 共 2 条模板且 batchSize=1，加上尾批空读或恰好 2 批（2 批均命中 LIMIT 1 → 触发第 3 批空查）
        expect(listJoinCount).toBe(3);
        const firstInList = listed.find((row) => row.templateId === target.templateId);
        const multiInList = listed.find((row) => row.templateId === 'snapshot-multi-tag-tpl');
        expect(firstInList?.name).toBe('old');
        expect(firstInList?.tags).toEqual(['old']);
        expect(multiInList?.tags).toEqual(['t1', 't2', 't1']);
        const afterList = await repo.listAll({ batchSize: 1 });
        expect(afterList.find((row) => row.templateId === target.templateId)).toMatchObject({
          name: 'new',
          tags: ['new']
        });
      });

      it('distinguishes trailing-space tag/templateId literals and persists unbounded identifier, tag, type, and text fields', async () => {
        const longName = '模'.repeat(513);
        const hugeAuthor = '作'.repeat(25_000);
        const hugeUrl = `https://example.com/${'a'.repeat(70_000)}`;
        const longTemplateId256 = `tpl-${'i'.repeat(252)}`;
        const longTag256 = `tag-${'g'.repeat(252)}`;
        const longType129 = `type-${'t'.repeat(124)}`;
        const hugeTemplateId = `tpl-${'标'.repeat(25_000)}`;
        const hugeTag = `tag-${'签'.repeat(25_000)}`;
        const hugeType = `type-${'类'.repeat(25_000)}`;

        const catTpl = await repo.create({
          templateId: 'tpl-space',
          name: longName,
          author: hugeAuthor,
          avatar: hugeUrl,
          experienceUrl: hugeUrl,
          tags: ['cat'],
          type: 'advanced',
          workflow: { nodes: [], edges: [] }
        });
        const spacedTpl = await repo.create({
          templateId: 'tpl-space ',
          name: 'Spaced TemplateId',
          tags: ['other'],
          type: 'advanced',
          workflow: { nodes: [], edges: [] }
        });

        expect((await repo.findByTemplateId({ templateId: 'tpl-space' }))?.name).toBe(longName);
        expect((await repo.findByTemplateId({ templateId: 'tpl-space' }))?.author).toBe(hugeAuthor);
        expect((await repo.findByTemplateId({ templateId: 'tpl-space' }))?.avatar).toBe(hugeUrl);
        expect((await repo.findByTemplateId({ templateId: 'tpl-space' }))?.experienceUrl).toBe(
          hugeUrl
        );
        expect((await repo.findByTemplateId({ templateId: 'tpl-space ' }))?._id).toBe(
          spacedTpl._id
        );
        expect((await repo.findByTemplateId({ templateId: 'tpl-space' }))?._id).toBe(catTpl._id);

        expect(await repo.countByTag({ tag: 'cat ' })).toEqual({
          templateCount: 0,
          tagCount: 0
        });
        expect(await repo.countByTag({ tag: 'cat' })).toEqual({
          templateCount: 1,
          tagCount: 1
        });
        expect(await repo.deleteByTag({ tag: 'cat ' })).toBe(0);
        expect((await repo.findByTemplateId({ templateId: 'tpl-space' }))?._id).toBe(catTpl._id);
        expect(await repo.deleteByTag({ tag: 'cat' })).toBe(1);
        expect(await repo.findByTemplateId({ templateId: 'tpl-space' })).toBeNull();
        expect(await repo.countByTag({ tag: 'cat' })).toEqual({
          templateCount: 0,
          tagCount: 0
        });
        expect((await repo.findByTemplateId({ templateId: 'tpl-space ' }))?._id).toBe(
          spacedTpl._id
        );

        // 256 字符 templateId / tag、129 字符 type 与 >64KB UTF-8 标识/标签/类型双端无损往返，并保留非唯一 templateId 与标签顺序
        const boundaryTpl = await repo.create({
          templateId: longTemplateId256,
          name: 'Boundary 256',
          tags: [longTag256, 'mid', longTag256],
          type: longType129,
          workflow: { nodes: [], edges: [] }
        });
        expect(await repo.findByTemplateId({ templateId: longTemplateId256 })).toMatchObject({
          _id: boundaryTpl._id,
          templateId: longTemplateId256,
          tags: [longTag256, 'mid', longTag256],
          type: longType129
        });
        const dupBoundary = await repo.create({
          templateId: longTemplateId256,
          name: 'Boundary 256 Dup',
          tags: [hugeTag, longTag256],
          type: hugeType,
          workflow: { nodes: [], edges: [] }
        });
        expect(dupBoundary._id).not.toBe(boundaryTpl._id);

        await repo.upsertByTemplateId({
          templateId: hugeTemplateId,
          name: 'Huge Identifier',
          tags: [hugeTag, 'second', hugeTag],
          type: hugeType,
          workflow: { nodes: [], edges: [] }
        });
        expect(await repo.findByTemplateId({ templateId: hugeTemplateId })).toMatchObject({
          templateId: hugeTemplateId,
          tags: [hugeTag, 'second', hugeTag],
          type: hugeType
        });
        expect(await repo.deleteByTag({ tag: longTag256 })).toBe(2);
        expect(await repo.findByTemplateId({ templateId: longTemplateId256 })).toBeNull();
        expect(await repo.deleteByTag({ tag: hugeTag })).toBe(1);
        expect(await repo.findByTemplateId({ templateId: hugeTemplateId })).toBeNull();
      });

      it('uses fg_app_tpl_tags_tag_hash and fg_app_tpl_template_id_hash indexes in live SeekDB EXPLAIN plans', async () => {
        if (ctx.dialect !== 'oceanbase') {
          return;
        }
        const obDb = getOceanBaseExecutor({ runtime: getDbRuntime() });
        const noiseParents = Array.from({ length: 220 }, (_, i) => ({
          _id:
            i === 0
              ? '000000000000000000000000'
              : i === 219
                ? 'ffffffffffffffffffffffff'
                : createEntityId(),
          template_id: `noise-tpl-${i}`,
          name: `Noise ${i}`,
          has_tags: 1,
          type: 'advanced',
          promote_tags: '[]',
          hide_tags: '[]',
          sort_order: i,
          workflow: '{}'
        }));
        await obDb.insertInto(AppTemplateTableName).values(noiseParents).execute();
        await obDb
          .insertInto(AppTemplateTagTableName)
          .values(
            noiseParents.flatMap((p, i) => [
              {
                template_row_id: p._id,
                tag_order: 0,
                tag: i % 10 === 0 ? 'target-tag' : `noise-tag-${i}`
              },
              ...(i % 10 === 0
                ? [{ template_row_id: p._id, tag_order: 1, tag: `matched-extra-tag-${i}` }]
                : [])
            ])
          )
          .execute();
        await sql.raw(`ANALYZE TABLE \`${AppTemplateTableName}\``).execute(obDb);
        await sql.raw(`ANALYZE TABLE \`${AppTemplateTagTableName}\``).execute(obDb);

        const { captureNonTx, captureRolledBackTx, explainQueries } = createOceanBaseExplainCapture(
          {
            executor: obDb,
            repoToken: AppTemplateRepoToken
          }
        );

        const findExplain = await explainQueries(
          await captureNonTx(async () => {
            expect(await repo.findByTemplateId({ templateId: 'noise-tpl-50' })).not.toBeNull();
          })
        );
        expect(findExplain).toHaveLength(1);
        expect(findExplain[0]?.plan, findExplain[0]?.sql).toContain(
          'app_templates(fg_app_tpl_template_id_hash)'
        );
        expect(findExplain[0]?.plan, findExplain[0]?.sql).not.toMatch(/TABLE FULL SCAN/i);

        const findMetaExplain = await explainQueries(
          await captureNonTx(async () => {
            const meta = await repo.findMetaByTemplateId({ templateId: 'noise-tpl-50' });
            expect(meta?.templateId).toBe('noise-tpl-50');
          })
        );
        expect(findMetaExplain).toHaveLength(1);
        expect(findMetaExplain[0]?.plan, findMetaExplain[0]?.sql).toContain(
          'app_templates(fg_app_tpl_template_id_hash)'
        );
        expect(findMetaExplain[0]?.plan, findMetaExplain[0]?.sql).not.toMatch(/TABLE FULL SCAN/i);

        // 先在删前验证 listAll 分页快照计划（220 行 / batchSize=100 → 3 页），统一 `_id > lastId` 游标（含全零与全 f 主键边界）
        let listedTemplates: Awaited<ReturnType<typeof repo.listAll>> = [];
        const listExplain = await explainQueries(
          await captureNonTx(async () => {
            listedTemplates = await repo.listAll({ batchSize: 100 });
          })
        );
        expect(listedTemplates).toHaveLength(220);
        expect(listedTemplates.map((item) => item._id)).toEqual(
          expect.arrayContaining(['000000000000000000000000', 'ffffffffffffffffffffffff'])
        );
        expect(listExplain).toHaveLength(3);
        for (const entry of listExplain) {
          expect(entry.sql).toMatch(/`_id`\s*>/);
          expect(entry.plan, entry.sql).toContain('SUBPLAN SCAN');
          expect(entry.plan, entry.sql).toContain('limit(100)');
          expect(entry.plan, entry.sql).toMatch(
            /TABLE (?:GET|RANGE SCAN)[ \t]*\|[ \t]*app_templates[ \t]*\|/i
          );
          expect(entry.plan, entry.sql).toMatch(
            /TABLE RANGE SCAN[ \t]*\|[ \t]*app_template_tags[ \t]*\|/i
          );
          expect(entry.plan, entry.sql).not.toMatch(/TABLE FULL SCAN/i);
        }

        // 验证 listTemplateIds（220 行 / batchSize=100 → 3 页）全部走主键 RANGE SCAN（含全零与全 f 主键边界）
        let listedTemplateIds: string[] = [];
        const listIdsExplain = await explainQueries(
          await captureNonTx(async () => {
            listedTemplateIds = await repo.listTemplateIds({ batchSize: 100 });
          })
        );
        expect(listedTemplateIds).toHaveLength(220);
        expect(listedTemplateIds[0]).toBe('noise-tpl-0');
        expect(listedTemplateIds[219]).toBe('noise-tpl-219');
        expect(listIdsExplain).toHaveLength(3);
        for (const entry of listIdsExplain) {
          expect(entry.sql).toMatch(/`_id`\s*>/);
          expect(entry.plan, entry.sql).toContain('limit(100)');
          expect(entry.plan, entry.sql).toMatch(
            /TABLE (?:GET|RANGE SCAN)[ \t]*\|[ \t]*app_templates[ \t]*\|/i
          );
          expect(entry.plan, entry.sql).not.toMatch(/TABLE FULL SCAN/i);
        }

        // 覆盖 upsertByTemplateId / updateOrders / updateQuickTemplateFlags / deleteByTemplateId 命中行计划（全部回滚）
        const upsertExplain = await explainQueries(
          await captureRolledBackTx((tx) =>
            repo.upsertByTemplateId({
              templateId: 'noise-tpl-50',
              name: 'Updated Noise 50',
              tags: ['updated-tag-50'],
              tx
            })
          )
        );
        expect(upsertExplain.length).toBeGreaterThanOrEqual(3);
        expect(upsertExplain[0]?.plan, upsertExplain[0]?.sql).toContain(
          'app_templates(fg_app_tpl_template_id_hash)'
        );
        for (const entry of upsertExplain) {
          expect(entry.plan, entry.sql).toMatch(
            /TABLE (?:GET|RANGE SCAN)[ \t]*\|[ \t]*(?:app_templates|app_template_tags)(?:\(fg_app_tpl_template_id_hash\))?[ \t]*\|/i
          );
          expect(entry.plan, entry.sql).not.toMatch(/TABLE FULL SCAN/i);
        }

        const updateOrdersExplain = await explainQueries(
          await captureRolledBackTx((tx) =>
            repo.updateOrders({
              items: [{ templateId: 'noise-tpl-50', order: 999 }],
              tx
            })
          )
        );
        expect(updateOrdersExplain).toHaveLength(2);
        expect(updateOrdersExplain[0]?.plan, updateOrdersExplain[0]?.sql).toContain(
          'app_templates(fg_app_tpl_template_id_hash)'
        );
        expect(updateOrdersExplain[1]?.plan, updateOrdersExplain[1]?.sql).toMatch(
          /TABLE (?:GET|RANGE SCAN)[ \t]*\|[ \t]*app_templates[ \t]*\|/i
        );
        for (const entry of updateOrdersExplain) {
          expect(entry.plan, entry.sql).not.toMatch(/TABLE FULL SCAN/i);
        }

        const updateQuickExplain = await explainQueries(
          await captureRolledBackTx((tx) =>
            repo.updateQuickTemplateFlags({
              updates: [{ templateId: 'noise-tpl-50', isQuickTemplate: true, upsert: false }],
              tx
            })
          )
        );
        expect(updateQuickExplain).toHaveLength(2);
        expect(updateQuickExplain[0]?.plan, updateQuickExplain[0]?.sql).toContain(
          'app_templates(fg_app_tpl_template_id_hash)'
        );
        expect(updateQuickExplain[1]?.plan, updateQuickExplain[1]?.sql).toMatch(
          /TABLE (?:GET|RANGE SCAN)[ \t]*\|[ \t]*app_templates[ \t]*\|/i
        );
        for (const entry of updateQuickExplain) {
          expect(entry.plan, entry.sql).not.toMatch(/TABLE FULL SCAN/i);
        }

        const deleteByTplExplain = await explainQueries(
          await captureRolledBackTx((tx) =>
            repo.deleteByTemplateId({ templateId: 'noise-tpl-50', tx })
          )
        );
        expect(deleteByTplExplain).toHaveLength(3);
        expect(deleteByTplExplain[0]?.plan, deleteByTplExplain[0]?.sql).toContain(
          'app_templates(fg_app_tpl_template_id_hash)'
        );
        expect(deleteByTplExplain[1]?.plan, deleteByTplExplain[1]?.sql).toMatch(
          /TABLE (?:GET|RANGE SCAN)[ \t]*\|[ \t]*app_template_tags[ \t]*\|/i
        );
        expect(deleteByTplExplain[2]?.plan, deleteByTplExplain[2]?.sql).toMatch(
          /TABLE (?:GET|RANGE SCAN)[ \t]*\|[ \t]*app_templates[ \t]*\|/i
        );
        for (const entry of deleteByTplExplain) {
          expect(entry.plan, entry.sql).not.toMatch(/TABLE FULL SCAN/i);
        }

        // 先验证 countByTag（命中 22 个目标模板、每模板 2 条标签 → 22 父行 / 44 标签子行）走索引且无全表扫描
        let targetTagImpact: Awaited<ReturnType<typeof repo.countByTag>> = {
          templateCount: 0,
          tagCount: 0
        };
        const countByTagExplain = await explainQueries(
          await captureNonTx(async () => {
            targetTagImpact = await repo.countByTag({ tag: 'target-tag' });
          })
        );
        expect(targetTagImpact).toEqual({ templateCount: 22, tagCount: 44 });
        expect(countByTagExplain).toHaveLength(1);
        expect(countByTagExplain[0]?.plan, countByTagExplain[0]?.sql).toContain(
          'app_template_tags(fg_app_tpl_tags_tag_hash)'
        );
        expect(countByTagExplain[0]?.plan, countByTagExplain[0]?.sql).not.toMatch(
          /TABLE FULL SCAN/i
        );

        // 用真实命中的 'target-tag'（22 条种子）触发 deleteByTag 完整链路：候选扫描 → 主表锁 → 子表复核 → 子表删除 → 主表删除
        const deleteByTagExplain = await explainQueries(
          await captureRolledBackTx(async (tx) => {
            const deletedCount = await repo.deleteByTag({ tag: 'target-tag', tx });
            expect(deletedCount).toBe(22);
          })
        );
        // 5 条核心 SQL（候选扫描、主表 FOR UPDATE、子表复核 FOR UPDATE、删子表、删主表）+ 循环终止时的 1 条空候选扫描
        expect(deleteByTagExplain.length).toBeGreaterThanOrEqual(5);
        expect(deleteByTagExplain[0]?.plan, deleteByTagExplain[0]?.sql).toContain(
          'app_template_tags(fg_app_tpl_tags_tag_hash)'
        );
        for (const entry of deleteByTagExplain) {
          expect(entry.plan, entry.sql).not.toMatch(/TABLE FULL SCAN/i);
        }

        // 带 maxRows 限额时在锁定父行后复核全部标签子行总数，该计数查询同样必须命中索引且零全表扫描。
        const maxRowsDeleteExplain = await explainQueries(
          await captureRolledBackTx(async (tx) => {
            const deletedCount = await repo.deleteByTag({
              tag: 'target-tag',
              tx,
              maxRows: 1000
            });
            expect(deletedCount).toBe(22);
          })
        );
        const boundedTagCountExplain = maxRowsDeleteExplain.find(
          (entry) =>
            entry.sql.toLowerCase().includes('count(*)') &&
            entry.sql.toLowerCase().includes('from `app_template_tags`')
        );
        expect(
          boundedTagCountExplain,
          maxRowsDeleteExplain.map((entry) => entry.sql).join('\n')
        ).toBeDefined();
        expect(boundedTagCountExplain?.plan, boundedTagCountExplain?.sql).not.toMatch(
          /TABLE FULL SCAN/i
        );
        expect(boundedTagCountExplain?.plan, boundedTagCountExplain?.sql).toMatch(
          /app_template_tags\(PRIMARY\)|TABLE (?:GET|RANGE SCAN)\s*\|\s*app_template_tags\b/i
        );
        for (const entry of maxRowsDeleteExplain) {
          expect(entry.plan, entry.sql).not.toMatch(/TABLE FULL SCAN/i);
        }
      });

      it('distinguishes single/double backslashes and trailing spaces under SeekDB NO_BACKSLASH_ESCAPES', async () => {
        if (ctx.dialect !== 'oceanbase') {
          return;
        }
        const tplSingle = await repo.create({
          templateId: 'tpl\\single',
          name: 'Tpl Single',
          type: 'advanced',
          tags: ['tag\\single'],
          workflow: { nodes: [], edges: [] }
        });
        const tplDouble = await repo.create({
          templateId: 'tpl\\\\double',
          name: 'Tpl Double',
          type: 'advanced',
          tags: ['tag\\\\double'],
          workflow: { nodes: [], edges: [] }
        });
        const tplSingleSpaced = await repo.create({
          templateId: 'tpl\\single ',
          name: 'Tpl Single Spaced',
          type: 'advanced',
          tags: ['tag\\single '],
          workflow: { nodes: [], edges: [] }
        });

        await runInTransaction(
          async (tx) => {
            const txExec = getOceanBaseExecutor({ tx });
            const origMode =
              (await sql<{ mode: string }>`SELECT @@SESSION.sql_mode AS mode`.execute(txExec))
                .rows[0]?.mode ?? '';
            await sql`SET SESSION sql_mode = ${origMode ? `${origMode},NO_BACKSLASH_ESCAPES` : 'NO_BACKSLASH_ESCAPES'}`.execute(
              txExec
            );
            try {
              expect((await repo.findByTemplateId({ templateId: 'tpl\\single', tx }))?._id).toBe(
                tplSingle._id
              );
              expect((await repo.findByTemplateId({ templateId: 'tpl\\\\double', tx }))?._id).toBe(
                tplDouble._id
              );
              expect((await repo.findByTemplateId({ templateId: 'tpl\\single ', tx }))?._id).toBe(
                tplSingleSpaced._id
              );
              expect(
                (await repo.findMetaByTemplateId({ templateId: 'tpl\\single', tx }))?._id
              ).toBe(tplSingle._id);

              expect(await repo.countByTag({ tag: 'tag\\single', tx })).toEqual({
                templateCount: 1,
                tagCount: 1
              });
              expect(await repo.countByTag({ tag: 'tag\\single ', tx })).toEqual({
                templateCount: 1,
                tagCount: 1
              });
              expect(await repo.deleteByTag({ tag: 'tag\\single', tx })).toBe(1);
              expect(await repo.findByTemplateId({ templateId: 'tpl\\single', tx })).toBeNull();
              expect((await repo.findByTemplateId({ templateId: 'tpl\\\\double', tx }))?._id).toBe(
                tplDouble._id
              );
              expect((await repo.findByTemplateId({ templateId: 'tpl\\single ', tx }))?._id).toBe(
                tplSingleSpaced._id
              );

              expect(
                (await repo.deleteByTemplateId({ templateId: 'tpl\\\\double', tx }))?._id
              ).toBe(tplDouble._id);
              expect((await repo.deleteByTemplateId({ templateId: 'tpl\\single ', tx }))?._id).toBe(
                tplSingleSpaced._id
              );
            } finally {
              await sql`SET SESSION sql_mode = ${origMode}`.execute(txExec);
            }
          },
          { repos: [AppTemplateRepoToken] }
        );
      });

      it('writes, updates, and deletes backslash templates and JSON workflows under NO_BACKSLASH_ESCAPES enabled before writes', async () => {
        if (ctx.dialect !== 'oceanbase') {
          return;
        }
        const normalTplId = 'tpl-write\\normal';
        const escapeTplId = 'tpl-write\\escape';
        const tag = 'tag-write\\one';
        const workflow = { nodes: [], edges: [] };

        await repo.create({
          templateId: normalTplId,
          name: 'Normal\\Name',
          type: 'advanced',
          tags: [tag],
          workflow
        });

        const created = await runInTransaction(
          async (tx) => {
            const txExec = getOceanBaseExecutor({ tx });
            const origMode =
              (await sql<{ mode: string }>`SELECT @@SESSION.sql_mode AS mode`.execute(txExec))
                .rows[0]?.mode ?? '';
            await sql`SET SESSION sql_mode = ${origMode ? `${origMode},NO_BACKSLASH_ESCAPES` : 'NO_BACKSLASH_ESCAPES'}`.execute(
              txExec
            );
            try {
              const row = await repo.create({
                templateId: escapeTplId,
                name: 'Escape\\Name',
                type: 'advanced',
                tags: [tag],
                workflow,
                tx
              });
              expect((await repo.findByTemplateId({ templateId: escapeTplId, tx }))?._id).toBe(
                row._id
              );
              expect(await repo.countByTag({ tag, tx })).toEqual({
                templateCount: 2,
                tagCount: 2
              });
              return row;
            } finally {
              await sql`SET SESSION sql_mode = ${origMode}`.execute(txExec);
            }
          },
          { repos: [AppTemplateRepoToken] }
        );

        const obDb = getOceanBaseExecutor({ runtime: getDbRuntime() });
        const raw = (
          await sql<{ id_bytes: string | number; name_bytes: string | number }>`
            SELECT OCTET_LENGTH(\`template_id\`) AS id_bytes, OCTET_LENGTH(\`name\`) AS name_bytes
            FROM \`app_templates\` WHERE \`_id\` = ${created._id}
          `.execute(obDb)
        ).rows[0];
        expect(Number(raw?.id_bytes)).toBe(Buffer.byteLength(escapeTplId, 'utf8'));
        expect(Number(raw?.name_bytes)).toBe(Buffer.byteLength('Escape\\Name', 'utf8'));

        const rawTag = (
          await sql<{ tag: string; tag_bytes: string | number }>`
            SELECT \`tag\`, OCTET_LENGTH(\`tag\`) AS tag_bytes
            FROM \`app_template_tags\` WHERE \`template_row_id\` = ${created._id}
          `.execute(obDb)
        ).rows[0];
        expect(rawTag?.tag).toBe(tag);
        expect(Number(rawTag?.tag_bytes)).toBe(Buffer.byteLength(tag, 'utf8'));

        const postCommit = await repo.findByTemplateId({ templateId: escapeTplId });
        expect(postCommit?._id).toBe(created._id);
        expect(postCommit?.tags).toEqual([tag]);
        expect(postCommit?.workflow).toEqual(workflow);

        await runInTransaction(
          async (tx) => {
            const txExec = getOceanBaseExecutor({ tx });
            const origMode =
              (await sql<{ mode: string }>`SELECT @@SESSION.sql_mode AS mode`.execute(txExec))
                .rows[0]?.mode ?? '';
            await sql`SET SESSION sql_mode = ${origMode ? `${origMode},NO_BACKSLASH_ESCAPES` : 'NO_BACKSLASH_ESCAPES'}`.execute(
              txExec
            );
            try {
              await repo.upsertByTemplateId({
                templateId: escapeTplId,
                name: 'Updated\\Name',
                workflow: {
                  nodes: [],
                  edges: [{ source: 'a\\b', sourceHandle: 's', target: 'b', targetHandle: 't' }]
                },
                tags: ['tag-write\\updated'],
                tx
              });
              expect(await repo.deleteByTag({ tag: 'tag-write\\updated', tx })).toBe(1);
            } finally {
              await sql`SET SESSION sql_mode = ${origMode}`.execute(txExec);
            }
          },
          { repos: [AppTemplateRepoToken] }
        );
        expect(await repo.findByTemplateId({ templateId: escapeTplId })).toBeNull();
        expect(await repo.findByTemplateId({ templateId: normalTplId })).not.toBeNull();
      });

      it('rejects abnormal TINYINT(1) value 2 instead of coercing it to true', async () => {
        if (ctx.dialect !== 'oceanbase') {
          return;
        }
        const badId = createEntityId();
        await ctx.insertRawRow({
          table: AppTemplateTableName,
          row: {
            _id: badId,
            template_id: 'tpl-bad-bool',
            name: 'Bad Bool',
            has_tags: 0,
            is_active: 2,
            promote_tags: '[]',
            hide_tags: '[]',
            sort_order: 0
          }
        });
        await expect(repo.findByTemplateId({ templateId: 'tpl-bad-bool' })).rejects.toThrow(
          DbRecordCorruptedError
        );
      });
    });
  }
});

describe('AppTemplateRepository MongoDB legacy upgrade index & IXSCAN guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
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
        expectedCreatedIndexNames: []
      });
      expect(syncReport.created).toEqual([]);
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

      expect(await repo.countByTag({ tag: 'explain-tag' })).toEqual({
        templateCount: 5,
        tagCount: 10
      });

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

            const getCallSession = (
              call: readonly unknown[] | undefined,
              index: number
            ): unknown => {
              const opts = call?.[index];
              return typeof opts === 'object' && opts !== null && 'session' in opts
                ? opts.session
                : undefined;
            };

            expect(getCallSession(createTxSpy.mock.calls[0], 1)).toBe(expectedSession);
            expect(findOneAndUpdateTxSpy.mock.calls[0]?.[2]?.session).toBe(expectedSession);
            expect(bulkWriteTxSpy.mock.calls[0]?.[1]?.session).toBe(expectedSession);
            expect(bulkWriteTxSpy.mock.calls[1]?.[1]?.session).toBe(expectedSession);
            expect(getCallSession(findOneTxSpy.mock.calls[0], 2)).toBe(expectedSession);
            expect(getCallSession(findOneTxSpy.mock.calls[1], 2)).toBe(expectedSession);
            expect(getCallSession(findTxSpy.mock.calls[0], 2)).toBe(expectedSession);
            expect(getCallSession(findTxSpy.mock.calls[1], 2)).toBe(expectedSession);
            expect(getCallSession(deleteManyTxSpy.mock.calls[0], 1)).toBe(expectedSession);
            expect(findOneAndDeleteTxSpy.mock.calls[0]?.[1]?.session).toBe(expectedSession);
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
});
