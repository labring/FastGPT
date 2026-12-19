import { describe, expect, it } from 'vitest';
import {
  FlowNodeInputTypeEnum,
  FlowNodeOutputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import {
  NodeInputKeyEnum,
  VARIABLE_NODE_ID,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import {
  migrateWorkflowForEditor,
  isLegacyV1Workflow,
  migrateWorkflowToCurrent
} from '@fastgpt/global/common/workflow/migration';
import { migrateStoreWorkflow } from '@fastgpt/global/common/workflow/editor/protocol';
import { createWorkflowEditor } from '@fastgpt/global/common/workflow/editor/runtime/runtime';
import { migrateLegacyWorkflowStructureData } from '@fastgpt/global/core/workflow/migration/legacy/structure';

describe('workflow migration V1 detection', () => {
  it.each([
    ['missing flowType', { moduleId: 'legacy-module' }],
    ['invalid nodeId', { moduleId: 'legacy-module', nodeId: null }],
    ['partially damaged nodeId', { moduleId: 'legacy-module', nodeId: 42, flowType: null }]
  ])('detects V1 payload with %s', (_, node) => {
    expect(isLegacyV1Workflow([node])).toBe(true);
    expect(() => migrateWorkflowToCurrent({ nodes: [node], edges: [] })).toThrow(
      'V1 workflows are no longer supported'
    );
  });

  it('accepts a normal current payload', () => {
    const workflow = migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'current-node',
          name: 'Answer',
          flowNodeType: FlowNodeTypeEnum.answerNode,
          inputs: [],
          outputs: []
        }
      ],
      edges: []
    });

    expect(isLegacyV1Workflow(workflow.nodes)).toBe(false);
    expect(workflow.nodes[0]).toMatchObject({
      nodeId: 'current-node',
      flowNodeType: FlowNodeTypeEnum.answerNode,
      inputs: [],
      outputs: []
    });
  });
});

describe('legacy workflow structure migration', () => {
  it.each([
    [FlowNodeTypeEnum.pluginInput, 'workflow:template.plugin_start', 'workflow:plugin_input'],
    [
      FlowNodeTypeEnum.pluginOutput,
      'common:core.module.template.self_output',
      'workflow:template.plugin_output'
    ],
    [
      FlowNodeTypeEnum.workflowStart,
      'common:core.module.template.work_start',
      'workflow:template.workflow_start'
    ],
    [FlowNodeTypeEnum.pluginInput, 'My input', 'My input'],
    [FlowNodeTypeEnum.workflowStart, '流程开始', '流程开始'],
    [
      FlowNodeTypeEnum.answerNode,
      'workflow:template.plugin_start',
      'workflow:template.plugin_start'
    ]
  ])('normalizes the name of %s only for its legacy key %s', (flowNodeType, name, expected) => {
    const input = {
      nodes: [{ nodeId: 'node', flowNodeType, name, inputs: [], outputs: [] }],
      edges: []
    };
    const migrated = migrateWorkflowToCurrent(input);

    expect(migrated.nodes[0].name).toBe(expected);
    expect(migrateWorkflowForEditor(input).nodes[0].name).toBe(expected);
    expect(migrateWorkflowToCurrent(migrated)).toEqual(migrated);
  });

  it('repairs node identity, type, inputs, outputs, and empty-node fallback', () => {
    const { nodes } = migrateLegacyWorkflowStructureData({
      nodes: [
        {
          moduleId: 'module-node',
          flowNodeType: FlowNodeTypeEnum.answerNode,
          inputs: [null],
          outputs: [null]
        },
        {
          nodeId: 'damaged-node',
          flowNodeType: 'unknown-node-type',
          inputs: 'damaged',
          outputs: 'damaged'
        },
        null
      ],
      edges: [],
      chatConfig: undefined
    });

    expect(nodes[0]).toMatchObject({
      nodeId: 'module-node',
      flowNodeType: FlowNodeTypeEnum.answerNode,
      inputs: [
        {
          key: 'inputs_0',
          label: 'inputs_0',
          renderTypeList: [FlowNodeInputTypeEnum.reference]
        }
      ],
      outputs: [
        {
          key: 'outputs_0',
          id: 'outputs_0',
          label: 'outputs_0',
          type: FlowNodeOutputTypeEnum.static
        }
      ]
    });
    expect(nodes[1]).toMatchObject({
      nodeId: 'damaged-node',
      flowNodeType: FlowNodeTypeEnum.emptyNode,
      inputs: [],
      outputs: []
    });
    expect(nodes[2]).toEqual({
      nodeId: 'legacy-2',
      name: FlowNodeTypeEnum.emptyNode,
      flowNodeType: FlowNodeTypeEnum.emptyNode,
      inputs: [],
      outputs: []
    });
  });
});

