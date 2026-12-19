import { sql } from 'kysely';
import { Schema, Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { UserTagsEnum, UserTagsSchema } from '@fastgpt/global/support/user/type';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { WorkflowTemplateBasicTypeSchema } from '@fastgpt/global/core/workflow/type';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError, DbRecordCorruptedError } from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { unwrapMongoSession } from '@fastgpt/dal/db/mongo/session';
import { getOceanBaseExecutor } from '@fastgpt/dal/db/oceanbase/base';
import { coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  captureOceanBaseExplainPlans,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  inspectMongoExplainResult,
  withOceanBaseQueryInterceptor,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { AppTemplateRepoToken } from '@fastgpt/dal/db/repos/appTemplate/repo';
import { CreateAppTemplateWriteSchema } from '@fastgpt/dal/db/repos/appTemplate/repo.type';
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
    oceanBaseDdls: coreOceanBaseDdls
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
          workflow: unknown,
          expectHasValue: boolean,
          expectedValue: unknown
        ) => {
          const input = (workflow as { nodes: Array<{ inputs: Array<Record<string, unknown>> }> })
            .nodes[0]?.inputs[0];
          expect(input).toBeDefined();
          expect(Object.hasOwn(input!, 'value')).toBe(expectHasValue);
          if (expectHasValue) {
            expect(input?.value).toEqual(expectedValue);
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

        expect(await repo.deleteByTag({ tag: 'cat ' })).toBe(0);
        expect((await repo.findByTemplateId({ templateId: 'tpl-space' }))?._id).toBe(catTpl._id);
        expect(await repo.deleteByTag({ tag: 'cat' })).toBe(1);
        expect(await repo.findByTemplateId({ templateId: 'tpl-space' })).toBeNull();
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
          _id: createEntityId(),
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
            noiseParents.map((p, i) => ({
              template_row_id: p._id,
              tag_order: 0,
              tag: i % 10 === 0 ? 'target-tag' : `noise-tag-${i}`
            }))
          )
          .execute();
        await sql.raw(`ANALYZE TABLE \`${AppTemplateTableName}\``).execute(obDb);
        await sql.raw(`ANALYZE TABLE \`${AppTemplateTagTableName}\``).execute(obDb);

        const runtime = getDbRuntime();
        const [findPlan] = await captureOceanBaseExplainPlans({
          db: obDb,
          runtime,
          requireNonEmpty: true,
          run: () => repo.findByTemplateId({ templateId: 'noise-tpl-50' })
        });
        expect(findPlan).toContain('app_templates(fg_app_tpl_template_id_hash)');
        expect(findPlan).not.toMatch(/TABLE FULL SCAN\s*\|\s*app_templates/);

        const [tagPlanText] = await captureOceanBaseExplainPlans({
          db: obDb,
          runtime,
          txOnly: true,
          filterSql: (q) => q.sql.toLowerCase().includes('from `app_template_tags`'),
          requireNonEmpty: true,
          run: () => repo.deleteByTag({ tag: 'no-such-tag' })
        });
        expect(tagPlanText).toContain('app_template_tags(fg_app_tpl_tags_tag_hash)');
        expect(tagPlanText).not.toMatch(/TABLE FULL SCAN\s*\|\s*app_template_tags/);

        const listPlans = await captureOceanBaseExplainPlans({
          db: obDb,
          runtime,
          requireNonEmpty: true,
          run: () => repo.listAll({ batchSize: 100 })
        });
        // 220 条记录按 batchSize=100 应产生 3 条单句 LEFT JOIN 计划，且 LIMIT 下推到派生父表子查询
        expect(listPlans).toHaveLength(3);
        expect(listPlans[0]).toContain('SUBPLAN SCAN');
        expect(listPlans[0]).toContain('limit(100)');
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
        legacyIndexes: [{ key: { templateId: 1 } }]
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

      // 7. 验证 deleteByTag 只删除匹配标签，不误伤 tags: null 或缺失 tags 的记录
      await repo.create({
        templateId: 'commercial-tag-delete',
        name: 'Delete Me By Tag',
        tags: ['target-tag', 'other'],
        type: 'advanced',
        workflow: { nodes: [], edges: [] }
      });
      expect(await repo.deleteByTag({ tag: 'target-tag' })).toBe(1);
      expect(await repo.findByTemplateId({ templateId: 'commercial-tag-delete' })).toBeNull();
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
      await db.collection(AppTemplateCollectionName).insertMany(extraTemplates);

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
