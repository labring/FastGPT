import { describe, it, expect } from 'vitest';
import { migrateWorkflowToCurrent } from '@fastgpt/global/common/workflow/migration';
import {
  hydrateWorkflowEditor,
  serializeWorkflowEditor,
  migrateStoreWorkflow
} from '@fastgpt/global/common/workflow/editor/protocol';
import { VARIABLE_NODE_ID } from '@fastgpt/global/core/workflow/constants';
import { filterAgentGeneratedToolParams } from '@fastgpt/global/core/app/formEdit/utils';
import { FormInputConfigItemSchema } from '@fastgpt/global/core/workflow/template/system/interactive/type';

const edge = {
  source: 'start',
  target: 'target',
  sourceHandle: 'start-source-right',
  targetHandle: 'target-target-left'
};
const graph = (flowNodeType: string, input: Record<string, unknown>) => ({
  nodes: [
    {
      nodeId: 'start',
      flowNodeType: 'workflowStart',
      outputs: [{ key: 'userChatInput', valueType: 'string' }]
    },
    { nodeId: 'target', flowNodeType, inputs: [{ renderTypeList: ['hidden'], ...input }] }
  ],
  edges: [edge],
  chatConfig: { variables: [{ key: 'city', type: 'input', valueType: 'string' }] }
});

/** 两个入口分别读取旧图，保存再打开时不得丢失模式或更改端口。 */
const roundTrip = (data: ReturnType<typeof graph>) => {
  const stored = migrateWorkflowToCurrent(structuredClone(data));
  const editor = migrateStoreWorkflow(structuredClone(data));
  expect(editor).toEqual(stored);
  expect(migrateStoreWorkflow(editor)).toEqual(editor);
  expect(migrateWorkflowToCurrent(stored)).toEqual(stored);
  const saved = serializeWorkflowEditor(hydrateWorkflowEditor(data));
  const opened = hydrateWorkflowEditor(migrateWorkflowToCurrent(saved));
  expect(opened.getNode('target')?.inputs).toEqual(stored.nodes[1].inputs);
  expect(serializeWorkflowEditor(opened).edges).toEqual(stored.edges);
  return stored;
};