describe('workflow reference snapshot migration', () => {
  const referenceSnapshots = [
    {
      reference: ['deleted-node', 'output'] as [string, string],
      sourceLabel: 'Deleted node'
    }
  ];

  it('round-trips snapshots and defaults missing snapshots for legacy input', () => {
    expect(
      migrateStoreWorkflow({ nodes: [], edges: [], referenceSnapshots }).referenceSnapshots
    ).toEqual(referenceSnapshots);
    expect(migrateStoreWorkflow({ nodes: [], edges: [] }).referenceSnapshots).toEqual([]);
  });

  it('preserves snapshots and removes canvas measurement inputs', () => {
    const result = migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'loop-node',
          flowNodeType: FlowNodeTypeEnum.loopRun,
          name: 'Loop',
          inputs: [
            {
              key: NodeInputKeyEnum.nodeWidth,
              label: '',
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              valueType: WorkflowIOValueTypeEnum.number,
              value: 900
            },
            {
              key: NodeInputKeyEnum.nodeHeight,
              label: '',
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              valueType: WorkflowIOValueTypeEnum.number,
              value: 600
            },
            {
              key: NodeInputKeyEnum.nestedNodeInputHeight,
              label: '',
              renderTypeList: [FlowNodeInputTypeEnum.hidden],
              valueType: WorkflowIOValueTypeEnum.number,
              value: 120
            },
            {
              key: NodeInputKeyEnum.forbidStream,
              label: '',
              renderTypeList: [FlowNodeInputTypeEnum.switch],
              valueType: WorkflowIOValueTypeEnum.boolean,
              value: false
            }
          ],
          outputs: []
        }
      ],
      edges: [],
      referenceSnapshots
    });

    expect(result.referenceSnapshots).toEqual(referenceSnapshots);
    expect(result.nodes[0].inputs.map((input) => input.key)).toEqual([
      NodeInputKeyEnum.forbidStream
    ]);
  });
});

describe('canvas measurement migration', () => {
  it('keeps same-named business inputs through migration and editor writes', () => {
    const businessInput = {
      key: NodeInputKeyEnum.nodeWidth,
      label: 'Width',
      renderTypeList: [FlowNodeInputTypeEnum.numberInput],
      valueType: WorkflowIOValueTypeEnum.number,
      canEdit: true,
      canAgentGenerated: false,
      value: 100
    };
    const sizeInput = {
      key: NodeInputKeyEnum.nodeHeight,
      label: '',
      renderTypeList: [FlowNodeInputTypeEnum.hidden],
      valueType: WorkflowIOValueTypeEnum.number,
      value: 500
    };
    const workflow = migrateWorkflowToCurrent({
      nodes: [FlowNodeTypeEnum.code, FlowNodeTypeEnum.loopRun].map((type) => ({
        nodeId: type,
        flowNodeType: type,
        name: type,
        inputs: [businessInput, sizeInput],
        outputs: []
      }))
    });

    expect(workflow.nodes.map((node) => node.inputs)).toMatchObject([
      [businessInput, sizeInput],
      [businessInput]
    ]);

    const editor = createWorkflowEditor(workflow);
    expect(editor.getWorkflowData().nodes.map((node) => node.inputs)).toMatchObject([
      [businessInput, sizeInput],
      [businessInput]
    ]);

    const updatedInput = { ...businessInput, value: 200 };
    expect(
      editor.dispatch({
        type: 'updateNode',
        nodeId: FlowNodeTypeEnum.code,
        patch: { inputs: [updatedInput, sizeInput] }
      }).ok
    ).toBe(true);
    expect(editor.getWorkflowData().nodes[0].inputs).toMatchObject([updatedInput, sizeInput]);
  });
});

