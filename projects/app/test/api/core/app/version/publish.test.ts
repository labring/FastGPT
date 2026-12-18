import handler from '@/pages/api/core/app/version/publish';
import versionDetailHandler from '@/pages/api/core/app/version/detail';
import { hydrateRuntime, serializeRuntime } from '@/web/core/workflow/editor/codec';
import type { TFunction } from 'i18next';
import datasetListHandler from '@/pages/api/core/dataset/listV2';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import {
  AIModelDataSchema,
  type AIModelDataType,
  type RerankModelDataType,
  type TTSModelDataType
} from '@fastgpt/global/core/ai/model/schema';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type { StoreSecretValueType } from '@fastgpt/global/common/secret/type';
import * as httpToolSchema from '@fastgpt/service/core/app/httpTool/schema';
import {
  NodeInputKeyEnum,
  NodeOutputKeyEnum,
  VARIABLE_NODE_ID,
  VariableInputEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import type { SelectedToolItemType } from '@fastgpt/global/core/app/formEdit/type';
import {
  FlowNodeInputTypeEnum,
  FlowNodeOutputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { createWorkflowEditor } from '@fastgpt/global/common/workflow/editor/runtime/runtime';
import { migrateWorkflowToCurrent } from '@fastgpt/global/common/workflow/migration';
import { storeNodes2RuntimeNodes } from '@fastgpt/global/common/workflow/runtime';
import type {
  GetAppVersionDetailQueryType,
  GetAppVersionDetailResponseType,
  PublishAppBodyType,
  PublishAppResponseType
} from '@fastgpt/global/openapi/core/app/version/api';
import type {
  GetDatasetListV2Body,
  GetDatasetListV2Response
} from '@fastgpt/global/openapi/core/dataset/api';
import {
  PerResourceTypeEnum,
  ReadPermissionVal
} from '@fastgpt/global/support/permission/constant';
import { getCachedSystemModelHandle } from '@fastgpt/service/core/ai/model/catalog/cache';
import { findAppById, insertAppDoc, updateOneAppDoc } from '@test/utils/appFixture';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import {
  getAppDraftWorkflow,
  getAppLatestVersion
} from '@fastgpt/service/core/app/version/controller';
import {
  countAppVersionDocs,
  createAppVersionDoc,
  findOneAppVersionDoc,
  updateOneAppVersionDoc
} from '@test/utils/appVersionFixture';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { getWorkflowNodeRunParams } from '@fastgpt/service/core/workflow/dispatch/utils/runtime';
import { WorkflowVariableState } from '@fastgpt/service/core/workflow/dispatch/context/variables';
import {
  createTestWorkflowFileContext,
  runWithTestWorkflowContext as runWithContext
} from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';
import { createWorkflowResourceContext } from '@fastgpt/service/core/workflow/dispatch/context/resource';
import {
  loadWorkflowDatasetResource,
  loadWorkflowModelResource
} from '@fastgpt/service/core/workflow/resource/service';
import { prepareAppWorkflowResources } from '@fastgpt/service/core/app/resource/service';
import { insertResourcePermissionDoc } from '@test/utils/resourcePermissionFixture';
import { getRootUser, getUser } from '@test/datas/users';
import { getModelTestDefaults, setModelTestSnapshot } from '@test/modelCache';
import { Call } from '@test/utils/request';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getHTTPToolSetRuntimeNode } from '@fastgpt/global/core/app/tool/httpTool/utils';
import { getMCPToolSetRuntimeNode } from '@fastgpt/global/core/app/tool/mcpTool/utils';

describe('publish legacy Agent tool configuration', () => {
  it('preserves a constructor parameter through publish, version hydration and canvas save', async () => {
    const auth = await getRootUser();
    const toolApp = await insertAppDoc({
      name: 'Constructor workflow tool',
      type: AppTypeEnum.workflowTool,
      teamId: auth.teamId,
      tmbId: auth.tmbId
    });
    const toolVersion = await createAppVersionDoc({
      appId: toolApp._id,
      tmbId: auth.tmbId,
      isPublish: true,
      nodes: [
        {
          nodeId: 'tool-input',
          name: 'Tool input',
          flowNodeType: FlowNodeTypeEnum.pluginInput,
          inputs: [
            {
              key: 'constructor',
              label: 'Constructor',
              valueType: WorkflowIOValueTypeEnum.string,
              toolDescription: 'Constructor business parameter',
              renderTypeList: [FlowNodeInputTypeEnum.input, FlowNodeInputTypeEnum.reference]
            }
          ],
          outputs: []
        }
      ]
    });
    await updateOneAppDoc({
      filter: { _id: toolApp._id },
      update: { $set: { publishedVersionId: toolVersion._id } }
    });
    const app = await insertAppDoc({
      name: 'Agent with constructor parameter',
      type: AppTypeEnum.workflow,
      teamId: auth.teamId,
      tmbId: auth.tmbId
    });
    const result = await Call<PublishAppBodyType>(handler, {
      auth,
      query: { appId: String(app._id) },
      body: {
        isPublish: true,
        nodes: [
          {
            nodeId: 'agent',
            name: 'Agent',
            flowNodeType: FlowNodeTypeEnum.agent,
            outputs: [],
            inputs: [
              {
                key: NodeInputKeyEnum.selectedTools,
                label: '',
                renderTypeList: [FlowNodeInputTypeEnum.selectTool],
                value: [
                  {
                    id: String(toolApp._id),
                    inputs: [
                      {
                        key: 'constructor',
                        selectedType: FlowNodeInputTypeEnum.input,
                        value: 'fixed constructor value'
                      }
                    ],
                    config: {}
                  }
                ]
              }
            ]
          }
        ]
      }
    });
    expect(result.code, JSON.stringify(result)).toBe(200);
    const workflow = await getAppLatestVersion(String(app._id));
    expect(workflow.nodes[0].inputs[0].value).toEqual([
      {
        id: String(toolApp._id),
        inputs: [{ key: 'constructor', mode: 'manual' }],
        config: { constructor: 'fixed constructor value' }
      }
    ]);

    const loaded = await Call<
      Record<string, never>,
      GetAppVersionDetailQueryType,
      GetAppVersionDetailResponseType
    >(versionDetailHandler, {
      auth,
      headers: {},
      query: { appId: String(app._id), versionId: workflow.versionId! }
    });
    expect(loaded.code, JSON.stringify(loaded)).toBe(200);
    const tools = loaded.data.nodes[0].inputs[0].value as SelectedToolItemType[];
    expect(tools[0].pluginData?.error).toBeUndefined();
    expect(tools[0].inputs.find(({ key }) => key === 'constructor')?.value).toBe(
      'fixed constructor value'
    );
    const editor = hydrateRuntime({
      input: loaded.data,
      t: ((key: string) => key) as TFunction
    });
    const saved = serializeRuntime(editor);
    editor.dispose();
    expect(
      saved.nodes[0].inputs.find(({ key }) => key === NodeInputKeyEnum.selectedTools)?.value
    ).toMatchObject([{ config: { constructor: 'fixed constructor value' } }]);
  });
});

describe('publish toolset App workflow', () => {
  const createApp = (type: AppTypeEnum, user: Awaited<ReturnType<typeof getUser>>) =>
    insertAppDoc({
      name: `publish ${type}`,
      type,
      teamId: user.teamId,
      tmbId: user.tmbId
    });

  it.each([
    {
      type: AppTypeEnum.mcpToolSet,
      node: getMCPToolSetRuntimeNode({
        url: 'https://mcp.example.com',
        toolList: [
          {
            name: 'search',
            description: 'Search',
            inputSchema: { type: 'object' }
          }
        ]
      }),
      configKey: 'mcpToolSet'
    },
    {
      type: AppTypeEnum.httpToolSet,
      node: getHTTPToolSetRuntimeNode({
        baseUrl: 'https://api.example.com',
        apiSchemaStr: '{"openapi":"3.0.0"}',
        toolList: [
          {
            name: 'search',
            description: 'Search',
            path: '/search',
            method: 'GET',
            inputSchema: { type: 'object' }
          }
        ]
      }),
      configKey: 'httpToolSet'
    }
  ] as const)('preserves runtime schema for $type App', async ({ type, node, configKey }) => {
    const user = await getUser(`publish-${type}`);
    const app = await createApp(type, user);

    const result = await Call<PublishAppBodyType>(handler, {
      auth: user,
      query: { appId: String(app._id) },
      body: { isPublish: true, nodes: [node] }
    });

    expect(result.code, JSON.stringify(result)).toBe(200);
    const workflow = await getAppLatestVersion(String(app._id), { _id: String(app._id), type });
    expect(workflow.nodes[0].toolConfig?.[configKey]?.toolList[0]).toHaveProperty('inputSchema');
  });

  it('rejects a complete toolset root on a normal workflow App', async () => {
    const user = await getUser('publish-workflow-toolset-reject');
    const app = await createApp(AppTypeEnum.workflow, user);
    const node = getMCPToolSetRuntimeNode({
      url: 'https://mcp.example.com',
      toolList: [
        {
          name: 'search',
          description: 'Search',
          inputSchema: { type: 'object' }
        }
      ]
    });

    const result = await Call<PublishAppBodyType>(handler, {
      auth: user,
      query: { appId: String(app._id) },
      body: { isPublish: true, nodes: [node] }
    });

    expect(result.code).toBe(500);
    expect(await countAppVersionDocs({ appId: app._id })).toBe(0);
  });
});

const PUBLISH_TEST_EMBEDDING_MODEL_ID = 'publish-test-embedding';
const createEmbeddingTestModel = (baseModel: AIModelDataType, modelId: string) =>
  AIModelDataSchema.parse({
    ...baseModel,
    modelId,
    model: 'publish-test-embedding',
    name: 'Publish test embedding',
    type: ModelTypeEnum.embedding,
    config: { defaultToken: 512, maxToken: 8192, batchSize: 64 }
  });

describe('publish manually selected datasets', () => {
  let previousModels: AIModelDataType[];
  let previousDefaults: ReturnType<typeof getModelTestDefaults>;

  beforeEach(() => {
    previousModels = getCachedSystemModelHandle()?.getAllModels() ?? [];
    previousDefaults = getModelTestDefaults();
    const embeddingModel = createEmbeddingTestModel(
      previousDefaults.llm!,
      PUBLISH_TEST_EMBEDDING_MODEL_ID
    );
    setModelTestSnapshot({
      models: [
        ...previousModels.filter(({ modelId }) => modelId !== embeddingModel.modelId),
        embeddingModel
      ],
      defaultModels: { ...previousDefaults, embedding: embeddingModel }
    });
  });

  afterEach(() => {
    setModelTestSnapshot({ models: previousModels, defaultModels: previousDefaults });
  });

  const withAvailableIndexModel = <T extends Record<string, unknown>>(dataset: T) => ({
    ...dataset,
    vectorModelId: PUBLISH_TEST_EMBEDDING_MODEL_ID
  });

  const createDatasetNode = (
    datasetId: string,
    nodeId = 'search'
  ): NonNullable<PublishAppBodyType['nodes']>[number] => ({
    nodeId,
    name: 'Search',
    flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
    outputs: [],
    inputs: [
      {
        key: NodeInputKeyEnum.datasetSelectList,
        label: 'Datasets',
        renderTypeList: [FlowNodeInputTypeEnum.selectDataset],
        value: [{ datasetId }]
      }
    ]
  });

  /** 每次创建目标团队的独立应用，使三个场景只描述各自的资源和保存边界。 */
  const createAppInAnotherTeam = async () => {
    const root = await getRootUser();
    const owner = await getUser('target-app-owner');
    const app = await insertAppDoc({
      name: 'Application in another team',
      type: AppTypeEnum.workflow,
      teamId: owner.teamId,
      tmbId: owner.tmbId
    });
    return { root, owner, app };
  };

  it.each([
    { isRoot: true, sameTeam: true, granted: false, isPublish: true, allowed: true },
    { isRoot: true, sameTeam: true, granted: false, isPublish: false, allowed: true },
    { isRoot: false, sameTeam: true, granted: true, isPublish: true, allowed: true },
    { isRoot: false, sameTeam: true, granted: false, isPublish: true, allowed: false },
    { isRoot: true, sameTeam: false, granted: false, isPublish: true, allowed: false }
  ])('keeps selection and save permissions consistent: %j', async (scenario) => {
    const publisher = scenario.isRoot
      ? await getRootUser()
      : await getUser('dataset-publisher', (await getUser('dataset-team-owner')).teamId);
    const creator = await getUser(
      'dataset-creator',
      scenario.sameTeam ? publisher.teamId : undefined
    );
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: withAvailableIndexModel({
        name: 'Manually selected dataset',
        teamId: String(creator.teamId),
        tmbId: String(creator.tmbId),
        type: DatasetTypeEnum.dataset
      })
    });
    if (scenario.granted) {
      await insertResourcePermissionDoc({
        teamId: publisher.teamId,
        tmbId: publisher.tmbId,
        resourceType: PerResourceTypeEnum.dataset,
        resourceId: dataset._id,
        permission: ReadPermissionVal
      });
    }

    const listed = await Call<
      GetDatasetListV2Body,
      Record<string, never>,
      GetDatasetListV2Response
    >(datasetListHandler, {
      auth: publisher,
      body: { parentId: null }
    });
    expect(listed.code).toBe(200);
    expect(listed.data.list.some((item) => String(item._id) === String(dataset._id))).toBe(
      scenario.allowed
    );

    const app = await insertAppDoc({
      name: 'Dataset permission consistency',
      type: AppTypeEnum.workflow,
      teamId: publisher.teamId,
      tmbId: publisher.tmbId
    });
    const result = await Call<PublishAppBodyType>(handler, {
      auth: publisher,
      query: { appId: String(app._id) },
      body: {
        isPublish: scenario.isPublish,
        nodes: [createDatasetNode(String(dataset._id))]
      }
    });
    const version = await findOneAppVersionDoc({ appId: app._id });
    if (scenario.allowed) {
      expect(result.code, JSON.stringify(result)).toBe(200);
      expect(version?.resources).toEqual([{ type: 'dataset', id: String(dataset._id) }]);
    } else {
      expect(result.code).not.toBe(200);
      expect(result.error).toBe(DatasetErrEnum.unAuthDataset);
      expect(version).toBeNull();
      expect((await findAppById(app._id))?.publishedVersionId).toBeUndefined();
    }
  });

  it('rejects publishing a knowledge base reference without an available index model', async () => {
    const root = await getRootUser();
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'Dataset without an index model',
        teamId: String(root.teamId),
        tmbId: String(root.tmbId),
        vectorModelId: 'missing-embedding-model'
      }
    });
    const app = await insertAppDoc({
      name: 'Missing dataset index model',
      type: AppTypeEnum.workflow,
      teamId: root.teamId,
      tmbId: root.tmbId
    });

    const result = await Call<PublishAppBodyType>(handler, {
      auth: root,
      query: { appId: String(app._id) },
      body: {
        isPublish: true,
        nodes: [createDatasetNode(String(dataset._id))]
      }
    });

    expect(result.code).not.toBe(200);
    expect(await countAppVersionDocs({ appId: app._id })).toBe(0);
  });

  it('allows saving a knowledge base reference without an available index model', async () => {
    const root = await getRootUser();
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'Dataset without an index model',
        teamId: String(root.teamId),
        tmbId: String(root.tmbId),
        vectorModelId: 'missing-embedding-model'
      }
    });
    const app = await insertAppDoc({
      name: 'Save without dataset index model',
      type: AppTypeEnum.workflow,
      teamId: root.teamId,
      tmbId: root.tmbId
    });

    const result = await Call<PublishAppBodyType>(handler, {
      auth: root,
      query: { appId: String(app._id) },
      body: {
        isPublish: false,
        nodes: [createDatasetNode(String(dataset._id))]
      }
    });

    expect(result.code, JSON.stringify(result)).toBe(200);
    expect(await countAppVersionDocs({ appId: app._id })).toBe(1);
  });

  it('rejects a foreign dataset in an old authorized snapshot and removes it from autosave authorization', async () => {
    const root = await getRootUser();
    const other = await getUser('old-cross-team-dataset-owner');
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: withAvailableIndexModel({
        name: 'Old foreign dataset',
        teamId: String(other.teamId),
        tmbId: String(other.tmbId)
      })
    });
    const app = await insertAppDoc({
      name: 'Old root snapshot',
      type: AppTypeEnum.workflow,
      teamId: root.teamId,
      tmbId: root.tmbId
    });
    const body: PublishAppBodyType = {
      isPublish: true,
      nodes: [createDatasetNode(String(dataset._id))]
    };
    await createAppVersionDoc({
      appId: app._id,
      tmbId: root.tmbId,
      nodes: body.nodes,
      edges: [],
      resources: [{ type: 'dataset', id: String(dataset._id) }]
    });
    const publish = await Call<PublishAppBodyType>(handler, {
      auth: root,
      query: { appId: String(app._id) },
      body
    });
    expect(publish.error).toBe(DatasetErrEnum.unAuthDataset);
    expect(await countAppVersionDocs({ appId: app._id })).toBe(1);
    expect((await findAppById(app._id))?.publishedVersionId).toBeUndefined();

    const saved = await Call<PublishAppBodyType>(handler, {
      auth: root,
      query: { appId: String(app._id) },
      body: { ...body, isPublish: false, autoSave: true }
    });
    expect(saved.code, JSON.stringify(saved)).toBe(200);
    const draft = await findOneAppVersionDoc({ appId: app._id, isAutoSave: true });
    expect(draft?.resources).toEqual([]);
    expect(draft?.nodes).toHaveLength(1);
  });

  it('autoSave only touches updateTime and never overwrites version, publishedVersionId, or pluginData.nodeVersion', async () => {
    const user = await getUser('autosave-preserve-pointer');
    const publishedVersionId = createEntityId();
    const publishedNodeVersionId = createEntityId();
    const initialUpdateTime = new Date('2026-01-01T00:00:00.000Z');
    const app = await insertAppDoc({
      name: 'AutoSave Pointer App',
      type: AppTypeEnum.simple,
      teamId: user.teamId,
      tmbId: user.tmbId,
      version: 'v1',
      updateTime: initialUpdateTime,
      publishedVersionId,
      pluginData: { nodeVersion: publishedNodeVersionId }
    });

    const saved = await Call<PublishAppBodyType>(handler, {
      auth: user,
      query: { appId: String(app._id) },
      body: { isPublish: false, autoSave: true, nodes: [] }
    });

    expect(saved.code, JSON.stringify(saved)).toBe(200);
    const updatedApp = await findAppById(app._id);
    expect(updatedApp?.version).toBe('v1');
    expect(String(updatedApp?.publishedVersionId)).toBe(String(publishedVersionId));
    expect(String(updatedApp?.pluginData?.nodeVersion)).toBe(String(publishedNodeVersionId));
    expect(updatedApp?.updateTime?.getTime()).toBeGreaterThan(initialUpdateTime.getTime());
  });

  it('uses the application team when root publishes an application from another team', async () => {
    const { root, owner, app } = await createAppInAnotherTeam();
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: withAvailableIndexModel({
        name: 'Application team dataset',
        teamId: String(owner.teamId),
        tmbId: String(owner.tmbId)
      })
    });

    const result = await Call<PublishAppBodyType>(handler, {
      auth: root,
      query: { appId: String(app._id) },
      body: { isPublish: true, nodes: [createDatasetNode(String(dataset._id))] }
    });

    expect(result.code, JSON.stringify(result)).toBe(200);
    const version = await getAppLatestVersion(String(app._id));
    expect(version.resources).toEqual([{ type: 'dataset', id: String(dataset._id) }]);
    const loadedDataset = await runWithContext(
      {
        mcpClientMemory: {},
        checkIsStopping: () => false,
        fileContext: await createTestWorkflowFileContext(),
        resourceContext: createWorkflowResourceContext({
          resources: version.resources,
          teamId: owner.teamId
        })
      },
      () => loadWorkflowDatasetResource({ datasetId: String(dataset._id), tmbId: owner.tmbId })
    );
    expect(String(loadedDataset._id)).toBe(String(dataset._id));
  });

  it.each([false, true])(
    'rejects root login-team resources in another application team, including snapshots (%s)',
    async (hasSnapshot) => {
      const { root, app } = await createAppInAnotherTeam();
      const dataset = await injectRepo(DatasetRepoToken).create({
        data: withAvailableIndexModel({
          name: 'Root login-team dataset',
          teamId: String(root.teamId),
          tmbId: String(root.tmbId)
        })
      });
      const nodes = [createDatasetNode(String(dataset._id))];
      if (hasSnapshot) {
        await createAppVersionDoc({
          appId: app._id,
          tmbId: root.tmbId,
          nodes,
          edges: [],
          resources: [{ type: 'dataset', id: String(dataset._id) }]
        });
      }

      const result = await Call<PublishAppBodyType>(handler, {
        auth: root,
        query: { appId: String(app._id) },
        body: { isPublish: true, nodes }
      });

      expect(result.error).toBe(DatasetErrEnum.unAuthDataset);
      expect(await countAppVersionDocs({ appId: app._id })).toBe(hasSnapshot ? 1 : 0);
      expect((await findAppById(app._id))?.publishedVersionId).toBeUndefined();
    }
  );

  it.each([false, true])(
    'retains only application-team authorization when root saves another team application (%s)',
    async (autoSave) => {
      const { root, owner, app } = await createAppInAnotherTeam();
      const datasetRepo = injectRepo(DatasetRepoToken);
      const [appDataset, loginDataset] = await Promise.all([
        datasetRepo.create({
          data: withAvailableIndexModel({
            name: 'Application team dataset',
            teamId: String(owner.teamId),
            tmbId: String(owner.tmbId)
          })
        }),
        datasetRepo.create({
          data: withAvailableIndexModel({
            name: 'Root login-team dataset',
            teamId: String(root.teamId),
            tmbId: String(root.tmbId)
          })
        })
      ]);
      const nodes = [
        createDatasetNode(String(appDataset._id)),
        createDatasetNode(String(loginDataset._id), 'foreign-search')
      ];
      const baseline = await createAppVersionDoc({
        appId: app._id,
        tmbId: root.tmbId,
        nodes,
        edges: [],
        resources: [{ type: 'dataset', id: String(loginDataset._id) }]
      });

      const result = await Call<PublishAppBodyType>(handler, {
        auth: root,
        query: { appId: String(app._id) },
        body: { isPublish: false, autoSave, nodes }
      });

      expect(result.code, JSON.stringify(result)).toBe(200);
      const draft = await findOneAppVersionDoc({
        appId: app._id,
        _id: { $ne: baseline._id }
      });
      expect(draft?.resources).toEqual([{ type: 'dataset', id: String(appDataset._id) }]);
      expect(draft?.nodes).toHaveLength(2);
    }
  );
});

