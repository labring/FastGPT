import { hydrateWorkflowEditor } from '@fastgpt/workflow-core/editor/runtime';
import { describe, expect, it } from 'vitest';
import { parseWorkflowImportConfig } from '@/pageComponents/dashboard/agent/utils/appTemplateParse';
import {
  migrateWorkflowForEditor,
  migrateWorkflowToCurrent
} from '@fastgpt/global/common/workflow/migration';
import { serializeWorkflowEditor } from '@fastgpt/global/common/workflow/editor/protocol';
import { getToolInputDisplayRenderTypeList } from '@fastgpt/global/core/app/formEdit/utils';
import { WorkflowDiagnosticCodeEnum } from '@fastgpt/global/core/workflow/diagnostic/constants';
import { decompileStoreWorkflow } from '@fastgpt/workflow-core/store/decompile';
import { validateWorkflow } from '@fastgpt/workflow-core/validation';
import { storeNodes2RuntimeNodes } from '@fastgpt/global/common/workflow/runtime';
import { storeEdges2RuntimeEdges } from '@fastgpt/global/core/workflow/runtime/utils';
import { dispatchWorkflowStart } from '@fastgpt/service/core/workflow/dispatch/init/workflowStart';
import { getAIChatFileContextConfig } from '@fastgpt/service/core/workflow/dispatch/ai/chat/fileContext';
import {
  createRuntimeReferenceGraph,
  getWorkflowNodeRunParams
} from '@fastgpt/service/core/workflow/dispatch/utils/runtime';
import { runInTestWorkflowContext } from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';
import { WorkflowVariableState } from '@fastgpt/service/core/workflow/dispatch/context/variables';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  VariableInputEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';

const source = { sourceVersion: '4.14.6' };
const output = { id: 'userFiles', key: 'userFiles', type: 'static', valueType: 'arrayString' };
const graph = (canUpload: boolean, nodeId = 'start') => ({
  nodes: [
    { nodeId, flowNodeType: 'workflowStart', inputs: [], outputs: canUpload ? [output] : [] },
    {
      nodeId: 'chat',
      flowNodeType: 'chatNode',
      inputs: [
        {
          key: 'fileUrlList',
          valueType: 'arrayString',
          renderTypeList: ['reference', 'input'],
          selectedTypeIndex: 1,
          value: [[nodeId, 'userFiles']]
        },
        { key: 'modelId', renderTypeList: ['selectLLMModel'], value: 'my-model' }
      ],
      outputs: []
    }
  ] satisfies [unknown, unknown],
  edges: [
    {
      source: nodeId,
      sourceHandle: nodeId + '-source-right',
      target: 'chat',
      targetHandle: 'chat-target-left'
    }
  ],
  chatConfig: { fileSelectConfig: { canSelectImg: canUpload, canSelectFile: false } }
});