describe('Agent tool input migration', () => {
  it('normalizes legacy NodeIO snapshots and derives modes from config', () => {
    const legacyInputs = [
      {
        key: 'query',
        label: 'Query',
        renderTypeList: [FlowNodeInputTypeEnum.agentGenerated, FlowNodeInputTypeEnum.input],
        selectedTypeIndex: 0,
        customJsonSchema: { type: 'string' },
        required: true,
        value: 'agent generated'
      },
      {
        key: 'fixed',
        label: 'Fixed',
        renderTypeList: [FlowNodeInputTypeEnum.input],
        selectedType: FlowNodeInputTypeEnum.input,
        value: 'saved from snapshot',
        defaultValue: 'default from snapshot',
        inputList: [{ key: 'secret', label: 'Secret', inputType: 'secret' }]
      }
    ];
    const workflow = migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'agent',
          flowNodeType: FlowNodeTypeEnum.agent,
          name: 'Agent',
          inputs: [
            {
              key: NodeInputKeyEnum.selectedTools,
              label: 'Tools',
              renderTypeList: [FlowNodeInputTypeEnum.selectTool],
              value: [
                {
                  id: 'tool',
                  config: {},
                  inputs: legacyInputs
                },
                {
                  id: 'config-only-tool',
                  config: { fixed: 'saved', empty: null }
                }
              ]
            }
          ],
          outputs: []
        }
      ],
      edges: []
    });
    const tools = workflow.nodes[0].inputs[0].value as Array<{
      inputs: unknown[];
      config: Record<string, unknown>;
    }>;

    expect(tools[0].inputs).toEqual([
      { key: 'query', mode: 'agentGenerated' },
      { key: 'fixed', mode: 'manual' }
    ]);
    expect(legacyInputs[0]).toHaveProperty('customJsonSchema');
    expect(legacyInputs[1]).toHaveProperty('inputList');
    expect(tools[0]).not.toHaveProperty('inputs.0.label');
    expect(tools[0].config).toEqual({ fixed: 'saved from snapshot' });
    expect(tools[1].inputs).toEqual([
      { key: 'fixed', mode: 'manual' },
      { key: 'empty', mode: 'agentGenerated' }
    ]);
  });
});

