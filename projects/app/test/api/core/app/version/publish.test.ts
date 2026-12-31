import { createWorkflowEditor } from '@fastgpt/workflow-core/editor/runtime';
import { checkWorkflowBeforeRunOrPublish } from '@/web/core/workflow/check/check';
import { WorkflowDiagnosticCodeEnum } from '@fastgpt/global/core/workflow/diagnostic/constants';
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
import {
  NodeInputKeyEnum,
  NodeOutputKeyEnum,
  VARIABLE_NODE_ID,
  VariableInputEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeOutputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { migrateWorkflowToCurrent } from '@fastgpt/global/common/workflow/migration';
import { storeNodes2RuntimeNodes } from '@fastgpt/global/common/workflow/runtime';
import {
  getWorkflowEntryNodeIds,
  storeEdges2RuntimeEdges
} from '@fastgpt/global/core/workflow/runtime/utils';
import { USER_SELECT_DEFAULT_OPTIONS } from '@fastgpt/global/core/workflow/template/system/interactive/userSelect';
import { WorkflowStart } from '@fastgpt/global/core/workflow/template/system/workflowStart';
import { runGraph } from '@fastgpt/service/test/core/workflow/dispatch/testUtils/workflowGraph';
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
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import { AppVersionRepoToken } from '@fastgpt/dal/db/repos/appVersion/repo';
import * as dalTransaction from '@fastgpt/dal/db/transaction';
import { getCachedSystemModelHandle } from '@fastgpt/service/core/ai/model/catalog/cache';
import { findAppById, insertAppDoc, updateOneAppDoc } from '@test/utils/appFixture';
import { getAppLatestVersion } from '@fastgpt/service/core/app/version/controller';
import {
  countAppVersionDocs,
  createAppVersionDoc,
  findOneAppVersionDoc,
  updateOneAppVersionDoc
} from '@test/utils/appVersionFixture';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { ScheduledTaskRepoToken } from '@fastgpt/dal/db/repos/scheduledTask/repo';
import { getWorkflowNodeRunParams } from '@fastgpt/service/core/workflow/dispatch/utils/runtime';
import { WorkflowVariableState } from '@fastgpt/service/core/workflow/dispatch/context/variables';
import {
  createTestWorkflowFileContext,
  runWithTestWorkflowContext as runWithContext
} from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';
import { createWorkflowResourceContext } from '@fastgpt/service/core/workflow/dispatch/context/resource';
import {
  loadWorkflowDatasetResources,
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
import {
  answerGraph,
  modelInput,
  questionInput,
  startEdge,
  startNode
} from '#fastgpt/app/test/utils/workflowFixture';

describe('workflow publication boundary', () => {
  const setupDraft = async () => {
    const auth = await getRootUser();
    const app = await insertAppDoc({
      teamId: auth.teamId,
      tmbId: auth.tmbId,
      type: AppTypeEnum.workflow,
      name: 'Publication boundary'
    });
    const appId = String(app._id);
    const save = (body: PublishAppBodyType) =>
      Call<PublishAppBodyType, { appId: string }, PublishAppResponseType>(handler, {
        auth,
        query: { appId },
        body
      });
    return { app, appId, save };
  };

  const runPublished = async (appId: string) => {
    const workflow = await getAppLatestVersion(appId);
    return runGraph({
      nodes: storeNodes2RuntimeNodes(workflow.nodes, getWorkflowEntryNodeIds(workflow.nodes)),
      edges: storeEdges2RuntimeEdges(workflow.edges),
      overrides: { query: [{ text: { content: 'hello' } }], chatConfig: workflow.chatConfig }
    });
  };

  it('runs the same static output that resolved a text reference at publication', async () => {
    const { appId, save } = await setupDraft();
    const graph = answerGraph();
    graph.nodes[1].inputs[0].value = 'answer:{{$start.userChatInput$}}';
    expect((await save({ ...graph, isPublish: true })).code).toBe(200);
    const { result } = await runPublished(appId);
    expect(result.assistantResponses).toEqual([{ text: { content: '\nanswer:hello' } }]);
  });

  it('persists the same template options that the editor validated and suspends with a usable card', async () => {
    const { appId, save } = await setupDraft();
    const graph = {
      nodes: [
        startNode,
        { ...startNode, nodeId: 'select', flowNodeType: FlowNodeTypeEnum.userSelect }
      ],
      edges: [startEdge('select')]
    };
    const draft = await save({ ...graph, autoSave: true, returnWorkflow: true });
    expect(draft.data?.workflow?.nodes[1].inputs).toEqual([]);
    const live = (await save({ ...graph, isPublish: true })).data?.versionId;
    expect(live).toBeDefined();
    const emptyOptions = {
      key: NodeInputKeyEnum.userSelectOptions,
      label: 'Options',
      renderTypeList: [FlowNodeInputTypeEnum.custom],
      value: []
    };
    const invalid = await save({
      ...graph,
      nodes: [startNode, { ...graph.nodes[1], inputs: [emptyOptions] }],
      isPublish: true
    });
    expect(invalid.error).toMatchObject({ name: 'UserConfigError' });
    expect(String((await findAppById(appId))?.publishedVersionId)).toBe(live);
    const { result } = await runPublished(appId);
    expect(result.workflowSuspendResult?.pendingInterrupts).toMatchObject([
      {
        sourceNodeId: 'select',
        prompt: { params: { userSelectOptions: USER_SELECT_DEFAULT_OPTIONS } }
      }
    ]);
  });

  it.each(['inputs', 'outputs'] as const)(
    'rejects duplicate %s before template lookup can hide them',
    async (field) => {
      const { appId, save } = await setupDraft();
      const graph = answerGraph();
      const live = (await save({ ...graph, isPublish: true })).data?.versionId;
      expect(live).toBeDefined();
      const [start, reply] = graph.nodes;
      const nodes =
        field === 'inputs'
          ? [
              start,
              {
                ...reply,
                inputs: [...reply.inputs, { ...reply.inputs[0], value: '{{$gone.answer$}}' }]
              }
            ]
          : [
              {
                ...start,
                outputs: [...WorkflowStart.outputs, { ...WorkflowStart.outputs[0], id: 'another' }]
              },
              reply
            ];
      expect((await save({ ...graph, nodes, isPublish: true })).error).toMatchObject({
        name: 'UserConfigError'
      });
      expect(String((await findAppById(appId))?.publishedVersionId)).toBe(live);
    }
  );

  it.each([
    {
      title: 'circular parents',
      graph: {
        nodes: ['a', 'b'].map((nodeId) => ({
          ...startNode,
          flowNodeType: FlowNodeTypeEnum.loopRun,
          nodeId,
          parentNodeId: nodeId === 'a' ? 'b' : 'a'
        })),
        edges: []
      },
      message: 'Circular workflow parent: a'
    },
    {
      title: 'duplicate node IDs',
      graph: { nodes: [startNode, { ...startNode, name: 'Duplicate' }], edges: [] },
      message: 'Duplicate workflow node id: start'
    },
    {
      title: 'blank node IDs',
      graph: { nodes: [{ ...startNode, nodeId: ' ' }], edges: [] },
      message: 'Empty workflow node id'
    }
  ])(
    'keeps the previous autosave and live version after rejecting $title',
    async ({ graph, message }) => {
      const { save, appId } = await setupDraft();
      const live = (await save({ ...answerGraph(), isPublish: true })).data?.versionId;
      const draft = (await save({ ...answerGraph(), autoSave: true })).data?.versionId;
      expect(live).toBeDefined();
      expect(draft).toBeDefined();
      const previous = await findOneAppVersionDoc({ appId, _id: draft });
      expect(previous).not.toBeNull();
      const count = await countAppVersionDocs({ appId });
      const { processError } = await vi.importActual<
        typeof import('@fastgpt/service/common/response')
      >('@fastgpt/service/common/response');
      for (const flags of [{ autoSave: true }, { isPublish: false }, { isPublish: true }]) {
        const result = await save({ ...graph, ...flags });
        expect(result.error).toMatchObject({ message });
        expect(processError({ error: result.error })).toMatchObject({
          code: 400,
          httpStatus: 400,
          message: 'common:api_error.workflow_invalid_structure'
        });
      }
      expect(await countAppVersionDocs({ appId })).toBe(count);
      const kept = await findOneAppVersionDoc({ appId, isAutoSave: true });
      expect(String(kept?._id)).toBe(draft);
      expect(kept).toEqual(previous);
      expect(String((await findAppById(appId))?.publishedVersionId)).toBe(live);
    }
  );

  it('removes only dangling edges before storage and reopens the saved draft in the editor', async () => {
    const { save, appId } = await setupDraft();
    const graph = answerGraph();
    const edges = [
      ...graph.edges,
      startEdge('deleted'),
      { ...startEdge('answer'), source: 'deleted' }
    ];
    for (const flags of [
      { autoSave: false, isPublish: false },
      { autoSave: true, isPublish: false },
      { autoSave: true, isPublish: true }
    ]) {
      const result = await save({ ...graph, edges, ...flags, returnWorkflow: true });
      expect(result.code).toBe(200);
      expect(result.data?.workflow?.edges).toEqual(graph.edges);
      const saved = await findOneAppVersionDoc({ appId, _id: result.data?.versionId });
      expect(saved?.edges).toEqual(graph.edges);
      expect(saved?.isPublish).not.toBe(true);
      expect(Boolean(saved?.isAutoSave)).toBe(flags.autoSave);
      const editor = hydrateRuntime({
        input: result.data?.workflow,
        t: ((key: string) => key) as TFunction
      });
      try {
        const reopened = serializeRuntime(editor);
        expect(reopened.nodes.map((node) => node.nodeId)).toEqual(['start', 'answer']);
        expect(reopened.edges).toEqual(graph.edges);
      } finally {
        editor.dispose();
      }
    }
    const count = await countAppVersionDocs({ appId });
    expect((await save({ ...graph, edges, isPublish: true })).code).not.toBe(200);
    expect(await countAppVersionDocs({ appId })).toBe(count);
    expect((await findAppById(appId))?.publishedVersionId).toBeUndefined();
    expect((await save({ ...graph, isPublish: true })).code).toBe(200);
  });

  it('keeps nested text in a draft and rejects the same broken reference in the editor and publish API', async () => {
    const { save } = await setupDraft();
    const graph = answerGraph();
    const payload = {
      key: 'payload',
      label: 'Payload',
      renderTypeList: [FlowNodeInputTypeEnum.input],
      valueType: WorkflowIOValueTypeEnum.object,
      value: { messages: [{ content: 'prefix {{$deleted.text$}}' }] }
    };
    const nodes = [startNode, { ...graph.nodes[1], inputs: [...graph.nodes[1].inputs, payload] }];
    const result = await save({ ...graph, nodes, autoSave: true, returnWorkflow: true });
    expect(result.code).toBe(200);
    const editor = hydrateRuntime({
      input: result.data?.workflow,
      t: ((key: string) => key) as TFunction
    });
    try {
      const snapshot = editor.getWorkflowData();
      const check = checkWorkflowBeforeRunOrPublish({
        ...snapshot,
        nodes: snapshot.nodes.map((node) => ({
          id: node.nodeId,
          data: { ...node, id: node.nodeId },
          position: node.position ?? { x: 0, y: 0 }
        }))
      });
      expect(check.diagnostics).toContainEqual(
        expect.objectContaining({
          code: WorkflowDiagnosticCodeEnum.referenceOutputNotFound,
          nodeId: 'answer',
          inputKey: 'payload'
        })
      );
    } finally {
      editor.dispose();
    }
    expect((await save({ ...graph, nodes, isPublish: true })).error).toMatchObject({
      name: 'UserConfigError',
      message: 'common:api_error.workflow_invalid_reference'
    });
    payload.value.messages[0].content = 'prefix {{$start.userChatInput$}}';
    expect((await save({ ...graph, nodes, isPublish: true })).code).toBe(200);
  });

  it('allows saving a draft with a debug source but never publishes it', async () => {
    const { save } = await setupDraft();
    const graph = answerGraph();
    const nodes = [startNode, { ...graph.nodes[1], source: 'debug:tmbId:member' }];
    expect((await save({ ...graph, nodes, autoSave: true })).code).toBe(200);
    expect((await save({ ...graph, nodes, isPublish: true })).error).toMatchObject({
      name: 'UserConfigError',
      message: 'app:publish_remove_debug_tool_tip'
    });
  });

  it('preserves the live version and the stale optional input until the user clears it', async () => {
    const { save, appId, app } = await setupDraft();
    expect((await save({ ...answerGraph(), isPublish: true })).code).toBe(200);
    const live = (await findAppById(appId))?.publishedVersionId;
    expect(live).toBeDefined();
    const graph = answerGraph();
    const optional = {
      key: 'optional',
      label: 'Optional',
      required: false,
      renderTypeList: [FlowNodeInputTypeEnum.reference],
      selectedType: FlowNodeInputTypeEnum.reference,
      value: ['deleted', 'out']
    };
    const draft = {
      ...graph,
      nodes: [startNode, { ...graph.nodes[1], inputs: [...graph.nodes[1].inputs, optional] }]
    };
    for (const autoSave of [true, false]) {
      const saved = await save({ ...draft, isPublish: false, autoSave, returnWorkflow: true });
      expect(
        saved.data?.workflow?.nodes[1].inputs.find((input) => input.key === 'optional')?.value
      ).toEqual(optional.value);
    }
    const count = await countAppVersionDocs({ appId: app._id });
    const stale = await save({ ...draft, isPublish: true });
    expect(stale.error).toMatchObject({
      name: 'UserConfigError',
      message: 'common:api_error.workflow_invalid_reference'
    });
    expect((await save({ ...graph, edges: [], isPublish: true })).code).not.toBe(200);
    expect(
      (await save({ ...graph, edges: [...graph.edges, ...graph.edges], isPublish: true })).code
    ).not.toBe(200);
    expect((await save({ nodes: [], edges: [], isPublish: true })).error).toMatchObject({
      name: 'UserConfigError',
      message: 'common:api_error.workflow_invalid_entry'
    });
    expect(await countAppVersionDocs({ appId: app._id })).toBe(count);
    expect((await findAppById(appId))?.publishedVersionId).toEqual(live);
    const cleared = {
      ...draft,
      nodes: [
        startNode,
        { ...graph.nodes[1], inputs: [...graph.nodes[1].inputs, { ...optional, value: undefined }] }
      ]
    };
    expect((await save({ ...cleared, isPublish: true })).code).toBe(200);
    expect((await findAppById(appId))?.publishedVersionId).not.toEqual(live);
  });

  it('migrates a unique legacy key, but never rebinds an output ID recorded in the inherited draft snapshot', async () => {
    const auth = await getRootUser();
    const app = await insertAppDoc({
      teamId: auth.teamId,
      tmbId: auth.tmbId,
      type: AppTypeEnum.workflow,
      name: 'Legacy references'
    });
    const appId = String(app._id);
    const reference: [string, string] = ['start', NodeOutputKeyEnum.userChatInput];
    const graph = answerGraph();
    const body = {
      nodes: [
        {
          ...startNode,
          outputs: [
            {
              key: NodeOutputKeyEnum.userChatInput,
              id: 'current-id',
              type: FlowNodeOutputTypeEnum.static,
              valueType: WorkflowIOValueTypeEnum.string
            }
          ]
        },
        {
          ...graph.nodes[1],
          inputs: [
            {
              ...graph.nodes[1].inputs[0],
              selectedType: FlowNodeInputTypeEnum.reference,
              renderTypeList: [FlowNodeInputTypeEnum.reference],
              value: reference
            }
          ]
        }
      ],
      edges: graph.edges
    };
    const save = (options: PublishAppBodyType) =>
      Call<PublishAppBodyType>(handler, { auth, query: { appId }, body: { ...body, ...options } });
    expect((await save({ isPublish: true })).code).toBe(200);
    const published = await getAppLatestVersion(appId);
    expect(published.nodes[1].inputs[0].value).toEqual(['start', 'current-id']);
    expect(
      (
        await save({
          isPublish: false,
          referenceSnapshots: [{ reference, sourceLabel: 'Old start' }]
        })
      ).code
    ).toBe(200);
    expect((await save({ isPublish: true })).error).toMatchObject({
      name: 'UserConfigError',
      message: 'common:api_error.workflow_invalid_reference'
    });
    expect((await getAppLatestVersion(appId)).versionId).toBe(published.versionId);
  });

  it('rejects stale text references, the wrong entry type and unconditional feedback before writing a version', async () => {
    const auth = await getRootUser();
    const app = await insertAppDoc({
      teamId: auth.teamId,
      tmbId: auth.tmbId,
      type: AppTypeEnum.workflow,
      name: 'Full graph'
    });
    const save = (body: PublishAppBodyType) =>
      Call(handler, {
        auth,
        query: { appId: String(app._id) },
        body: { ...body, isPublish: true }
      });
    const graph = answerGraph();
    const answer = graph.nodes[1];
    expect(
      (
        await save({
          ...graph,
          nodes: [{ ...startNode, flowNodeType: FlowNodeTypeEnum.pluginInput }, answer]
        })
      ).error
    ).toMatchObject({
      name: 'UserConfigError',
      message: 'common:api_error.workflow_invalid_entry'
    });
    const cycle = {
      nodes: [...graph.nodes, { ...answer, nodeId: 'other' }],
      edges: [
        ...graph.edges,
        ...[
          ['answer', 'other'],
          ['other', 'answer']
        ].map(([source, target]) => ({
          source,
          target,
          sourceHandle: source + '-source-right',
          targetHandle: target + '-target-left'
        }))
      ]
    };
    expect((await save(cycle)).error).toMatchObject({
      name: 'UserConfigError',
      message: 'common:api_error.workflow_dead_loop'
    });
    answer.inputs[0].value = '{{$deleted.output$}}';
    expect((await save(graph)).error).toMatchObject({
      name: 'UserConfigError',
      message: 'common:api_error.workflow_invalid_reference'
    });
    expect(await countAppVersionDocs({ appId: app._id })).toBe(0);
  });
});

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
              },
              questionInput(NodeInputKeyEnum.userChatInput),
              modelInput()
            ]
          },
          startNode
        ],
        edges: [startEdge('agent')]
      }
    });
    expect(result.code, JSON.stringify(result)).toBe(200);
    const workflow = await getAppLatestVersion(String(app._id));
    expect(
      workflow.nodes[0].inputs.find(({ key }) => key === NodeInputKeyEnum.selectedTools)?.value
    ).toEqual([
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
    const tools = loaded.data.nodes[0].inputs.find(
      ({ key }) => key === NodeInputKeyEnum.selectedTools
    )?.value;
    expect(tools).toMatchObject([
      {
        inputs: expect.arrayContaining([
          expect.objectContaining({ key: 'constructor', value: 'fixed constructor value' })
        ])
      }
    ]);
    expect(tools[0].pluginData?.error).toBeUndefined();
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
    expect(workflow?.nodes[0]?.toolConfig?.[configKey]?.toolList?.[0]).toHaveProperty(
      'inputSchema'
    );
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
const createEmbeddingTestModel = (baseModel: AIModelDataType, modelId: string) => {
  const parsed = AIModelDataSchema.parse({
    ...baseModel,
    modelId,
    model: 'publish-test-embedding',
    name: 'Publish test embedding',
    type: ModelTypeEnum.embedding,
    pricing: undefined,
    config: { defaultToken: 512, maxToken: 8192, batchSize: 64 }
  });
  if (parsed.type !== ModelTypeEnum.embedding) {
    throw new Error('Expected embedding model');
  }
  return parsed;
};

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
      },
      questionInput(NodeInputKeyEnum.datasetSearchInput)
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
        nodes: [createDatasetNode(String(dataset._id)), startNode],
        edges: [startEdge('search')]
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
        nodes: [createDatasetNode(String(dataset._id)), startNode],
        edges: [startEdge('search')]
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
        nodes: [createDatasetNode(String(dataset._id)), startNode],
        edges: [startEdge('search')]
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
      nodes: [createDatasetNode(String(dataset._id)), startNode],
      edges: [startEdge('search')]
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
    expect(draft?.nodes).toHaveLength(2);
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
      body: {
        isPublish: true,
        nodes: [createDatasetNode(String(dataset._id)), startNode],
        edges: [startEdge('search')]
      }
    });

    expect(result.code, JSON.stringify(result)).toBe(200);
    const version = await getAppLatestVersion(String(app._id));
    expect(version.resources).toEqual([{ type: 'dataset', id: String(dataset._id) }]);
    const loadedDatasets = await runWithContext(
      {
        mcpClientMemory: {},
        checkIsStopping: () => false,
        fileContext: await createTestWorkflowFileContext(),
        resourceContext: createWorkflowResourceContext({
          resources: version.resources,
          teamId: owner.teamId
        })
      },
      () => loadWorkflowDatasetResources({ datasetIds: [String(dataset._id)], tmbId: owner.tmbId })
    );
    expect(loadedDatasets.map((item) => String(item._id))).toEqual([String(dataset._id)]);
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
        body: { isPublish: true, nodes: [...nodes, startNode], edges: [startEdge('search')] }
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
      pricing: undefined,
      modelId: 'default-rerank',
      model: 'rerank',
      type: ModelTypeEnum.rerank,
      config: {}
    };
    const tts: TTSModelDataType = {
      ...llm,
      pricing: undefined,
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
        body: {
          isPublish,
          ...answerGraph(),
          chatConfig: { questionGuide: { open: true, modelId } }
        }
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

  const makeBody = async (
    root: Awaited<ReturnType<typeof getRootUser>>,
    enabled: boolean,
    value?: string | null
  ): Promise<PublishAppBodyType> => {
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        name: 'Model defaults',
        teamId: String(root.teamId),
        tmbId: String(root.tmbId),
        type: DatasetTypeEnum.dataset,
        vectorModelId: PUBLISH_TEST_EMBEDDING_MODEL_ID,
        vectorModel: 'text-embedding-3-small',
        agentModel: previousDefaults.llm!.model
      }
    });
    return {
      isPublish: true,
      versionName: 'Model defaults',
      edges: [startEdge('search')],
      nodes: [
        {
          nodeId: 'search',
          name: 'Search',
          flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
          outputs: [],
          inputs: [
            {
              key: NodeInputKeyEnum.datasetSelectList,
              label: 'Datasets',
              renderTypeList: [FlowNodeInputTypeEnum.selectDataset],
              value: [{ datasetId: String(dataset._id) }]
            },
            questionInput(NodeInputKeyEnum.datasetSearchInput),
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
        },
        startNode
      ],
      chatConfig: {
        questionGuide: { open: enabled, modelId: value ?? undefined },
        ttsConfig: { type: enabled ? 'model' : 'none', modelId: value ?? undefined }
      }
    };
  };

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
        ...answerGraph(),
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
      body: { isPublish: true, ...answerGraph(), chatConfig: { questionGuide: { open: true } } }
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
      body: { isPublish: true, ...answerGraph(), chatConfig: { questionGuide: { open: true } } }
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
        ...answerGraph(),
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
        edges: [
          startEdge('caller'),
          ...['external-mcp-set', 'external-http-set'].map((target) => ({
            source: 'caller',
            target,
            sourceHandle: NodeOutputKeyEnum.selectedTools,
            targetHandle: NodeOutputKeyEnum.selectedTools
          }))
        ],
        nodes: [
          {
            nodeId: 'caller',
            name: 'Call tools',
            flowNodeType: FlowNodeTypeEnum.toolCall,
            inputs: [questionInput(NodeInputKeyEnum.userChatInput), modelInput()],
            outputs: []
          },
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
          },
          startNode
        ] as any
      }
    });

    expect(result.code, JSON.stringify(result)).toBe(200);
    const version = await findOneAppVersionDoc({
      appId: workflowApp._id,
      isPublish: true
    });
    const nestedIds = [String(nestedMcp._id), String(nestedHttp._id)].sort();
    expect(version?.resources?.filter((item) => item.type === 'tool')).toEqual(
      nestedIds.map((id) => ({ type: 'tool', id }))
    );
    expect(version?.resources).toContainEqual({ type: 'model', id: modelInput().value });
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
      const body = await makeBody(root, true, value);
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
          body: { ...(await makeBody(root, true)), autoSave, isPublish, returnWorkflow: true }
        }
      );

      expect(result.code, String(result.error ?? JSON.stringify(result))).toBe(200);
      const version = await findOneAppVersionDoc({ appId: app._id });
      expect(result.data?.workflow?.chatConfig.questionGuide?.modelId).toBe(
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
      expect(result.data?.workflow?.chatConfig).toEqual(loaded.data.chatConfig);
      expect(result.data?.workflow?.nodes).toEqual(loaded.data.nodes);
      expect(result.data?.workflow?.edges).toEqual(loaded.data.edges);
    }
  );

  it('allows disabled features to retain unavailable models without replacement', async () => {
    const root = await getRootUser();
    const app = await insertAppDoc({
      name: 'disabled-models',
      teamId: root.teamId,
      tmbId: root.tmbId
    });
    setModelTestSnapshot({
      models: [createEmbeddingTestModel(previousDefaults.llm!, PUBLISH_TEST_EMBEDDING_MODEL_ID)]
    });
    const result = await Call<PublishAppBodyType, { appId: string }, undefined>(handler, {
      auth: root,
      query: { appId: String(app._id) },
      body: await makeBody(root, false, 'deleted-id')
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
      body: await makeBody(root, true, 'deleted-id')
    });
    expect(result.code).not.toBe(200);
    expect(await countAppVersionDocs({ appId: app._id, isPublish: true })).toBe(0);
  });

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
    const versionName = 'Reference snapshot draft';
    const result = await Call<PublishAppBodyType, { appId: string }, PublishAppResponseType>(
      handler,
      {
        auth: root,
        headers: {},
        query: { appId: String(app._id) },
        body: {
          ...referenceWorkflow,
          ...options,
          ...(autoSave ? { autoSave: true } : { isPublish: false, versionName })
        }
      }
    );
    expect(result.code).toBe(200);
    const version = await findOneAppVersionDoc(
      autoSave
        ? { appId: app._id, isAutoSave: true }
        : { appId: app._id, isPublish: false, versionName }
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
      expect(result.data?.workflow?.referenceSnapshots).toEqual(snapshots);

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
    expect(result.data?.workflow?.referenceSnapshots).toEqual([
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
      pricing: undefined,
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
        edges: [startEdge('search-disabled-rerank')],
        nodes: [
          ...createWorkflowNodes().map((n) => ({
            ...n,
            inputs: [...n.inputs, questionInput(NodeInputKeyEnum.datasetSearchInput)]
          })),
          startNode
        ]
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

  it('declares AIModelRepoToken in publish transaction repos when isPublish is true', async () => {
    const root = await getRootUser();
    const app = await insertAppDoc({
      name: 'publish-ai-model-repo-check',
      type: AppTypeEnum.workflow,
      teamId: root.teamId,
      tmbId: root.tmbId
    });
    const txSpy = vi.spyOn(dalTransaction, 'runInTransaction');

    try {
      const saveRes = await Call<PublishAppBodyType, { appId: string }, undefined>(handler, {
        auth: root,
        query: { appId: String(app._id) },
        body: {
          isPublish: false,
          versionName: 'draft-v1',
          edges: [],
          nodes: [startNode]
        }
      });
      expect(saveRes.code, JSON.stringify(saveRes)).toBe(200);
      const saveTxCall = txSpy.mock.calls
        .filter((call) => call[1]?.repos?.includes(AppVersionRepoToken))
        .at(-1);
      expect(saveTxCall?.[1]?.repos).not.toContain(AIModelRepoToken);

      const graph = answerGraph();
      const publishRes = await Call<PublishAppBodyType, { appId: string }, undefined>(handler, {
        auth: root,
        query: { appId: String(app._id) },
        body: {
          ...graph,
          isPublish: true,
          versionName: 'pub-v1'
        }
      });
      expect(publishRes.code, JSON.stringify(publishRes)).toBe(200);
      const publishTxCall = txSpy.mock.calls
        .filter((call) => call[1]?.repos?.includes(AppVersionRepoToken))
        .at(-1);
      expect(publishTxCall?.[1]?.repos).toContain(AIModelRepoToken);
    } finally {
      txSpy.mockRestore();
    }
  });
});

describe('legacy single trigger handover on publish', () => {
  const legacyConfig = {
    cronString: '0 9 * * *',
    timezone: 'Asia/Shanghai',
    defaultPrompt: ''
  };

  const makeTask = (overrides: Record<string, unknown> = {}) => ({
    id: 'handover-task',
    name: '每日巡检',
    enabled: true,
    rule: { type: 'daily' as const, timezone: 'UTC', time: '08:00' },
    globalVariables: [],
    presetText: '',
    files: [],
    ...overrides
  });

  /** 建一个仍在用旧单定时器的应用，并让发布请求带上残留的旧配置。 */
  const setupLegacyApp = async () => {
    const auth = await getRootUser();
    const app = await insertAppDoc({
      teamId: auth.teamId,
      tmbId: auth.tmbId,
      type: AppTypeEnum.workflow,
      name: 'Legacy trigger handover'
    });
    const appId = String(app._id);
    await updateOneAppDoc({
      filter: { _id: app._id },
      update: { $set: { scheduledTriggerConfig: legacyConfig } }
    });

    const save = (body: Partial<PublishAppBodyType> = {}) =>
      Call<PublishAppBodyType, { appId: string }, PublishAppResponseType>(handler, {
        auth,
        query: { appId },
        body: {
          ...answerGraph(),
          chatConfig: { scheduledTriggerConfig: legacyConfig },
          isPublish: true,
          ...body
        }
      });
    const readLegacy = async () => (await findAppById(appId))?.scheduledTriggerConfig;

    return { auth, app, appId, save, readLegacy };
  };

  it('keeps the legacy trigger for an unmigrated app without any task row', async () => {
    const { save, readLegacy } = await setupLegacyApp();
    const result = await save({ scheduledTasks: [] });
    expect(result.code, JSON.stringify(result)).toBe(200);
    expect(await readLegacy()).toMatchObject({ cronString: '0 9 * * *' });
  });

  it('keeps the legacy trigger for an unmigrated app that only has an unpublished draft task', async () => {
    const { auth, app, appId, save, readLegacy } = await setupLegacyApp();
    const draft = await createAppVersionDoc({
      appId: app._id,
      tmbId: auth.tmbId,
      time: new Date('2026-01-01T00:00:00.000Z'),
      isAutoSave: true,
      versionName: 'handover-draft'
    });
    await injectRepo(ScheduledTaskRepoToken).replaceByVersion({
      appId,
      teamId: String(auth.teamId),
      versionId: String(draft._id),
      tasks: [makeTask()]
    });

    const result = await save({ scheduledTasks: [] });
    expect(result.code, JSON.stringify(result)).toBe(200);
    expect(await readLegacy()).toMatchObject({ cronString: '0 9 * * *' });
  });

  it('clears the legacy trigger once the new task system takes effect on publish', async () => {
    const { save, readLegacy } = await setupLegacyApp();
    const result = await save({ scheduledTasks: [makeTask({ enabled: true })] });
    expect(result.code, JSON.stringify(result)).toBe(200);
    expect(await readLegacy()).toBeUndefined();
  });

  it('clears a leftover legacy trigger when the app already runs on the new task system', async () => {
    const { auth, app, appId, save, readLegacy } = await setupLegacyApp();
    const published = await createAppVersionDoc({
      appId: app._id,
      tmbId: auth.tmbId,
      isPublish: true,
      versionName: 'migrated'
    });
    await injectRepo(ScheduledTaskRepoToken).replaceByVersion({
      appId,
      teamId: String(auth.teamId),
      versionId: String(published._id),
      tasks: [makeTask({ enabled: true })]
    });
    await injectRepo(ScheduledTaskRepoToken).markVersionPublished({
      appId,
      versionId: String(published._id),
      now: new Date()
    });
    await updateOneAppDoc({
      filter: { _id: app._id },
      update: { $set: { publishedVersionId: published._id } }
    });

    const result = await save({ scheduledTasks: [] });
    expect(result.code, JSON.stringify(result)).toBe(200);
    expect(await readLegacy()).toBeUndefined();
  });

  it('never revives a cleared legacy trigger from the request after migration', async () => {
    const { auth, app, appId, save, readLegacy } = await setupLegacyApp();
    // 迁移后的状态：旧配置已从应用记录清除，新版任务在已发布版本生效。
    const published = await createAppVersionDoc({
      appId: app._id,
      tmbId: auth.tmbId,
      isPublish: true,
      versionName: 'migrated'
    });
    await injectRepo(ScheduledTaskRepoToken).replaceByVersion({
      appId,
      teamId: String(auth.teamId),
      versionId: String(published._id),
      tasks: [makeTask({ enabled: true })]
    });
    await injectRepo(ScheduledTaskRepoToken).markVersionPublished({
      appId,
      versionId: String(published._id),
      now: new Date()
    });
    await updateOneAppDoc({
      filter: { _id: app._id },
      update: {
        $set: { publishedVersionId: published._id },
        $unset: { scheduledTriggerConfig: '' }
      }
    });

    const result = await save({ scheduledTasks: [] });
    expect(result.code, JSON.stringify(result)).toBe(200);
    expect(await readLegacy()).toBeUndefined();
  });
});