describe('旧 AI 对话的开始节点文件引用', () => {
  it.each([
    { canUpload: true, files: ['https://example.com/photo.png'] },
    { canUpload: true, files: [] },
    { canUpload: false, files: [] }
  ])('导入、保存重开和运行保留附件语义 $canUpload $files', async ({ canUpload, files }) => {
    const raw = graph(canUpload, canUpload ? 'entry' : 'start');

    const before = structuredClone(raw);
    const imported = await parseWorkflowImportConfig({
      config: { ...raw, ...source },
      t: (key: string) => key
    });
    const migrated = migrateWorkflowForEditor(raw, source);
    expect(raw).toEqual(before);
    expect(imported).toEqual(migrated);
    expect(migrateWorkflowToCurrent(migrated, source)).toEqual(migrated);

    const saved = serializeWorkflowEditor(hydrateWorkflowEditor(imported));
    const reopened = migrateWorkflowToCurrent(JSON.parse(JSON.stringify(saved)));
    const [input, model] = reopened.nodes[1].inputs;
    expect(input).toMatchObject({
      selectedType: canUpload ? 'reference' : 'JSONEditor',
      value: canUpload ? raw.nodes[1].inputs[0].value : '[]'
    });
    expect(input).not.toHaveProperty('selectedTypeIndex');
    expect(getToolInputDisplayRenderTypeList({ input, showAgentGenerated: false })).toEqual([
      'reference',
      'JSONEditor'
    ]);
    expect(model.value).toBe('my-model');
    expect(reopened.edges).toEqual(raw.edges);
    expect(reopened.chatConfig).toMatchObject(raw.chatConfig);
    expect(
      validateWorkflow(decompileStoreWorkflow({ workflow: reopened }), {
        invalidReferencePolicy: 'error'
      })
    ).toEqual([]);

    // 从文件变量经过开始节点和执行图，检查 AI 对话实际收到的参数与历史文件开关。
    const variableState = await WorkflowVariableState.create({
      timezone: 'Asia/Shanghai',
      runningAppInfo: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'app',
        teamId: 'team',
        tmbId: 'member',
        name: 'app'
      },
      uid: 'user',
      chatId: 'chat',
      variablesConfig: [
        {
          key: 'fileUrlList',
          label: 'Files',
          description: '',
          type: VariableInputEnum.file,
          valueType: WorkflowIOValueTypeEnum.arrayString
        }
      ],
      inputVariables: { fileUrlList: files }
    });
    const result = await runInTestWorkflowContext(
      () => dispatchWorkflowStart({ query: [], params: { userChatInput: 'hello' } }),
      variableState
    );
    const nodes = storeNodes2RuntimeNodes(reopened.nodes, [raw.nodes[0].nodeId]);
    if (canUpload) nodes[0].outputs[0].value = result.data?.userFiles;
    const runtimeNodesMap = new Map(nodes.map((node) => [node.nodeId, node]));
    const params = getWorkflowNodeRunParams({
      node: nodes[1],
      runtimeNodesMap,
      variableState,
      getReferenceGraph: () =>
        createRuntimeReferenceGraph({
          runtimeNodesMap,
          runtimeEdges: storeEdges2RuntimeEdges(reopened.edges)
        })
    });
    expect(
      getAIChatFileContextConfig({ inputs: nodes[1].inputs, rawFileLinks: params.fileUrlList })
    ).toEqual({
      fileLinks: files,
      parseHistoryFiles: true
    });
  });

  it.each([undefined, 'unknown', '4.15.0'])(
    '来源 %s 保留手填值并报告数组类型错误',
    (sourceVersion) => {
      const raw = graph(true);
      // 节点版本不能代替导入来源。
      const workflow = migrateWorkflowToCurrent(
        { ...raw, nodes: raw.nodes.map((node) => ({ ...node, version: '4.14.6' })) },
        { sourceVersion }
      );
      expect(workflow.nodes[1].inputs[0]).toMatchObject({
        selectedType: 'JSONEditor',
        value: [['start', 'userFiles']]
      });
      expect(
        validateWorkflow(decompileStoreWorkflow({ workflow }), { invalidReferencePolicy: 'error' })
      ).toContainEqual(
        expect.objectContaining({
          inputKey: 'fileUrlList',
          code: WorkflowDiagnosticCodeEnum.inputValueTypeInvalid
        })
      );
    }
  );

  it('通过同作用域的中间节点恢复上游引用', () => {
    const raw = graph(true);
    const [start, chat] = raw.nodes;
    const [edge] = raw.edges;
    const migrated = migrateWorkflowToCurrent(
      {
        ...raw,
        nodes: [
          start,
          { nodeId: 'middle', flowNodeType: 'answerNode', inputs: [], outputs: [] },
          chat
        ],
        edges: [
          { ...edge, target: 'middle', targetHandle: 'middle-target-left' },
          { ...edge, source: 'middle', sourceHandle: 'middle-source-right' }
        ]
      },
      source
    );
    expect(migrated.nodes[2].inputs[0].selectedType).toBe('reference');
  });

  it.each([true, false])(
    '与离线 Fixer 先修复、再无版本加载的结果一致，文件上传 %s',
    (canSelectFile) => {
      const {
        nodes: [start, chat],
        edges
      } = graph(canSelectFile);
      const [input, model] = chat.inputs;
      const chatConfig = canSelectFile ? { fileSelectConfig: { canSelectFile } } : undefined;
      const fixed = {
        ...input,
        selectedTypeIndex: undefined,
        ...(canSelectFile
          ? { selectedType: 'reference' }
          : {
              selectedType: 'JSONEditor',
              renderTypeList: ['reference', 'JSONEditor'],
              value: '[]'
            })
      };
      const direct = migrateWorkflowToCurrent({ nodes: [start, chat], edges, chatConfig }, source);
      expect(direct).toEqual(
        migrateWorkflowForEditor({
          nodes: [start, { ...chat, inputs: [fixed, model] }],
          edges,
          chatConfig
        })
      );
    }
  );

  it.each([
    { selectedType: 'input' },
    { selectedType: 'unknown' },
    { toolDescription: 'file' },
    { customJsonSchema: { type: 'array' } },
    { selectedType: 'reference' },
    { required: true },
    { canEdit: true },
    { isToolParam: true },
    { defaultToAgentGenerated: true },
    { defaultValue: [] },
    { value: ['https://example.com/a.pdf'] },
    {
      value: [
        ['start', 'userFiles'],
        ['start', 'other']
      ]
    },
    { renderTypeList: ['reference', 'input', 'textarea'] }
  ])('保留显式配置与非自动填充的文件值 %j', (patch) => {
    const {
      nodes: [start, chat],
      edges
    } = graph(false);
    const workflow = {
      nodes: [start, { ...chat, inputs: [{ ...chat.inputs[0], ...patch }] }],
      edges
    };
    expect(migrateWorkflowToCurrent(workflow, source)).toEqual(migrateWorkflowToCurrent(workflow));
  });

  it('缺少可靠的来源、输出、作用域或上传配置时沿用普通转换', () => {
    const raw = graph(true);
    const {
      nodes: [start, chat],
      edges
    } = raw;
    for (const workflow of [
      { ...raw, nodes: [chat] },
      { ...raw, nodes: [start, chat, start] },
      { ...raw, nodes: [start, chat, { ...start, nodeId: 'another' }] },
      { ...raw, nodes: [start, { ...chat, inputs: [...chat.inputs, chat.inputs[0]] }] },
      { ...raw, nodes: [start, { ...chat, parentNodeId: 'loop' }] },
      { ...raw, edges: [] },
      { ...raw, nodes: [start, { ...chat, flowNodeType: 'agent' }] },
      { ...raw, nodes: [start, { ...chat, flowNodeType: 'tools' }] },
      {
        ...raw,
        edges: [...edges, { ...edges[0], source: 'missing', targetHandle: 'selectedTools' }]
      },
      { ...raw, edges: [...edges, { ...edges[0], targetHandle: 'selectedTools' }] },
      { ...raw, chatConfig: {} },
      { ...raw, chatConfig: {}, nodes: [{ ...start, outputs: undefined }, chat] },
      ...[
        [],
        [output, output],
        [{ ...output, id: undefined }],
        [{ ...output, key: 'other' }],
        [{ ...output, type: undefined }],
        [{ ...output, type: 'dynamic' }],
        [{ ...output, valueType: 'string' }],
        [{ ...output, invalid: true }]
      ].map((outputs) => ({ ...raw, nodes: [{ ...start, outputs }, chat] }))
    ]) {
      expect(migrateWorkflowToCurrent(workflow, source)).toEqual(
        migrateWorkflowToCurrent(workflow)
      );
    }
  });
});