describe('legacy system tool canEdit migration', () => {
  it('strips leaked canEdit from fixed-version system/commercial tool nodes while preserving personal plugin and source inputs', () => {
    const workflow = migrateWorkflowToCurrent({
      nodes: [
        {
          nodeId: 'system-workflow-tool',
          name: 'System Workflow Tool',
          flowNodeType: FlowNodeTypeEnum.pluginModule,
          pluginId: 'systemTool-markdown-converter',
          version: 'v1.0.0',
          inputs: [
            {
              key: 'markdown',
              label: 'Markdown',
              valueType: WorkflowIOValueTypeEnum.string,
              required: true,
              canEdit: true,
              renderTypeList: [FlowNodeInputTypeEnum.input, FlowNodeInputTypeEnum.reference],
              selectedType: FlowNodeInputTypeEnum.reference,
              value: ['start', 'userChatInput']
            }
          ],
          outputs: []
        },
        {
          nodeId: 'commercial-tool',
          name: 'Commercial Tool',
          flowNodeType: FlowNodeTypeEnum.tool,
          pluginId: 'commercial-doc-tool',
          version: 'v2.0.0',
          inputs: [
            {
              key: 'format',
              label: 'Format',
              valueType: WorkflowIOValueTypeEnum.string,
              required: true,
              canEdit: true,
              renderTypeList: [FlowNodeInputTypeEnum.select, FlowNodeInputTypeEnum.reference],
              selectedType: FlowNodeInputTypeEnum.select,
              value: 'pdf'
            }
          ],
          outputs: []
        },
        {
          nodeId: 'personal-dynamic-plugin',
          name: 'Personal Dynamic Plugin',
          flowNodeType: FlowNodeTypeEnum.pluginModule,
          pluginId: '507f1f77bcf86cd799439011',
          version: 'v1.0.0',
          inputs: [
            {
              key: NodeInputKeyEnum.addInputParam,
              label: 'Dynamic Inputs',
              valueType: WorkflowIOValueTypeEnum.object,
              renderTypeList: [FlowNodeInputTypeEnum.addInputParam],
              canEdit: false
            },
            {
              key: 'extraVar',
              label: 'extraVar',
              valueType: WorkflowIOValueTypeEnum.string,
              renderTypeList: [FlowNodeInputTypeEnum.reference],
              selectedType: FlowNodeInputTypeEnum.reference,
              canEdit: true,
              value: ['start', 'userChatInput']
            }
          ],
          outputs: []
        },
        {
          nodeId: 'source-plugin-input',
          name: 'Plugin Start',
          flowNodeType: FlowNodeTypeEnum.pluginInput,
          inputs: [
            {
              key: 'markdown',
              label: 'Markdown',
              valueType: WorkflowIOValueTypeEnum.string,
              required: true,
              canEdit: true,
              renderTypeList: [FlowNodeInputTypeEnum.input, FlowNodeInputTypeEnum.reference],
              selectedType: FlowNodeInputTypeEnum.input
            }
          ],
          outputs: []
        }
      ],
      edges: []
    });

    const [systemNode, commercialNode, personalNode, sourcePluginInputNode] = workflow.nodes;

    expect(systemNode.version).toBe('v1.0.0');
    expect(systemNode.inputs[0]).toMatchObject({
      key: 'markdown',
      required: true,
      selectedType: FlowNodeInputTypeEnum.reference,
      value: ['start', 'userChatInput']
    });
    expect(systemNode.inputs[0]).not.toHaveProperty('canEdit');

    expect(commercialNode.version).toBe('v2.0.0');
    expect(commercialNode.inputs[0]).toMatchObject({
      key: 'format',
      required: true,
      selectedType: FlowNodeInputTypeEnum.select,
      value: 'pdf'
    });
    expect(commercialNode.inputs[0]).not.toHaveProperty('canEdit');

    expect(personalNode.inputs[1]).toMatchObject({
      key: 'extraVar',
      canEdit: true
    });
    expect(sourcePluginInputNode.inputs[0]).toMatchObject({
      key: 'markdown',
      canEdit: true
    });
  });
});

