import { sql, type CompiledQuery, type Kysely } from 'kysely';
import { Schema, Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { StoreEdgeItemType } from '@fastgpt/global/core/workflow/type/edge';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { closeDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMongoTestHarness,
  inspectMongoExplainResult,
  type ContractBackendContext,
  createOceanBaseExplainCapture
} from '@fastgpt/dal/testing';
import { AppVersionRepoToken } from '@fastgpt/dal/db/repos/appVersion/repo';
import {
  CreateAppVersionWriteSchema,
  CreateDerivedPublishedAppVersionWriteSchema,
  MAX_APP_VERSION_PAGE_LIMIT,
  UpdateAppVersionNodesAndResourcesWriteSchema,
  UpsertAutoSaveAppVersionWriteSchema
} from '@fastgpt/dal/db/repos/appVersion/repo.type';
import {
  AppVersionCollectionName,
  appVersionMongoCollection,
  type AppVersionMongoDoc
} from '../../../../db/repos/appVersion/mongo/schema';
import {
  APP_VERSION_OCEANBASE_DDL,
  APP_VERSION_RESOURCE_OCEANBASE_DDL,
  AppVersionResourceTableName,
  AppVersionTableName,
  type AppVersionDatabase
} from '../../../../db/repos/appVersion/oceanbase/table';

const makeNode = (nodeId: string, name = nodeId): StoreNodeItemType => ({
  nodeId,
  name,
  flowNodeType: FlowNodeTypeEnum.workflowStart,
  inputs: [],
  outputs: []
});

const makeEdge = (source: string, target: string): StoreEdgeItemType => ({
  source,
  target,
  sourceHandle: `${source}-source-right`,
  targetHandle: `${target}-target-left`
});

describe('AppVersionRepository Phase 1B dual-engine registration & guards', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('registers both mongo and oceanbase backends when FASTGPT_TEST_REQUIRED_OCEANBASE=1', () => {
    const backends = createContractBackends({
      mongoCollections: [appVersionMongoCollection],
      oceanBaseTables: [AppVersionTableName, AppVersionResourceTableName],
      oceanBaseDdls: [APP_VERSION_OCEANBASE_DDL, APP_VERSION_RESOURCE_OCEANBASE_DDL],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo', 'oceanbase']);
  });
});

describe('AppVersionRepository live contract (dual-engine MongoDB + OceanBase)', () => {
  const backends = createContractBackends({
    mongoCollections: [appVersionMongoCollection],
    oceanBaseTables: [AppVersionTableName, AppVersionResourceTableName],
    oceanBaseDdls: [APP_VERSION_OCEANBASE_DDL, APP_VERSION_RESOURCE_OCEANBASE_DDL]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(AppVersionRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('supports CRUD, upsertAutoSave, narrow projections, pagination, model/resource queries & BSON fidelity', async () => {
        const appId1 = createEntityId();
        const appId2 = createEntityId();
        const tmbId1 = createEntityId();
        const tmbId2 = createEntityId();
        const model =
          backend.name === 'mongo'
            ? getDbRuntime().bindMongoModel<AppVersionMongoDoc, Model<AppVersionMongoDoc>>(
                appVersionMongoCollection
              )
            : undefined;

        // 1. 非法 ID 与空数组早退守卫
        expect(await repo.findByIdAndAppId({ id: 'bad-id', appId: appId1 })).toBeNull();
        expect(await repo.findByIdAndAppId({ id: appId1, appId: 'bad-id' })).toBeNull();
        expect(await repo.findLatestByAppId({ appId: 'bad-id' })).toBeNull();
        expect(await repo.findLatestPublishedByAppId({ appId: 'bad-id' })).toBeNull();
        expect(await repo.findIdByIdAndAppId({ id: 'bad-id', appId: appId1 })).toBeNull();
        expect(await repo.findIdByIdAndAppId({ id: appId1, appId: 'bad-id' })).toBeNull();
        expect(await repo.findLatestPublishedIdByAppId({ appId: 'bad-id' })).toBeNull();
        expect(await repo.existsPublishedAfterId({ appId: 'bad-id', afterId: appId1 })).toBe(false);
        expect(await repo.existsPublishedAfterId({ appId: appId1, afterId: 'bad-id' })).toBe(false);
        expect(await repo.findPageByAppId({ appId: 'bad-id' })).toEqual({ total: 0, list: [] });
        expect(await repo.findNamesByIds({ ids: [] })).toEqual([]);
        expect(await repo.findNamesByIds({ ids: ['bad-id'] })).toEqual([]);
        expect(await repo.listNonAutoSaveNamesByAppId({ appId: 'bad-id' })).toEqual([]);
        expect(await repo.findNodesByIds({ ids: [] })).toEqual([]);
        expect(await repo.findNodesByIds({ ids: ['bad-id'] })).toEqual([]);
        expect(await repo.findWorkflowsByIds({ ids: [] })).toEqual([]);
        expect(await repo.findWorkflowsByIds({ ids: ['bad-id'] })).toEqual([]);
        expect(await repo.findLatestPublishedWorkflowsByAppIds({ appIds: [] })).toEqual([]);
        expect(await repo.findLatestPublishedWorkflowsByAppIds({ appIds: ['bad-id'] })).toEqual([]);
        expect(await repo.findWorkflowByIdAndAppId({ id: 'bad-id', appId: appId1 })).toBeNull();
        expect(await repo.findResourcesByIdAndAppId({ id: 'bad-id', appId: appId1 })).toBeNull();
        expect(await repo.findModelResourcesByIds({ ids: [] })).toEqual([]);
        expect(await repo.findModelResourcesByIds({ ids: [appId1], modelIds: [] })).toEqual([]);
        expect(await repo.findModelResourcesByIds({ ids: [appId1], modelIds: [''] })).toEqual([]);
        {
          const yielded: unknown[] = [];
          for await (const row of repo.iterateModelResourcesByIds({ ids: [] })) {
            yielded.push(row);
          }
          for await (const row of repo.iterateModelResourcesByIds({
            ids: [appId1],
            modelIds: []
          })) {
            yielded.push(row);
          }
          expect(yielded).toEqual([]);
        }
        expect(
          await repo.findResourcesByIdsAndResourceMatchers({
            ids: [],
            matchers: [{ type: 'dataset', ids: ['d1'] }]
          })
        ).toEqual([]);
        expect(
          await repo.findResourcesByIdsAndResourceMatchers({
            ids: [appId1],
            matchers: []
          })
        ).toEqual([]);
        expect(
          await repo.findResourcesByIdsAndResourceMatchers({
            ids: [appId1],
            matchers: [{ type: 'dataset', ids: [''] }]
          })
        ).toEqual([]);
        expect(
          await repo.updateVersionNameByIdAndAppId({
            id: 'bad-id',
            appId: appId1,
            versionName: 'v'
          })
        ).toBe(false);
        expect(
          await repo.updateResourcesByIdAndAppId({ id: 'bad-id', appId: appId1, resources: [] })
        ).toBe(false);
        expect(
          await repo.updateNodesAndResourcesByIdAndAppId({
            id: 'bad-id',
            appId: appId1,
            data: { nodes: [], resources: [] }
          })
        ).toBe(false);
        expect(await repo.deleteByAppId({ appId: 'bad-id' })).toBe(0);

        // 2. 写契约校验（强校验成员 ID、节点骨架、连线、快照与资源，拒绝 null/原始值脏写入，保留编码后工具集节点）
        await expect(
          repo.create({ data: { id: 'bad-id', appId: appId1, tmbId: tmbId1 } })
        ).rejects.toThrow();
        await expect(repo.create({ data: { appId: 'bad-id', tmbId: tmbId1 } })).rejects.toThrow();
        await expect(repo.create({ data: { appId: appId1, tmbId: 'bad-id' } })).rejects.toThrow();
        await expect(
          repo.upsertAutoSave({
            data: { appId: 'bad-id', tmbId: tmbId1, nodes: [], edges: [], resources: [] }
          })
        ).rejects.toThrow();
        for (const invalidCreatePayload of [
          { appId: appId1 },
          { appId: appId1, tmbId: tmbId1, nodes: [null] },
          { appId: appId1, tmbId: tmbId1, nodes: [{}] },
          {
            appId: appId1,
            tmbId: tmbId1,
            nodes: [
              {
                nodeId: 'n1',
                name: 'bad-type',
                flowNodeType: 'not-a-valid-node-type',
                inputs: [],
                outputs: []
              }
            ]
          },
          {
            appId: appId1,
            tmbId: tmbId1,
            nodes: [
              {
                ...makeNode('bad-toolset'),
                flowNodeType: FlowNodeTypeEnum.toolSet,
                toolConfig: {
                  mcpToolSet: { url: 'https://mcp.example.com', toolList: [] },
                  httpToolSet: { toolList: [] }
                }
              }
            ]
          },
          {
            appId: appId1,
            tmbId: tmbId1,
            nodes: [
              {
                ...makeNode('bad-secret-toolset'),
                flowNodeType: FlowNodeTypeEnum.toolSet,
                toolConfig: {
                  httpToolSet: {
                    toolList: [],
                    headerSecret: 'not-an-object'
                  }
                }
              }
            ]
          },
          { appId: appId1, tmbId: tmbId1, edges: [false] },
          { appId: appId1, tmbId: tmbId1, referenceSnapshots: ['invalid'] },
          { appId: appId1, tmbId: tmbId1, resources: [42] },
          { appId: appId1, tmbId: tmbId1, chatConfig: 'invalid-chat-config' },
          { appId: appId1, tmbId: tmbId1, isAutoSave: true }
        ]) {
          const parsedInvalid = CreateAppVersionWriteSchema.safeParse(invalidCreatePayload);
          expect(parsedInvalid.success).toBe(false);
          if ('isAutoSave' in invalidCreatePayload) {
            expect(parsedInvalid.error?.issues.map((issue) => issue.path)).toContainEqual([
              'isAutoSave'
            ]);
          }
          await expect(
            Promise.resolve(Reflect.apply(repo.create, repo, [{ data: invalidCreatePayload }]))
          ).rejects.toThrow();
        }

        // 最小入参 create 对齐 Mongoose 数组默认值（返回与回读均为 []，不丢弃快照语义）
        const minimalAppId = createEntityId();
        const minimalCreated = await repo.create({
          data: { appId: minimalAppId, tmbId: tmbId1 }
        });
        expect(minimalCreated.nodes).toEqual([]);
        expect(minimalCreated.edges).toEqual([]);
        expect(minimalCreated.resources).toEqual([]);
        expect(minimalCreated.referenceSnapshots).toEqual([]);
        const minimalReloaded = await repo.findByIdAndAppId({
          id: minimalCreated._id,
          appId: minimalAppId
        });
        expect(minimalReloaded?.nodes).toEqual([]);
        expect(minimalReloaded?.edges).toEqual([]);
        expect(minimalReloaded?.resources).toEqual([]);
        expect(minimalReloaded?.referenceSnapshots).toEqual([]);
        expect(
          UpsertAutoSaveAppVersionWriteSchema.safeParse({
            appId: appId1,
            tmbId: tmbId1,
            nodes: [null],
            edges: [false],
            referenceSnapshots: ['invalid'],
            resources: [42]
          }).success
        ).toBe(false);
        expect(
          UpdateAppVersionNodesAndResourcesWriteSchema.safeParse({
            nodes: [null],
            resources: [42]
          }).success
        ).toBe(false);
        expect(
          CreateDerivedPublishedAppVersionWriteSchema.safeParse({
            sourceVersionId: createEntityId(),
            appId: appId1,
            tmbId: tmbId1,
            nodes: [null],
            resources: []
          }).success
        ).toBe(false);
        expect(
          CreateDerivedPublishedAppVersionWriteSchema.safeParse({
            sourceVersionId: createEntityId(),
            appId: appId1,
            tmbId: tmbId1,
            nodes: [],
            resources: [42]
          }).success
        ).toBe(false);
        expect(
          await repo.createDerivedPublishedVersion({
            data: {
              sourceVersionId: createEntityId(),
              appId: appId1,
              tmbId: tmbId1,
              nodes: [],
              resources: []
            }
          })
        ).toBeNull();
        await expect(
          Promise.resolve(
            Reflect.apply(repo.updateResourcesByIdAndAppId, repo, [
              { id: createEntityId(), appId: appId1, resources: [42] }
            ])
          )
        ).rejects.toThrow();

        // 编码后的 MCP/HTTP 工具集节点与历史发布回写形态（null position/toolConfig、lafModule、布尔 customHeaders、旧双字段 headerSecret）应通过写契约并原样持久化
        const encodedMcpInputSchema = JSON.stringify({
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          type: 'object',
          properties: { query: { type: 'string' } }
        });
        const encodedToolSetVersion = await repo.create({
          data: {
            appId: appId2,
            tmbId: tmbId1,
            nodes: [
              {
                nodeId: 'encoded-mcp-root',
                name: 'Encoded MCP',
                flowNodeType: FlowNodeTypeEnum.toolSet,
                position: null,
                inputs: [],
                outputs: [],
                toolConfig: {
                  mcpToolSet: {
                    url: 'https://mcp.example.com/sse',
                    headerSecret: { 'X-Key': { value: null } },
                    toolList: [
                      {
                        name: 'search',
                        description: null,
                        inputSchema: encodedMcpInputSchema
                      }
                    ]
                  },
                  httpToolSet: null
                }
              },
              {
                nodeId: 'legacy-laf',
                name: 'Legacy Laf',
                flowNodeType: 'lafModule',
                position: null,
                toolConfig: null,
                inputs: [],
                outputs: []
              },
              {
                nodeId: 'legacy-http-toolset',
                name: 'Legacy HTTP ToolSet',
                flowNodeType: FlowNodeTypeEnum.toolSet,
                inputs: [],
                outputs: [],
                toolConfig: {
                  httpToolSet: {
                    toolList: [{ name: 'fetch', description: null }],
                    customHeaders: false,
                    headerSecret: { Authorization: { value: '', secret: 'enc-secret' } }
                  }
                }
              }
            ],
            edges: [],
            resources: []
          }
        });
        expect(encodedToolSetVersion.nodes).toEqual([
          {
            nodeId: 'encoded-mcp-root',
            name: 'Encoded MCP',
            flowNodeType: FlowNodeTypeEnum.toolSet,
            position: null,
            inputs: [],
            outputs: [],
            toolConfig: {
              mcpToolSet: {
                url: 'https://mcp.example.com/sse',
                headerSecret: { 'X-Key': { value: null } },
                toolList: [
                  {
                    name: 'search',
                    description: null,
                    inputSchema: encodedMcpInputSchema
                  }
                ]
              },
              httpToolSet: null
            }
          },
          {
            nodeId: 'legacy-laf',
            name: 'Legacy Laf',
            flowNodeType: 'lafModule',
            position: null,
            toolConfig: null,
            inputs: [],
            outputs: []
          },
          {
            nodeId: 'legacy-http-toolset',
            name: 'Legacy HTTP ToolSet',
            flowNodeType: FlowNodeTypeEnum.toolSet,
            inputs: [],
            outputs: [],
            toolConfig: {
              httpToolSet: {
                toolList: [{ name: 'fetch', description: null }],
                customHeaders: false,
                headerSecret: { Authorization: { value: '', secret: 'enc-secret' } }
              }
            }
          }
        ]);
        await repo.deleteByAppId({ appId: appId2 });

        // 3. 创建（大写实体 ID 归一化、空对象保真）并核对底层 BSON 类型
        const preassignedId = createEntityId(Date.now() - 4000);
        const t1 = new Date('2026-06-01T10:00:00.000Z');
        const v1 = await repo.create({
          data: {
            id: preassignedId.toUpperCase(),
            appId: appId1.toUpperCase(),
            tmbId: tmbId1.toUpperCase(),
            time: t1,
            nodes: [
              {
                ...makeNode('start-1'),
                // 验证 minimize: false 在顶层 Schema 上保留空对象不被 Mongoose 剔除
                debugResult: {}
              } as StoreNodeItemType
            ],
            edges: [makeEdge('start-1', 'chat-1')],
            chatConfig: { welcomeText: 'hello', questionGuide: { open: true } },
            referenceSnapshots: [],
            isPublish: true,
            isAutoSave: false,
            versionName: 'v1.0',
            resources: [
              { type: 'model', id: 'MODEL-UPPER-1' },
              { type: 'dataset', id: 'ds-1' }
            ]
          }
        });
        expect(v1).toEqual({
          _id: preassignedId,
          appId: appId1,
          tmbId: tmbId1,
          time: t1,
          nodes: [{ ...makeNode('start-1'), debugResult: {} }],
          edges: [makeEdge('start-1', 'chat-1')],
          chatConfig: expect.objectContaining({
            welcomeText: 'hello',
            questionGuide: { open: true },
            variables: [],
            entryPoints: []
          }),
          referenceSnapshots: [],
          isPublish: true,
          isAutoSave: false,
          versionName: 'v1.0',
          resources: [
            { type: 'model', id: 'MODEL-UPPER-1' },
            { type: 'dataset', id: 'ds-1' }
          ]
        });

        // 重复主键冲突统一映射 DbUniqueConflictError
        await expect(
          repo.create({
            data: { id: preassignedId, appId: appId1, tmbId: tmbId1 }
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        // 核对底层存储：Mongo 验证 BSON 类型与 minimize:false，OceanBase 验证主子表落库
        if (model !== undefined) {
          const rawV1 = await model.collection.findOne({ _id: new Types.ObjectId(preassignedId) });
          expect(rawV1).not.toBeNull();
          expect(rawV1?._id).toBeInstanceOf(Types.ObjectId);
          expect(rawV1?.appId).toBeInstanceOf(Types.ObjectId);
          expect(typeof rawV1?.tmbId).toBe('string');
          expect(rawV1?.tmbId).toBe(tmbId1);
          expect(rawV1?.time).toBeInstanceOf(Date);
          expect(rawV1?.nodes).toEqual([{ ...makeNode('start-1'), debugResult: {} }]);
          expect(rawV1?.chatConfig).toMatchObject({
            welcomeText: 'hello',
            questionGuide: { open: true },
            variables: [],
            entryPoints: []
          });
          expect(Object.hasOwn(rawV1 ?? {}, '__v')).toBe(false);
        } else {
          const obDb = getDbRuntime().getOceanBaseExecutorResolver()({
            datasource: 'main',
            useReadReplica: false
          }) as Kysely<AppVersionDatabase>;
          const rawParent = await obDb
            .selectFrom(AppVersionTableName)
            .select(['_id', 'tmb_id', 'chat_config'])
            .where('_id', '=', preassignedId)
            .executeTakeFirstOrThrow();
          expect(rawParent.tmb_id).toBe(tmbId1);
          const rawResRows = await obDb
            .selectFrom(AppVersionResourceTableName)
            .select(['resource_type', 'resource_id'])
            .where('version_id', '=', preassignedId)
            .orderBy('seq', 'asc')
            .execute();
          expect(rawResRows).toEqual([
            { resource_type: 'model', resource_id: 'MODEL-UPPER-1' },
            { resource_type: 'dataset', resource_id: 'ds-1' }
          ]);
        }

        // 4. upsertAutoSave（首次创建 + 二次更新省略 versionName 时保留原名称 + 显式传入时覆盖）
        const autoTime1 = new Date('2026-06-01T11:00:00.000Z');
        const autoCreated = await repo.upsertAutoSave({
          data: {
            appId: appId1,
            tmbId: tmbId1,
            time: autoTime1,
            nodes: [makeNode('auto-1')],
            edges: [],
            chatConfig: { welcomeText: 'hi' },
            versionName: 'auto-initial',
            resources: [{ type: 'tool', id: 'tool-1' }]
          }
        });
        expect(autoCreated._id).toMatch(/^[0-9a-f]{24}$/);
        expect(autoCreated.nodes).toEqual([makeNode('auto-1')]);
        expect(autoCreated.chatConfig).toMatchObject({
          welcomeText: 'hi',
          variables: [],
          entryPoints: []
        });
        expect(autoCreated.resources).toEqual([{ type: 'tool', id: 'tool-1' }]);

        const autoTime2 = new Date('2026-06-01T12:00:00.000Z');
        const autoUpdated = await repo.upsertAutoSave({
          data: {
            appId: appId1,
            tmbId: tmbId2,
            time: autoTime2,
            nodes: [makeNode('auto-2')],
            edges: [makeEdge('auto-2', 'end-2')],
            resources: [{ type: 'model', id: 'llm-auto' }]
          }
        });
        expect(autoUpdated._id).toBe(autoCreated._id);
        expect(autoUpdated.nodes).toEqual([makeNode('auto-2')]);
        // 省略 versionName / chatConfig 时不覆盖原字段
        const autoFull = await repo.findByIdAndAppId({ id: autoCreated._id, appId: appId1 });
        expect(autoFull?.versionName).toBe('auto-initial');
        expect(autoFull?.chatConfig).toMatchObject({
          welcomeText: 'hi',
          variables: [],
          entryPoints: []
        });
        expect(autoFull?.tmbId).toBe(tmbId2);
        expect(autoFull?.isAutoSave).toBe(true);

        // 4b. 首次 upsertAutoSave 省略 referenceSnapshots 时默认写入并返回 []；再次省略更新时保留原快照
        const freshAutoAppId = createEntityId();
        const freshAutoCreated = await repo.upsertAutoSave({
          data: {
            appId: freshAutoAppId,
            tmbId: tmbId1,
            nodes: [],
            edges: [],
            resources: []
          }
        });
        expect('referenceSnapshots' in freshAutoCreated).toBe(true);
        expect(freshAutoCreated.referenceSnapshots).toEqual([]);
        const freshAutoReloaded = await repo.findByIdAndAppId({
          id: freshAutoCreated._id,
          appId: freshAutoAppId
        });
        expect(freshAutoReloaded?.referenceSnapshots).toEqual([]);

        const keptSnapshots = [
          {
            reference: ['removed-node', 'result'] as [string, string],
            sourceLabel: '历史代码节点',
            outputLabel: '结果'
          }
        ];
        const freshAutoWithSnapshot = await repo.upsertAutoSave({
          data: {
            appId: freshAutoAppId,
            tmbId: tmbId1,
            nodes: [],
            edges: [],
            resources: [],
            referenceSnapshots: keptSnapshots
          }
        });
        expect(freshAutoWithSnapshot.referenceSnapshots).toEqual(keptSnapshots);

        const freshAutoOmittedAgain = await repo.upsertAutoSave({
          data: {
            appId: freshAutoAppId,
            tmbId: tmbId2,
            nodes: [makeNode('auto-keep-snap')],
            edges: [],
            resources: []
          }
        });
        expect(freshAutoOmittedAgain.referenceSnapshots).toEqual(keptSnapshots);
        const freshAutoAfterOmit = await repo.findByIdAndAppId({
          id: freshAutoCreated._id,
          appId: freshAutoAppId
        });
        expect(freshAutoAfterOmit?.referenceSnapshots).toEqual(keptSnapshots);

        // 5. 同毫秒排序、发布状态与跨应用隔离
        const sameMs = new Date('2026-06-02T12:00:00.000Z');
        const v2Id = createEntityId(Date.now() - 2000);
        const v3Id = createEntityId(Date.now() + 2000);
        expect(v2Id < v3Id).toBe(true);

        const v2 = await repo.create({
          data: {
            id: v2Id,
            appId: appId1,
            tmbId: tmbId1,
            time: sameMs,
            nodes: [makeNode('v2-node')],
            edges: [],
            isPublish: true,
            isAutoSave: false,
            versionName: 'v2.0',
            resources: [{ type: 'model', id: 'llm-2' }]
          }
        });
        const v3 = await repo.create({
          data: {
            id: v3Id,
            appId: appId1,
            tmbId: tmbId2,
            time: sameMs,
            nodes: [makeNode('v3-draft-node')],
            edges: [],
            isPublish: false,
            versionName: 'v3-manual-draft',
            resources: [{ type: 'skill', id: 'skill-1' }]
          }
        });
        const otherAppVersion = await repo.create({
          data: {
            appId: appId2,
            tmbId: tmbId2,
            time: new Date('2026-06-03T00:00:00.000Z'),
            nodes: [makeNode('app2-node')],
            edges: [],
            isPublish: true,
            versionName: 'app2-v1',
            resources: [
              { type: 'model', id: 'llm-app2' },
              { type: 'agent', id: 'agent-1' }
            ]
          }
        });

        // 单条与最新查询（跨 appId 严格隔离）
        expect(await repo.findByIdAndAppId({ id: v2._id, appId: appId1 })).toEqual(v2);
        expect(await repo.findByIdAndAppId({ id: v2._id, appId: appId2 })).toBeNull();
        expect((await repo.findLatestByAppId({ appId: appId1 }))?._id).toBe(v3._id);
        expect((await repo.findLatestPublishedByAppId({ appId: appId1 }))?._id).toBe(v2._id);
        expect(await repo.findIdByIdAndAppId({ id: v2._id, appId: appId1 })).toBe(v2._id);
        expect(await repo.findIdByIdAndAppId({ id: v2._id, appId: appId2 })).toBeNull();
        expect(await repo.findLatestPublishedIdByAppId({ appId: appId1 })).toBe(v2._id);
        expect(await repo.existsPublishedAfterId({ appId: appId1, afterId: v1._id })).toBe(true);
        expect(await repo.existsPublishedAfterId({ appId: appId1, afterId: v2._id })).toBe(false);

        // findPageByAppId 分页、isPublish 过滤、limit 钳位与窄投影字段集
        const pageAll = await repo.findPageByAppId({
          appId: appId1,
          offset: -5,
          limit: MAX_APP_VERSION_PAGE_LIMIT + 100
        });
        expect(pageAll.total).toBe(4);
        const allowedListKeys = new Set([
          '_id',
          'appId',
          'isPublish',
          'time',
          'tmbId',
          'versionName'
        ]);
        for (const item of pageAll.list) {
          expect(Object.keys(item).every((key) => allowedListKeys.has(key))).toBe(true);
          expect(Object.hasOwn(item, 'nodes')).toBe(false);
          expect(Object.hasOwn(item, 'edges')).toBe(false);
          expect(Object.hasOwn(item, 'chatConfig')).toBe(false);
          expect(Object.hasOwn(item, 'resources')).toBe(false);
        }
        const pagePublished = await repo.findPageByAppId({
          appId: appId1,
          isPublish: true,
          offset: 0,
          limit: 1
        });
        expect(pagePublished.total).toBe(2);
        expect(pagePublished.list.map((item) => item._id)).toEqual([v2._id]);

        // findNamesByIds & listNonAutoSaveNamesByAppId（排除 isAutoSave: true，保留 false 与缺省/null）
        const names = await repo.findNamesByIds({
          ids: [v1._id, v1._id.toUpperCase(), 'bad-id', otherAppVersion._id]
        });
        expect(names).toHaveLength(2);
        expect(names).toEqual(
          expect.arrayContaining([
            { _id: v1._id, versionName: 'v1.0' },
            { _id: otherAppVersion._id, versionName: 'app2-v1' }
          ])
        );
        const nonAutoNames = await repo.listNonAutoSaveNamesByAppId({ appId: appId1 });
        expect(nonAutoNames.map((item) => item._id)).toEqual([v3._id, v2._id, v1._id]);

        // 窄投影查询：findNodesByIds / findWorkflowsByIds / findWorkflowByIdAndAppId / findResourcesByIdAndAppId
        const nodesRows = await repo.findNodesByIds({ ids: [v1._id, otherAppVersion._id] });
        expect(nodesRows).toHaveLength(2);
        for (const row of nodesRows) {
          expect(Object.keys(row).sort()).toEqual(['_id', 'appId', 'nodes']);
        }
        const wfRows = await repo.findWorkflowsByIds({ ids: [v1._id, v2._id] });
        expect(wfRows).toHaveLength(2);
        const allowedWorkflowKeys = new Set([
          '_id',
          'appId',
          'chatConfig',
          'edges',
          'nodes',
          'referenceSnapshots',
          'resources'
        ]);
        for (const row of wfRows) {
          expect(Object.keys(row).every((key) => allowedWorkflowKeys.has(key))).toBe(true);
          expect(Object.hasOwn(row, 'tmbId')).toBe(false);
          expect(Object.hasOwn(row, 'versionName')).toBe(false);
        }
        const latestWfs = await repo.findLatestPublishedWorkflowsByAppIds({
          appIds: [appId1, appId2, createEntityId()]
        });
        expect(latestWfs).toHaveLength(2);
        expect(latestWfs.map((row) => row._id).sort()).toEqual(
          [v2._id, otherAppVersion._id].sort()
        );
        expect((await repo.findWorkflowByIdAndAppId({ id: v1._id, appId: appId1 }))?.nodes).toEqual(
          [{ ...makeNode('start-1'), debugResult: {} }]
        );
        expect(await repo.findWorkflowByIdAndAppId({ id: v1._id, appId: appId2 })).toBeNull();
        expect(await repo.findResourcesByIdAndAppId({ id: v1._id, appId: appId1 })).toEqual({
          _id: v1._id,
          resources: [
            { type: 'model', id: 'MODEL-UPPER-1' },
            { type: 'dataset', id: 'ds-1' }
          ]
        });

        // findModelResourcesByIds & iterateModelResourcesByIds（支持大小写不敏感匹配与无 modelIds 匹配全部 model）
        const allModelVersions = await repo.findModelResourcesByIds({
          ids: [v1._id, v2._id, v3._id, otherAppVersion._id]
        });
        expect(allModelVersions.map((item) => item._id).sort()).toEqual(
          [v1._id, v2._id, otherAppVersion._id].sort()
        );

        const caseInsensitiveMatched = await repo.findModelResourcesByIds({
          ids: [v1._id, v2._id, v3._id],
          modelIds: ['model-upper-1']
        });
        expect(caseInsensitiveMatched.map((item) => item._id)).toEqual([v1._id]);

        const streamedIds: string[] = [];
        for await (const row of repo.iterateModelResourcesByIds({
          ids: [v1._id, v2._id, otherAppVersion._id],
          modelIds: ['model-upper-1', 'llm-2']
        })) {
          streamedIds.push(row._id);
          // 提前 break 验证游标关闭不泄漏
          if (streamedIds.length === 1) break;
        }
        expect(streamedIds).toHaveLength(1);

        // findResourcesByIdsAndResourceMatchers（单类型 & 多类型 $or 精确匹配）
        const singleMatcher = await repo.findResourcesByIdsAndResourceMatchers({
          ids: [v1._id, v2._id, v3._id, otherAppVersion._id],
          matchers: [{ type: 'dataset', ids: ['ds-1'] }]
        });
        expect(singleMatcher.map((item) => item._id)).toEqual([v1._id]);

        const multiMatcher = await repo.findResourcesByIdsAndResourceMatchers({
          ids: [v1._id, v2._id, v3._id, otherAppVersion._id],
          matchers: [
            { type: 'skill', ids: ['skill-1'] },
            { type: 'agent', ids: ['agent-1'] }
          ]
        });
        expect(multiMatcher.map((item) => item._id).sort()).toEqual(
          [v3._id, otherAppVersion._id].sort()
        );

        // 历史大写/混写 24-hex 资源快照在混写查询中命中，同批非 24-hex 仍保持大小写精确匹配
        const legacyHexDatasetId = createEntityId();
        const legacyUpperVersion = await repo.create({
          data: {
            appId: createEntityId(),
            tmbId: createEntityId(),
            time: new Date('2026-08-25T00:00:00.000Z'),
            resources: [{ type: 'dataset', id: legacyHexDatasetId.toUpperCase() }]
          }
        });
        const legacyCaseMatched = await repo.findResourcesByIdsAndResourceMatchers({
          ids: [legacyUpperVersion._id, v3._id],
          matchers: [
            { type: 'dataset', ids: [legacyHexDatasetId] },
            { type: 'skill', ids: ['SKILL-1'] }
          ]
        });
        expect(legacyCaseMatched.map((item) => item._id)).toEqual([legacyUpperVersion._id]);

        // 6. 原地更新方法（版本名、资源快照、节点与资源快照）与幂等/跨应用隔离
        expect(
          await repo.updateVersionNameByIdAndAppId({
            id: v2._id,
            appId: appId1,
            versionName: 'v2-renamed'
          })
        ).toBe(true);
        expect(
          await repo.updateVersionNameByIdAndAppId({
            id: v2._id,
            appId: appId1,
            versionName: 'v2-renamed'
          })
        ).toBe(true);
        expect(
          await repo.updateVersionNameByIdAndAppId({
            id: v2._id,
            appId: appId2,
            versionName: 'tampered'
          })
        ).toBe(false);
        expect((await repo.findByIdAndAppId({ id: v2._id, appId: appId1 }))?.versionName).toBe(
          'v2-renamed'
        );

        expect(
          await repo.updateResourcesByIdAndAppId({
            id: v2._id,
            appId: appId1,
            resources: [{ type: 'model', id: 'llm-2-new' }]
          })
        ).toBe(true);
        expect(
          await repo.updateResourcesByIdAndAppId({
            id: v2._id,
            appId: appId2,
            resources: []
          })
        ).toBe(false);
        expect(
          (await repo.findResourcesByIdAndAppId({ id: v2._id, appId: appId1 }))?.resources
        ).toEqual([{ type: 'model', id: 'llm-2-new' }]);

        expect(
          await repo.updateNodesAndResourcesByIdAndAppId({
            id: v2._id,
            appId: appId1,
            data: {
              nodes: [makeNode('v2-updated-node')],
              resources: [{ type: 'tool', id: 'tool-updated' }]
            }
          })
        ).toBe(true);
        expect(
          await repo.updateNodesAndResourcesByIdAndAppId({
            id: v2._id,
            appId: appId2,
            data: { nodes: [], resources: [] }
          })
        ).toBe(false);
        const v2AfterNodesUpdate = await repo.findWorkflowByIdAndAppId({
          id: v2._id,
          appId: appId1
        });
        expect(v2AfterNodesUpdate?.nodes).toEqual([makeNode('v2-updated-node')]);
        expect(v2AfterNodesUpdate?.resources).toEqual([{ type: 'tool', id: 'tool-updated' }]);

        // 7. 按 appId 删除所有版本（隔离其他应用）
        expect(await repo.deleteByAppId({ appId: appId1 })).toBe(4);
        expect((await repo.findPageByAppId({ appId: appId1 })).total).toBe(0);
        expect((await repo.findPageByAppId({ appId: appId2 })).total).toBe(1);
        expect(await repo.deleteByAppId({ appId: appId2 })).toBe(1);
      });

      it('breaks same-millisecond ties deterministically by _id descending in findPageByAppId', async () => {
        const tmbId = createEntityId();
        const sameMs = new Date('2026-06-15T12:00:00.000Z');
        const makeIds = (prefix: string) => [
          `${prefix}00000000000000000101`,
          `${prefix}00000000000000000102`,
          `${prefix}00000000000000000103`,
          `${prefix}00000000000000000104`
        ];

        const verifyInsertionOrder = async ({
          prefix,
          reverseInsert
        }: {
          prefix: string;
          reverseInsert: boolean;
        }) => {
          const appId = createEntityId();
          const [id1, id2, id3, id4] = makeIds(prefix);
          // 含 3 条已发布版本与 1 条未发布版本，同毫秒写入，覆盖省略 isPublish 与 isPublish: true 两种查询。
          const seeds = [
            { id: id1!, isPublish: true, versionName: 'v1' },
            { id: id2!, isPublish: false, versionName: 'v2-draft' },
            { id: id3!, isPublish: true, versionName: 'v3' },
            { id: id4!, isPublish: true, versionName: 'v4' }
          ];
          const orderedSeeds = reverseInsert ? [...seeds].reverse() : seeds;
          for (const seed of orderedSeeds) {
            await repo.create({
              data: {
                id: seed.id,
                appId,
                tmbId,
                time: sameMs,
                nodes: [makeNode(seed.versionName)],
                edges: [],
                isPublish: seed.isPublish,
                versionName: seed.versionName
              }
            });
          }

          const allPageIds: string[] = [];
          for (let offset = 0; offset < 4; offset += 1) {
            const page = await repo.findPageByAppId({ appId, offset, limit: 1 });
            expect(page.total).toBe(4);
            expect(page.list).toHaveLength(1);
            allPageIds.push(page.list[0]!._id);
          }
          if (backend.dialect === 'oceanbase') {
            expect(allPageIds).toEqual([id4!, id3!, id2!, id1!]);
          } else {
            expect(new Set(allPageIds)).toEqual(new Set([id4!, id3!, id2!, id1!]));
          }

          const publishedPageIds: string[] = [];
          for (let offset = 0; offset < 3; offset += 1) {
            const page = await repo.findPageByAppId({
              appId,
              isPublish: true,
              offset,
              limit: 1
            });
            expect(page.total).toBe(3);
            expect(page.list).toHaveLength(1);
            publishedPageIds.push(page.list[0]!._id);
          }
          if (backend.dialect === 'oceanbase') {
            expect(publishedPageIds).toEqual([id4!, id3!, id1!]);
          } else {
            expect(new Set(publishedPageIds)).toEqual(new Set([id4!, id3!, id1!]));
          }
          expect(await repo.findPageByAppId({ appId, offset: 1e20, limit: 10 })).toEqual({
            total: 4,
            list: []
          });
        };

        await verifyInsertionOrder({ prefix: '6671', reverseInsert: false });
        await verifyInsertionOrder({ prefix: '6672', reverseInsert: true });
      });

      it('chunks >500 ids across all batch read methods without truncation', async () => {
        const tmbId = createEntityId();
        const appIds = Array.from({ length: 505 }, () => createEntityId());
        const versionIds = Array.from({ length: 505 }, () => createEntityId());

        if (backend.name === 'mongo') {
          const docs = appIds.map((appId, idx) => ({
            _id: new Types.ObjectId(versionIds[idx]),
            appId: new Types.ObjectId(appId),
            tmbId,
            time: new Date(Date.UTC(2026, 5, 1, 0, 0, idx)),
            nodes: [makeNode(`n-${idx}`)],
            edges: [],
            isPublish: true,
            versionName: `v-${idx}`,
            resources: [
              { type: 'model', id: 'chunk-model' },
              { type: 'dataset', id: 'chunk-dataset' }
            ]
          }));
          const model = getDbRuntime().bindMongoModel<
            AppVersionMongoDoc,
            Model<AppVersionMongoDoc>
          >(appVersionMongoCollection);
          await model.collection.insertMany(docs);
        } else {
          const obDb = getDbRuntime().getOceanBaseExecutorResolver()({
            datasource: 'main',
            useReadReplica: false
          }) as Kysely<AppVersionDatabase>;
          const parentRows = appIds.map((appId, idx) => ({
            _id: versionIds[idx]!,
            app_id: appId,
            tmb_id: tmbId,
            time: new Date(Date.UTC(2026, 5, 1, 0, 0, idx)),
            nodes: JSON.stringify([makeNode(`n-${idx}`)]),
            edges: '[]',
            reference_snapshots: null,
            chat_config: null,
            is_publish: 1,
            is_auto_save: null,
            version_name: `v-${idx}`,
            resources: JSON.stringify([
              { type: 'model', id: 'chunk-model' },
              { type: 'dataset', id: 'chunk-dataset' }
            ]),
            resource_refs: null
          }));
          const resourceRows = versionIds.flatMap((versionId, idx) => [
            {
              version_id: versionId,
              app_id: appIds[idx]!,
              seq: 0,
              resource_type: 'model',
              resource_id: 'chunk-model'
            },
            {
              version_id: versionId,
              app_id: appIds[idx]!,
              seq: 1,
              resource_type: 'dataset',
              resource_id: 'chunk-dataset'
            }
          ]);
          for (let i = 0; i < parentRows.length; i += 250) {
            await obDb
              .insertInto(AppVersionTableName)
              .values(parentRows.slice(i, i + 250))
              .execute();
          }
          for (let i = 0; i < resourceRows.length; i += 500) {
            await obDb
              .insertInto(AppVersionResourceTableName)
              .values(resourceRows.slice(i, i + 500))
              .execute();
          }
        }

        expect(await repo.findNamesByIds({ ids: versionIds })).toHaveLength(505);
        expect(await repo.findNodesByIds({ ids: versionIds })).toHaveLength(505);
        expect(await repo.findWorkflowsByIds({ ids: versionIds })).toHaveLength(505);
        expect(await repo.findLatestPublishedWorkflowsByAppIds({ appIds })).toHaveLength(505);
        expect(
          await repo.findModelResourcesByIds({ ids: versionIds, modelIds: ['CHUNK-MODEL'] })
        ).toHaveLength(505);

        let streamedCount = 0;
        for await (const _ of repo.iterateModelResourcesByIds({
          ids: versionIds,
          modelIds: ['CHUNK-MODEL']
        })) {
          streamedCount++;
        }
        expect(streamedCount).toBe(505);

        expect(
          await repo.findResourcesByIdsAndResourceMatchers({
            ids: versionIds,
            matchers: [{ type: 'dataset', ids: ['chunk-dataset'] }]
          })
        ).toHaveLength(505);

        // 单片与跨分片尾空格精确区分（> 499 模型 ID 与 > 374 资源匹配 ID）
        expect(
          await repo.findModelResourcesByIds({ ids: versionIds, modelIds: ['chunk-model '] })
        ).toEqual([]);
        const multiChunkModelMiss = [
          ...Array.from({ length: 505 }, (_, i) => `miss-model-${i}`),
          'CHUNK-MODEL '
        ];
        expect(
          await repo.findModelResourcesByIds({ ids: versionIds, modelIds: multiChunkModelMiss })
        ).toEqual([]);
        let trailingStreamCount = 0;
        for await (const _ of repo.iterateModelResourcesByIds({
          ids: versionIds,
          modelIds: multiChunkModelMiss
        })) {
          trailingStreamCount++;
        }
        expect(trailingStreamCount).toBe(0);

        expect(
          await repo.findResourcesByIdsAndResourceMatchers({
            ids: versionIds,
            matchers: [{ type: 'dataset', ids: ['chunk-dataset '] }]
          })
        ).toEqual([]);
        const multiChunkDatasetMiss = [
          ...Array.from({ length: 390 }, (_, i) => `miss-ds-${i}`),
          'chunk-dataset '
        ];
        expect(
          await repo.findResourcesByIdsAndResourceMatchers({
            ids: versionIds,
            matchers: [{ type: 'dataset', ids: multiChunkDatasetMiss }]
          })
        ).toEqual([]);
      });

      it('preserves legacy dirty documents (missing tmbId, non-array resources fallback, explicit empty array) and isolates corrupted rows', async () => {
        if (backend.name !== 'mongo') {
          const appId = createEntityId();
          const tmbId = createEntityId();
          const legacyNoAuthorId = createEntityId();
          const legacyNonHexAuthorId = createEntityId();
          const corruptedResourcesId = createEntityId();
          const explicitEmptyResourcesId = createEntityId();
          const mixedResourcesId = createEntityId();

          await ctx.insertRawRow({
            table: AppVersionTableName,
            row: {
              _id: legacyNoAuthorId,
              app_id: appId,
              tmb_id: null,
              nodes: JSON.stringify([makeNode('v486-start')]),
              edges: '[]',
              is_publish: 1
            }
          });
          await ctx.insertRawRow({
            table: AppVersionTableName,
            row: {
              _id: legacyNonHexAuthorId,
              app_id: appId,
              tmb_id: 'legacy-author-not-24-hex',
              time: new Date('2026-06-06T00:00:00.000Z'),
              nodes: JSON.stringify([makeNode('legacy-author-node')]),
              edges: '[]',
              is_publish: 0,
              chat_config: JSON.stringify({}),
              resource_refs: JSON.stringify({ skillIds: ['legacy-skill-ref'] })
            }
          });
          await ctx.insertRawRow({
            table: AppVersionTableName,
            row: {
              _id: corruptedResourcesId,
              app_id: appId,
              tmb_id: tmbId,
              time: new Date('2026-06-05T00:00:00.000Z'),
              nodes: JSON.stringify([makeNode('valid-node-with-bad-resources')]),
              edges: '[]',
              is_publish: 1,
              version_name: 'bad-resources-row',
              resources: JSON.stringify('corrupted-not-array'),
              resource_refs: JSON.stringify({ skillIds: ['recovered-skill-id'] })
            }
          });
          await ctx.insertRawRow({
            table: AppVersionTableName,
            row: {
              _id: explicitEmptyResourcesId,
              app_id: appId,
              tmb_id: tmbId,
              time: new Date('2026-06-04T00:00:00.000Z'),
              nodes: JSON.stringify([makeNode('explicit-empty-node')]),
              edges: '[]',
              version_name: 'empty-resources-row',
              resources: '[]',
              resource_refs: JSON.stringify({ skillIds: ['ignored-skill-id'] })
            }
          });
          const rawMixedResources = [
            { invalid: true },
            { type: 'model', id: 'valid-m1' },
            { type: 'tool', id: 'whole-tool-omitted' },
            { type: 'tool', id: 'whole-tool-empty-data', data: {} },
            { type: 'tool', id: 'whole-tool-empty-array', data: { toolNames: [] } },
            { type: 'tool', id: 'recoverable-tool', data: { toolNames: ['search', null, ''] } },
            { type: 'tool', id: 'unrecoverable-null-items', data: { toolNames: [null, ''] } }
          ];
          await ctx.insertRawRow({
            table: AppVersionTableName,
            row: {
              _id: mixedResourcesId,
              app_id: appId,
              tmb_id: tmbId,
              time: new Date('2026-06-03T00:00:00.000Z'),
              nodes: '[]',
              edges: '[]',
              version_name: 'mixed-resources-array-row',
              resources: JSON.stringify(rawMixedResources)
            }
          });
          await ctx.insertRawRow({
            table: AppVersionResourceTableName,
            row: {
              version_id: mixedResourcesId,
              app_id: appId,
              seq: 0,
              resource_type: 'tool',
              resource_id: 'recoverable-tool'
            }
          });

          const noAuthorDoc = await repo.findByIdAndAppId({ id: legacyNoAuthorId, appId });
          expect(noAuthorDoc?.tmbId).toBeUndefined();
          expect(noAuthorDoc?.isPublish).toBe(true);
          expect(noAuthorDoc?.resources).toBeUndefined();

          expect(
            (await repo.findByIdAndAppId({ id: corruptedResourcesId, appId }))?.resources
          ).toBeUndefined();
          expect(
            (await repo.findByIdAndAppId({ id: explicitEmptyResourcesId, appId }))?.resources
          ).toEqual([]);
          expect((await repo.findByIdAndAppId({ id: mixedResourcesId, appId }))?.resources).toEqual(
            rawMixedResources
          );
          expect(
            await repo.findResourcesByIdsAndResourceMatchers({
              ids: [mixedResourcesId],
              matchers: [{ type: 'tool', ids: ['recoverable-tool'] }]
            })
          ).toEqual([
            {
              _id: mixedResourcesId,
              resources: [
                { type: 'model', id: 'valid-m1' },
                { type: 'tool', id: 'whole-tool-omitted' },
                { type: 'tool', id: 'whole-tool-empty-data', data: {} },
                { type: 'tool', id: 'whole-tool-empty-array', data: { toolNames: [] } },
                { type: 'tool', id: 'recoverable-tool', data: { toolNames: ['search'] } }
              ]
            }
          ]);

          // findPageByAppId 过滤 NULL 与非 24-hex tmb_id
          const page = await repo.findPageByAppId({ appId });
          expect(page.total).toBe(3);
          expect(page.list.map((item) => item._id)).toEqual([
            corruptedResourcesId,
            explicitEmptyResourcesId,
            mixedResourcesId
          ]);
          return;
        }
        const appId = createEntityId();
        const tmbId = createEntityId();
        const legacyOidTmbId = createEntityId();
        const legacyMissingFieldsId = createEntityId();
        const legacyNoAuthorId = createEntityId();
        const corruptedTimeId = createEntityId();
        const corruptedResourcesId = createEntityId();
        const explicitEmptyResourcesId = createEntityId();
        const corruptedArrayResourcesId = createEntityId();

        // 1. 历史原始写入：tmbId 为 ObjectId、缺失 time/versionName/chatConfig/resources、保留 resourceRefs
        await ctx.insertRawRow({
          table: AppVersionCollectionName,
          row: {
            _id: new Types.ObjectId(legacyMissingFieldsId),
            appId: new Types.ObjectId(appId),
            tmbId: new Types.ObjectId(legacyOidTmbId),
            nodes: [{ nodeId: 'legacy-node', legacyExtra: true }],
            edges: [],
            resourceRefs: { skillIds: ['legacy-skill-ref'] }
          }
        });

        // 2. 历史 v4.8.6 发布版本：仅含 appId 与工作流（无 tmbId / time / resources）
        await ctx.insertRawRow({
          table: AppVersionCollectionName,
          row: {
            _id: new Types.ObjectId(legacyNoAuthorId),
            appId: new Types.ObjectId(appId),
            nodes: [makeNode('v486-start')],
            edges: [],
            isPublish: true
          }
        });

        // 3. 损坏 time 字段（非 Date 字符串）
        await ctx.insertRawRow({
          table: AppVersionCollectionName,
          row: {
            _id: new Types.ObjectId(corruptedTimeId),
            appId: new Types.ObjectId(appId),
            tmbId,
            time: 'not-a-date',
            nodes: [],
            edges: [],
            versionName: 'bad-time-row',
            resources: [{ type: 'model', id: 'm1' }]
          }
        });

        // 4. 损坏 resources 字段（非数组），但带有有效节点与 resourceRefs.skillIds，应交由已有回退恢复而不是抛错或丢行
        await ctx.insertRawRow({
          table: AppVersionCollectionName,
          row: {
            _id: new Types.ObjectId(corruptedResourcesId),
            appId: new Types.ObjectId(appId),
            tmbId,
            time: new Date('2026-06-05T00:00:00.000Z'),
            nodes: [makeNode('valid-node-with-bad-resources')],
            edges: [],
            isPublish: true,
            versionName: 'bad-resources-row',
            resources: 'corrupted-not-array',
            resourceRefs: { skillIds: ['recovered-skill-id'] }
          }
        });

        // 5. 显式空数组 resources: []（与缺失/非数组严格区分，不触发回退提取）
        await ctx.insertRawRow({
          table: AppVersionCollectionName,
          row: {
            _id: new Types.ObjectId(explicitEmptyResourcesId),
            appId: new Types.ObjectId(appId),
            tmbId,
            time: new Date('2026-06-04T00:00:00.000Z'),
            nodes: [makeNode('explicit-empty-node')],
            edges: [],
            versionName: 'empty-resources-row',
            resources: [],
            resourceRefs: { skillIds: ['ignored-skill-id'] }
          }
        });

        // 6. 含非法项、合法整组工具、可恢复子工具与显式不可恢复子工具范围的数组 resources：
        // 宽读保留原始数组供草稿基线防提权；资源窄视图仅保留合法整组授权与可恢复字符串子集，排除显式不可恢复范围防越权扩大。
        const rawMixedResources = [
          { invalid: true },
          { type: 'model', id: 'valid-m1' },
          { type: 'tool', id: 'whole-tool-omitted' },
          { type: 'tool', id: 'whole-tool-empty-data', data: {} },
          { type: 'tool', id: 'whole-tool-empty-array', data: { toolNames: [] } },
          { type: 'tool', id: 'recoverable-tool', data: { toolNames: ['search', null, ''] } },
          {
            type: 'tool',
            id: 'unrecoverable-object-scope',
            data: { toolNames: { allow: 'search' } }
          },
          { type: 'tool', id: 'unrecoverable-string-scope', data: { toolNames: 'search' } },
          { type: 'tool', id: 'unrecoverable-number-scope', data: { toolNames: 123 } },
          { type: 'tool', id: 'unrecoverable-null-scope', data: { toolNames: null } },
          { type: 'tool', id: 'unrecoverable-null-items', data: { toolNames: [null, ''] } },
          { type: 'tool', id: 'unrecoverable-empty-string-item', data: { toolNames: [''] } },
          { type: 'tool', id: 'unrecoverable-non-object-data', data: 'search' },
          { type: 'tool', id: 'unrecoverable-null-data', data: null }
        ];
        await ctx.insertRawRow({
          table: AppVersionCollectionName,
          row: {
            _id: new Types.ObjectId(corruptedArrayResourcesId),
            appId: new Types.ObjectId(appId),
            tmbId,
            time: new Date('2026-06-03T00:00:00.000Z'),
            nodes: [],
            edges: [],
            versionName: 'mixed-resources-array-row',
            resources: rawMixedResources
          }
        });

        // 历史缺失字段文档正常读取，且保留 undefined 语义（不填充伪默认值）
        const legacyDoc = await repo.findByIdAndAppId({ id: legacyMissingFieldsId, appId });
        expect(legacyDoc).toEqual({
          _id: legacyMissingFieldsId,
          appId,
          tmbId: legacyOidTmbId,
          time: undefined,
          nodes: [{ nodeId: 'legacy-node', legacyExtra: true }],
          edges: [],
          chatConfig: undefined,
          referenceSnapshots: undefined,
          isPublish: undefined,
          isAutoSave: undefined,
          versionName: undefined,
          resources: undefined,
          resourceRefs: { skillIds: ['legacy-skill-ref'] }
        });

        // v4.8.6 无作者版本：所有工作流读路径均正常读取，tmbId 为 undefined
        const legacyNoAuthorDoc = await repo.findByIdAndAppId({ id: legacyNoAuthorId, appId });
        expect(legacyNoAuthorDoc).toEqual({
          _id: legacyNoAuthorId,
          appId,
          tmbId: undefined,
          time: undefined,
          nodes: [makeNode('v486-start')],
          edges: [],
          chatConfig: undefined,
          referenceSnapshots: undefined,
          isPublish: true,
          isAutoSave: undefined,
          versionName: undefined,
          resources: undefined,
          resourceRefs: undefined
        });

        // 损坏 time 单条宽读仍 Fail-Fast
        await expect(repo.findByIdAndAppId({ id: corruptedTimeId, appId })).rejects.toBeInstanceOf(
          DbRecordCorruptedError
        );

        // 非数组 resources 不提前抛错：宽读与工作流读均将 resources 归一为 undefined 并保留 nodes / resourceRefs 交由回退逻辑恢复
        const recoveredDoc = await repo.findByIdAndAppId({ id: corruptedResourcesId, appId });
        expect(recoveredDoc).toMatchObject({
          _id: corruptedResourcesId,
          appId,
          tmbId,
          nodes: [makeNode('valid-node-with-bad-resources')],
          resources: undefined,
          resourceRefs: { skillIds: ['recovered-skill-id'] }
        });
        const recoveredWorkflow = await repo.findWorkflowByIdAndAppId({
          id: corruptedResourcesId,
          appId
        });
        expect(recoveredWorkflow).toMatchObject({
          _id: corruptedResourcesId,
          nodes: [makeNode('valid-node-with-bad-resources')],
          resources: undefined
        });
        const recoveredResNarrow = await repo.findResourcesByIdAndAppId({
          id: corruptedResourcesId,
          appId
        });
        expect(recoveredResNarrow).toEqual({
          _id: corruptedResourcesId,
          resources: undefined
        });

        // 显式空数组 resources: [] 严格保留为 []，不与 undefined 混淆
        const emptyResDoc = await repo.findByIdAndAppId({ id: explicitEmptyResourcesId, appId });
        expect(emptyResDoc?.resources).toEqual([]);
        const emptyResNarrow = await repo.findResourcesByIdAndAppId({
          id: explicitEmptyResourcesId,
          appId
        });
        expect(emptyResNarrow).toEqual({ _id: explicitEmptyResourcesId, resources: [] });

        // 含非法项、合法整组工具、可恢复工具项与显式不可恢复范围的数组：
        // 宽读保留原始数组供草稿基线防提权；资源窄视图保留合法整组授权与可恢复子集，排除所有显式不可恢复范围绝不降级成整组授权。
        const mixedArrayDoc = await repo.findByIdAndAppId({ id: corruptedArrayResourcesId, appId });
        expect(mixedArrayDoc?.resources).toEqual(rawMixedResources);
        const expectedReadableResources = [
          { type: 'model', id: 'valid-m1' },
          { type: 'tool', id: 'whole-tool-omitted' },
          { type: 'tool', id: 'whole-tool-empty-data', data: {} },
          { type: 'tool', id: 'whole-tool-empty-array', data: { toolNames: [] } },
          { type: 'tool', id: 'recoverable-tool', data: { toolNames: ['search'] } }
        ];
        const mixedArrayResources = await repo.findResourcesByIdAndAppId({
          id: corruptedArrayResourcesId,
          appId
        });
        expect(mixedArrayResources).toEqual({
          _id: corruptedArrayResourcesId,
          resources: expectedReadableResources
        });
        const mixedArrayLookup = await repo.findResourcesByIdsAndResourceMatchers({
          ids: [corruptedArrayResourcesId],
          matchers: [{ type: 'tool', ids: ['recoverable-tool'] }]
        });
        expect(mixedArrayLookup).toEqual([
          {
            _id: corruptedArrayResourcesId,
            resources: expectedReadableResources
          }
        ]);

        // 窄投影隔离：不投损坏字段时不受影响
        const names = await repo.findNamesByIds({
          ids: [
            legacyMissingFieldsId,
            legacyNoAuthorId,
            corruptedTimeId,
            corruptedResourcesId,
            explicitEmptyResourcesId,
            corruptedArrayResourcesId
          ]
        });
        expect(names).toHaveLength(6);

        // 历史空串 tmbId 与含坏项/非数组 referenceSnapshots 草稿：逐条保留有效快照、仅丢弃坏项，非数组归约为 undefined
        const selfHealAppId = createEntityId();
        const selfHealDraftId = createEntityId();
        const validLegacySnapshot = {
          reference: ['legacy-removed-node', 'result'] as [string, string],
          sourceLabel: '历史节点',
          outputLabel: '结果'
        };
        await ctx.insertRawRow({
          table: AppVersionCollectionName,
          row: {
            _id: new Types.ObjectId(selfHealDraftId),
            appId: new Types.ObjectId(selfHealAppId),
            tmbId: '',
            time: new Date('2026-06-02T00:00:00.000Z'),
            nodes: [makeNode('draft-self-heal')],
            edges: [],
            referenceSnapshots: [
              validLegacySnapshot,
              'corrupted-legacy-snapshot',
              { reference: ['incomplete-tuple'] },
              null
            ],
            isPublish: false
          }
        });
        const loadedDraft = await repo.findLatestByAppId({ appId: selfHealAppId });
        expect(loadedDraft).toMatchObject({
          _id: selfHealDraftId,
          appId: selfHealAppId,
          tmbId: undefined,
          referenceSnapshots: [validLegacySnapshot]
        });

        const nonArraySnapshotAppId = createEntityId();
        await ctx.insertRawRow({
          table: AppVersionCollectionName,
          row: {
            _id: new Types.ObjectId(),
            appId: new Types.ObjectId(nonArraySnapshotAppId),
            tmbId: createEntityId(),
            time: new Date('2026-06-02T00:01:00.000Z'),
            nodes: [makeNode('draft-non-array-snapshots')],
            edges: [],
            referenceSnapshots: 'corrupted-non-array',
            isPublish: false
          }
        });
        expect(
          (await repo.findLatestByAppId({ appId: nonArraySnapshotAppId }))?.referenceSnapshots
        ).toBeUndefined();

        // 列表在计数和分页之前排除 corruptedTimeId 与无 tmbId 的 legacyNoAuthorId，保留其余 4 条
        const page = await repo.findPageByAppId({ appId });
        expect(page.total).toBe(4);
        const lastPage = await repo.findPageByAppId({ appId, offset: 3, limit: 1 });
        expect(lastPage.total).toBe(4);
        expect(lastPage.list).toEqual(page.list.slice(3));
        expect(page.list.map((item) => item._id).sort()).toEqual(
          [
            legacyMissingFieldsId,
            corruptedResourcesId,
            explicitEmptyResourcesId,
            corruptedArrayResourcesId
          ].sort()
        );

        // 批量工作流读取不再因非数组 resources 或缺失 tmbId 丢行，全部有效工作流均可返回
        const workflows = await repo.findWorkflowsByIds({
          ids: [
            legacyMissingFieldsId,
            legacyNoAuthorId,
            corruptedTimeId,
            corruptedResourcesId,
            explicitEmptyResourcesId
          ]
        });
        expect(workflows.map((item) => item._id).sort()).toEqual(
          [
            legacyMissingFieldsId,
            legacyNoAuthorId,
            corruptedTimeId,
            corruptedResourcesId,
            explicitEmptyResourcesId
          ].sort()
        );
        expect(
          workflows.find((item) => item._id === corruptedResourcesId)?.resources
        ).toBeUndefined();
        expect(workflows.find((item) => item._id === explicitEmptyResourcesId)?.resources).toEqual(
          []
        );

        // findLatestPublishedWorkflowsByAppIds 对非数组 resources 的最新正式版本同样不丢行
        const latestPublished = await repo.findLatestPublishedWorkflowsByAppIds({
          appIds: [appId]
        });
        expect(latestPublished).toHaveLength(1);
        expect(latestPublished[0]?._id).toBe(corruptedResourcesId);
        expect(latestPublished[0]?.nodes).toEqual([makeNode('valid-node-with-bad-resources')]);
        expect(latestPublished[0]?.resources).toBeUndefined();
      });

      it('derives published version preserving untouched historical nodes, raw edges, and referenceSnapshots', async () => {
        const appId = createEntityId();
        const tmbId = createEntityId();
        const sourceVersionId = createEntityId();
        const legacyEdges = [
          {
            id: 'legacy-edge-1',
            source: 'v2-chat',
            sourceHandle: 'v2-chat-source',
            target: 'end',
            targetHandle: 'end-target',
            extraMeta: 'keep'
          },
          {
            source: 'v2-chat',
            target: 'end'
          }
        ];
        const legacySnapshots = [
          {
            reference: ['removed-node', 'out'],
            sourceLabel: 'Removed',
            outputLabel: 'Output'
          }
        ];
        if (backend.name === 'mongo') {
          await ctx.insertRawRow({
            table: AppVersionCollectionName,
            row: {
              _id: new Types.ObjectId(sourceVersionId),
              appId: new Types.ObjectId(appId),
              tmbId,
              isPublish: true,
              time: new Date('2026-06-07T00:00:00.000Z'),
              nodes: [
                { nodeId: 'v2-chat', flowNodeType: 'chatNode', legacyFlag: true, inputs: [] }
              ],
              edges: legacyEdges,
              referenceSnapshots: legacySnapshots,
              resources: [{ type: 'model', id: 'old-m' }]
            }
          });
        } else {
          await ctx.insertRawRow({
            table: AppVersionTableName,
            row: {
              _id: sourceVersionId,
              app_id: appId,
              tmb_id: tmbId,
              is_publish: 1,
              time: new Date('2026-06-07T00:00:00.000Z'),
              nodes: JSON.stringify([
                { nodeId: 'v2-chat', flowNodeType: 'chatNode', legacyFlag: true, inputs: [] }
              ]),
              edges: JSON.stringify(legacyEdges),
              reference_snapshots: JSON.stringify(legacySnapshots),
              resources: JSON.stringify([{ type: 'model', id: 'old-m' }])
            }
          });
          await ctx.insertRawRow({
            table: AppVersionResourceTableName,
            row: {
              version_id: sourceVersionId,
              app_id: appId,
              seq: 0,
              resource_type: 'model',
              resource_id: 'old-m'
            }
          });
        }

        expect(
          await repo.createDerivedPublishedVersion({
            data: {
              sourceVersionId,
              appId: createEntityId(),
              tmbId,
              nodes: [
                { nodeId: 'v2-chat', flowNodeType: 'chatNode', legacyFlag: true, inputs: [] }
              ],
              resources: [{ type: 'model', id: 'new-m' }]
            }
          })
        ).toBeNull();

        const derivedId = await repo.createDerivedPublishedVersion({
          data: {
            sourceVersionId,
            appId,
            tmbId,
            versionName: 'derived-model-replace',
            nodes: [
              {
                nodeId: 'v2-chat',
                flowNodeType: 'chatNode',
                legacyFlag: true,
                inputs: [{ key: 'model', value: 'new-m' }]
              }
            ],
            resources: [{ type: 'model', id: 'new-m' }]
          }
        });
        expect(derivedId).not.toBeNull();

        const derived = await repo.findByIdAndAppId({ id: derivedId ?? '', appId });
        expect(derived?.isPublish).toBe(true);
        expect(derived?.nodes).toEqual([
          {
            nodeId: 'v2-chat',
            flowNodeType: 'chatNode',
            legacyFlag: true,
            inputs: [{ key: 'model', value: 'new-m' }]
          }
        ]);
        expect(derived?.edges).toEqual(legacyEdges);
        expect(derived?.referenceSnapshots).toEqual(legacySnapshots);
        expect(derived?.resources).toEqual([{ type: 'model', id: 'new-m' }]);

        // 源版本缺失 referenceSnapshots 时，派生版本对齐 Mongoose 数组默认 []
        const missingSnapSourceId = createEntityId();
        if (backend.name === 'mongo') {
          const model = getDbRuntime().bindMongoModel<
            AppVersionMongoDoc,
            Model<AppVersionMongoDoc>
          >(appVersionMongoCollection);
          await model.collection.insertOne({
            _id: new Types.ObjectId(missingSnapSourceId),
            appId: new Types.ObjectId(appId),
            tmbId,
            nodes: [],
            edges: []
          });
        } else {
          const obDb = getDbRuntime().getOceanBaseExecutorResolver()({
            datasource: 'main',
            useReadReplica: false
          }) as Kysely<AppVersionDatabase>;
          await obDb
            .insertInto(AppVersionTableName)
            .values({
              _id: missingSnapSourceId,
              app_id: appId,
              tmb_id: tmbId,
              time: null,
              nodes: JSON.stringify([]),
              edges: JSON.stringify([]),
              reference_snapshots: null,
              chat_config: null,
              is_publish: null,
              is_auto_save: null,
              version_name: null,
              resources: null,
              resource_refs: null
            })
            .execute();
        }
        const derivedFromMissingSnapId = await repo.createDerivedPublishedVersion({
          data: {
            sourceVersionId: missingSnapSourceId,
            appId,
            tmbId,
            nodes: [],
            resources: []
          }
        });
        const derivedFromMissingSnap = await repo.findByIdAndAppId({
          id: derivedFromMissingSnapId ?? '',
          appId
        });
        expect(derivedFromMissingSnap?.referenceSnapshots).toEqual([]);
      });

      it('commits with afterCommit, supports ordinary ClientSession, and rolls back active tx writes', async () => {
        const appId = createEntityId();
        const tmbId = createEntityId();
        let expectedCountAfterCommit = 1;

        // 1. 普通非事务 ClientSession 透传（Mongo 专属）
        if (backend.name === 'mongo') {
          expectedCountAfterCommit = 2;
          const model = getDbRuntime().bindMongoModel<
            AppVersionMongoDoc,
            Model<AppVersionMongoDoc>
          >(appVersionMongoCollection);
          const plainSession = await model.db.startSession();
          try {
            const { session: nonTxSession } = createManagedDbSession({
              dialect: 'mongo',
              datasource: 'main',
              nativeTx: plainSession
            });
            const created = await repo.create({
              data: { appId, tmbId, versionName: 'plain-session', isPublish: true },
              tx: nonTxSession
            });
            expect(
              await repo.findByIdAndAppId({ id: created._id, appId, tx: nonTxSession })
            ).toEqual(created);
          } finally {
            await plainSession.endSession();
          }
        }

        // 2. 活跃事务提交与事务内 read-your-own-writes（忽略 useReadReplica）
        const events: string[] = [];
        const committed = await runInTransaction(async (tx) => {
          const created = await repo.create({
            data: {
              appId,
              tmbId,
              versionName: 'tx-committed',
              isPublish: true,
              resources: [{ type: 'model', id: 'tx-model' }]
            },
            tx
          });
          const inTxPage = await repo.findPageByAppId({ appId, tx, useReadReplica: true });
          expect(inTxPage.total).toBe(expectedCountAfterCommit);
          expect(inTxPage.list.some((item) => item._id === created._id)).toBe(true);
          const inTxStreamed: string[] = [];
          for await (const row of repo.iterateModelResourcesByIds({
            ids: [created._id],
            modelIds: ['TX-MODEL'],
            tx
          })) {
            inTxStreamed.push(row._id);
          }
          expect(inTxStreamed).toEqual([created._id]);
          tx.afterCommit(() => {
            events.push(`committed:${created._id}`);
          });
          return created;
        });
        expect(events).toEqual([`committed:${committed._id}`]);

        // 3. 活跃事务回滚：create/createDerivedPublishedVersion/upsertAutoSave/update/delete 全部回滚，afterCommit 不触发
        const abortedHook = vi.fn<() => void>();
        let rolledBackDerivedId: string | null = null;
        await expect(
          runInTransaction(async (tx) => {
            rolledBackDerivedId = await repo.createDerivedPublishedVersion({
              data: {
                sourceVersionId: committed._id,
                appId,
                tmbId,
                versionName: 'derived-should-rollback',
                nodes: [makeNode('derived-rb')],
                resources: []
              },
              tx
            });
            expect(rolledBackDerivedId).not.toBeNull();
            await repo.upsertAutoSave({
              data: { appId, tmbId, nodes: [makeNode('rb')], edges: [], resources: [] },
              tx
            });
            await repo.updateVersionNameByIdAndAppId({
              id: committed._id,
              appId,
              versionName: 'should-rollback',
              tx
            });
            await repo.deleteByAppId({ appId, tx });
            tx.afterCommit(abortedHook);
            throw new Error('simulated appVersion tx rollback');
          })
        ).rejects.toThrow('simulated appVersion tx rollback');

        expect(abortedHook).not.toHaveBeenCalled();
        expect(
          await repo.findByIdAndAppId({
            id: rolledBackDerivedId ?? '',
            appId,
            useReadReplica: true
          })
        ).toBeNull();
        const afterRollback = await repo.findPageByAppId({ appId, useReadReplica: true });
        expect(afterRollback.total).toBe(expectedCountAfterCommit);
        expect(
          (await repo.findByIdAndAppId({ id: committed._id, appId, useReadReplica: true }))
            ?.versionName
        ).toBe('tx-committed');
      });
    });
  }
});

describe('AppVersionRepository MongoDB legacy upgrade, bidirectional compat, explain & hybrid mode', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('upgrades legacy index in place with zero drift, supports bidirectional old/new reads, and uses indexes cleanly', async () => {
    const harness = await createMongoTestHarness({ collections: [] });

    try {
      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) {
        return;
      }

      // 1. 按旧 schema.ts 精确构造旧版 Mongoose 模型并写入存量文档（验证 minimize:false、chatConfigType 与 tmbId:String）
      const LegacyChatConfigType = {
        welcomeText: String,
        welcomeConfig: Object,
        variables: Array,
        questionGuide: Object,
        ttsConfig: Object,
        whisperConfig: Object,
        scheduledTriggerConfig: Object,
        chatInputGuide: Object,
        fileSelectConfig: Object,
        entryPoints: Array,
        instruction: String,
        autoExecute: Object
      };
      const LegacyAppVersionSchema = new Schema(
        {
          tmbId: { type: String, required: true },
          appId: { type: Schema.Types.ObjectId, ref: 'apps', required: true },
          time: { type: Date, default: () => new Date() },
          nodes: { type: Array, default: [] },
          edges: { type: Array, default: [] },
          referenceSnapshots: { type: Array },
          chatConfig: { type: LegacyChatConfigType },
          isPublish: Boolean,
          isAutoSave: Boolean,
          versionName: String,
          resources: { type: Array }
        },
        { minimize: false }
      );
      const legacyConnection = harness.client.connection.useDb(harness.client.connection.name, {
        noListener: true
      });
      const legacyModel = legacyConnection.model('app_versions', LegacyAppVersionSchema);
      expect(legacyModel.collection.name).toBe('app_versions');
      expect(legacyModel.collection.name).toBe(appVersionMongoCollection.name);

      const legacyAppId = createEntityId();
      const legacyTmbId = createEntityId();
      const legacyId = createEntityId();
      const legacyTime = new Date('2025-10-01T08:00:00.000Z');
      await legacyModel.create({
        _id: new Types.ObjectId(legacyId),
        appId: new Types.ObjectId(legacyAppId),
        tmbId: legacyTmbId,
        time: legacyTime,
        nodes: [makeNode('legacy-start')],
        edges: [],
        chatConfig: { welcomeText: 'legacy-hi' },
        isPublish: true,
        versionName: 'Legacy v0',
        resources: [{ type: 'model', id: 'legacy-model' }]
      });

      // 2. 原位只增索引升级：零错误、零漂移、原索引名 `appId_1_time_-1` 原样保留
      const { report: syncReport, liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: appVersionMongoCollection,
        legacyIndexes: [{ key: { appId: 1, time: -1 } }]
      });
      expect(syncReport.created).toHaveLength(1);
      expect(liveIndexes.find((idx) => idx.name === 'fg_app_versions_latest')?.key).toEqual({
        appId: 1,
        time: -1,
        _id: -1
      });
      expect(syncReport.skippedExisting.map((item) => item.matchedLiveName)).toEqual([
        'appId_1_time_-1'
      ]);

      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [appVersionMongoCollection]
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);
      expect(liveIndexes.find((idx) => idx.name === 'appId_1_time_-1')?.key).toEqual({
        appId: 1,
        time: -1
      });

      // 3. 双向兼容：旧写新读 + 新写旧读
      const repo = injectRepo(AppVersionRepoToken);
      const readByNew = await repo.findByIdAndAppId({ id: legacyId, appId: legacyAppId });
      expect(readByNew).toEqual({
        _id: legacyId,
        appId: legacyAppId,
        tmbId: legacyTmbId,
        time: legacyTime,
        nodes: [makeNode('legacy-start')],
        edges: [],
        chatConfig: expect.objectContaining({
          welcomeText: 'legacy-hi',
          variables: [],
          entryPoints: []
        }),
        referenceSnapshots: [],
        isPublish: true,
        versionName: 'Legacy v0',
        resources: [{ type: 'model', id: 'legacy-model' }]
      });

      const newCreated = await repo.create({
        data: {
          appId: legacyAppId,
          tmbId: legacyTmbId,
          time: new Date('2026-06-01T00:00:00.000Z'),
          nodes: [makeNode('modern-start')],
          edges: [],
          chatConfig: { welcomeText: 'modern-hi' },
          isPublish: true,
          versionName: 'Modern v1',
          resources: [{ type: 'model', id: 'modern-model' }]
        }
      });
      const readByLegacy = await legacyModel
        .findOne({
          _id: new Types.ObjectId(newCreated._id),
          appId: new Types.ObjectId(legacyAppId)
        })
        .lean();
      expect(readByLegacy).not.toBeNull();
      expect(String(readByLegacy?._id)).toBe(newCreated._id);
      expect(readByLegacy?.tmbId).toBe(legacyTmbId);
      expect(readByLegacy?.chatConfig).toMatchObject({
        welcomeText: 'modern-hi',
        variables: [],
        entryPoints: []
      });
      expect(readByLegacy?.versionName).toBe('Modern v1');

      // 4. 写入样本数据后验证显式投影与 explain 索引命中（零 COLLSCAN，分页零内存 SORT）
      const extraDocs = Array.from({ length: 25 }, (_, index) => ({
        _id: new Types.ObjectId(),
        appId: new Types.ObjectId(index < 8 ? legacyAppId : createEntityId()),
        tmbId: legacyTmbId,
        time: new Date(Date.UTC(2026, 5, 2, 0, 0, index)),
        nodes: [],
        edges: [],
        isPublish: index % 2 === 0,
        versionName: `sample-${index}`,
        resources: [{ type: 'model', id: `model-${index}` }]
      }));
      await db.collection(AppVersionCollectionName).insertMany(extraDocs);

      const model = getDbRuntime().bindMongoModel<AppVersionMongoDoc, Model<AppVersionMongoDoc>>(
        appVersionMongoCollection
      );

      const findSpy = vi.spyOn(model, 'find');
      try {
        await repo.findPageByAppId({ appId: legacyAppId, offset: 0, limit: 5 });
        const pageQuery = findSpy.mock.results[0];
        if (pageQuery?.type === 'return') {
          expect(pageQuery.value.projection()).toEqual({
            _id: 1,
            appId: 1,
            tmbId: 1,
            versionName: 1,
            time: 1,
            isPublish: 1
          });
        }
        await repo.findNamesByIds({ ids: [legacyId, newCreated._id] });
        const namesQuery = findSpy.mock.results[1];
        if (namesQuery?.type === 'return') {
          expect(namesQuery.value.projection()).toEqual({ _id: 1, versionName: 1 });
        }
      } finally {
        findSpy.mockRestore();
      }

      const pagePlan = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.findPageByAppId({ appId: legacyAppId, offset: 0, limit: 5 })
      });
      expect(pagePlan.explain.hasCollscan).toBe(false);
      expect(pagePlan.explain.hasSort).toBe(false);
      expect(
        pagePlan.explain.usesIndex('appId_1_time_-1') ||
          pagePlan.explain.usesIndex('fg_app_versions_latest')
      ).toBe(true);

      const pagePublishedPlan = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.findPageByAppId({ appId: legacyAppId, isPublish: true, offset: 0, limit: 5 })
      });
      expect(pagePublishedPlan.explain.hasCollscan).toBe(false);
      expect(pagePublishedPlan.explain.hasSort).toBe(false);
      expect(
        pagePublishedPlan.explain.usesIndex('appId_1_time_-1') ||
          pagePublishedPlan.explain.usesIndex('fg_app_versions_latest')
      ).toBe(true);

      const latestPlan = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.findLatestPublishedByAppId({ appId: legacyAppId })
      });
      expect(latestPlan.explain.hasCollscan).toBe(false);
      expect(latestPlan.explain.hasSort).toBe(false);
      expect(latestPlan.explain.usesIndex('fg_app_versions_latest')).toBe(true);

      const byIdPlan = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.findByIdAndAppId({ id: newCreated._id, appId: legacyAppId })
      });
      expect(byIdPlan.explain.hasCollscan).toBe(false);
      expect(byIdPlan.explain.usesIndex('_id_')).toBe(true);

      const modelResPlan = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.findModelResourcesByIds({
            ids: [legacyId, newCreated._id],
            modelIds: ['modern-model']
          })
      });
      expect(modelResPlan.collation).toEqual({ locale: 'en', strength: 2 });
      expect(modelResPlan.explain.hasCollscan).toBe(false);
      expect(modelResPlan.explain.usesIndex('_id_')).toBe(true);

      const resourceMatcherPlan = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.findResourcesByIdsAndResourceMatchers({
            ids: [legacyId, newCreated._id],
            matchers: [
              { type: 'dataset', ids: [createEntityId().toUpperCase()] },
              { type: 'skill', ids: ['Skill-Exact'] }
            ]
          })
      });
      expect(resourceMatcherPlan.collation).toEqual({ locale: 'en', strength: 2 });
      expect(resourceMatcherPlan.explain.hasCollscan).toBe(false);
      expect(resourceMatcherPlan.explain.usesIndex('_id_')).toBe(true);

      // 聚合 explain 验证 findLatestPublishedWorkflowsByAppIds 复用版本排序索引
      const aggregateExplain = inspectMongoExplainResult(
        await model
          .aggregate([
            { $match: { appId: new Types.ObjectId(legacyAppId), isPublish: true } },
            { $sort: { time: -1, _id: -1 } },
            { $group: { _id: '$appId', doc: { $first: '$$ROOT' } } },
            { $replaceRoot: { newRoot: '$doc' } }
          ])
          .explain('executionStats')
      );
      expect(aggregateExplain.hasCollscan).toBe(false);
      expect(aggregateExplain.usesIndex('fg_app_versions_latest')).toBe(true);

      // useReadReplica: false 强制主库读（readPreference: 'primary'）
      const findOneSpy = vi.spyOn(model, 'findOne');
      try {
        expect(
          await repo.findIdByIdAndAppId({
            id: newCreated._id,
            appId: legacyAppId,
            useReadReplica: false
          })
        ).toBe(newCreated._id);
        expect(findOneSpy).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.anything(),
          expect.objectContaining({ readPreference: 'primary' })
        );
        await repo.findLatestPublishedIdByAppId({
          appId: legacyAppId,
          useReadReplica: false
        });
        expect(findOneSpy).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.anything(),
          expect.objectContaining({ readPreference: 'primary' })
        );
      } finally {
        findOneSpy.mockRestore();
      }

      const deletePlan = await captureAndExplainMongoQuery({
        model,
        method: 'deleteMany',
        run: () => repo.deleteByAppId({ appId: legacyAppId })
      });
      expect(deletePlan.explain.hasCollscan).toBe(false);
      expect(
        deletePlan.explain.usesIndex('appId_1_time_-1') ||
          deletePlan.explain.usesIndex('fg_app_versions_latest')
      ).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it('verifies OceanBase adversarial cases (concurrent upsertAutoSave, 80KB text, PAD SPACE, backslash, ORxIN budget, foreign tx, and SeekDB EXPLAIN)', async () => {
    const obUri = process.env.FASTGPT_TEST_OCEANBASE_URI?.trim();
    if (!obUri) {
      if (process.env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1') {
        throw new Error('FASTGPT_TEST_OCEANBASE_URI is required');
      }
      return;
    }

    const { createOceanBaseTestHarness } = await import('@fastgpt/dal/testing');
    const harness = await createOceanBaseTestHarness({
      uri: obUri,
      tables: [AppVersionTableName, AppVersionResourceTableName],
      ddls: [APP_VERSION_OCEANBASE_DDL, APP_VERSION_RESOURCE_OCEANBASE_DDL]
    });
    const repo = injectRepo(AppVersionRepoToken);
    const obDb = harness.db as Kysely<AppVersionDatabase>;

    try {
      const appId = createEntityId();
      const tmbId = createEntityId();

      const assertDraftResourcesMatch = async (
        draft: { appId: string; versionId: string },
        candidates: ReadonlyArray<{
          name: string;
          resources: ReadonlyArray<{ type: 'model'; id: string }>;
        }>
      ) => {
        const savedDraft = await repo.findByIdAndAppId({
          id: draft.versionId,
          appId: draft.appId
        });
        expect(savedDraft).not.toBeNull();
        expect(savedDraft?.isAutoSave).toBe(true);
        const matchedPayload = candidates.find(
          (payload) => payload.name === savedDraft?.versionName
        );
        expect(matchedPayload).toBeDefined();
        expect(savedDraft?.resources).toEqual(matchedPayload?.resources);

        const resourceRows = await obDb
          .selectFrom(AppVersionResourceTableName)
          .select(['seq', 'resource_type', 'resource_id'])
          .where('version_id', '=', draft.versionId)
          .orderBy('seq', 'asc')
          .execute();
        expect(resourceRows).toEqual(
          matchedPayload?.resources.map((item, seq) => ({
            seq,
            resource_type: item.type,
            resource_id: item.id
          }))
        );
      };

      // 1. 并发首次 upsertAutoSave 竞争 fg_av_autosave_uniq：严格仅产生 1 条草稿且无 DbUniqueConflictError 外抛
      const racePayloads = [
        { name: 'race-a', resources: [{ type: 'model' as const, id: 'm-race-a' }] },
        { name: 'race-b', resources: [{ type: 'model' as const, id: 'm-race-b' }] }
      ];
      const [autoA, autoB] = await Promise.all(
        racePayloads.map((payload) =>
          repo.upsertAutoSave({
            data: {
              appId,
              tmbId,
              nodes: [makeNode(payload.name)],
              edges: [],
              resources: payload.resources,
              versionName: payload.name
            }
          })
        )
      );
      expect(autoA._id).toBe(autoB._id);
      const autoCountRow = await obDb
        .selectFrom(AppVersionTableName)
        .select((eb) => eb.fn.countAll<string>().as('cnt'))
        .where('app_id', '=', appId)
        .where('is_auto_save', '=', 1)
        .executeTakeFirstOrThrow();
      expect(Number(autoCountRow.cnt)).toBe(1);
      await assertDraftResourcesMatch({ appId, versionId: autoA._id }, racePayloads);

      // 1b. 显式事务 4 路并发首次 upsertAutoSave（对齐 publish.ts / transitionWorkflow.ts）且与非自动保存版本共存
      const txRaceAppId = createEntityId();
      const nonAutoPub = await repo.create({
        data: { appId: txRaceAppId, tmbId, isPublish: true, versionName: 'non-auto-pub' }
      });
      const nonAutoFalse = await repo.create({
        data: { appId: txRaceAppId, tmbId, isAutoSave: false, versionName: 'non-auto-false' }
      });
      const txRacePayloads = [
        {
          name: 'tx-race-1',
          resources: [
            { type: 'model' as const, id: 'm-tx-1a' },
            { type: 'model' as const, id: 'm-tx-1b' }
          ]
        },
        {
          name: 'tx-race-2',
          resources: [
            { type: 'model' as const, id: 'm-tx-2a' },
            { type: 'model' as const, id: 'm-tx-2b' }
          ]
        },
        {
          name: 'tx-race-3',
          resources: [
            { type: 'model' as const, id: 'm-tx-3a' },
            { type: 'model' as const, id: 'm-tx-3b' }
          ]
        },
        {
          name: 'tx-race-4',
          resources: [
            { type: 'model' as const, id: 'm-tx-4a' },
            { type: 'model' as const, id: 'm-tx-4b' }
          ]
        }
      ];
      const committedHooks: string[] = [];
      const txRaceResults = await Promise.all(
        txRacePayloads.map((payload) =>
          runInTransaction(
            async (tx) => {
              const saved = await repo.upsertAutoSave({
                data: {
                  appId: txRaceAppId,
                  tmbId,
                  nodes: [makeNode(payload.name)],
                  edges: [],
                  resources: payload.resources,
                  versionName: payload.name
                },
                tx
              });
              tx.afterCommit(() => {
                committedHooks.push(payload.name);
              });
              return saved;
            },
            { repos: [AppVersionRepoToken] }
          )
        )
      );
      expect(txRaceResults).toHaveLength(txRacePayloads.length);
      const txRaceWinnerId = txRaceResults[0]?._id ?? '';
      expect(txRaceWinnerId).not.toBe('');
      expect(txRaceResults.every((item) => item._id === txRaceWinnerId)).toBe(true);
      expect(committedHooks.sort()).toEqual(txRacePayloads.map((item) => item.name).sort());

      const txRaceAutoCount = await obDb
        .selectFrom(AppVersionTableName)
        .select((eb) => eb.fn.countAll<string>().as('cnt'))
        .where('app_id', '=', txRaceAppId)
        .where('is_auto_save', '=', 1)
        .executeTakeFirstOrThrow();
      expect(Number(txRaceAutoCount.cnt)).toBe(1);
      const txRaceTotalCount = await obDb
        .selectFrom(AppVersionTableName)
        .select((eb) => eb.fn.countAll<string>().as('cnt'))
        .where('app_id', '=', txRaceAppId)
        .executeTakeFirstOrThrow();
      expect(Number(txRaceTotalCount.cnt)).toBe(3);
      const loadedNonAutoPub = await repo.findByIdAndAppId({
        id: nonAutoPub._id,
        appId: txRaceAppId
      });
      expect(loadedNonAutoPub).toMatchObject({
        versionName: 'non-auto-pub',
        isPublish: true
      });
      expect(loadedNonAutoPub?.isAutoSave).toBeUndefined();
      const loadedNonAutoFalse = await repo.findByIdAndAppId({
        id: nonAutoFalse._id,
        appId: txRaceAppId
      });
      expect(loadedNonAutoFalse).toMatchObject({
        versionName: 'non-auto-false',
        isAutoSave: false
      });
      expect(loadedNonAutoFalse?.isPublish).toBeUndefined();
      await assertDraftResourcesMatch(
        { appId: txRaceAppId, versionId: txRaceWinnerId },
        txRacePayloads
      );

      // 2. 80KB MEDIUMTEXT versionName & resourceId + PAD SPACE 尾空格精确区分 + 反斜杠原值匹配
      const longName = '版'.repeat(28_000); // > 80KB UTF-8
      const longModelId = `model-${'x'.repeat(70_000)}`;
      const backslashModelId = 'vendor\\model_100%!_test';
      const createdEdge = await repo.create({
        data: {
          appId,
          tmbId,
          isPublish: true,
          versionName: longName,
          chatConfig: { welcomeText: 'ok', unknownExtraField: 'should-be-stripped' },
          resources: [
            { type: 'model', id: longModelId },
            { type: 'model', id: 'm1' },
            { type: 'model', id: backslashModelId }
          ]
        }
      });
      const loadedEdge = await repo.findByIdAndAppId({ id: createdEdge._id, appId });
      expect(loadedEdge?.versionName).toBe(longName);
      // 对齐 Mongoose chatConfigType（strict: true）：剥离未声明键并补齐 variables/entryPoints 空数组
      expect(loadedEdge?.chatConfig).toEqual({
        welcomeText: 'ok',
        variables: [],
        entryPoints: []
      });
      // 验证原始 SQL 写入空对象 `{}` 在读出口保持原样不被虚构空数组
      const rawEmptyCfgId = createEntityId();
      await obDb
        .insertInto(AppVersionTableName)
        .values({
          _id: rawEmptyCfgId,
          tmb_id: tmbId,
          app_id: appId,
          time: new Date(),
          nodes: '[]',
          edges: '[]',
          chat_config: '{}'
        })
        .execute();
      expect((await repo.findByIdAndAppId({ id: rawEmptyCfgId, appId }))?.chatConfig).toEqual({});

      // 尾空格精确匹配：查询 'm1 ' 不得误命中 'm1'
      expect(
        await repo.findResourcesByIdsAndResourceMatchers({
          ids: [createdEdge._id],
          matchers: [{ type: 'model', ids: ['m1 '] }]
        })
      ).toEqual([]);
      expect(
        await repo.findResourcesByIdsAndResourceMatchers({
          ids: [createdEdge._id],
          matchers: [{ type: 'model', ids: ['m1'] }]
        })
      ).toHaveLength(1);
      expect(
        await repo.findModelResourcesByIds({
          ids: [createdEdge._id],
          modelIds: ['VENDOR\\MODEL_100%!_TEST']
        })
      ).toHaveLength(1);
      expect(
        await repo.findModelResourcesByIds({
          ids: [createdEdge._id],
          modelIds: [longModelId.toUpperCase()]
        })
      ).toHaveLength(1);

      // 3. 大规模 OR x IN 多分支参数预算：单条 SQL 绑定参数稳定 <= 1,500 且准确命中
      const executor = obDb.getExecutor();
      const budgetSpy = vi.spyOn(executor, 'executeQuery');
      try {
        const largeMatchers = Array.from({ length: 10 }, (_, idx) => ({
          type: (idx % 2 === 0 ? 'model' : 'dataset') as 'model' | 'dataset',
          ids: Array.from({ length: 200 }, (__, j) =>
            idx === 0 && j === 199 ? 'm1' : `miss-${idx}-${j}`
          )
        }));
        const matched = await repo.findResourcesByIdsAndResourceMatchers({
          ids: [createdEdge._id],
          matchers: largeMatchers
        });
        expect(matched.map((item) => item._id)).toEqual([createdEdge._id]);
        for (const call of budgetSpy.mock.calls) {
          expect(call[0]?.parameters.length ?? 0).toBeLessThanOrEqual(1_500);
        }
      } finally {
        budgetSpy.mockRestore();
      }

      // 3b. NO_BACKSLASH_ESCAPES 同物理连接全链路写/改/自动保存/读/反查闭环（无 ER_INVALID_JSON_TEXT 与反斜杠翻倍）
      const dbNameRow = await obDb
        .selectNoFrom((eb) => eb.fn<string>('DATABASE', []).as('db'))
        .executeTakeFirstOrThrow();
      const singleConnUrl = new URL(obUri);
      singleConnUrl.pathname = `/${dbNameRow.db}`;
      const { createOceanBaseRuntimeDeps } = await import('@fastgpt/dal/db/oceanbase/runtime');
      const { DbRuntime } = await import('@fastgpt/dal/db/runtime');
      const { OceanBaseAppVersionRepository } =
        await import('../../../../db/repos/appVersion/oceanbase/repo');
      const nbDeps = createOceanBaseRuntimeDeps({
        mainWriteUrl: singleConnUrl.toString(),
        maxConnections: 1
      });
      const nbRuntime = new DbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: singleConnUrl.toString(),
        ...nbDeps
      });
      try {
        const singleExec = nbRuntime.getOceanBaseExecutorResolver()({
          datasource: 'main',
          useReadReplica: false
        }) as Kysely<AppVersionDatabase>;
        const originalModeRow = await sql<{ m: string }>`SELECT @@SESSION.sql_mode AS m`.execute(
          singleExec
        );
        const originalSqlMode = originalModeRow.rows[0]?.m ?? '';
        await sql`SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_BACKSLASH_ESCAPES')`.execute(
          singleExec
        );
        try {
          const modeRow = await sql<{ m: string }>`SELECT @@SESSION.sql_mode AS m`.execute(
            singleExec
          );
          expect(modeRow.rows[0]?.m).toContain('NO_BACKSLASH_ESCAPES');
          const nbRepo = new OceanBaseAppVersionRepository(nbRuntime);
          const runNbTx = async <T>(
            fn: (tx: Parameters<Parameters<typeof runInTransaction>[0]>[0]) => Promise<T>
          ): Promise<T> =>
            singleExec.transaction().execute(async (trx) => {
              const { session, dispose } = createManagedDbSession({
                dialect: 'oceanbase',
                datasource: 'main',
                nativeTx: trx
              });
              try {
                const res = await fn(session);
                dispose('committed');
                return res;
              } catch (error) {
                dispose('aborted');
                throw error;
              }
            });
          const nbAppId = createEntityId();
          const nbModelId = 'vendor\\model"1';
          const nbNodes = [makeNode('nb-node\\1', 'App\\One"Node')];
          const nbResources = [{ type: 'model' as const, id: nbModelId }];
          const nbCreated = await runNbTx((tx) =>
            nbRepo.create({
              data: {
                appId: nbAppId,
                tmbId,
                isPublish: true,
                versionName: 'App\\One"Ver',
                nodes: nbNodes,
                edges: [],
                referenceSnapshots: [],
                chatConfig: { welcomeText: 'Hi\\There"!' },
                resources: nbResources
              },
              tx
            })
          );
          try {
            const nbLoaded = await nbRepo.findByIdAndAppId({ id: nbCreated._id, appId: nbAppId });
            expect(nbLoaded?.versionName).toBe('App\\One"Ver');
            expect(nbLoaded?.nodes).toEqual(nbNodes);
            expect(nbLoaded?.chatConfig).toEqual({
              welcomeText: 'Hi\\There"!',
              variables: [],
              entryPoints: []
            });
            expect(nbLoaded?.resources).toEqual(nbResources);

            const nbDerivedId = await runNbTx((tx) =>
              nbRepo.createDerivedPublishedVersion({
                data: {
                  sourceVersionId: nbCreated._id,
                  appId: nbAppId,
                  tmbId,
                  versionName: 'Derived\\One"Ver',
                  nodes: [makeNode('derived\\1', 'Derived\\Node"1')],
                  chatConfig: { welcomeText: 'Derived\\Hi"' },
                  resources: nbResources
                },
                tx
              })
            );
            expect(nbDerivedId).not.toBeNull();
            const nbDerivedLoaded = await nbRepo.findByIdAndAppId({
              id: nbDerivedId!,
              appId: nbAppId
            });
            expect(nbDerivedLoaded?.versionName).toBe('Derived\\One"Ver');
            expect(nbDerivedLoaded?.nodes).toEqual([makeNode('derived\\1', 'Derived\\Node"1')]);

            // upsertAutoSave 首次插入 + 二次更新
            const nbDraft1 = await runNbTx((tx) =>
              nbRepo.upsertAutoSave({
                data: {
                  appId: nbAppId,
                  tmbId,
                  versionName: 'Draft\\1',
                  nodes: [makeNode('draft\\1', 'Draft\\Node"1')],
                  edges: [],
                  referenceSnapshots: [],
                  chatConfig: { welcomeText: 'Draft\\Hi"' },
                  resources: nbResources
                },
                tx
              })
            );
            const nbDraft2 = await runNbTx((tx) =>
              nbRepo.upsertAutoSave({
                data: {
                  appId: nbAppId,
                  tmbId,
                  versionName: 'Draft\\2',
                  nodes: [makeNode('draft\\2', 'Draft\\Node"2')],
                  edges: [],
                  referenceSnapshots: [],
                  chatConfig: { welcomeText: 'Draft\\Hi"2' },
                  resources: [{ type: 'model', id: 'vendor\\model"2' }]
                },
                tx
              })
            );
            expect(nbDraft2._id).toBe(nbDraft1._id);
            expect(nbDraft2.nodes).toEqual([makeNode('draft\\2', 'Draft\\Node"2')]);
            expect(nbDraft2.chatConfig).toEqual({
              welcomeText: 'Draft\\Hi"2',
              variables: [],
              entryPoints: []
            });
            expect(nbDraft2.resources).toEqual([{ type: 'model', id: 'vendor\\model"2' }]);

            expect(
              await nbRepo.updateVersionNameByIdAndAppId({
                id: nbCreated._id,
                appId: nbAppId,
                versionName: 'Renamed\\One"Ver'
              })
            ).toBe(true);
            expect(
              await runNbTx((tx) =>
                nbRepo.updateResourcesByIdAndAppId({
                  id: nbCreated._id,
                  appId: nbAppId,
                  resources: [{ type: 'model', id: 'vendor\\model"3' }],
                  tx
                })
              )
            ).toBe(true);
            expect(
              await runNbTx((tx) =>
                nbRepo.updateNodesAndResourcesByIdAndAppId({
                  id: nbCreated._id,
                  appId: nbAppId,
                  data: {
                    nodes: [makeNode('upd\\node', 'Updated\\Node"3')],
                    resources: nbResources
                  },
                  tx
                })
              )
            ).toBe(true);

            const rawChildRow = await singleExec
              .selectFrom(AppVersionResourceTableName)
              .select(['resource_id'])
              .where('version_id', '=', nbCreated._id)
              .executeTakeFirstOrThrow();
            expect(rawChildRow.resource_id).toBe(nbModelId);

            // 大小写不敏感与精确匹配反查均按原单反斜杠命中且区分尾空格/双反斜杠
            expect(
              (
                await nbRepo.findModelResourcesByIds({
                  ids: [nbCreated._id],
                  modelIds: ['VENDOR\\MODEL"1']
                })
              ).map((r) => r._id)
            ).toEqual([nbCreated._id]);
            expect(
              await nbRepo.findModelResourcesByIds({
                ids: [nbCreated._id],
                modelIds: ['VENDOR\\\\MODEL"1']
              })
            ).toEqual([]);
            expect(
              (
                await nbRepo.findResourcesByIdsAndResourceMatchers({
                  ids: [nbCreated._id],
                  matchers: [{ type: 'model', ids: [nbModelId] }]
                })
              ).map((r) => r._id)
            ).toEqual([nbCreated._id]);
            expect(
              await nbRepo.findResourcesByIdsAndResourceMatchers({
                ids: [nbCreated._id],
                matchers: [{ type: 'model', ids: [`${nbModelId} `] }]
              })
            ).toEqual([]);
          } finally {
            await runNbTx((tx) => nbRepo.deleteByAppId({ appId: nbAppId, tx }));
          }
        } finally {
          await sql`SET SESSION sql_mode = ${originalSqlMode}`.execute(singleExec);
        }
      } finally {
        await nbRuntime.close();
      }

      // 4. 所有 25 个方法首行拒绝外方言（mongo）与 log 数据源 DbSession（含空数组与非法 ID 早退）
      const { session: foreignMongoTx } = createManagedDbSession({
        dialect: 'mongo',
        datasource: 'main',
        nativeTx: {}
      });
      const { session: logObTx } = createManagedDbSession({
        dialect: 'oceanbase',
        datasource: 'log',
        nativeTx: obDb
      });
      const allMethodCalls = (
        tx: Parameters<Parameters<typeof runInTransaction>[0]>[0]
      ): Array<() => Promise<unknown>> => [
        () => repo.create({ data: { appId, tmbId }, tx }),
        () =>
          repo.createDerivedPublishedVersion({
            data: { sourceVersionId: 'bad-id', appId, tmbId, nodes: [], resources: [] },
            tx
          }),
        () =>
          repo.upsertAutoSave({
            data: { appId, tmbId, nodes: [], edges: [], resources: [] },
            tx
          }),
        () => repo.findByIdAndAppId({ id: 'bad-id', appId, tx }),
        () => repo.findLatestByAppId({ appId: 'bad-id', tx }),
        () => repo.findLatestPublishedByAppId({ appId: 'bad-id', tx }),
        () => repo.findIdByIdAndAppId({ id: 'bad-id', appId, tx }),
        () => repo.findLatestPublishedIdByAppId({ appId: 'bad-id', tx }),
        () => repo.existsPublishedAfterId({ appId: 'bad-id', afterId: appId, tx }),
        () => repo.findPageByAppId({ appId: 'bad-id', tx }),
        () => repo.findNamesByIds({ ids: [], tx }),
        () => repo.findListNamesByIds({ ids: [], tx }),
        () => repo.listNonAutoSaveNamesByAppId({ appId: 'bad-id', tx }),
        () => repo.findNodesByIds({ ids: [], tx }),
        () => repo.findWorkflowsByIds({ ids: [], tx }),
        () => repo.findLatestPublishedWorkflowsByAppIds({ appIds: [], tx }),
        () => repo.findWorkflowByIdAndAppId({ id: 'bad-id', appId, tx }),
        () => repo.findResourcesByIdAndAppId({ id: 'bad-id', appId, tx }),
        () => repo.findModelResourcesByIds({ ids: [], tx }),
        async () => {
          for await (const _ of repo.iterateModelResourcesByIds({ ids: [], tx })) {
            // unreachable
          }
        },
        () => repo.findResourcesByIdsAndResourceMatchers({ ids: [], matchers: [], tx }),
        () => repo.updateVersionNameByIdAndAppId({ id: 'bad-id', appId, versionName: 'x', tx }),
        () => repo.updateResourcesByIdAndAppId({ id: 'bad-id', appId, resources: [], tx }),
        () =>
          repo.updateNodesAndResourcesByIdAndAppId({
            id: 'bad-id',
            appId,
            data: { nodes: [], resources: [] },
            tx
          }),
        () => repo.deleteByAppId({ appId: 'bad-id', tx })
      ];
      for (const invoke of allMethodCalls(foreignMongoTx)) {
        await expect(invoke()).rejects.toBeInstanceOf(DbConfigurationError);
      }
      for (const invoke of allMethodCalls(logObTx)) {
        await expect(invoke()).rejects.toThrow(/datasource mismatch/i);
      }

      // 5. 为同一 appId 补充第 2 条已发布版本（含未归一 24-hex dataset 资源），并灌入多租户噪声行 + ANALYZE TABLE，捕获仓储真实编译 SQL 验证 SeekDB EXPLAIN 索引命中
      const explainLegacyHexDatasetId = createEntityId();
      const secondPubVersion = await repo.create({
        data: {
          appId,
          tmbId,
          isPublish: true,
          versionName: 'explain-second-pub',
          resources: [{ type: 'dataset', id: explainLegacyHexDatasetId.toUpperCase() }]
        }
      });
      const [earlierPubVersion, laterPubVersion] = [createdEdge, secondPubVersion].sort((a, b) =>
        a._id.localeCompare(b._id)
      );
      expect(earlierPubVersion._id < laterPubVersion._id).toBe(true);

      const noiseParents = Array.from({ length: 120 }, (_, i) => ({
        _id: createEntityId(),
        tmb_id: createEntityId(),
        app_id: createEntityId(),
        time: new Date(Date.UTC(2026, 5, 1, 0, 0, i)),
        nodes: '[]',
        edges: '[]',
        reference_snapshots: null,
        chat_config: null,
        is_publish: i % 2 === 0 ? 1 : 0,
        is_auto_save: null,
        version_name: `noise-${i}`,
        resources: JSON.stringify([{ type: 'model', id: `noise-model-${i}` }]),
        resource_refs: null
      }));
      await obDb.insertInto(AppVersionTableName).values(noiseParents).execute();
      await obDb
        .insertInto(AppVersionResourceTableName)
        .values(
          noiseParents.map((row, i) => ({
            version_id: row._id,
            app_id: row.app_id,
            seq: 0,
            resource_type: 'model',
            resource_id: `noise-model-${i}`
          }))
        )
        .execute();
      await sql.raw(`ANALYZE TABLE \`${AppVersionTableName}\``).execute(obDb);
      await sql.raw(`ANALYZE TABLE \`${AppVersionResourceTableName}\``).execute(obDb);

      const { captureNonTx, captureRolledBackTx, explainQueries } = createOceanBaseExplainCapture({
        executor: obDb,
        repoToken: AppVersionRepoToken
      });
      const explainNonTx = async (run: () => Promise<unknown>): Promise<string[]> => {
        const entries = await explainQueries(await captureNonTx(run));
        expect(entries.length).toBeGreaterThan(0);
        for (const entry of entries) {
          expect(entry.plan).not.toMatch(/TABLE FULL SCAN/i);
        }
        return entries.map((entry) => entry.plan);
      };
      const explainTx = async (
        run: (tx: Parameters<Parameters<typeof runInTransaction>[0]>[0]) => Promise<unknown>
      ): Promise<string[]> => {
        const entries = await explainQueries(await captureRolledBackTx(run));
        expect(entries.length).toBeGreaterThan(0);
        for (const entry of entries) {
          expect(entry.plan).not.toMatch(/TABLE FULL SCAN/i);
        }
        return entries.map((entry) => entry.plan);
      };

      const latestPlans = await explainNonTx(() => repo.findLatestByAppId({ appId }));
      expect(latestPlans[0]).toContain('fg_av_app_time_id');

      const latestPubPlans = await explainNonTx(() => repo.findLatestPublishedByAppId({ appId }));
      expect(latestPubPlans[0]).toContain('fg_av_app_pub_time_id');

      const modelResPlans = await explainNonTx(() =>
        repo.findModelResourcesByIds({
          ids: [createdEdge._id],
          modelIds: ['m1']
        })
      );
      expect(modelResPlans[0]).toMatch(/fg_avr_type_ridl_ver|fg_avr_ver_type/);

      const pagePlans = await explainNonTx(() =>
        repo.findPageByAppId({ appId, isPublish: true, offset: 0, limit: 10 })
      );
      expect(pagePlans.every((plan) => plan.includes('fg_av_app_pub_time_id'))).toBe(true);

      // upsertAutoSave 覆盖已有草稿的全部非 INSERT SQL（fg_av_autosave_uniq 锁查询、主表更新、资源子表删除、回读）
      let autoSaveResultId = '';
      const autoSaveCaptured = await captureRolledBackTx(async (tx) => {
        const saved = await repo.upsertAutoSave({
          data: {
            appId,
            tmbId,
            nodes: [],
            edges: [],
            resources: [{ type: 'model', id: 'm1' }]
          },
          tx
        });
        autoSaveResultId = saved._id;
      });
      expect(autoSaveResultId).toBe(autoA._id);
      const autoSaveEntries = await explainQueries(autoSaveCaptured);
      expect(autoSaveEntries.length).toBeGreaterThanOrEqual(4);
      for (const entry of autoSaveEntries) {
        expect(entry.plan, entry.sql).not.toMatch(/TABLE FULL SCAN/i);
      }
      const autoSaveLockEntry = autoSaveEntries.find(
        (entry) =>
          entry.sql.toLowerCase().startsWith('select') &&
          entry.sql.includes('auto_save_app_id') &&
          entry.sql.toLowerCase().includes('for update')
      );
      expect(autoSaveLockEntry?.plan).toContain('fg_av_autosave_uniq');
      const autoSaveUpdateEntry = autoSaveEntries.find((entry) =>
        /^\s*update\s+`?app_versions`?/i.test(entry.sql)
      );
      expect(autoSaveUpdateEntry?.plan).toMatch(/TABLE GET|PRIMARY|fg_av_/);
      const autoSaveDeleteResEntry = autoSaveEntries.find((entry) =>
        /^\s*delete\s+from\s+`?app_version_resources`?/i.test(entry.sql)
      );
      expect(autoSaveDeleteResEntry?.plan).toMatch(
        /TABLE (?:GET|RANGE SCAN)\s*\|\s*app_version_resources|PRIMARY|fg_avr_ver_type/
      );
      const autoSaveReadbackEntry = autoSaveEntries.find(
        (entry) =>
          entry.sql.toLowerCase().startsWith('select') &&
          !entry.sql.toLowerCase().includes('for update')
      );
      expect(autoSaveReadbackEntry?.plan).toMatch(/TABLE GET|PRIMARY|fg_av_/);

      let matchedExactResources: Array<{ _id: string }> = [];
      const matcherPlans = await explainNonTx(async () => {
        matchedExactResources = await repo.findResourcesByIdsAndResourceMatchers({
          ids: [createdEdge._id, secondPubVersion._id],
          matchers: [{ type: 'model', ids: ['m1'] }]
        });
      });
      expect(matchedExactResources.map((item) => item._id)).toEqual([createdEdge._id]);
      expect(matcherPlans[0]).toMatch(/fg_avr_type_rid_ver|fg_avr_ver_type/);

      let matchedHexResources: Array<{ _id: string }> = [];
      const hexMatcherPlans = await explainNonTx(async () => {
        matchedHexResources = await repo.findResourcesByIdsAndResourceMatchers({
          ids: [createdEdge._id, secondPubVersion._id],
          matchers: [
            { type: 'dataset', ids: [explainLegacyHexDatasetId] },
            { type: 'model', ids: ['M1'] }
          ]
        });
      });
      expect(matchedHexResources.map((item) => item._id)).toEqual([secondPubVersion._id]);
      expect(hexMatcherPlans).toHaveLength(2);
      expect(hexMatcherPlans[0]).toMatch(/fg_avr_type_ridl_ver|fg_avr_ver_type/);
      expect(hexMatcherPlans[1]).toMatch(/fg_avr_type_rid_ver|fg_avr_ver_type/);

      const latestWorkflowPlans = await explainNonTx(() =>
        repo.findLatestPublishedWorkflowsByAppIds({ appIds: [appId] })
      );
      expect(latestWorkflowPlans[0]).toContain('fg_av_app_pub_time_id');
      expect(latestWorkflowPlans[0]).toMatch(/TABLE GET\s*\|\s*app_versions/i);

      const namesPlans = await explainNonTx(() => repo.listNonAutoSaveNamesByAppId({ appId }));
      expect(namesPlans[0]).toContain('fg_av_app_time_id');

      let hasPublishedAfter = false;
      const existsAfterPlans = await explainNonTx(async () => {
        hasPublishedAfter = await repo.existsPublishedAfterId({
          appId,
          afterId: earlierPubVersion._id
        });
      });
      expect(hasPublishedAfter).toBe(true);
      expect(existsAfterPlans[0]).toContain('fg_av_app_pub_time_id');

      // 真实命中行更新与删除 EXPLAIN（在回滚事务内验证受影响行数与索引命中）
      let renamedOk = false;
      const renamePlans = await explainTx(async (tx) => {
        renamedOk = await repo.updateVersionNameByIdAndAppId({
          id: createdEdge._id,
          appId,
          versionName: 'explain-rename',
          tx
        });
      });
      expect(renamedOk).toBe(true);
      expect(renamePlans[0]).toMatch(/TABLE GET|PRIMARY|fg_av_/);

      let updatedResOk = false;
      const updateResCaptured = await captureRolledBackTx(async (tx) => {
        updatedResOk = await repo.updateResourcesByIdAndAppId({
          id: createdEdge._id,
          appId,
          resources: [{ type: 'model', id: 'm-explain' }],
          tx
        });
      });
      const updateResEntries = await explainQueries(updateResCaptured);
      expect(updatedResOk).toBe(true);
      expect(updateResEntries).toHaveLength(3);
      for (const entry of updateResEntries) {
        expect(entry.plan, entry.sql).not.toMatch(/TABLE FULL SCAN/i);
        expect(entry.plan, entry.sql).toMatch(
          /TABLE (?:GET|RANGE SCAN)\s*\|\s*(?:app_versions|app_version_resources)/
        );
      }

      let deletedCount = 0;
      const deleteCaptured = await captureRolledBackTx(async (tx) => {
        deletedCount = await repo.deleteByAppId({ appId, tx });
      });
      const deleteEntries = await explainQueries(deleteCaptured);
      expect(deletedCount).toBeGreaterThanOrEqual(2);
      // 锁序：先删 app_versions 主表，再删 app_version_resources 子表，保持父表优先锁序且不拉全量 ID 进内存。
      expect(deleteEntries).toHaveLength(2);
      expect(deleteEntries[0]?.sql.toLowerCase()).toMatch(/^delete from `app_versions`/);
      expect(deleteEntries[1]?.sql.toLowerCase()).toMatch(/^delete from `app_version_resources`/);
      expect(deleteEntries.some((plan) => plan.plan.includes('fg_avr_app_ver'))).toBe(true);
      expect(
        deleteEntries.some(
          (plan) =>
            plan.plan.includes('fg_av_app_time_id') || plan.plan.includes('fg_av_app_pub_time_id')
        )
      ).toBe(true);
      for (const entry of deleteEntries) {
        expect(entry.plan, entry.sql).not.toMatch(/TABLE FULL SCAN/i);
      }
    } finally {
      await harness.close();
    }
  }, 120_000);

  it('bounds OceanBase deleteByAppId per-transaction volume, preserves progress on mid-batch fault, keeps external tx atomic, and hits indexes without full scans', async () => {
    const obUri = process.env.FASTGPT_TEST_OCEANBASE_URI?.trim();
    if (!obUri) {
      if (process.env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1') {
        throw new Error('FASTGPT_TEST_OCEANBASE_URI is required');
      }
      return;
    }

    const { createOceanBaseTestHarness } = await import('@fastgpt/dal/testing');
    const harness = await createOceanBaseTestHarness({
      uri: obUri,
      tables: [AppVersionTableName, AppVersionResourceTableName],
      ddls: [APP_VERSION_OCEANBASE_DDL, APP_VERSION_RESOURCE_OCEANBASE_DDL]
    });
    const repo = injectRepo(AppVersionRepoToken);
    const obDb = harness.db as Kysely<AppVersionDatabase>;
    const obRuntime = getDbRuntime('oceanbase');

    const insertVersionRows = async (
      appId: string,
      tmbId: string,
      count: number,
      resourcesPerVersion: number,
      options?: { includeNullTimeFirst?: boolean }
    ) => {
      const versionRows = Array.from({ length: count }, (_, i) => ({
        _id: createEntityId(),
        tmb_id: tmbId,
        app_id: appId,
        time:
          options?.includeNullTimeFirst && i === 0 ? null : new Date(Date.UTC(2026, 5, 1, 0, 0, i)),
        nodes: '[]',
        edges: '[]',
        reference_snapshots: null,
        chat_config: null,
        is_publish: 0,
        is_auto_save: null,
        version_name: `v-${i}`,
        resources: null,
        resource_refs: null
      }));
      for (let i = 0; i < versionRows.length; i += 200) {
        await obDb
          .insertInto(AppVersionTableName)
          .values(versionRows.slice(i, i + 200))
          .execute();
      }
      const resourceRows: Array<{
        version_id: string;
        app_id: string;
        seq: number;
        resource_type: string;
        resource_id: string;
      }> = [];
      for (const version of versionRows) {
        for (let seq = 0; seq < resourcesPerVersion; seq++) {
          resourceRows.push({
            version_id: version._id,
            app_id: appId,
            seq,
            resource_type: 'model',
            resource_id: `m-${seq}`
          });
        }
      }
      for (let i = 0; i < resourceRows.length; i += 300) {
        await obDb
          .insertInto(AppVersionResourceTableName)
          .values(resourceRows.slice(i, i + 300))
          .execute();
      }
    };

    const insertNoiseRows = async (tmbId: string, count: number) => {
      const versionRows = Array.from({ length: count }, (_, i) => ({
        _id: createEntityId(),
        tmb_id: tmbId,
        app_id: createEntityId(),
        time: new Date(Date.UTC(2026, 5, 2, 0, 0, i)),
        nodes: '[]',
        edges: '[]',
        reference_snapshots: null,
        chat_config: null,
        is_publish: i % 2 === 0 ? 1 : 0,
        is_auto_save: null,
        version_name: `noise-${i}`,
        resources: null,
        resource_refs: null
      }));
      await obDb.insertInto(AppVersionTableName).values(versionRows).execute();
      const resourceRows = versionRows.flatMap((row) => [
        {
          version_id: row._id,
          app_id: row.app_id,
          seq: 0,
          resource_type: 'model',
          resource_id: 'noise-0'
        },
        {
          version_id: row._id,
          app_id: row.app_id,
          seq: 1,
          resource_type: 'model',
          resource_id: 'noise-1'
        }
      ]);
      await obDb.insertInto(AppVersionResourceTableName).values(resourceRows).execute();
    };

    const countRows = async (
      table: typeof AppVersionTableName | typeof AppVersionResourceTableName,
      appId: string
    ) => {
      const row = await obDb
        .selectFrom(table)
        .select((eb) => eb.fn.countAll<string>().as('cnt'))
        .where('app_id', '=', appId)
        .executeTakeFirstOrThrow();
      return Number(row.cnt);
    };

    type TxStats = {
      deletedVersions: number;
      deletedResources: number;
      queries: CompiledQuery[];
    };

    type DeleteHooks = {
      failOnTxIndex?: number;
      onAfterVersionSelect?: (selectIndex: number, rows: readonly unknown[]) => Promise<void>;
      onAfterOrphanSelect?: (selectIndex: number, rows: readonly unknown[]) => Promise<void>;
      onAfterVersionDelete?: () => Promise<void>;
      zeroDeleteOn?: 'versions' | 'resources' | 'orphans';
    };

    const origGetTxRunner = obRuntime.getTransactionRunner.bind(obRuntime);
    const nonTxExecutor = obDb.getExecutor();
    const origNonTxExecute = nonTxExecutor.executeQuery.bind(nonTxExecutor);

    // 使用单层共享 spy 分发到当前活动的 hook，避免并发 worker 嵌套 spyOn 引发递归爆栈。
    type ActiveInstrumentation = {
      options?: DeleteHooks;
      txStats: TxStats[];
      nonTxQueries: CompiledQuery[];
      versionSelectCount: number;
      orphanSelectCount: number;
    };
    let activeNonTx: ActiveInstrumentation | undefined;
    let activeTx: ActiveInstrumentation | undefined;

    const nonTxExecSpy = vi
      .spyOn(nonTxExecutor, 'executeQuery')
      .mockImplementation(async (compiledQuery, queryId) => {
        const res = await origNonTxExecute(compiledQuery, queryId);
        const target = activeNonTx;
        if (!target) {
          return res;
        }
        target.nonTxQueries.push(compiledQuery);
        const lowerSql = compiledQuery.sql.trim().toLowerCase();
        if (
          target.options?.onAfterVersionSelect &&
          /^select\b/.test(lowerSql) &&
          /from\s+`?app_versions`?\b/.test(lowerSql) &&
          !/left\s+join/.test(lowerSql)
        ) {
          target.versionSelectCount += 1;
          await target.options.onAfterVersionSelect(target.versionSelectCount, res.rows);
        } else if (
          target.options?.onAfterOrphanSelect &&
          /^select\b/.test(lowerSql) &&
          /from\s+`?app_version_resources`?\b/.test(lowerSql) &&
          /left\s+join\s+`?app_versions`?/.test(lowerSql)
        ) {
          target.orphanSelectCount += 1;
          await target.options.onAfterOrphanSelect(target.orphanSelectCount, res.rows);
        }
        return res;
      });
    const txRunnerSpy = vi.spyOn(obRuntime, 'getTransactionRunner').mockImplementation(() => {
      const origRunner = origGetTxRunner();
      return async (params) => {
        const target = activeTx;
        return origRunner({
          ...params,
          execute: async (nativeTx) => {
            if (!target) {
              return params.execute(nativeTx);
            }
            const current: TxStats = { deletedVersions: 0, deletedResources: 0, queries: [] };
            const txIndex = target.txStats.length + 1;
            const txDb = nativeTx as Kysely<AppVersionDatabase>;
            const origExecuteQuery = txDb.getExecutor().executeQuery.bind(txDb.getExecutor());
            const txExecSpy = vi
              .spyOn(txDb.getExecutor(), 'executeQuery')
              .mockImplementation(async (compiledQuery, queryId) => {
                const isVersionDelete = /^\s*delete\s+from\s+`?app_versions`?/i.test(
                  compiledQuery.sql
                );
                const isResourceDelete = /^\s*delete\s+from\s+`?app_version_resources`?/i.test(
                  compiledQuery.sql
                );
                const isOrphanDelete =
                  isResourceDelete && /\bnot\s+exists\b/i.test(compiledQuery.sql);
                const forceZero =
                  (target.options?.zeroDeleteOn === 'versions' && isVersionDelete) ||
                  (target.options?.zeroDeleteOn === 'resources' &&
                    isResourceDelete &&
                    !isOrphanDelete) ||
                  (target.options?.zeroDeleteOn === 'orphans' && isOrphanDelete);
                const res = forceZero
                  ? { rows: [], numAffectedRows: 0n }
                  : await origExecuteQuery(compiledQuery, queryId);
                current.queries.push(compiledQuery);
                const affected = Number(res.numAffectedRows ?? 0n);
                if (isVersionDelete) {
                  current.deletedVersions += affected;
                  if (target.options?.onAfterVersionDelete) {
                    await target.options.onAfterVersionDelete();
                  }
                } else if (isResourceDelete) {
                  current.deletedResources += affected;
                }
                return res;
              });
            try {
              target.txStats.push(current);
              const result = await params.execute(nativeTx);
              if (target.options?.failOnTxIndex === txIndex) {
                throw new Error('simulated mid-batch delete failure');
              }
              return result;
            } finally {
              txExecSpy.mockRestore();
            }
          }
        });
      };
    });

    const instrumentBackgroundDelete = async (
      run: () => Promise<number>,
      options?: DeleteHooks
    ): Promise<{
      deleted: number;
      txStats: TxStats[];
      nonTxQueries: CompiledQuery[];
    }> => {
      const state: ActiveInstrumentation = {
        options,
        txStats: [],
        nonTxQueries: [],
        versionSelectCount: 0,
        orphanSelectCount: 0
      };
      const prevNonTx = activeNonTx;
      const prevTx = activeTx;
      activeNonTx = state;
      activeTx = state;
      try {
        const deleted = await run();
        return { deleted, txStats: state.txStats, nonTxQueries: state.nonTxQueries };
      } finally {
        activeNonTx = prevNonTx;
        activeTx = prevTx;
      }
    };

    const { explainQueries } = createOceanBaseExplainCapture({
      executor: obDb,
      repoToken: AppVersionRepoToken
    });
    const assertNoFullScanAndCollectPlans = async (queries: readonly CompiledQuery[]) => {
      const plans = await explainQueries(queries);
      for (const entry of plans) {
        expect(entry.plan, entry.sql).not.toMatch(/TABLE FULL SCAN/i);
      }
      return plans;
    };

    try {
      const tmbId = createEntityId();
      const multiAppId = createEntityId();
      const hugeVersionAppId = createEntityId();
      const orphanAppId = createEntityId();
      const controlAppId = createEntityId();
      const faultAppId = createEntityId();
      const txAppId = createEntityId();

      // 准备噪声数据（多租户）+ 目标场景数据 + 对照应用
      await insertVersionRows(multiAppId, tmbId, 205, 3, { includeNullTimeFirst: true });
      await insertVersionRows(hugeVersionAppId, tmbId, 1, 650);
      const orphanRows = Array.from({ length: 550 }, (_, seq) => ({
        version_id: createEntityId(),
        app_id: orphanAppId,
        seq,
        resource_type: 'model',
        resource_id: `orphan-${seq}`
      }));
      for (let i = 0; i < orphanRows.length; i += 300) {
        await obDb
          .insertInto(AppVersionResourceTableName)
          .values(orphanRows.slice(i, i + 300))
          .execute();
      }
      await insertVersionRows(controlAppId, tmbId, 2, 3);
      await insertVersionRows(faultAppId, tmbId, 205, 3);
      await insertVersionRows(txAppId, tmbId, 105, 3);
      await insertNoiseRows(tmbId, 120);
      await sql.raw(`ANALYZE TABLE \`${AppVersionTableName}\``).execute(obDb);
      await sql.raw(`ANALYZE TABLE \`${AppVersionResourceTableName}\``).execute(obDb);

      // 1. 多版本应用（205 版本 × 3 资源 = 615 资源）：单事务严格 <= 100 版本、<= 500 资源，重复删除返回 0
      const multiRun = await instrumentBackgroundDelete(() =>
        repo.deleteByAppId({ appId: multiAppId })
      );
      expect(multiRun.deleted).toBe(205);
      expect(multiRun.txStats.length).toBeGreaterThanOrEqual(3);
      for (const tx of multiRun.txStats) {
        expect(tx.deletedVersions).toBeLessThanOrEqual(100);
        expect(tx.deletedResources).toBeLessThanOrEqual(500);
      }
      expect(multiRun.txStats.reduce((sum, tx) => sum + tx.deletedVersions, 0)).toBe(205);
      expect(multiRun.txStats.reduce((sum, tx) => sum + tx.deletedResources, 0)).toBe(615);
      expect(await countRows(AppVersionTableName, multiAppId)).toBe(0);
      expect(await countRows(AppVersionResourceTableName, multiAppId)).toBe(0);
      expect(await repo.deleteByAppId({ appId: multiAppId })).toBe(0);
      expect(await countRows(AppVersionTableName, controlAppId)).toBe(2);
      expect(await countRows(AppVersionResourceTableName, controlAppId)).toBe(6);

      // 2. 单版本超大资源（1 版本 × 650 资源）：先分片删 500 资源，再同事务删剩余 150 资源 + 1 版本
      const hugeRun = await instrumentBackgroundDelete(() =>
        repo.deleteByAppId({ appId: hugeVersionAppId })
      );
      expect(hugeRun.deleted).toBe(1);
      const hugeEffectiveTxs = hugeRun.txStats.filter(
        (tx) => tx.deletedVersions > 0 || tx.deletedResources > 0
      );
      expect(hugeEffectiveTxs.map((tx) => tx.deletedResources)).toEqual([500, 150]);
      expect(hugeEffectiveTxs.map((tx) => tx.deletedVersions)).toEqual([0, 1]);
      expect(await countRows(AppVersionTableName, hugeVersionAppId)).toBe(0);
      expect(await countRows(AppVersionResourceTableName, hugeVersionAppId)).toBe(0);

      // 3. 孤儿资源兜底（0 版本 × 550 资源）：按 fg_avr_app_ver 分片删除（500 + 50）
      const orphanRun = await instrumentBackgroundDelete(() =>
        repo.deleteByAppId({ appId: orphanAppId })
      );
      expect(orphanRun.deleted).toBe(0);
      expect(orphanRun.txStats.map((tx) => tx.deletedResources)).toEqual([500, 50]);
      expect(await countRows(AppVersionResourceTableName, orphanAppId)).toBe(0);

      // 4. 全部批处理 SELECT / DELETE 执行计划均命中预期索引，零 TABLE FULL SCAN
      const multiNonTxPlans = await assertNoFullScanAndCollectPlans(multiRun.nonTxQueries);
      const multiVersionSelects = multiNonTxPlans.filter((entry) =>
        /^\s*select\b.*from\s+`?app_versions`?/i.test(entry.sql)
      );
      expect(multiVersionSelects.length).toBeGreaterThanOrEqual(3);
      for (const entry of multiVersionSelects) {
        expect(entry.plan, entry.sql).toContain('fg_av_app_time_id');
      }
      const multiResSelects = multiNonTxPlans.filter(
        (entry) =>
          /^\s*select\b.*from\s+`?app_version_resources`?/i.test(entry.sql) &&
          !/left\s+join/i.test(entry.sql)
      );
      expect(multiResSelects.length).toBeGreaterThanOrEqual(3);
      for (const entry of multiResSelects) {
        expect(entry.plan, entry.sql).toMatch(
          /PRIMARY|TABLE (?:GET|RANGE SCAN)\s*\|\s*app_version_resources(?!\()/i
        );
      }

      const multiTxPlans = await assertNoFullScanAndCollectPlans(
        multiRun.txStats.flatMap((tx) => tx.queries)
      );
      const multiVersionDeletes = multiTxPlans.filter((entry) =>
        /^\s*delete\s+from\s+`?app_versions`?/i.test(entry.sql)
      );
      expect(multiVersionDeletes.length).toBe(3);
      for (const entry of multiVersionDeletes) {
        expect(entry.plan, entry.sql).toMatch(
          /PRIMARY|TABLE (?:GET|RANGE SCAN)\s*\|\s*app_versions(?!\()/i
        );
      }
      const multiResKeyDeletes = multiTxPlans.filter((entry) =>
        /^\s*delete\s+from\s+`?app_version_resources`?\s+where\s*\(/i.test(entry.sql)
      );
      expect(multiResKeyDeletes.length).toBe(3);
      for (const entry of multiResKeyDeletes) {
        expect(entry.plan, entry.sql).toMatch(
          /PRIMARY|TABLE (?:GET|RANGE SCAN)\s*\|\s*app_version_resources(?!\()/i
        );
      }
      const multiOrphanSelects = multiNonTxPlans.filter((entry) =>
        /^\s*select\b.*from\s+`?app_version_resources`?.*left\s+join\s+`?app_versions`?/i.test(
          entry.sql
        )
      );
      expect(multiOrphanSelects.length).toBeGreaterThanOrEqual(1);
      for (const entry of multiOrphanSelects) {
        expect(entry.plan, entry.sql).toContain('fg_avr_app_ver');
        expect(entry.plan, entry.sql).toMatch(/fg_av_app_time_id|TABLE GET\s*\|\s*v\b/i);
      }

      const hugeTxPlans = await assertNoFullScanAndCollectPlans(
        hugeRun.txStats.flatMap((tx) => tx.queries)
      );
      const hugeResKeyDeletes = hugeTxPlans.filter((entry) =>
        /^\s*delete\s+from\s+`?app_version_resources`?\s+where\s*\(/i.test(entry.sql)
      );
      expect(hugeResKeyDeletes.length).toBe(2);
      for (const entry of hugeResKeyDeletes) {
        expect(entry.plan, entry.sql).toMatch(
          /PRIMARY|TABLE (?:GET|RANGE SCAN)\s*\|\s*app_version_resources(?!\()/i
        );
      }

      const orphanNonTxPlans = await assertNoFullScanAndCollectPlans(orphanRun.nonTxQueries);
      const orphanSelects = orphanNonTxPlans.filter((entry) =>
        /^\s*select\b.*from\s+`?app_version_resources`?.*left\s+join\s+`?app_versions`?/i.test(
          entry.sql
        )
      );
      expect(orphanSelects.length).toBeGreaterThanOrEqual(2);
      for (const entry of orphanSelects) {
        expect(entry.plan, entry.sql).toContain('fg_avr_app_ver');
        expect(entry.plan, entry.sql).toMatch(/fg_av_app_time_id|TABLE GET\s*\|\s*v\b/i);
      }

      const orphanTxPlans = await assertNoFullScanAndCollectPlans(
        orphanRun.txStats.flatMap((tx) => tx.queries)
      );
      expect(orphanTxPlans.length).toBe(2);
      for (const entry of orphanTxPlans) {
        expect(entry.plan, entry.sql).toMatch(
          /PRIMARY|TABLE (?:GET|RANGE SCAN)\s*\|\s*app_version_resources(?!\()/i
        );
        expect(entry.plan, entry.sql).toMatch(/fg_av_app_time_id|TABLE GET\s*\|\s*v\b/i);
      }

      // 5. 首批提交后中断再恢复（无外部 tx）：保留首批删除进度，重试完成剩余删除且总数精确
      await expect(
        instrumentBackgroundDelete(() => repo.deleteByAppId({ appId: faultAppId }), {
          failOnTxIndex: 2
        })
      ).rejects.toThrow('simulated mid-batch delete failure');
      expect(await countRows(AppVersionTableName, faultAppId)).toBe(105);
      expect(await countRows(AppVersionResourceTableName, faultAppId)).toBe(315);
      const retryDeleted = await repo.deleteByAppId({ appId: faultAppId });
      expect(retryDeleted).toBe(105);
      expect(await countRows(AppVersionTableName, faultAppId)).toBe(0);
      expect(await countRows(AppVersionResourceTableName, faultAppId)).toBe(0);
      expect(await countRows(AppVersionTableName, controlAppId)).toBe(2);
      expect(await countRows(AppVersionResourceTableName, controlAppId)).toBe(6);

      // 6. 外部显式 tx 保持单事务原子性：后续抛错时版本与资源索引全部回滚
      await expect(
        runInTransaction(
          async (tx) => {
            const deleted = await repo.deleteByAppId({ appId: txAppId, tx });
            expect(deleted).toBe(105);
            throw new Error('simulated external tx rollback');
          },
          { repos: [AppVersionRepoToken] }
        )
      ).rejects.toThrow('simulated external tx rollback');
      expect(await countRows(AppVersionTableName, txAppId)).toBe(105);
      expect(await countRows(AppVersionResourceTableName, txAppId)).toBe(315);
      expect(await countRows(AppVersionTableName, controlAppId)).toBe(2);
      expect(await countRows(AppVersionResourceTableName, controlAppId)).toBe(6);

      // 6b. 外部显式 tx 下主表已缺失时仍须清理孤儿资源索引，支持回滚、提交与幂等重复删除
      const txOrphanAppId = createEntityId();
      await obDb
        .insertInto(AppVersionResourceTableName)
        .values([
          {
            version_id: createEntityId(),
            app_id: txOrphanAppId,
            seq: 0,
            resource_type: 'model',
            resource_id: 'tx-orphan-m1'
          },
          {
            version_id: createEntityId(),
            app_id: txOrphanAppId,
            seq: 1,
            resource_type: 'dataset',
            resource_id: createEntityId()
          }
        ])
        .execute();
      await expect(
        instrumentBackgroundDelete(
          () =>
            runInTransaction(
              async (tx) => {
                expect(await repo.deleteByAppId({ appId: txOrphanAppId, tx })).toBe(0);
                return 0;
              },
              { repos: [AppVersionRepoToken] }
            ),
          { failOnTxIndex: 1 }
        )
      ).rejects.toThrow('simulated mid-batch delete failure');
      expect(await countRows(AppVersionResourceTableName, txOrphanAppId)).toBe(2);

      const committedOrphanRun = await instrumentBackgroundDelete(() =>
        runInTransaction((tx) => repo.deleteByAppId({ appId: txOrphanAppId, tx }), {
          repos: [AppVersionRepoToken]
        })
      );
      expect(committedOrphanRun.deleted).toBe(0);
      expect(committedOrphanRun.txStats[0]?.deletedVersions).toBe(0);
      expect(committedOrphanRun.txStats[0]?.deletedResources).toBe(2);
      expect(await countRows(AppVersionResourceTableName, txOrphanAppId)).toBe(0);
      expect(
        await runInTransaction((tx) => repo.deleteByAppId({ appId: txOrphanAppId, tx }), {
          repos: [AppVersionRepoToken]
        })
      ).toBe(0);
      expect(await countRows(AppVersionTableName, controlAppId)).toBe(2);
      expect(await countRows(AppVersionResourceTableName, controlAppId)).toBe(6);

      // 7. 并发交错 Case A：B 读首批 100 ID 后暂停，A 提交首批后在第二次读取前中断；B 恢复后必须续删剩余 105 版本与 315 索引。
      const raceAppAId = createEntityId();
      await insertVersionRows(raceAppAId, tmbId, 205, 3);
      let workerBResumed!: () => void;
      const workerBResumeGate = new Promise<void>((resolve) => {
        workerBResumed = resolve;
      });
      let notifyWorkerBPaused!: () => void;
      const workerBPaused = new Promise<void>((resolve) => {
        notifyWorkerBPaused = resolve;
      });
      const workerBPromiseA = instrumentBackgroundDelete(
        () => repo.deleteByAppId({ appId: raceAppAId }),
        {
          onAfterVersionSelect: async (idx) => {
            if (idx === 1) {
              notifyWorkerBPaused();
              await workerBResumeGate;
            }
          }
        }
      );
      await workerBPaused;
      await expect(
        instrumentBackgroundDelete(() => repo.deleteByAppId({ appId: raceAppAId }), {
          onAfterVersionSelect: async (idx) => {
            if (idx === 2) {
              throw new Error('simulated worker A abort before second read');
            }
          }
        })
      ).rejects.toThrow('simulated worker A abort before second read');
      expect(await countRows(AppVersionTableName, raceAppAId)).toBe(105);
      expect(await countRows(AppVersionResourceTableName, raceAppAId)).toBe(315);
      workerBResumed();
      const workerBResultA = await workerBPromiseA;
      expect(workerBResultA.deleted).toBe(105);
      expect(await countRows(AppVersionTableName, raceAppAId)).toBe(0);
      expect(await countRows(AppVersionResourceTableName, raceAppAId)).toBe(0);
      expect(await countRows(AppVersionTableName, controlAppId)).toBe(2);
      expect(await countRows(AppVersionResourceTableName, controlAppId)).toBe(6);

      // 8. 并发交错 Case B：B 读首批后暂停，A 提交首批并在第二笔事务回滚；B 恢复后仍必须清空剩余 105 版本与 315 索引。
      const raceAppBId = createEntityId();
      await insertVersionRows(raceAppBId, tmbId, 205, 3);
      let resumeWorkerBB!: () => void;
      const workerBResumeGateB = new Promise<void>((resolve) => {
        resumeWorkerBB = resolve;
      });
      let notifyWorkerBPausedB!: () => void;
      const workerBPausedB = new Promise<void>((resolve) => {
        notifyWorkerBPausedB = resolve;
      });
      const workerBPromiseB = instrumentBackgroundDelete(
        () => repo.deleteByAppId({ appId: raceAppBId }),
        {
          onAfterVersionSelect: async (idx) => {
            if (idx === 1) {
              notifyWorkerBPausedB();
              await workerBResumeGateB;
            }
          }
        }
      );
      await workerBPausedB;
      await expect(
        instrumentBackgroundDelete(() => repo.deleteByAppId({ appId: raceAppBId }), {
          failOnTxIndex: 2
        })
      ).rejects.toThrow('simulated mid-batch delete failure');
      expect(await countRows(AppVersionTableName, raceAppBId)).toBe(105);
      expect(await countRows(AppVersionResourceTableName, raceAppBId)).toBe(315);
      resumeWorkerBB();
      const workerBResultB = await workerBPromiseB;
      expect(workerBResultB.deleted).toBe(105);
      expect(await countRows(AppVersionTableName, raceAppBId)).toBe(0);
      expect(await countRows(AppVersionResourceTableName, raceAppBId)).toBe(0);
      expect(await countRows(AppVersionTableName, controlAppId)).toBe(2);
      expect(await countRows(AppVersionResourceTableName, controlAppId)).toBe(6);

      // 9. 孤儿清理仅删除无父版本行：版本循环结束后并发出现存活版本及其索引时，必须保留存活版本索引。
      const mixedOrphanAppId = createEntityId();
      const lateLiveVersionId = createEntityId();
      let resumeOrphanGuard!: () => void;
      const orphanGuardGate = new Promise<void>((resolve) => {
        resumeOrphanGuard = resolve;
      });
      let notifyOrphanGuardPaused!: () => void;
      const orphanGuardPaused = new Promise<void>((resolve) => {
        notifyOrphanGuardPaused = resolve;
      });
      const orphanGuardPromise = instrumentBackgroundDelete(
        () => repo.deleteByAppId({ appId: mixedOrphanAppId }),
        {
          onAfterVersionSelect: async (idx, rows) => {
            if (idx === 1 && rows.length === 0) {
              notifyOrphanGuardPaused();
              await orphanGuardGate;
            }
          }
        }
      );
      await orphanGuardPaused;
      await obDb
        .insertInto(AppVersionTableName)
        .values({
          _id: lateLiveVersionId,
          tmb_id: tmbId,
          app_id: mixedOrphanAppId,
          time: new Date(Date.UTC(2026, 5, 3)),
          nodes: '[]',
          edges: '[]',
          reference_snapshots: null,
          chat_config: null,
          is_publish: 0,
          is_auto_save: null,
          version_name: 'late-live',
          resources: null,
          resource_refs: null
        })
        .execute();
      await obDb
        .insertInto(AppVersionResourceTableName)
        .values([
          {
            version_id: lateLiveVersionId,
            app_id: mixedOrphanAppId,
            seq: 0,
            resource_type: 'model',
            resource_id: 'live-0'
          },
          {
            version_id: lateLiveVersionId,
            app_id: mixedOrphanAppId,
            seq: 1,
            resource_type: 'model',
            resource_id: 'live-1'
          },
          {
            version_id: createEntityId(),
            app_id: mixedOrphanAppId,
            seq: 0,
            resource_type: 'model',
            resource_id: 'orphan-live-test-0'
          },
          {
            version_id: createEntityId(),
            app_id: mixedOrphanAppId,
            seq: 1,
            resource_type: 'model',
            resource_id: 'orphan-live-test-1'
          }
        ])
        .execute();
      resumeOrphanGuard();
      await orphanGuardPromise;
      expect(await countRows(AppVersionTableName, mixedOrphanAppId)).toBe(1);
      expect(await countRows(AppVersionResourceTableName, mixedOrphanAppId)).toBe(2);

      // 10. 并发孤儿清理部分命中（400 < 500）不得提前退出，必须继续清空第二批剩余 50 行。
      const partialOrphanAppId = createEntityId();
      const partialOrphanRows = Array.from({ length: 550 }, (_, seq) => ({
        version_id: createEntityId(),
        app_id: partialOrphanAppId,
        seq,
        resource_type: 'model',
        resource_id: `partial-orphan-${seq}`
      }));
      for (let i = 0; i < partialOrphanRows.length; i += 300) {
        await obDb
          .insertInto(AppVersionResourceTableName)
          .values(partialOrphanRows.slice(i, i + 300))
          .execute();
      }
      let resumePartialOrphan!: () => void;
      const partialOrphanGate = new Promise<void>((resolve) => {
        resumePartialOrphan = resolve;
      });
      let notifyPartialOrphanPaused!: () => void;
      const partialOrphanPaused = new Promise<void>((resolve) => {
        notifyPartialOrphanPaused = resolve;
      });
      const partialOrphanPromise = instrumentBackgroundDelete(
        () => repo.deleteByAppId({ appId: partialOrphanAppId }),
        {
          onAfterOrphanSelect: async (idx) => {
            if (idx === 1) {
              notifyPartialOrphanPaused();
              await partialOrphanGate;
            }
          }
        }
      );
      await partialOrphanPaused;
      const sortedPartialOrphanVersionIds = partialOrphanRows
        .map((row) => row.version_id)
        .sort()
        .slice(0, 100);
      await obDb
        .deleteFrom(AppVersionResourceTableName)
        .where('version_id', 'in', sortedPartialOrphanVersionIds)
        .execute();
      resumePartialOrphan();
      const partialOrphanRun = await partialOrphanPromise;
      expect(partialOrphanRun.deleted).toBe(0);
      expect(partialOrphanRun.txStats.map((tx) => tx.deletedResources)).toEqual([400, 50]);
      expect(await countRows(AppVersionResourceTableName, partialOrphanAppId)).toBe(0);

      // 11. 持续零进展故障必须显式抛错，严禁误报成功完成（分别覆盖版本批、资源分片与孤儿清理三处循环）。
      const stalledVersionAppId = createEntityId();
      await insertVersionRows(stalledVersionAppId, tmbId, 2, 1);
      await expect(
        instrumentBackgroundDelete(() => repo.deleteByAppId({ appId: stalledVersionAppId }), {
          zeroDeleteOn: 'versions'
        })
      ).rejects.toThrow(/made no progress deleting versions/);
      expect(await countRows(AppVersionTableName, stalledVersionAppId)).toBe(2);

      const stalledResourceAppId = createEntityId();
      await insertVersionRows(stalledResourceAppId, tmbId, 1, 505);
      await expect(
        instrumentBackgroundDelete(() => repo.deleteByAppId({ appId: stalledResourceAppId }), {
          zeroDeleteOn: 'resources'
        })
      ).rejects.toThrow(/made no progress deleting resources/);
      expect(await countRows(AppVersionResourceTableName, stalledResourceAppId)).toBe(505);

      const stalledOrphanAppId = createEntityId();
      await obDb
        .insertInto(AppVersionResourceTableName)
        .values(
          Array.from({ length: 3 }, (_, seq) => ({
            version_id: createEntityId(),
            app_id: stalledOrphanAppId,
            seq,
            resource_type: 'model',
            resource_id: `stalled-orphan-${seq}`
          }))
        )
        .execute();
      await expect(
        instrumentBackgroundDelete(() => repo.deleteByAppId({ appId: stalledOrphanAppId }), {
          zeroDeleteOn: 'orphans'
        })
      ).rejects.toThrow(/made no progress deleting orphan resources/);
      expect(await countRows(AppVersionResourceTableName, stalledOrphanAppId)).toBe(3);

      // 12. 显式 tx + READ-COMMITTED 并发交错（初始 1 条旧版本）：Tx A 删除父表后暂停，Tx B 提交新版本与资源索引；
      // Tx A 恢复后必须受 NOT EXISTS 守卫约束，仅删除旧版本资源并完整保留 Tx B 的版本与资源倒排索引。
      const concurrentTxApp1 = createEntityId();
      await insertVersionRows(concurrentTxApp1, tmbId, 1, 1);
      let resumeTxA1!: () => void;
      const txAResumeGate1 = new Promise<void>((resolve) => {
        resumeTxA1 = resolve;
      });
      let notifyTxAPaused1!: () => void;
      const txAPaused1 = new Promise<void>((resolve) => {
        notifyTxAPaused1 = resolve;
      });
      const txAPromise1 = instrumentBackgroundDelete(
        () =>
          runInTransaction((tx) => repo.deleteByAppId({ appId: concurrentTxApp1, tx }), {
            repos: [AppVersionRepoToken]
          }),
        {
          onAfterVersionDelete: async () => {
            notifyTxAPaused1();
            await txAResumeGate1;
          }
        }
      );
      await txAPaused1;
      let newVersion1!: Awaited<ReturnType<typeof repo.create>>;
      try {
        await instrumentBackgroundDelete(async () => {
          newVersion1 = await repo.create({
            data: {
              appId: concurrentTxApp1,
              tmbId,
              versionName: 'concurrent-tx-b-1',
              resources: [{ type: 'model', id: 'concurrent-model-1' }]
            }
          });
          return 0;
        });
      } finally {
        resumeTxA1();
      }
      const txARun1 = await txAPromise1;
      expect(txARun1.deleted).toBe(1);
      expect(txARun1.txStats[0]?.deletedVersions).toBe(1);
      expect(txARun1.txStats[0]?.deletedResources).toBe(1);
      expect(await countRows(AppVersionTableName, concurrentTxApp1)).toBe(1);
      expect(await countRows(AppVersionResourceTableName, concurrentTxApp1)).toBe(1);
      expect(await repo.findModelResourcesByIds({ ids: [newVersion1._id] })).toEqual([
        {
          _id: newVersion1._id,
          resources: [{ type: 'model', id: 'concurrent-model-1' }]
        }
      ]);
      expect(await countRows(AppVersionTableName, controlAppId)).toBe(2);
      expect(await countRows(AppVersionResourceTableName, controlAppId)).toBe(6);

      const txAPlans1 = await assertNoFullScanAndCollectPlans(
        txARun1.txStats.flatMap((tx) => tx.queries)
      );
      const txAResDeletes1 = txAPlans1.filter((entry) =>
        /^\s*delete\s+from\s+`?app_version_resources`?/i.test(entry.sql)
      );
      expect(txAResDeletes1).toHaveLength(1);
      expect(txAResDeletes1[0]!.sql).toMatch(/\bnot\s+exists\b/i);
      expect(txAResDeletes1[0]!.plan, txAResDeletes1[0]!.sql).toContain('fg_avr_app_ver');
      expect(txAResDeletes1[0]!.plan, txAResDeletes1[0]!.sql).toMatch(
        /fg_av_app_time_id|TABLE GET\s*\|\s*v\b|PRIMARY/i
      );

      // 13. 显式 tx + READ-COMMITTED 并发交错（初始 0 条旧版本 + 1 条既有孤儿资源）：
      // Tx A 删除 0 行父表后暂停，Tx B 提交新版本与资源索引；Tx A 恢复后必须清掉孤儿资源且保留 Tx B 的版本与资源索引。
      const concurrentTxApp0 = createEntityId();
      const preExistingOrphanVersionId = createEntityId();
      await obDb
        .insertInto(AppVersionResourceTableName)
        .values({
          version_id: preExistingOrphanVersionId,
          app_id: concurrentTxApp0,
          seq: 0,
          resource_type: 'model',
          resource_id: 'pre-existing-orphan-0'
        })
        .execute();
      let resumeTxA0!: () => void;
      const txAResumeGate0 = new Promise<void>((resolve) => {
        resumeTxA0 = resolve;
      });
      let notifyTxAPaused0!: () => void;
      const txAPaused0 = new Promise<void>((resolve) => {
        notifyTxAPaused0 = resolve;
      });
      const txAPromise0 = instrumentBackgroundDelete(
        () =>
          runInTransaction((tx) => repo.deleteByAppId({ appId: concurrentTxApp0, tx }), {
            repos: [AppVersionRepoToken]
          }),
        {
          onAfterVersionDelete: async () => {
            notifyTxAPaused0();
            await txAResumeGate0;
          }
        }
      );
      await txAPaused0;
      let newVersion0!: Awaited<ReturnType<typeof repo.create>>;
      try {
        await instrumentBackgroundDelete(async () => {
          newVersion0 = await repo.create({
            data: {
              appId: concurrentTxApp0,
              tmbId,
              versionName: 'concurrent-tx-b-0',
              resources: [{ type: 'model', id: 'concurrent-model-0' }]
            }
          });
          return 0;
        });
      } finally {
        resumeTxA0();
      }
      const txARun0 = await txAPromise0;
      expect(txARun0.deleted).toBe(0);
      expect(txARun0.txStats[0]?.deletedVersions).toBe(0);
      expect(txARun0.txStats[0]?.deletedResources).toBe(1);
      expect(await countRows(AppVersionTableName, concurrentTxApp0)).toBe(1);
      expect(await countRows(AppVersionResourceTableName, concurrentTxApp0)).toBe(1);
      expect(
        await obDb
          .selectFrom(AppVersionResourceTableName)
          .select('version_id')
          .where('app_id', '=', concurrentTxApp0)
          .execute()
      ).toEqual([{ version_id: newVersion0._id }]);
      expect(await repo.findModelResourcesByIds({ ids: [newVersion0._id] })).toEqual([
        {
          _id: newVersion0._id,
          resources: [{ type: 'model', id: 'concurrent-model-0' }]
        }
      ]);
      expect(await countRows(AppVersionTableName, controlAppId)).toBe(2);
      expect(await countRows(AppVersionResourceTableName, controlAppId)).toBe(6);

      const txAPlans0 = await assertNoFullScanAndCollectPlans(
        txARun0.txStats.flatMap((tx) => tx.queries)
      );
      const txAResDeletes0 = txAPlans0.filter((entry) =>
        /^\s*delete\s+from\s+`?app_version_resources`?/i.test(entry.sql)
      );
      expect(txAResDeletes0).toHaveLength(1);
      expect(txAResDeletes0[0]!.sql).toMatch(/\bnot\s+exists\b/i);
      expect(txAResDeletes0[0]!.plan, txAResDeletes0[0]!.sql).toContain('fg_avr_app_ver');
      expect(txAResDeletes0[0]!.plan, txAResDeletes0[0]!.sql).toMatch(
        /fg_av_app_time_id|TABLE GET\s*\|\s*v\b|PRIMARY/i
      );
    } finally {
      txRunnerSpy.mockRestore();
      nonTxExecSpy.mockRestore();
      await harness.close();
    }
  }, 120_000);
});