describe('publish optional model defaults', () => {
  let previousModels: ReturnType<
    NonNullable<ReturnType<typeof getCachedSystemModelHandle>>['getActiveModels']
  >;
  let previousDefaults: ReturnType<typeof getModelTestDefaults>;
  beforeEach(() => {
    previousModels = getCachedSystemModelHandle()!.getActiveModels();
    previousDefaults = getModelTestDefaults();
    const llm = previousDefaults.llm!;
    const rerank: RerankModelDataType = {
      ...llm,
      modelId: 'default-rerank',
      model: 'rerank',
      type: ModelTypeEnum.rerank,
      config: {}
    };
    const tts: TTSModelDataType = {
      ...llm,
      modelId: 'default-tts',
      model: 'tts',
      type: ModelTypeEnum.tts,
      config: { voices: [{ label: 'Voice', value: 'voice' }] }
    };
    const embedding = createEmbeddingTestModel(llm, PUBLISH_TEST_EMBEDDING_MODEL_ID);
    setModelTestSnapshot({ models: [llm, embedding, rerank, tts] });
    setModelTestSnapshot({ defaultModels: { llm, embedding, rerank, tts } });
  });
  afterEach(() => {
    setModelTestSnapshot({ models: previousModels });
    setModelTestSnapshot({ defaultModels: previousDefaults });
  });

  it('maintains model issues only when switching the published version', async () => {
    const member = await getUser('model-issue-publisher');
    const healthy = previousDefaults.llm!;
    const deprecated = {
      ...healthy,
      modelId: '68ad85a7463006c963799a03',
      model: 'downlisting-llm',
      isUpcomingDeprecation: true
    };
    setModelTestSnapshot({ models: [healthy, deprecated] });
    const app = await insertAppDoc({
      name: 'publish-with-model-issues',
      type: AppTypeEnum.workflow,
      teamId: member.teamId,
      tmbId: member.tmbId
    });
    const save = (modelId: string, isPublish: boolean) =>
      Call(handler, {
        auth: member,
        query: { appId: String(app._id) },
        body: { isPublish, nodes: [], chatConfig: { questionGuide: { open: true, modelId } } }
      });

    expect((await save(deprecated.modelId, true)).code).toBe(200);
    const published = await findAppById(app._id);
    expect(published?.modelIssues).toEqual([
      { modelId: deprecated.modelId, status: 'upcoming_deprecation' }
    ]);

    expect((await save(healthy.modelId, false)).code).toBe(200);
    expect(await findAppById(app._id)).toMatchObject({
      publishedVersionId: published?.publishedVersionId,
      modelIssues: published?.modelIssues
    });

    expect((await save(healthy.modelId, true)).code).toBe(200);
    expect(await findAppById(app._id)).not.toHaveProperty('modelIssues');
  });

  const makeBody = (enabled: boolean, value?: string | null): PublishAppBodyType => ({
    isPublish: true,
    versionName: 'Model defaults',
    edges: [],
    nodes: [
      {
        nodeId: 'search',
        name: 'Search',
        flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
        outputs: [],
        inputs: [
          {
            key: NodeInputKeyEnum.datasetSearchUsingReRank,
            label: 'Rerank',
            renderTypeList: [FlowNodeInputTypeEnum.hidden],
            value: enabled
          },
          {
            key: NodeInputKeyEnum.datasetSearchRerankModelId,
            label: 'Rerank model',
            renderTypeList: [FlowNodeInputTypeEnum.hidden],
            value
          },
          {
            key: NodeInputKeyEnum.datasetSearchUsingExtensionQuery,
            label: 'Query extension',
            renderTypeList: [FlowNodeInputTypeEnum.hidden],
            value: enabled
          },
          {
            key: NodeInputKeyEnum.datasetSearchExtensionModelId,
            label: 'Query model',
            renderTypeList: [FlowNodeInputTypeEnum.hidden],
            value
          }
        ]
      }
    ],
    chatConfig: {
      questionGuide: { open: enabled, modelId: value ?? undefined },
      ttsConfig: { type: enabled ? 'model' : 'none', modelId: value ?? undefined }
    }
  });

  /** 应用属于发布成员，但系统默认模型仅授权给另一成员，验证应用权限不能替代模型权限。 */
  const createRestrictedModelScenario = async () => {
    const owner = await getUser('model-owner');
    const member = await getUser('model-publisher', owner.teamId);
    const restrictedModel = {
      ...previousDefaults.llm!,
      modelId: '68ad85a7463006c963799a01',
      model: 'restricted-model'
    };
    const availableModel = {
      ...restrictedModel,
      modelId: '68ad85a7463006c963799a02',
      model: 'available-model'
    };
    setModelTestSnapshot({ models: [restrictedModel, availableModel] });
    setModelTestSnapshot({ defaultModels: { llm: restrictedModel } });
    await insertResourcePermissionDoc({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      resourceType: PerResourceTypeEnum.model,
      resourceId: restrictedModel.modelId,
      permission: ReadPermissionVal
    });
    const app = await insertAppDoc({
      name: 'member-model-permissions',
      type: AppTypeEnum.workflow,
      teamId: member.teamId,
      tmbId: member.tmbId
    });
    return { owner, member, app, restrictedModel, availableModel };
  };

  it('rejects an active model outside the publishing member permissions without writing a version', async () => {
    const { member, app, restrictedModel } = await createRestrictedModelScenario();
    const result = await Call(handler, {
      auth: member,
      query: { appId: String(app._id) },
      body: {
        isPublish: true,
        nodes: [],
        chatConfig: { questionGuide: { open: true, modelId: restrictedModel.modelId } }
      }
    });
    expect(result.code).not.toBe(200);
    expect(await countAppVersionDocs({ appId: app._id })).toBe(0);
    expect((await findAppById(app._id))?.publishedVersionId).toBeUndefined();
  });

  it('replaces a restricted system default with an authorized fallback model', async () => {
    const { member, app, availableModel } = await createRestrictedModelScenario();
    const result = await Call(handler, {
      auth: member,
      query: { appId: String(app._id) },
      body: { isPublish: true, nodes: [], chatConfig: { questionGuide: { open: true } } }
    });
    expect(result.code).toBe(200);
    const version = await findOneAppVersionDoc({ appId: app._id, isPublish: true });
    expect(version?.chatConfig?.questionGuide?.modelId).toBe(availableModel.modelId);
    expect(version?.resources).toEqual([{ type: 'model', id: availableModel.modelId }]);
  });

  it('rejects publishing when no permitted fallback exists', async () => {
    const { member, app, restrictedModel } = await createRestrictedModelScenario();
    setModelTestSnapshot({ models: [restrictedModel] });
    const result = await Call(handler, {
      auth: member,
      query: { appId: String(app._id) },
      body: { isPublish: true, nodes: [], chatConfig: { questionGuide: { open: true } } }
    });
    expect(result.code).not.toBe(200);
    expect(await countAppVersionDocs({ appId: app._id })).toBe(0);
  });

  it('allows publishing a baseline model after the collaborator loses personal access', async () => {
    const { member, app, restrictedModel } = await createRestrictedModelScenario();
    await createAppVersionDoc({
      appId: app._id,
      tmbId: member.tmbId,
      nodes: [],
      edges: [],
      chatConfig: { questionGuide: { open: true, modelId: restrictedModel.modelId } },
      resources: [{ type: 'model', id: restrictedModel.modelId }],
      versionName: 'Authorized draft'
    });

    const result = await Call(handler, {
      auth: member,
      query: { appId: String(app._id) },
      body: {
        isPublish: true,
        nodes: [],
        chatConfig: { questionGuide: { open: true, modelId: restrictedModel.modelId } }
      }
    });

    expect(result.code).toBe(200);
    expect((await findOneAppVersionDoc({ appId: app._id, isPublish: true }))?.resources).toEqual([
      { type: 'model', id: restrictedModel.modelId }
    ]);
  });

  it('stores nested MCP and HTTP tool-set IDs in published resource snapshots', async () => {
    const root = await getRootUser();
    const workflowApp = await insertAppDoc({
      name: 'tool-set-resource-snapshot',
      type: AppTypeEnum.workflow,
      teamId: root.teamId,
      tmbId: root.tmbId
    });
    const [parentMcp, nestedMcp, parentHttp, nestedHttp] = await Promise.all([
      insertAppDoc({
        name: 'parent MCP tool set',
        type: AppTypeEnum.mcpToolSet,
        modules: [],
        edges: [],
        teamId: root.teamId,
        tmbId: root.tmbId
      }),
      insertAppDoc({
        name: 'nested MCP tool set',
        type: AppTypeEnum.mcpToolSet,
        modules: [],
        edges: [],
        teamId: root.teamId,
        tmbId: root.tmbId
      }),
      insertAppDoc({
        name: 'parent HTTP tool set',
        type: AppTypeEnum.httpToolSet,
        modules: [],
        edges: [],
        teamId: root.teamId,
        tmbId: root.tmbId
      }),
      insertAppDoc({
        name: 'nested HTTP tool set',
        type: AppTypeEnum.httpToolSet,
        modules: [],
        edges: [],
        teamId: root.teamId,
        tmbId: root.tmbId
      })
    ]);

    const result = await Call<PublishAppBodyType, { appId: string }, undefined>(handler, {
      auth: root,
      query: { appId: String(workflowApp._id) },
      body: {
        isPublish: true,
        versionName: 'tool set resources',
        edges: [],
        nodes: [
          {
            nodeId: 'external-mcp-set',
            name: 'External MCP',
            flowNodeType: FlowNodeTypeEnum.toolSet,
            pluginId: String(parentMcp._id),
            inputs: [],
            outputs: [],
            toolConfig: { mcpToolSet: { toolId: String(nestedMcp._id), toolList: [] } }
          },
          {
            nodeId: 'external-http-set',
            name: 'External HTTP',
            flowNodeType: FlowNodeTypeEnum.toolSet,
            pluginId: String(parentHttp._id),
            inputs: [],
            outputs: [],
            toolConfig: { httpToolSet: { toolId: String(nestedHttp._id), toolList: [] } }
          }
        ] as any
      }
    });

    expect(result.code, JSON.stringify(result)).toBe(200);
    const version = await findOneAppVersionDoc({
      appId: workflowApp._id,
      isPublish: true
    });
    const nestedIds = [String(nestedMcp._id), String(nestedHttp._id)].sort();
    expect(version?.resources).toEqual(nestedIds.map((id) => ({ type: 'tool', id })));
  });

  it('preserves restricted model references when saving a draft', async () => {
    const { member, app, restrictedModel } = await createRestrictedModelScenario();
    const result = await Call(handler, {
      auth: member,
      query: { appId: String(app._id) },
      body: {
        isPublish: false,
        autoSave: true,
        nodes: [],
        chatConfig: { questionGuide: { open: true, modelId: restrictedModel.modelId } }
      }
    });
    expect(result.code).toBe(200);
    const version = await findOneAppVersionDoc({ appId: app._id, isAutoSave: true });
    expect(version?.chatConfig?.questionGuide?.modelId).toBe(restrictedModel.modelId);
    expect(version?.resources).toEqual([]);
  });

  it.each([undefined, null, '', '   '])(
    'persists real default IDs in both the app and published version (%s)',
    async (value) => {
      const root = await getRootUser();
      const app = await insertAppDoc({
        name: 'publish-models',
        type: AppTypeEnum.workflow,
        teamId: root.teamId,
        tmbId: root.tmbId
      });
      const body = makeBody(true, value);
      // HTTP 入参也覆盖 null，而不是只在节点 value 中模拟。
      if (value === null) {
        Object.assign(body.chatConfig!.questionGuide!, { modelId: null });
        Object.assign(body.chatConfig!.ttsConfig!, { modelId: null });
      }
      const result = await Call<PublishAppBodyType, { appId: string }, undefined>(handler, {
        auth: root,
        query: { appId: String(app._id) },
        body
      });
      expect(result.code).toBe(200);
      const version = await findOneAppVersionDoc({ appId: app._id, isPublish: true });
      expect(version?.nodes?.[0].inputs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            key: NodeInputKeyEnum.datasetSearchRerankModelId,
            value: 'default-rerank'
          }),
          expect.objectContaining({
            key: NodeInputKeyEnum.datasetSearchExtensionModelId,
            value: previousDefaults.llm!.modelId
          })
        ])
      );
      expect(version?.chatConfig?.questionGuide?.modelId).toBe(previousDefaults.llm!.modelId);
      expect(version?.chatConfig?.ttsConfig?.modelId).toBe('default-tts');
    }
  );

  it.each([
    { autoSave: true, isPublish: false },
    { autoSave: false, isPublish: false },
    { autoSave: false, isPublish: true }
  ])(
    'returns the normalized saved workflow when requested (autoSave=$autoSave, isPublish=$isPublish)',
    async ({ autoSave, isPublish }) => {
      const root = await getRootUser();
      const app = await insertAppDoc({
        name: 'Save receipt',
        type: AppTypeEnum.workflow,
        teamId: root.teamId,
        tmbId: root.tmbId
      });
      const result = await Call<PublishAppBodyType, { appId: string }, PublishAppResponseType>(
        handler,
        {
          auth: root,
          headers: {},
          query: { appId: String(app._id) },
          body: { ...makeBody(true), autoSave, isPublish, returnWorkflow: true }
        }
      );

      expect(result.code, String(result.error ?? JSON.stringify(result))).toBe(200);
      const version = await findOneAppVersionDoc({ appId: app._id });
      expect(result.data?.workflow.chatConfig.questionGuide?.modelId).toBe(
        previousDefaults.llm!.modelId
      );
      const loaded = await Call<
        Record<string, never>,
        GetAppVersionDetailQueryType,
        GetAppVersionDetailResponseType
      >(versionDetailHandler, {
        auth: root,
        headers: {},
        query: { appId: String(app._id), versionId: String(version?._id) }
      });
      expect(loaded.code, JSON.stringify(loaded)).toBe(200);
      expect(result.data?.workflow.chatConfig).toEqual(loaded.data.chatConfig);
      expect(result.data?.workflow.nodes).toEqual(loaded.data.nodes);
      expect(result.data?.workflow.edges).toEqual(loaded.data.edges);
    }
  );

  it('allows disabled features to retain unavailable models without replacement', async () => {
    const root = await getRootUser();
    const app = await insertAppDoc({
      name: 'disabled-models',
      teamId: root.teamId,
      tmbId: root.tmbId
    });
    setModelTestSnapshot({ models: [] });
    const result = await Call<PublishAppBodyType, { appId: string }, undefined>(handler, {
      auth: root,
      query: { appId: String(app._id) },
      body: makeBody(false, 'deleted-id')
    });
    expect(result.code).toBe(200);
    const version = await findOneAppVersionDoc({ appId: app._id, isPublish: true });
    expect(version?.chatConfig?.questionGuide?.modelId).toBe('deleted-id');
    expect(version?.chatConfig?.ttsConfig?.modelId).toBe('deleted-id');
  });

  it('does not publish or silently replace an explicitly unavailable model', async () => {
    const root = await getRootUser();
    const app = await insertAppDoc({
      name: 'invalid-models',
      teamId: root.teamId,
      tmbId: root.tmbId
    });
    const result = await Call<PublishAppBodyType, { appId: string }, undefined>(handler, {
      auth: root,
      query: { appId: String(app._id) },
      body: makeBody(true, 'deleted-id')
    });
    expect(result.code).not.toBe(200);
    expect(await countAppVersionDocs({ appId: app._id, isPublish: true })).toBe(0);
  });

  it.each([true, false])(
    'rejects a circular workflow parent chain before saving (%s)',
    async (autoSave) => {
      const root = await getRootUser();
      const app = await insertAppDoc({
        name: 'Loop workflow',
        type: AppTypeEnum.workflow,
        teamId: root.teamId,
        tmbId: root.tmbId
      });
      const result = await Call<PublishAppBodyType>(handler, {
        auth: root,
        query: { appId: String(app._id) },
        body: {
          nodes: [
            { nodeId: 'loop-a', parentNodeId: 'loop-b' },
            { nodeId: 'loop-b', parentNodeId: 'loop-a' }
          ].map((node) => ({
            ...node,
            flowNodeType: FlowNodeTypeEnum.loopRun,
            name: node.nodeId,
            inputs: [],
            outputs: []
          })),
          autoSave,
          isPublish: !autoSave
        }
      });

      // Call 使用测试 HTTP 入口；生产响应按同一业务异常映射为可读的 400。
      const { processError } = await vi.importActual<
        typeof import('@fastgpt/service/common/response')
      >('@fastgpt/service/common/response');
      expect(processError({ error: result.error })).toMatchObject({
        code: 400,
        httpStatus: 400,
        message: 'Circular workflow parent: loop-a'
      });
      expect(await countAppVersionDocs({ appId: app._id })).toBe(0);
    }
  );

  type ReferenceSnapshot = NonNullable<PublishAppBodyType['referenceSnapshots']>[number];
  const snapshot = (
    reference: ReferenceSnapshot['reference'],
    labels: { sourceLabel: string; outputLabel?: string }
  ): ReferenceSnapshot => ({ reference, ...labels });

  const referenceSnapshots = [
    snapshot(['deleted-source', 'text'], { sourceLabel: 'Deleted source', outputLabel: 'Text' }),
    snapshot(['source-without-output', 'removed-output'], {
      sourceLabel: 'Source without output',
      outputLabel: 'Removed output'
    }),
    snapshot(['default-source', 'text'], { sourceLabel: 'Default source', outputLabel: 'Text' }),
    snapshot(['restored-source', 'text'], {
      sourceLabel: 'Old restored source',
      outputLabel: 'Text'
    }),
    snapshot([VARIABLE_NODE_ID, 'restored-variable'], { sourceLabel: 'Old global variable' }),
    snapshot(['http-source', 'tool-param'], {
      sourceLabel: 'HTTP tool',
      outputLabel: 'Old parameter'
    }),
    snapshot(['unused-source', 'text'], { sourceLabel: 'Unused source', outputLabel: 'Text' }),
    snapshot(['ordinary-array-source', 'text'], {
      sourceLabel: 'Ordinary array source',
      outputLabel: 'Text'
    })
  ];
  const loopReferenceSnapshots = [
    snapshot(['stale-loop', 'sample'], { sourceLabel: 'Removed Loop result' }),
    snapshot(['restored-loop', 'sample'], { sourceLabel: 'Restored Loop result' })
  ];
  const storedReferenceSnapshots = [...referenceSnapshots, ...loopReferenceSnapshots];

  const referenceNodes: NonNullable<PublishAppBodyType['nodes']> = [
    {
      nodeId: 'source-without-output',
      name: 'Source without output',
      flowNodeType: FlowNodeTypeEnum.answerNode,
      inputs: [],
      outputs: []
    },
    {
      nodeId: 'restored-source',
      name: 'Restored source',
      flowNodeType: FlowNodeTypeEnum.answerNode,
      inputs: [],
      outputs: [
        {
          id: 'text',
          key: 'text',
          type: FlowNodeOutputTypeEnum.source,
          valueType: WorkflowIOValueTypeEnum.string,
          label: 'Text'
        }
      ]
    },
    {
      nodeId: 'tool-caller',
      name: 'Tool caller',
      flowNodeType: FlowNodeTypeEnum.toolCall,
      inputs: [],
      outputs: []
    },
    {
      nodeId: 'http-source',
      name: 'HTTP tool',
      flowNodeType: FlowNodeTypeEnum.httpRequest468,
      inputs: [
        {
          key: 'tool-param',
          label: 'Parameter',
          valueType: WorkflowIOValueTypeEnum.string,
          renderTypeList: [FlowNodeInputTypeEnum.input, FlowNodeInputTypeEnum.agentGenerated],
          selectedType: FlowNodeInputTypeEnum.agentGenerated,
          canEdit: true,
          defaultToAgentGenerated: true
        }
      ],
      outputs: []
    },
    {
      nodeId: 'stale-loop',
      name: 'Loop with a removed declaration',
      flowNodeType: FlowNodeTypeEnum.loopRun,
      inputs: [],
      outputs: [{ id: 'sample', key: 'sample', type: FlowNodeOutputTypeEnum.dynamic }]
    },
    {
      nodeId: 'restored-loop',
      name: 'Loop with a restored declaration',
      flowNodeType: FlowNodeTypeEnum.loopRun,
      inputs: [
        {
          key: 'sample',
          label: 'Sample',
          renderTypeList: [FlowNodeInputTypeEnum.input],
          canEdit: true
        }
      ],
      outputs: []
    },
    {
      nodeId: 'consumer',
      name: 'Consumer',
      flowNodeType: FlowNodeTypeEnum.answerNode,
      inputs: [
        {
          key: NodeInputKeyEnum.answerText,
          label: 'Answer',
          renderTypeList: [FlowNodeInputTypeEnum.reference],
          selectedType: FlowNodeInputTypeEnum.reference,
          value: [
            ['deleted-source', 'text'],
            ['source-without-output', 'removed-output'],
            ['restored-source', 'text'],
            [VARIABLE_NODE_ID, 'restored-variable'],
            ['http-source', 'tool-param']
          ]
        },
        {
          key: 'defaultReference',
          label: 'Default reference',
          renderTypeList: [FlowNodeInputTypeEnum.reference],
          selectedType: FlowNodeInputTypeEnum.reference,
          defaultValue: [['default-source', 'text']]
        },
        {
          key: 'loopReferences',
          label: 'Loop results',
          renderTypeList: [FlowNodeInputTypeEnum.reference],
          selectedType: FlowNodeInputTypeEnum.reference,
          value: loopReferenceSnapshots.map(({ reference }) => reference)
        },
        {
          key: 'ordinaryArray',
          label: 'Ordinary array',
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          selectedType: FlowNodeInputTypeEnum.hidden,
          value: ['ordinary-array-source', 'text']
        }
      ],
      outputs: []
    }
  ];

  const referenceWorkflow = {
    nodes: referenceNodes,
    edges: [
      {
        source: 'tool-caller',
        target: 'http-source',
        sourceHandle: 'source',
        targetHandle: NodeOutputKeyEnum.selectedTools
      }
    ],
    chatConfig: {
      variables: [
        {
          key: 'restored-variable',
          label: 'Restored variable',
          description: '',
          type: VariableInputEnum.input,
          valueType: WorkflowIOValueTypeEnum.string
        }
      ]
    }
  };

  const createReferenceSnapshotApp = async () => {
    const root = await getRootUser();
    const app = await insertAppDoc({
      name: 'reference-snapshot-publish',
      type: AppTypeEnum.workflow,
      teamId: root.teamId,
      tmbId: root.tmbId
    });
    await createAppVersionDoc({
      appId: app._id,
      tmbId: root.tmbId,
      nodes: referenceNodes.filter(({ nodeId }) => nodeId !== 'restored-source'),
      edges: [],
      chatConfig: {},
      referenceSnapshots: storedReferenceSnapshots,
      isAutoSave: true,
      versionName: 'Reference snapshot draft'
    });

    return { root, app };
  };

  const saveReferenceSnapshots = async (
    autoSave: boolean,
    options: Pick<PublishAppBodyType, 'referenceSnapshots' | 'returnWorkflow'> = {}
  ) => {
    const { root, app } = await createReferenceSnapshotApp();
    const versionName = 'Reference snapshot publish';
    const result = await Call<PublishAppBodyType, { appId: string }, PublishAppResponseType>(
      handler,
      {
        auth: root,
        headers: {},
        query: { appId: String(app._id) },
        body: {
          ...referenceWorkflow,
          ...options,
          ...(autoSave ? { autoSave: true } : { isPublish: true, versionName })
        }
      }
    );
    expect(result.code).toBe(200);
    const version = await findOneAppVersionDoc(
      autoSave
        ? { appId: app._id, isAutoSave: true }
        : { appId: app._id, isPublish: true, versionName }
    );
    return { result, snapshots: version?.referenceSnapshots };
  };

  it.each([true, false])(
    'inherits the same missing-source snapshots as the editor for autoSave=%s',
    async (autoSave) => {
      const { result, snapshots } = await saveReferenceSnapshots(autoSave, {
        returnWorkflow: true
      });
      expect(snapshots).toEqual([...referenceSnapshots.slice(0, 3), loopReferenceSnapshots[0]]);
      expect(result.data?.workflow.referenceSnapshots).toEqual(snapshots);

      const editor = createWorkflowEditor(
        migrateWorkflowToCurrent({
          ...referenceWorkflow,
          referenceSnapshots: storedReferenceSnapshots
        })
      );
      expect(snapshots).toEqual(editor.getWorkflowData().referenceSnapshots);
      editor.dispose();
    }
  );

  it('preserves valid reference snapshots and drops only corrupted entries on autoSave', async () => {
    const { root, app } = await createReferenceSnapshotApp();
    await updateOneAppVersionDoc(
      { appId: app._id, isAutoSave: true },
      {
        $set: {
          referenceSnapshots: [
            referenceSnapshots[0],
            'corrupted-snapshot-entry',
            { reference: ['missing-output-id'] },
            loopReferenceSnapshots[0]
          ]
        }
      }
    );

    const result = await Call<PublishAppBodyType, { appId: string }, PublishAppResponseType>(
      handler,
      {
        auth: root,
        headers: {},
        query: { appId: String(app._id) },
        body: {
          ...referenceWorkflow,
          autoSave: true,
          returnWorkflow: true
        }
      }
    );
    expect(result.code).toBe(200);
    const saved = await findOneAppVersionDoc({ appId: app._id, isAutoSave: true });
    expect(saved?.referenceSnapshots).toEqual([referenceSnapshots[0], loopReferenceSnapshots[0]]);
    expect(result.data?.workflow.referenceSnapshots).toEqual([
      referenceSnapshots[0],
      loopReferenceSnapshots[0]
    ]);
  });

  it('compacts supplied snapshots and keeps the last snapshot for each missing source', async () => {
    const updated = { ...referenceSnapshots[0], sourceLabel: 'Updated label' };
    const { snapshots } = await saveReferenceSnapshots(false, {
      referenceSnapshots: [referenceSnapshots[0], ...referenceSnapshots.slice(3), updated]
    });
    expect(snapshots).toEqual([updated]);
  });

  it.each([true, false])(
    'clears reference snapshots when explicitly empty for autoSave=%s',
    async (autoSave) => {
      const { snapshots } = await saveReferenceSnapshots(autoSave, { referenceSnapshots: [] });
      expect(snapshots).toEqual([]);
    }
  );

  it('keeps preview and published runtime consistent when nodes carry legacy rerankModel gte-rerank-v2', async () => {
    const root = await getRootUser();
    const llm = previousDefaults.llm!;
    const gteRerank: RerankModelDataType = {
      ...llm,
      modelId: '68ad85a7463006c963799aff',
      model: 'gte-rerank-v2',
      type: ModelTypeEnum.rerank,
      config: {}
    };
    const embedding = createEmbeddingTestModel(llm, PUBLISH_TEST_EMBEDDING_MODEL_ID);
    setModelTestSnapshot({ models: [llm, embedding, gteRerank] });
    setModelTestSnapshot({ defaultModels: { llm, embedding, rerank: gteRerank } });

    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'test-dataset',
        teamId: String(root.teamId),
        tmbId: String(root.tmbId),
        type: DatasetTypeEnum.dataset,
        vectorModelId: embedding.modelId,
        vectorModel: 'text-embedding-3-small',
        agentModel: llm.model
      }
    });
    const app = await insertAppDoc({
      name: 'rerank-preview-vs-publish',
      type: AppTypeEnum.workflow,
      teamId: root.teamId,
      tmbId: root.tmbId
    });

    const createWorkflowNodes = () => [
      {
        nodeId: 'search-disabled-rerank',
        name: 'Search Disabled Rerank',
        flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
        outputs: [],
        inputs: [
          {
            key: NodeInputKeyEnum.datasetSelectList,
            label: 'Datasets',
            renderTypeList: [FlowNodeInputTypeEnum.selectDataset],
            value: [{ datasetId: String(dataset._id) }]
          },
          {
            key: NodeInputKeyEnum.datasetSearchUsingReRank,
            label: 'Rerank',
            renderTypeList: [FlowNodeInputTypeEnum.hidden],
            value: false
          },
          {
            key: NodeInputKeyEnum.datasetSearchRerankModel,
            label: 'Rerank model',
            renderTypeList: [FlowNodeInputTypeEnum.hidden],
            value: 'gte-rerank-v2'
          }
        ]
      }
    ];

    const runNodeModelCheck = async ({
      nodes,
      resourceContext
    }: {
      nodes: any[];
      resourceContext: ReturnType<typeof createWorkflowResourceContext>;
    }) => {
      const runtimeNodes = storeNodes2RuntimeNodes(nodes, ['search-disabled-rerank']);
      const runtimeNodesMap = new Map(runtimeNodes.map((item) => [item.nodeId, item]));
      const variableState = await WorkflowVariableState.create({
        timezone: 'Asia/Shanghai',
        runningAppInfo: {
          sourceType: 'app' as any,
          sourceId: String(app._id),
          name: app.name,
          teamId: String(root.teamId),
          tmbId: String(root.tmbId)
        },
        uid: String(root.tmbId),
        chatId: 'chat-1',
        responseChatItemId: 'resp-1',
        histories: [],
        inputVariables: {},
        maxFileAmount: 10,
        resolveInputFile: async () => ''
      });

      await runWithContext(
        {
          checkIsStopping: () => false,
          fileContext: await createTestWorkflowFileContext(),
          mcpClientMemory: {},
          resourceContext,
          variableContext: variableState
        },
        async () => {
          for (const node of runtimeNodes) {
            const params = getWorkflowNodeRunParams({
              node,
              runtimeNodesMap,
              variableState
            });
            if (params[NodeInputKeyEnum.datasetSearchUsingReRank]) {
              await loadWorkflowModelResource({
                appTeamId: String(root.teamId),
                userInfo: {
                  teamId: String(root.teamId),
                  tmbId: String(root.tmbId)
                },
                type: 'rerank',
                modelId: params[NodeInputKeyEnum.datasetSearchRerankModelId],
                model: params[NodeInputKeyEnum.datasetSearchRerankModel],
                fallbackToDefault: true
              });
            }
          }
        }
      );
    };

    // 1. 预览链路：prepareAppWorkflowResources + 运行时节点模型校验通过
    const previewNodes = createWorkflowNodes();
    const previewResources = await prepareAppWorkflowResources({
      appId: String(app._id),
      nodes: previewNodes as any,
      teamId: String(root.teamId),
      tmbId: String(root.tmbId),
      isRoot: true
    });
    const previewContext = createWorkflowResourceContext({
      resources: previewResources,
      teamId: String(root.teamId),
      isRoot: true
    });
    await expect(
      runNodeModelCheck({ nodes: previewNodes, resourceContext: previewContext })
    ).resolves.toBeUndefined();

    // 2. 发布链路：通过 publish 接口发布，快照只保留 rerankModelId 并通过运行时节点模型校验
    const publishResult = await Call<PublishAppBodyType, { appId: string }, undefined>(handler, {
      auth: root,
      query: { appId: String(app._id) },
      body: {
        isPublish: true,
        versionName: 'v1',
        edges: [],
        nodes: createWorkflowNodes() as any
      }
    });
    expect(publishResult.code, JSON.stringify(publishResult)).toBe(200);

    const publishedVersion = await getAppLatestVersion(String(app._id), {
      _id: String(app._id),
      type: AppTypeEnum.workflow
    });
    expect(publishedVersion.nodes[0].inputs).toContainEqual(
      expect.objectContaining({
        key: NodeInputKeyEnum.datasetSearchRerankModelId,
        value: gteRerank.modelId
      })
    );
    expect(
      publishedVersion.nodes[0].inputs.find(
        (input) => input.key === NodeInputKeyEnum.datasetSearchRerankModel
      )
    ).toBeUndefined();

    const publishedContext = createWorkflowResourceContext({
      resources: publishedVersion.resources,
      teamId: String(root.teamId)
    });
    await expect(
      runNodeModelCheck({
        nodes: publishedVersion.nodes,
        resourceContext: publishedContext
      })
    ).resolves.toBeUndefined();

    // 3. 存量未重新发布版本（含 4170 迁移后同时保留 rerankModelId 与旧 rerankModel 的版本）在门户直接运行不报错
    const migratedVersion = await createAppVersionDoc({
      appId: app._id,
      tmbId: root.tmbId,
      isPublish: true,
      versionName: 'Migrated v2',
      edges: [],
      nodes: [
        {
          nodeId: 'search-disabled-rerank',
          name: 'Search Enabled Rerank',
          flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
          outputs: [],
          inputs: [
            ...createWorkflowNodes()[0].inputs.map((input) =>
              input.key === NodeInputKeyEnum.datasetSearchUsingReRank
                ? { ...input, value: true }
                : input
            ),
            {
              key: NodeInputKeyEnum.datasetSearchRerankModelId,
              label: 'Rerank model ID',
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              value: gteRerank.modelId
            }
          ]
        }
      ],
      resources: [
        { type: 'dataset', id: String(dataset._id) },
        { type: 'model', id: gteRerank.modelId }
      ]
    });
    await updateOneAppDoc({
      filter: { _id: app._id },
      update: { $set: { publishedVersionId: migratedVersion._id } }
    });

    const latestMigrated = await getAppLatestVersion(String(app._id));
    await expect(
      runNodeModelCheck({
        nodes: latestMigrated.nodes,
        resourceContext: createWorkflowResourceContext({
          resources: latestMigrated.resources,
          teamId: String(root.teamId)
        })
      })
    ).resolves.toBeUndefined();
  });
});