describe('旧工作流的变量清空', () => {
  const legacyRow = (key: string, valueType: string) => ({
    variable: [VARIABLE_NODE_ID, key],
    renderType: 'input',
    valueType,
    value: ['', '']
  });
  const files = legacyRow('files', 'string');
  const count = legacyRow('count', 'any');
  const text = legacyRow('text', 'string');
  const emptyReference = { ...text, renderType: 'reference' };
  const missing = { variable: text.variable, renderType: 'input', valueType: 'string' };
  const workflow = (rows: unknown[]) => ({
    nodes: [
      {
        nodeId: 'update',
        name: 'Update',
        flowNodeType: FlowNodeTypeEnum.variableUpdate,
        inputs: [
          {
            key: NodeInputKeyEnum.updateList,
            label: '',
            renderTypeList: [FlowNodeInputTypeEnum.hidden],
            value: rows
          }
        ],
        outputs: []
      }
    ],
    edges: [],
    chatConfig: {
      variables: [
        ['files', 'arrayString'],
        ['count', 'number'],
        ['text', 'string'],
        ['flex', 'any']
      ].map(([key, valueType]) => ({
        key,
        label: key,
        type: 'internal',
        description: '',
        valueType
      }))
    }
  });

  it.each([migrateWorkflowForEditor, migrateWorkflowToCurrent])(
    '按照声明转换并可重复导入 %s',
    (migrate) => {
      const rows = [files, count, emptyReference, missing, legacyRow('flex', 'any')];
      const input = workflow(rows);
      const original = structuredClone(input);
      const migrated = migrate(input, { sourceVersion: '4.14.6' });
      expect(migrated.nodes[0].inputs[0].value).toEqual([
        {
          variable: files.variable,
          renderType: 'input',
          valueType: 'arrayString',
          arrayMode: 'clear'
        },
        {
          variable: count.variable,
          renderType: 'input',
          valueType: 'number',
          numberOperator: 'clear'
        },
        text,
        text,
        legacyRow('flex', 'string')
      ]);
      expect(input).toEqual(original);
      expect(migrated.chatConfig.variables).toMatchObject(input.chatConfig.variables);
      expect(migrate(migrated, { sourceVersion: '4.14.6' })).toEqual(migrated);
      expect(migrateStoreWorkflow(JSON.parse(JSON.stringify(migrated)))).toEqual(migrated);
    }
  );

  it.each(['4.14.6', '4.15.0'])('按 %s 的来源规则处理模式与元组不一致的赋值', (sourceVersion) => {
    const reference = { ...text, value: [VARIABLE_NODE_ID, 'flex'] };
    const literal = { ...emptyReference, value: ['', 'hello'] };
    const multiple = {
      ...legacyRow('files', 'arrayString'),
      value: [text.variable, [VARIABLE_NODE_ID, 'userId']]
    };
    const rows = [reference, literal, multiple];
    const migrated = migrateWorkflowToCurrent(workflow(rows), { sourceVersion });
    expect(migrated.nodes[0].inputs[0].value).toEqual(
      sourceVersion === '4.14.6'
        ? [
            { ...reference, renderType: 'reference' },
            { ...literal, renderType: 'input' },
            { ...multiple, renderType: 'reference' }
          ]
        : rows
    );
  });

  it('4.14.6 导入按系统声明解析目标和引用来源，优先于同名应用变量', () => {
    const userId = [VARIABLE_NODE_ID, 'userId'];
    const input = workflow([
      { ...emptyReference, variable: userId },
      { ...text, value: userId }
    ]);
    input.chatConfig.variables.push({
      key: 'userId',
      label: 'ID',
      type: 'internal',
      description: '',
      valueType: 'number'
    });
    const migrated = migrateWorkflowForEditor(input, { sourceVersion: '4.14.6' });
    expect(migrated.nodes[0].inputs[0].value).toEqual([
      { ...text, variable: userId },
      { ...text, renderType: 'reference', value: userId }
    ]);
    expect(migrated.chatConfig.variables).toMatchObject(input.chatConfig.variables);
  });

  it('普通草稿和按 renderType 执行的空引用保留诊断', () => {
    const rows = [emptyReference, missing, { ...count, valueType: 'number', numberOperator: '=' }];
    expect(migrateStoreWorkflow(workflow(rows)).nodes[0].inputs[0].value).toEqual(rows);
    expect(
      migrateWorkflowToCurrent(workflow([emptyReference]), { sourceVersion: '4.15.0' }).nodes[0]
        .inputs[0].value
    ).toEqual([emptyReference]);
  });

  it('4.14.6 保留文件引用，已删除的来源也交给引用校验', () => {
    const rows = [
      { ...legacyRow('files', 'arrayString'), value: [VARIABLE_NODE_ID, 'uploads'] },
      { ...text, value: [VARIABLE_NODE_ID, 'deleted'] }
    ];
    const input = workflow(rows);
    input.chatConfig.variables.push({
      key: 'uploads',
      label: 'Uploads',
      type: 'file',
      description: '',
      valueType: 'arrayString'
    });
    const migrated = migrateWorkflowToCurrent(input, { sourceVersion: '4.14.6' });
    expect(migrated.nodes[0].inputs[0].value).toEqual(
      rows.map((row) => ({ ...row, renderType: 'reference' }))
    );
  });

  it('4.14.6 按元组恢复缺失的模式，保留失效和不可达的引用供诊断', () => {
    const city = { variable: text.variable, valueType: 'string' };
    const rows = [
      { ...city, value: ['', '北京'] },
      { ...city, value: ['start', 'message'] },
      { ...city, value: ['start', 'removed'] },
      { ...city, value: ['orphan', 'message'] },
      { ...city, value: ['', null] }
    ];
    const source = {
      nodeId: 'start',
      flowNodeType: FlowNodeTypeEnum.workflowStart,
      name: 'Start',
      inputs: [],
      outputs: [{ key: 'text', id: 'message', type: 'static', label: 'Text', valueType: 'string' }]
    };
    const input = workflow(rows);
    const graph = {
      ...input,
      nodes: [...input.nodes, source, { ...source, nodeId: 'orphan' }],
      edges: [
        {
          source: 'start',
          target: 'update',
          sourceHandle: 'start-source-right',
          targetHandle: 'update-target-left'
        }
      ]
    };
    const migrated = migrateWorkflowToCurrent(graph, { sourceVersion: '4.14.6' });
    expect(migrated.nodes[0].inputs[0].value).toEqual([
      { ...rows[0], renderType: 'input' },
      ...rows.slice(1, 4).map((row) => ({ ...row, renderType: 'reference' })),
      rows[4]
    ]);
    const plain = migrateWorkflowToCurrent(graph);
    expect(migrated.nodes.slice(1)).toEqual(plain.nodes.slice(1));
    expect(migrated.edges).toEqual(plain.edges);
    // 未提供版本时，通用 V2 迁移仅恢复可确定的手填值和有效引用。
    expect(plain.nodes[0].inputs[0].value).toEqual([
      { ...rows[0], renderType: 'input' },
      { ...rows[1], renderType: 'reference' },
      ...rows.slice(2)
    ]);
  });

  it('全局数组只迁移旧版按声明解析为空数组的文本', () => {
    const literal = { ...files, value: ['', '[]'] };
    const equivalent = { ...literal, valueType: 'arrayString', arrayMode: 'equal' };
    const actual = { ...files, value: ['', ['']] };
    const graph = workflow([literal, equivalent, actual]);
    expect(
      migrateWorkflowToCurrent(graph, { sourceVersion: '4.15.0' }).nodes[0].inputs[0].value
    ).toEqual([
      {
        variable: files.variable,
        renderType: 'input',
        valueType: 'arrayString',
        arrayMode: 'clear'
      },
      equivalent,
      actual
    ]);
  });

  it('保留有效引用、用户输入、未知目标和非清空操作', () => {
    const rows = [
      { ...text, renderType: 'reference', value: [VARIABLE_NODE_ID, 'flex'] },
      ...['[]', 'null', ' ', 0, false, '{{$VARIABLE_NODE_ID.text$}}', ['']].map((value) => ({
        ...text,
        value: ['', value]
      })),
      { ...files, arrayMode: 'append' },
      { ...count, numberOperator: '+' },
      legacyRow('unknown', 'string'),
      { ...text, variable: ['', ''] },
      { ...text, value: ['', null] }
    ];
    expect(
      migrateWorkflowToCurrent(workflow(rows), { sourceVersion: '4.14.6' }).nodes[0].inputs[0].value
    ).toEqual(rows);
  });
});