describe('旧版 V2 工作流输入', () => {
  const update = { variable: [VARIABLE_NODE_ID, 'city'], valueType: 'string' };
  const assignment = (value: unknown[]) => graph('variableUpdate', { key: 'updateList', value });

  it('只恢复已声明变量的非空手填文本和可见的同类型引用', () => {
    const manual = { ...update, value: ['', '北京'] };
    const reference = { ...update, value: ['start', 'userChatInput'] };
    const unchanged = [
      { ...manual, renderType: 'reference' },
      { ...reference, renderType: 'input' },
      { ...manual, variable: [VARIABLE_NODE_ID, 'missing'] },
      { ...manual, valueType: 'number' },
      { ...update },
      ...[null, ['', ''], [''], [], ['missing', 'text'], ['start', 'missing']].map((value) => ({
        ...update,
        value
      }))
    ];
    const legacy = assignment([manual, reference, ...unchanged]);
    const expected = [
      { ...manual, renderType: 'input' },
      { ...reference, renderType: 'reference' },
      ...unchanged
    ];
    const current = assignment(expected);
    const migrated = roundTrip(legacy);
    expect(migrated).toEqual(migrateWorkflowToCurrent(current));
    expect(migrated.nodes[1].inputs[0].value).toEqual(expected);
    expect(manual).not.toHaveProperty('renderType');
  });

  it('不推断断开、跨容器、输出失效或类型不符的引用', () => {
    const value = [{ ...update, value: ['start', 'userChatInput'] }];
    const data = assignment(value);
    for (const source of [
      { parentNodeId: 'other' },
      { outputs: [{ key: 'userChatInput', valueType: 'string', invalid: true }] },
      { outputs: [{ key: 'userChatInput', valueType: 'number' }] },
      { outputs: [{ key: 'userChatInput' }] },
      { outputs: [...(data.nodes[0].outputs ?? []), { key: 'userChatInput', valueType: 'string' }] }
    ]) {
      const { nodes } = migrateWorkflowToCurrent({
        ...data,
        nodes: [{ ...data.nodes[0], ...source }, data.nodes[1]]
      });
      expect(nodes[1].inputs[0].value).toEqual(value);
    }
    expect(migrateWorkflowToCurrent({ ...data, edges: [] }).nodes[1].inputs[0].value).toEqual(
      value
    );
  });

  it('只省略表单的空字符串长度上限，保留用户值和其他限制', () => {
    const fields = [{ maxLength: '' }, { maxLength: 0 }, { maxLength: 100 }, {}].map(
      (field, i) => ({
        key: 'name' + i,
        label: 'name',
        type: 'input',
        valueType: 'string',
        required: true,
        minLength: 1,
        min: 0,
        max: 10,
        value: '用户值',
        ...field
      })
    );
    const form = (value: unknown[]) =>
      graph('formInput', { key: 'userInputForms', value, renderTypeList: ['custom'] });
    const data = form(fields);
    data.nodes[1].outputs = fields.map(({ key }) => ({ key, valueType: 'string' }));
    const forms = roundTrip(data).nodes[1].inputs[0].value;
    const expected = structuredClone(fields);
    delete expected[0].maxLength;
    expect(forms).toStrictEqual(expected);
    expect(FormInputConfigItemSchema.array().parse(forms)).toEqual(expected);
    expect(fields[0].maxLength).toBe('');
    const nullable = [{ ...fields[0], maxLength: null }];
    expect(migrateWorkflowToCurrent(form(nullable)).nodes[1].inputs[0].value).toEqual(nullable);
  });

  const count = {
    key: 'parallelRunMaxConcurrency',
    renderTypeList: ['numberInput'],
    valueType: 'number',
    defaultValue: 5
  };
  it.each([
    ['parallelRunMaxConcurrency', '42', 42],
    ['parallelRunMaxRetryTimes', '0', 0],
    ['parallelRunMaxRetryTimes', '5', 5]
  ] as const)('恢复并行节点 %s 的整数 %s', (key, value, expected) => {
    const data = graph('parallelRun', { ...count, key, value });
    const stored = roundTrip(data);
    expect(stored).toEqual(
      migrateWorkflowToCurrent(graph('parallelRun', { ...count, key, value: expected }))
    );
    expect(stored.nodes[1].inputs[0]).toMatchObject({ value: expected, defaultValue: 5 });
  });
  it('不转换含义不明确、越界或非手填的数字', () => {
    const inputs = [
      ...['0042', '9007199254740993', 'Infinity', 'false', '', '{{var}}', '0', '1.5'].map(
        (value) => ({ ...count, value })
      ),
      ...[
        { key: 'other' },
        { valueType: undefined },
        { renderTypeList: ['hidden'] },
        { selectedType: 'reference' },
        { selectedTypeIndex: 2 },
        { max: 4 },
        { key: 'parallelRunMaxRetryTimes' }
      ].map((overrides) => ({ ...count, value: '42', ...overrides })),
      { ...count, renderTypeList: ['reference'], value: ['start', 'userChatInput'] }
    ];
    const data = graph('parallelRun', count);
    const { nodes } = migrateWorkflowToCurrent({
      ...data,
      nodes: [data.nodes[0], { ...data.nodes[1], inputs }]
    });
    expect(nodes[1].inputs.map((input) => input.value)).toEqual(inputs.map((input) => input.value));
  });

  const tool = (node: string, key: string, overrides: Record<string, unknown>) => {
    const data = graph(node, {
      key,
      renderTypeList: ['reference', 'textarea'],
      canAgentGenerated: true,
      defaultToAgentGenerated: true,
      toolDescription: 'query',
      ...overrides
    });
    data.nodes[0].flowNodeType = 'tools';
    data.edges = [{ ...edge, sourceHandle: 'selectedTools', targetHandle: 'selectedTools' }];
    return data;
  };
  it.each([
    ['datasetSearchNode', 'userChatInput', 'datasetSearchInput'],
    ['contentExtract', 'content', 'content']
  ])('保留 %s 的 Agent 默认参数', (node, key, current) => {
    for (const options of [
      {},
      { selectedTypeIndex: 0 },
      { isToolParam: true, defaultToAgentGenerated: undefined }
    ]) {
      const data = tool(node, key, options);
      const { nodes, edges } = roundTrip(data);
      expect(edges).toEqual(data.edges);
      const { inputs } = nodes[1];
      expect(inputs[0]).toMatchObject({
        key: current,
        selectedType: 'agentGenerated',
        renderTypeList: ['agentGenerated', 'reference', 'textarea']
      });
      expect(filterAgentGeneratedToolParams({ inputs, params: { [current]: '上海' } })).toEqual({
        [current]: '上海'
      });
    }
  });
  it('不覆盖搜索词、引用、显式选择或禁用生成的配置', () => {
    for (const options of [
      { value: '北京' },
      { defaultValue: '北京' },
      { selectedType: 'textarea' },
      { canAgentGenerated: false },
      { defaultToAgentGenerated: false, isToolParam: true }
    ]) {
      const data = tool('datasetSearchNode', 'userChatInput', {
        renderTypeList: ['input', 'reference', 'textarea'],
        ...options
      });
      const input = roundTrip(data).nodes[1].inputs[0];
      expect(input.selectedType).toBe('input');
      expect(input.value).toBe(options.value);
      expect(input.defaultValue).toBe(options.defaultValue);
    }
    const empty = tool('datasetSearchNode', 'userChatInput', { value: [] });
    expect(roundTrip(empty).nodes[1].inputs[0]).toMatchObject({
      selectedType: 'agentGenerated',
      value: []
    });
    const reference = [VARIABLE_NODE_ID, 'city'];
    const data = tool('datasetSearchNode', 'userChatInput', { value: reference });
    expect(roundTrip(data).nodes[1].inputs[0]).toMatchObject({
      selectedType: 'reference',
      value: [reference]
    });
    const plain = tool('datasetSearchNode', 'userChatInput', {
      renderTypeList: ['input', 'reference']
    });
    plain.edges = [edge];
    expect(roundTrip(plain).nodes[1].inputs[0].selectedType).toBe('input');
  });

  it('保留重复连线、HTTP 不同方向及异常出口的顺序和数量', () => {
    const data = graph('answerNode', { key: 'answerText', value: 'ok' });
    Object.assign(data.nodes[0], { flowNodeType: 'httpRequest468', catchError: true });
    data.edges = [
      edge,
      { ...edge },
      { ...edge, sourceHandle: 'start-source-bottom' },
      { ...edge, sourceHandle: 'start-source_catch-right' }
    ];
    expect(roundTrip(data).edges).toEqual(data.edges);
  });
});