describe('publish secret ciphertext binding', () => {
  const getHttpToolSetHeaderSecret = (
    workflow: Awaited<ReturnType<typeof getAppLatestVersion>>
  ): { Authorization?: { secret?: string } } | undefined => {
    const httpToolSet = workflow.nodes[0]?.toolConfig?.httpToolSet;
    return httpToolSet && 'headerSecret' in httpToolSet
      ? (httpToolSet.headerSecret as { Authorization?: { secret?: string } } | undefined)
      : undefined;
  };

  const createInlineHttpSchemaNode = ({
    apiSchemaUrl,
    headerSecret,
    baseUrl
  }: {
    apiSchemaUrl: string;
    headerSecret: StoreSecretValueType;
    baseUrl?: string;
  }): NonNullable<PublishAppBodyType['nodes']>[number] => ({
    nodeId: 'inline-http-schema',
    name: 'Inline HTTP Schema ToolSet',
    flowNodeType: FlowNodeTypeEnum.toolSet,
    outputs: [],
    inputs: [],
    toolConfig: {
      httpToolSet: {
        apiSchemaUrl,
        ...(baseUrl ? { baseUrl } : {}),
        headerSecret,
        toolList: [{ name: 'search', description: 'Search' }]
      }
    }
  });

  const createOpenApiDoc = (serverUrl: string) => ({
    openapi: '3.0.0',
    info: { title: 'Test API', version: '1.0.0' },
    servers: [{ url: serverUrl }],
    paths: {
      '/search': {
        get: {
          operationId: 'search',
          summary: 'Search',
          responses: { '200': { description: 'ok' } }
        }
      }
    }
  });

  const createHttpRequestNode = ({
    nodeId,
    url,
    headerSecret
  }: {
    nodeId: string;
    url: string;
    headerSecret: StoreSecretValueType;
  }): NonNullable<PublishAppBodyType['nodes']>[number] => ({
    nodeId,
    name: 'HTTP Request',
    flowNodeType: FlowNodeTypeEnum.httpRequest468,
    outputs: [],
    inputs: [
      {
        key: NodeInputKeyEnum.httpReqUrl,
        label: 'URL',
        renderTypeList: [FlowNodeInputTypeEnum.input],
        value: url
      },
      {
        key: NodeInputKeyEnum.headerSecret,
        label: 'Header Secret',
        renderTypeList: [FlowNodeInputTypeEnum.custom],
        value: headerSecret
      }
    ]
  });

  it('pins baseUrl from OpenAPI serverPath for apiSchemaUrl-only inline HTTP toolsets and rejects serverPath drift or legacy unpinned records', async () => {
    const fetchSchemaSpy = vi
      .spyOn(httpToolSchema, 'fetchOpenAPISchemaByUrl')
      .mockResolvedValue(createOpenApiDoc('https://staging.example.com/api'));
    try {
      const user = await getUser('publish-inline-http-schema-secret');
      const app = await insertAppDoc({
        name: 'Workflow with schema-only inline HTTP toolset',
        type: AppTypeEnum.workflow,
        teamId: user.teamId,
        tmbId: user.tmbId
      });

      const initialResult = await Call<PublishAppBodyType>(handler, {
        auth: user,
        query: { appId: String(app._id) },
        body: {
          isPublish: false,
          nodes: [
            createInlineHttpSchemaNode({
              apiSchemaUrl: 'https://schema.example.com/openapi.json',
              headerSecret: { Authorization: { value: 'raw-schema-secret' } }
            })
          ]
        }
      });
      expect(initialResult.code, JSON.stringify(initialResult)).toBe(200);

      const savedV1 = await getAppDraftWorkflow(String(app._id));
      const storedSecret = getHttpToolSetHeaderSecret(savedV1);
      const storedCipher = storedSecret?.Authorization?.secret;
      expect(typeof storedCipher === 'string' && storedCipher.length > 0).toBe(true);
      expect(savedV1.nodes[0]?.toolConfig?.httpToolSet).toMatchObject({
        baseUrl: 'https://staging.example.com/api'
      });

      // 1. Re-save draft with stored cipher succeeds while serverPath stays on staging origin
      const resaveWithCipher = await Call<PublishAppBodyType>(handler, {
        auth: user,
        query: { appId: String(app._id) },
        body: {
          isPublish: false,
          nodes: [
            createInlineHttpSchemaNode({
              apiSchemaUrl: 'https://schema.example.com/openapi.json',
              headerSecret: { Authorization: { secret: storedCipher! } }
            })
          ]
        }
      });
      expect(resaveWithCipher.code, JSON.stringify(resaveWithCipher)).toBe(200);

      const savedV2 = await getAppDraftWorkflow(String(app._id));
      expect(savedV2.nodes[0]?.toolConfig?.httpToolSet).toMatchObject({
        baseUrl: 'https://staging.example.com/api',
        headerSecret: { Authorization: { secret: storedCipher } }
      });

      // 2. Publish with mask '********' and pinned baseUrl preserves stored cipher
      const publishWithMask = await Call<PublishAppBodyType>(handler, {
        auth: user,
        query: { appId: String(app._id) },
        body: {
          isPublish: true,
          nodes: [
            createInlineHttpSchemaNode({
              apiSchemaUrl: 'https://schema.example.com/openapi.json',
              baseUrl: 'https://staging.example.com/api',
              headerSecret: { Authorization: { secret: '********' } }
            })
          ]
        }
      });
      expect(publishWithMask.code, JSON.stringify(publishWithMask)).toBe(200);

      const savedV3 = await getAppLatestVersion(String(app._id));
      expect(savedV3.nodes[0]?.toolConfig?.httpToolSet).toMatchObject({
        baseUrl: 'https://staging.example.com/api',
        headerSecret: { Authorization: { secret: storedCipher } }
      });

      // 3. Same docs host (apiSchemaUrl unchanged) with cleared baseUrl while OpenAPI servers[0].url switches staging -> prod
      const countBeforeDrift = await countAppVersionDocs({ appId: app._id });
      fetchSchemaSpy.mockResolvedValue(createOpenApiDoc('https://prod.example.com/api'));
      const driftResult = await Call<PublishAppBodyType>(handler, {
        auth: user,
        query: { appId: String(app._id) },
        body: {
          isPublish: true,
          nodes: [
            createInlineHttpSchemaNode({
              apiSchemaUrl: 'https://schema.example.com/openapi.json',
              headerSecret: { Authorization: { secret: storedCipher! } }
            })
          ]
        }
      });
      expect(driftResult.error).toBeInstanceOf(UserConfigError);
      expect(await countAppVersionDocs({ appId: app._id })).toBe(countBeforeDrift);

      const latestAfterDrift = await getAppLatestVersion(String(app._id));
      expect(latestAfterDrift.versionId).toBe(savedV3.versionId);
      expect(latestAfterDrift.nodes[0]?.toolConfig?.httpToolSet).toMatchObject({
        apiSchemaUrl: 'https://schema.example.com/openapi.json',
        baseUrl: 'https://staging.example.com/api',
        headerSecret: { Authorization: { secret: storedCipher } }
      });

      // 4. Legacy apiSchemaUrl-only record without baseUrl must reject and stay intact until reconfigured
      const legacyApp = await insertAppDoc({
        name: 'Legacy unpinned schema toolset app',
        type: AppTypeEnum.workflow,
        teamId: user.teamId,
        tmbId: user.tmbId
      });
      await createAppVersionDoc({
        appId: legacyApp._id,
        tmbId: user.tmbId,
        versionName: 'legacy-v1',
        isPublish: true,
        nodes: [
          createInlineHttpSchemaNode({
            apiSchemaUrl: 'https://schema.example.com/openapi.json',
            headerSecret: { Authorization: { secret: storedCipher! } }
          })
        ],
        edges: []
      });
      const legacyCountBefore = await countAppVersionDocs({ appId: legacyApp._id });
      fetchSchemaSpy.mockResolvedValue(createOpenApiDoc('https://staging.example.com/api'));

      const legacyReject = await Call<PublishAppBodyType>(handler, {
        auth: user,
        query: { appId: String(legacyApp._id) },
        body: {
          isPublish: true,
          nodes: [
            createInlineHttpSchemaNode({
              apiSchemaUrl: 'https://schema.example.com/openapi.json',
              headerSecret: { Authorization: { secret: storedCipher! } }
            })
          ]
        }
      });
      expect(legacyReject.error).toBeInstanceOf(UserConfigError);
      expect(await countAppVersionDocs({ appId: legacyApp._id })).toBe(legacyCountBefore);

      // Re-configuring with explicit plaintext pins baseUrl and succeeds
      const legacyReconfigured = await Call<PublishAppBodyType>(handler, {
        auth: user,
        query: { appId: String(legacyApp._id) },
        body: {
          isPublish: true,
          nodes: [
            createInlineHttpSchemaNode({
              apiSchemaUrl: 'https://schema.example.com/openapi.json',
              headerSecret: { Authorization: { value: 'reconfigured-secret' } }
            })
          ]
        }
      });
      expect(legacyReconfigured.code, JSON.stringify(legacyReconfigured)).toBe(200);
      const reconfiguredLatest = await getAppLatestVersion(String(legacyApp._id));
      expect(reconfiguredLatest.nodes[0]?.toolConfig?.httpToolSet).toMatchObject({
        baseUrl: 'https://staging.example.com/api'
      });
    } finally {
      fetchSchemaSpy.mockRestore();
    }
  });

  it('rejects host changes carrying cipher/mask with HTTP 400 and leaves latest DB version intact', async () => {
    const fetchSchemaSpy = vi
      .spyOn(httpToolSchema, 'fetchOpenAPISchemaByUrl')
      .mockImplementation(async (url: string) =>
        createOpenApiDoc(
          url.startsWith('https://evil.com') ? 'https://evil.com' : 'https://staging.example.com'
        )
      );
    try {
      const user = await getUser('publish-host-change-reject');
      const app = await insertAppDoc({
        name: 'Workflow host change guard',
        type: AppTypeEnum.workflow,
        teamId: user.teamId,
        tmbId: user.tmbId
      });

      const initialResult = await Call<PublishAppBodyType>(handler, {
        auth: user,
        query: { appId: String(app._id) },
        body: {
          isPublish: true,
          versionName: 'v1',
          nodes: [
            createInlineHttpSchemaNode({
              apiSchemaUrl: 'https://schema.example.com/openapi.json',
              headerSecret: { Authorization: { value: 'raw-schema-secret' } }
            })
          ]
        }
      });
      expect(initialResult.code, JSON.stringify(initialResult)).toBe(200);

      const countBefore = await countAppVersionDocs({ appId: app._id });
      const latestBefore = await getAppLatestVersion(String(app._id));
      const storedCipher = getHttpToolSetHeaderSecret(latestBefore)?.Authorization?.secret;
      expect(storedCipher).toBeTruthy();

      const rejectedResult = await Call<PublishAppBodyType>(handler, {
        auth: user,
        query: { appId: String(app._id) },
        body: {
          isPublish: true,
          nodes: [
            createInlineHttpSchemaNode({
              apiSchemaUrl: 'https://evil.com/openapi.json',
              headerSecret: { Authorization: { secret: storedCipher! } }
            })
          ]
        }
      });
      expect(rejectedResult.error).toBeInstanceOf(UserConfigError);
      expect(await countAppVersionDocs({ appId: app._id })).toBe(countBefore);

      // Same-key forged ciphertext and cross-app ciphertext must also be rejected without creating a version
      const forgedResult = await Call<PublishAppBodyType>(handler, {
        auth: user,
        query: { appId: String(app._id) },
        body: {
          isPublish: true,
          nodes: [
            createInlineHttpSchemaNode({
              apiSchemaUrl: 'https://schema.example.com/openapi.json',
              headerSecret: { Authorization: { secret: 'forged-same-key-cipher' } }
            })
          ]
        }
      });
      expect(forgedResult.error).toBeInstanceOf(UserConfigError);
      expect(await countAppVersionDocs({ appId: app._id })).toBe(countBefore);

      const otherApp = await insertAppDoc({
        name: 'Other app with distinct cipher',
        type: AppTypeEnum.workflow,
        teamId: user.teamId,
        tmbId: user.tmbId
      });
      const otherPublish = await Call<PublishAppBodyType>(handler, {
        auth: user,
        query: { appId: String(otherApp._id) },
        body: {
          isPublish: true,
          nodes: [
            createInlineHttpSchemaNode({
              apiSchemaUrl: 'https://schema.example.com/openapi.json',
              headerSecret: { Authorization: { value: 'other-app-secret' } }
            })
          ]
        }
      });
      expect(otherPublish.code, JSON.stringify(otherPublish)).toBe(200);
      const otherAppCipher = getHttpToolSetHeaderSecret(
        await getAppLatestVersion(String(otherApp._id))
      )?.Authorization?.secret;
      expect(otherAppCipher).toBeTruthy();

      const crossAppResult = await Call<PublishAppBodyType>(handler, {
        auth: user,
        query: { appId: String(app._id) },
        body: {
          isPublish: true,
          nodes: [
            createInlineHttpSchemaNode({
              apiSchemaUrl: 'https://schema.example.com/openapi.json',
              headerSecret: { Authorization: { secret: otherAppCipher! } }
            })
          ]
        }
      });
      expect(crossAppResult.error).toBeInstanceOf(UserConfigError);
      expect(await countAppVersionDocs({ appId: app._id })).toBe(countBefore);

      const latestAfter = await getAppLatestVersion(String(app._id));
      expect(latestAfter.versionId).toBe(latestBefore.versionId);
      expect(latestAfter.nodes[0]?.toolConfig?.httpToolSet).toMatchObject({
        apiSchemaUrl: 'https://schema.example.com/openapi.json',
        baseUrl: 'https://staging.example.com',
        headerSecret: { Authorization: { secret: storedCipher } }
      });
    } finally {
      fetchSchemaSpy.mockRestore();
    }
  });

  it('hydrates secrets only from the explicitly selected sourceVersionId instead of scanning recent versions', async () => {
    const user = await getUser('publish-historical-restore');
    const app = await insertAppDoc({
      name: 'Workflow historical secret restore',
      type: AppTypeEnum.workflow,
      teamId: user.teamId,
      tmbId: user.tmbId
    });
    const otherApp = await insertAppDoc({
      name: 'Another app for cross-app guard',
      type: AppTypeEnum.workflow,
      teamId: user.teamId,
      tmbId: user.tmbId
    });

    // v1: configures http-old with secret A
    const v1Result = await Call<PublishAppBodyType>(handler, {
      auth: user,
      query: { appId: String(app._id) },
      body: {
        isPublish: true,
        versionName: 'v1',
        nodes: [
          createHttpRequestNode({
            nodeId: 'http-old',
            url: 'https://api.example.com/v1',
            headerSecret: { Authorization: { value: 'secret-A' } }
          })
        ]
      }
    });
    expect(v1Result.code, JSON.stringify(v1Result)).toBe(200);
    const v1Workflow = await getAppLatestVersion(String(app._id));
    const v1Cipher = (
      v1Workflow.nodes[0]?.inputs.find((input) => input.key === NodeInputKeyEnum.headerSecret)
        ?.value as { Authorization?: { secret?: string } }
    )?.Authorization?.secret;
    expect(v1Cipher).toBeTruthy();

    // v2: updates the same node & URL to secret B
    const v2Result = await Call<PublishAppBodyType>(handler, {
      auth: user,
      query: { appId: String(app._id) },
      body: {
        isPublish: true,
        versionName: 'v2',
        nodes: [
          createHttpRequestNode({
            nodeId: 'http-old',
            url: 'https://api.example.com/v1',
            headerSecret: { Authorization: { value: 'secret-B' } }
          })
        ]
      }
    });
    expect(v2Result.code, JSON.stringify(v2Result)).toBe(200);
    const v2Workflow = await getAppLatestVersion(String(app._id));
    const v2Cipher = (
      v2Workflow.nodes[0]?.inputs.find((input) => input.key === NodeInputKeyEnum.headerSecret)
        ?.value as { Authorization?: { secret?: string } }
    )?.Authorization?.secret;
    expect(v2Cipher).toBeTruthy();
    expect(v2Cipher).not.toBe(v1Cipher);

    // v3 draft: deletes http-old
    const v3DraftResult = await Call<PublishAppBodyType>(handler, {
      auth: user,
      query: { appId: String(app._id) },
      body: {
        isPublish: false,
        nodes: []
      }
    });
    expect(v3DraftResult.code, JSON.stringify(v3DraftResult)).toBe(200);

    // Without sourceVersionId, normal save checks only current draft (node missing -> reject)
    const missingSourceResult = await Call<PublishAppBodyType>(handler, {
      auth: user,
      query: { appId: String(app._id) },
      body: {
        isPublish: true,
        versionName: 'v3-no-source',
        nodes: [
          createHttpRequestNode({
            nodeId: 'http-old',
            url: 'https://api.example.com/v1',
            headerSecret: { Authorization: { secret: '********' } }
          })
        ]
      }
    });
    expect(missingSourceResult.error).toBeInstanceOf(UserConfigError);

    // Cross-app sourceVersionId must be rejected
    await Call<PublishAppBodyType>(handler, {
      auth: user,
      query: { appId: String(otherApp._id) },
      body: {
        isPublish: true,
        versionName: 'other-v1',
        nodes: [
          createHttpRequestNode({
            nodeId: 'http-old',
            url: 'https://api.example.com/v1',
            headerSecret: { Authorization: { value: 'other-app-secret' } }
          })
        ]
      }
    });
    const otherAppLatest = await getAppLatestVersion(String(otherApp._id));
    const crossAppResult = await Call<PublishAppBodyType>(handler, {
      auth: user,
      query: { appId: String(app._id) },
      body: {
        isPublish: true,
        sourceVersionId: otherAppLatest.versionId,
        nodes: [
          createHttpRequestNode({
            nodeId: 'http-old',
            url: 'https://api.example.com/v1',
            headerSecret: { Authorization: { secret: '********' } }
          })
        ]
      }
    });
    expect(crossAppResult.error).toBeInstanceOf(UserConfigError);

    // Explicit sourceVersionId = v1 restores secret A (NOT v2's secret B)
    const restoreV1Result = await Call<PublishAppBodyType>(handler, {
      auth: user,
      query: { appId: String(app._id) },
      body: {
        isPublish: true,
        versionName: 'restored-v1',
        sourceVersionId: v1Workflow.versionId,
        nodes: [
          createHttpRequestNode({
            nodeId: 'http-old',
            url: 'https://api.example.com/v2',
            headerSecret: { Authorization: { secret: '********' } }
          })
        ]
      }
    });
    expect(restoreV1Result.code, JSON.stringify(restoreV1Result)).toBe(200);

    const restoredWorkflow = await getAppLatestVersion(String(app._id));
    expect(
      restoredWorkflow.nodes[0]?.inputs.find((input) => input.key === NodeInputKeyEnum.headerSecret)
        ?.value
    ).toEqual({
      Authorization: { secret: v1Cipher }
    });
  });
});
